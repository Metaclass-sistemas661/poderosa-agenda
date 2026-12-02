-- ============================================================================
-- MIGRATION: 12-fix-commissions-rpc.sql
-- DESCRIÇÃO: Atualiza a trigger financeira para respeitar a comissão
-- do SERVIÇO ou do AGENDAMENTO, caindo para a do PROFISSIONAL apenas como fallback.
-- Adiciona também uma RPC de recálculo (Padrão Enterprise) com isolamento de tenant
-- e hardening de search_path em SECURITY DEFINER.
-- ============================================================================

-- 1. Atualizando a Trigger de Checkout para puxar a comissão correta (Tenant-Isolated)
CREATE OR REPLACE FUNCTION public.handle_appointment_completion()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_commission_rate DECIMAL(5,2) := 0;
    v_commission_amount DECIMAL(10,2) := 0;
    v_service_commission DECIMAL(5,2) := NULL;
    v_prof_commission DECIMAL(5,2) := 0;
    v_product_sales DECIMAL(10,2) := 0;
    v_product_costs DECIMAL(10,2) := 0;
    v_prod RECORD;
BEGIN
    -- CASO 1: Agendamento Concluído
    IF NEW.status = 'completed' AND (OLD.status IS NULL OR OLD.status != 'completed') THEN

        -- Calcular a comissão do profissional obedecendo a hierarquia (isolado ao tenant)
        IF NEW.professional_id IS NOT NULL THEN

            SELECT COALESCE(commission_rate, 0) INTO v_prof_commission
            FROM public.professionals
            WHERE id = NEW.professional_id
              AND salon_id = NEW.salon_id;

            IF NEW.service_id IS NOT NULL THEN
                SELECT commission_rate INTO v_service_commission
                FROM public.services
                WHERE id = NEW.service_id
                  AND salon_id = NEW.salon_id;
            END IF;

            -- HIERARQUIA DE COMISSÃO:
            -- 1. Se veio no agendamento, usa ela
            -- 2. Senão, se o serviço tem uma específica, usa ela
            -- 3. Senão, usa a global do profissional
            IF NEW.commission_rate IS NOT NULL THEN
                v_commission_rate := NEW.commission_rate;
            ELSIF v_service_commission IS NOT NULL THEN
                v_commission_rate := v_service_commission;
            ELSE
                v_commission_rate := v_prof_commission;
            END IF;

            IF v_commission_rate > 0 THEN
                v_commission_amount := (COALESCE(NEW.service_price, 0) * (v_commission_rate / 100.0));
            END IF;

            NEW.commission_rate := v_commission_rate;
            NEW.commission_value := v_commission_amount;
        END IF;

        -- Transação 1: Receita do Serviço
        IF COALESCE(NEW.service_price, 0) > 0 THEN
            INSERT INTO public.transactions (
                salon_id, appointment_id, professional_id, client_id,
                type, category, amount, description, date, is_confirmed, payment_method, commission_amount
            ) VALUES (
                NEW.salon_id, NEW.id, NEW.professional_id, NEW.client_id,
                'income', 'servicos', NEW.service_price,
                'Serviço: ' || COALESCE(NEW.service_name, 'Serviço'),
                NEW.scheduled_date, true, NEW.payment_method, v_commission_amount
            );
        END IF;

        -- Processar Produtos Consumidos (escopados ao mesmo salão)
        FOR v_prod IN
            SELECT ap.product_id, ap.quantity, ap.unit_sale_price, ap.unit_cost_price, p.name
            FROM public.appointment_products ap
            JOIN public.products p ON p.id = ap.product_id AND p.salon_id = NEW.salon_id
            WHERE ap.appointment_id = NEW.id
        LOOP
            v_product_sales := v_product_sales + (v_prod.quantity * COALESCE(v_prod.unit_sale_price, 0));
            v_product_costs := v_product_costs + (v_prod.quantity * COALESCE(v_prod.unit_cost_price, 0));

            UPDATE public.products
            SET stock_quantity = GREATEST(0, stock_quantity - v_prod.quantity)
            WHERE id = v_prod.product_id
              AND salon_id = NEW.salon_id;
        END LOOP;

        IF v_product_sales > 0 THEN
            INSERT INTO public.transactions (
                salon_id, appointment_id, professional_id, client_id,
                type, category, amount, description, date, is_confirmed, payment_method
            ) VALUES (
                NEW.salon_id, NEW.id, NEW.professional_id, NEW.client_id,
                'income', 'produtos', v_product_sales,
                'Venda de Produtos (Checkout)',
                NEW.scheduled_date, true, NEW.payment_method
            );
        END IF;

        IF v_product_costs > 0 THEN
            INSERT INTO public.transactions (
                salon_id, appointment_id,
                type, category, amount, description, date, is_confirmed
            ) VALUES (
                NEW.salon_id, NEW.id,
                'expense', 'cmv', v_product_costs,
                'CMV (Custo de Produtos Vendidos/Usados)',
                NEW.scheduled_date, true
            );
        END IF;

    END IF;

    -- CASO 2: Agendamento Cancelado ou Estornado (Reverte transações e estoque no mesmo tenant)
    IF (NEW.status = 'cancelled' OR NEW.status = 'no_show') AND OLD.status = 'completed' THEN

        DELETE FROM public.transactions
        WHERE appointment_id = NEW.id
          AND salon_id = NEW.salon_id;

        FOR v_prod IN
            SELECT ap.product_id, ap.quantity
            FROM public.appointment_products ap
            WHERE ap.appointment_id = NEW.id
        LOOP
            UPDATE public.products
            SET stock_quantity = stock_quantity + v_prod.quantity
            WHERE id = v_prod.product_id
              AND salon_id = NEW.salon_id;
        END LOOP;

    END IF;

    RETURN NEW;
END;
$$;


-- 2. RPC (Stored Procedure) para recalcular comissões retroativas (com guarda de tenant)
CREATE OR REPLACE FUNCTION public.rpc_recalculate_commissions(p_salon_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_count INTEGER := 0;
    v_updated INTEGER := 0;
    t RECORD;
    v_rate DECIMAL(5,2);
    v_amount DECIMAL(10,2);
    v_service_commission DECIMAL(5,2);
BEGIN
    IF p_salon_id IS NULL THEN
        RAISE EXCEPTION 'salon_id obrigatório';
    END IF;

    IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR NOT public.user_belongs_to_salon(p_salon_id)) THEN
        RAISE EXCEPTION 'FORBIDDEN: Acesso negado ao recálculo de comissões deste salão';
    END IF;

    FOR t IN
        SELECT t.id, t.amount, t.professional_id, a.service_id, p.commission_rate as prof_rate
        FROM public.transactions t
        JOIN public.professionals p ON p.id = t.professional_id AND p.salon_id = p_salon_id
        LEFT JOIN public.appointments a ON a.id = t.appointment_id AND a.salon_id = p_salon_id
        WHERE t.salon_id = p_salon_id
          AND t.type = 'income'
          AND t.category = 'servicos'
          AND t.professional_id IS NOT NULL
          AND (t.commission_amount IS NULL OR t.commission_amount = 0)
    LOOP
        v_rate := t.prof_rate;

        IF t.service_id IS NOT NULL THEN
            SELECT commission_rate INTO v_service_commission
            FROM public.services
            WHERE id = t.service_id
              AND salon_id = p_salon_id;

            IF v_service_commission IS NOT NULL THEN
                v_rate := v_service_commission;
            END IF;
        END IF;

        IF v_rate > 0 THEN
            v_amount := (t.amount * (v_rate / 100.0));
            UPDATE public.transactions
            SET commission_amount = v_amount
            WHERE id = t.id
              AND salon_id = p_salon_id;
            v_updated := v_updated + 1;
        END IF;

        v_count := v_count + 1;
    END LOOP;

    RETURN json_build_object(
        'success', true,
        'total_analyzed', v_count,
        'total_updated', v_updated
    );
END;
$$;

REVOKE ALL ON FUNCTION public.rpc_recalculate_commissions(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.rpc_recalculate_commissions(UUID) TO authenticated, service_role;
