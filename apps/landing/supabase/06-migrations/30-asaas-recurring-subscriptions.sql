-- ============================================================================
-- MIGRATION 30: ASAAS RECURRING SUBSCRIPTIONS & BILLING LIFECYCLE
-- ============================================================================
-- Garante que assinaturas recorrentes (Mensal / Anual) tenham ciclo de vida
-- completo no banco de dados:
--   1) Rastreio de cliente/assinatura/link Asaas em public.salons
--   2) Controle de vencimento (plan_expires_at), status (subscription_status) e
--      carência de inadimplência (subscription_grace_until)
--   3) RPC provision_tenant atualizada (mantendo todas as travas SECURITY
--      DEFINER e search_path da Migration 29) para inicializar plan_expires_at e
--      identificadores Asaas já na primeira fatura paga
-- Idempotente: segura para reexecução em produção.
-- ============================================================================

BEGIN;

-- 1. Novas colunas de assinatura recorrente em public.salons
ALTER TABLE public.salons
    ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS asaas_customer_id TEXT,
    ADD COLUMN IF NOT EXISTS asaas_subscription_id TEXT,
    ADD COLUMN IF NOT EXISTS asaas_payment_link_id TEXT,
    ADD COLUMN IF NOT EXISTS subscription_status TEXT,
    ADD COLUMN IF NOT EXISTS subscription_grace_until TIMESTAMPTZ;

-- 1b. Garante colunas de rastreio de onboarding em public.access_requests
--     (usadas por provisioning.ts e provision_tenant antes de criar índice)
ALTER TABLE public.access_requests
    ADD COLUMN IF NOT EXISTS payment_reference TEXT,
    ADD COLUMN IF NOT EXISTS onboarding_stage TEXT;

-- Constraint idempotente para subscription_status
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conrelid = 'public.salons'::regclass
          AND conname = 'salons_subscription_status_check'
    ) THEN
        ALTER TABLE public.salons DROP CONSTRAINT salons_subscription_status_check;
    END IF;

    ALTER TABLE public.salons
        ADD CONSTRAINT salons_subscription_status_check
        CHECK (
            subscription_status IS NULL
            OR subscription_status IN ('active', 'overdue', 'cancelled', 'inactive')
        );
END $$;

-- 2. Índices parciais para correlação rápida de webhooks recorrentes
CREATE INDEX IF NOT EXISTS idx_salons_asaas_subscription_id
    ON public.salons (asaas_subscription_id)
    WHERE asaas_subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_salons_asaas_customer_id
    ON public.salons (asaas_customer_id)
    WHERE asaas_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_salons_asaas_payment_link_id
    ON public.salons (asaas_payment_link_id)
    WHERE asaas_payment_link_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_salons_overdue_grace
    ON public.salons (subscription_grace_until)
    WHERE subscription_status = 'overdue' AND status = 'active';

CREATE INDEX IF NOT EXISTS idx_access_requests_payment_reference
    ON public.access_requests (payment_reference)
    WHERE payment_reference IS NOT NULL;

-- 3. Atualiza provision_tenant para registrar vencimento e vínculos Asaas
--    Mantém integridade SECURITY DEFINER + search_path = public, pg_temp (Migration 29)
CREATE OR REPLACE FUNCTION public.provision_tenant(
    p_request_id   UUID,
    p_auth_user_id UUID,
    p_actor_id     UUID,
    p_payment      JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_request         RECORD;
    v_salon_id        UUID;
    v_admin_id        UUID;
    v_plan            TEXT;
    v_expires_at      TIMESTAMPTZ;
    v_asaas_cust      TEXT;
    v_asaas_sub       TEXT;
    v_asaas_link      TEXT;
BEGIN
    SELECT * INTO v_request FROM public.access_requests WHERE id = p_request_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Request not found: %', p_request_id;
    END IF;

    IF v_request.status = 'approved' AND v_request.provisioned_salon_id IS NOT NULL THEN
        SELECT id INTO v_admin_id FROM public.admin_users
         WHERE salon_id = v_request.provisioned_salon_id AND user_id = v_request.provisioned_user_id LIMIT 1;
        RETURN jsonb_build_object(
            'success', true,
            'already_provisioned', true,
            'salon_id', v_request.provisioned_salon_id,
            'admin_user_id', v_admin_id
        );
    END IF;

    IF v_request.status NOT IN ('pending', 'awaiting_payment', 'payment_confirmed', 'provisioning', 'failed') THEN
        RAISE EXCEPTION 'Request in invalid state for provisioning (status: %)', v_request.status;
    END IF;

    v_plan := CASE WHEN v_request.plan_type = 'annual' THEN 'pro' ELSE 'basic' END;
    v_expires_at := CASE
        WHEN v_request.plan_type = 'annual' THEN NOW() + INTERVAL '1 year'
        ELSE NOW() + INTERVAL '1 month'
    END;

    v_asaas_cust := NULLIF(BTRIM(COALESCE(p_payment->>'customer', '')), '');
    v_asaas_sub  := NULLIF(BTRIM(COALESCE(p_payment->>'subscription', '')), '');
    v_asaas_link := COALESCE(
        NULLIF(BTRIM(COALESCE(p_payment->>'paymentLink', '')), ''),
        NULLIF(BTRIM(COALESCE(v_request.payment_reference, '')), '')
    );

    INSERT INTO public.salons (
        name,
        owner_name,
        email,
        phone,
        city,
        state,
        professionals_count,
        plan,
        status,
        plan_expires_at,
        subscription_status,
        asaas_customer_id,
        asaas_subscription_id,
        asaas_payment_link_id
    )
    VALUES (
        v_request.salon_name,
        v_request.owner_name,
        v_request.email,
        v_request.phone,
        v_request.city,
        v_request.state,
        v_request.professionals,
        v_plan,
        'active',
        v_expires_at,
        'active',
        v_asaas_cust,
        v_asaas_sub,
        v_asaas_link
    )
    RETURNING id INTO v_salon_id;

    INSERT INTO public.admin_users (
        user_id, salon_id, name, email, role, permissions,
        must_change_password, provisioned_at, provisioned_by_request_id
    )
    VALUES (
        p_auth_user_id,
        v_salon_id,
        v_request.owner_name,
        v_request.email,
        'admin',
        '{"owner": true}'::jsonb,
        TRUE,
        NOW(),
        p_request_id
    )
    RETURNING id INTO v_admin_id;

    UPDATE public.access_requests SET
        status                = 'approved',
        onboarding_stage      = 'completed',
        provisioned_salon_id  = v_salon_id,
        provisioned_user_id   = p_auth_user_id,
        provisioning_error    = NULL,
        provisioning_attempts = COALESCE(provisioning_attempts, 0) + 1,
        payment_id            = COALESCE(p_payment->>'id', payment_id),
        payment_reference     = COALESCE(v_asaas_link, payment_reference),
        payment_status        = CASE WHEN p_payment IS NOT NULL THEN 'approved' ELSE payment_status END,
        payment_method        = COALESCE(p_payment->>'billingType', payment_method),
        payment_amount        = COALESCE((p_payment->>'value')::numeric, payment_amount),
        paid_at               = CASE WHEN p_payment IS NOT NULL THEN NOW() ELSE paid_at END,
        payment_raw_data      = COALESCE(p_payment, payment_raw_data),
        updated_at            = NOW()
    WHERE id = p_request_id;

    BEGIN
        INSERT INTO public.audit_logs (operation, user_id, salon_id, target_table, target_id, status, metadata, created_at)
        VALUES (
            'TENANT_PROVISIONED',
            p_actor_id,
            v_salon_id,
            'access_requests',
            p_request_id,
            'SUCCESS',
            jsonb_build_object(
                'auth_user_id', p_auth_user_id,
                'admin_id', v_admin_id,
                'plan', v_plan,
                'plan_type', COALESCE(v_request.plan_type, 'monthly'),
                'plan_expires_at', v_expires_at,
                'payment_id', p_payment->>'id',
                'asaas_subscription_id', v_asaas_sub
            ),
            NOW()
        );
    EXCEPTION WHEN undefined_table THEN NULL;
    END;

    RETURN jsonb_build_object(
        'success', true,
        'salon_id', v_salon_id,
        'admin_user_id', v_admin_id,
        'plan_expires_at', v_expires_at
    );
END;
$$;

REVOKE ALL ON FUNCTION public.provision_tenant(UUID, UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_tenant(UUID, UUID, UUID, JSONB) TO service_role;

-- 4. Vínculo idempotente das assinaturas ativas criadas retroativamente no Asaas
UPDATE public.salons
SET
    asaas_customer_id = COALESCE(asaas_customer_id, 'cus_000209692011'),
    asaas_subscription_id = COALESCE(asaas_subscription_id, 'sub_llml8rrr711xdc1n'),
    subscription_status = COALESCE(subscription_status, 'active'),
    updated_at = NOW()
WHERE id = 'aedb44dd-8071-489f-b685-f4d2844cba9a';

UPDATE public.salons
SET
    asaas_customer_id = COALESCE(asaas_customer_id, 'cus_000205401211'),
    asaas_subscription_id = COALESCE(asaas_subscription_id, 'sub_8mqzfakw98ybbsh9'),
    subscription_status = COALESCE(subscription_status, 'active'),
    updated_at = NOW()
WHERE id = '72c81fea-9f99-44bb-9941-709e7af3bc11';

-- 5. Recarrega o schema cache do PostgREST imediatamente após alterar colunas
NOTIFY pgrst, 'reload schema';

COMMIT;
