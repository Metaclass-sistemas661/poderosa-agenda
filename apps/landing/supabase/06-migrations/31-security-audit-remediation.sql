-- ==============================================================================
-- MIGRATION 31: ENTERPRISE SECURITY AUDIT REMEDIATION (P0 + P1 + P2)
-- ==============================================================================
-- Corrige de forma idempotente todas as vulnerabilidades de banco identificadas
-- na auditoria de segurança:
--   - SEC-01: Habilita security_invoker = true em todas as views públicas e
--             revoga acesso anônimo/indevido (elimina bypass de RLS em views).
--   - SEC-02: Bloqueia auto-reativação e upgrade gratuito de plano em public.salons
--             via policy restrita a owner/admin ativo + trigger BEFORE UPDATE.
--   - SEC-05: Aplica policies AS RESTRICTIVE exigindo salão ativo (não excluído,
--             não suspenso e fora de inadimplência expirada) e RBAC por papel em
--             todas as tabelas operacionais do tenant.
--   - SEC-06: Remove escrita direta (FOR ALL) de authenticated em webhooks_outbound
--             e revoga leitura da coluna encrypted_secret via PostgREST.
--   - SEC-08: Bloqueia auto-edição de permissions, must_change_password, user_id,
--             email, role e salon_id em public.admin_users.
--   - SEC-09: Revoga execução direta de upsert_integration_credential e
--             upsert_webhook_outbound do papel authenticated (restrito a service_role)
--             e remove policies de escrita direta em integration_credentials.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. SEC-01: BLINDAGEM DE TODAS AS VIEWS DO SCHEMA PUBLIC (security_invoker)
-- ------------------------------------------------------------------------------

DO $$
DECLARE
    v_view RECORD;
BEGIN
    FOR v_view IN
        SELECT c.relname AS view_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relkind = 'v'
    LOOP
        EXECUTE format('ALTER VIEW public.%I SET (security_invoker = true)', v_view.view_name);
        EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon', v_view.view_name);
    END LOOP;

    -- safe_integration_credentials expunha metadados/hashes de credenciais;
    -- o frontend utiliza salon_integrations, portanto restringimos a service_role.
    IF to_regclass('public.safe_integration_credentials') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON TABLE public.safe_integration_credentials FROM authenticated';
        EXECUTE 'GRANT SELECT ON TABLE public.safe_integration_credentials TO service_role';
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. SEC-05: FUNÇÃO CENTRAL DE ACESSO ATIVO E RBAC MULTI-TENANT
-- ------------------------------------------------------------------------------
-- Níveis suportados em p_access_level:
--   'read_allow_pending_pw' -> membro de salão ativo (mesmo antes da troca de senha inicial)
--   'read'                  -> membro de salão ativo com must_change_password = false
--   'operate'               -> operação diária (agenda/clientes): owner, admin, manager,
--                              receptionist, professional, employee, viewer
--   'manage'                -> gestão financeira/catálogo/exclusão/configurações:
--                              owner, admin, manager
--   'admin'                 -> administração crítica do tenant (salons/integrações):
--                              owner, admin

-- Garante existência idempotente das colunas de controle de senha temporária
ALTER TABLE public.admin_users
    ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.user_has_active_salon_access(
    p_salon_id UUID,
    p_access_level TEXT DEFAULT 'read'
)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT;
    v_user_salon_id UUID;
    v_must_change_pw BOOLEAN;
    v_salon_active BOOLEAN;
BEGIN
    IF auth.uid() IS NULL OR p_salon_id IS NULL THEN
        RETURN FALSE;
    END IF;

    SELECT
        au.role,
        au.salon_id,
        COALESCE(au.must_change_password, FALSE)
    INTO
        v_role,
        v_user_salon_id,
        v_must_change_pw
    FROM public.admin_users au
    WHERE au.user_id = auth.uid()
    LIMIT 1;

    IF v_role IS NULL THEN
        RETURN FALSE;
    END IF;

    IF v_role = 'superadmin' THEN
        RETURN TRUE;
    END IF;

    IF v_user_salon_id IS DISTINCT FROM p_salon_id THEN
        RETURN FALSE;
    END IF;

    IF p_access_level <> 'read_allow_pending_pw' AND v_must_change_pw THEN
        RETURN FALSE;
    END IF;

    SELECT EXISTS (
        SELECT 1
        FROM public.salons s
        WHERE s.id = p_salon_id
          AND s.deleted_at IS NULL
          AND s.status = 'active'
          AND NOT (
              COALESCE(s.subscription_status, '') = 'overdue'
              AND s.subscription_grace_until IS NOT NULL
              AND s.subscription_grace_until < NOW()
          )
    ) INTO v_salon_active;

    IF NOT COALESCE(v_salon_active, FALSE) THEN
        RETURN FALSE;
    END IF;

    CASE p_access_level
        WHEN 'read_allow_pending_pw' THEN
            RETURN TRUE;
        WHEN 'read' THEN
            RETURN TRUE;
        WHEN 'operate' THEN
            RETURN v_role IN (
                'owner',
                'admin',
                'manager',
                'receptionist',
                'professional',
                'employee',
                'viewer'
            );
        WHEN 'manage' THEN
            RETURN v_role IN ('owner', 'admin', 'manager');
        WHEN 'admin' THEN
            RETURN v_role IN ('owner', 'admin');
        ELSE
            RETURN FALSE;
    END CASE;
END;
$$;

REVOKE ALL ON FUNCTION public.user_has_active_salon_access(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_has_active_salon_access(UUID, TEXT) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 3. SEC-02: BLINDAGEM DE COLUNAS DE PLANO, ASSINATURA E STATUS EM public.salons
-- ------------------------------------------------------------------------------

DROP POLICY IF EXISTS "salons_update_own" ON public.salons;
CREATE POLICY "salons_update_own"
    ON public.salons
    FOR UPDATE
    TO authenticated
    USING (
        public.is_superadmin()
        OR public.user_has_active_salon_access(id, 'admin')
    )
    WITH CHECK (
        public.is_superadmin()
        OR public.user_has_active_salon_access(id, 'admin')
    );

-- Nota: Função NÃO é SECURITY DEFINER para preservar current_user real do invocador.
-- Usa to_jsonb(OLD)/to_jsonb(NEW) para blindar todas as colunas críticas sem risco
-- de erro 42703 caso alguma coluna opcional não exista em ambientes antigos.
CREATE OR REPLACE FUNCTION public.prevent_salon_billing_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_old JSONB;
    v_new JSONB;
    v_col TEXT;
    v_protected_cols TEXT[] := ARRAY[
        'status',
        'plan',
        'plan_expires_at',
        'subscription_status',
        'subscription_grace_until',
        'asaas_customer_id',
        'asaas_subscription_id',
        'asaas_payment_link_id',
        'deleted_at',
        'deleted_by',
        'deactivation_reason',
        'owner_id',
        'slug'
    ];
BEGIN
    IF auth.role() = 'service_role'
       OR public.is_superadmin()
       OR (current_user NOT IN ('anon', 'authenticated') AND auth.uid() IS NULL)
    THEN
        RETURN NEW;
    END IF;

    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);

    FOREACH v_col IN ARRAY v_protected_cols
    LOOP
        IF (v_old -> v_col) IS DISTINCT FROM (v_new -> v_col) THEN
            RAISE EXCEPTION 'FORBIDDEN: Colunas de plano, assinatura e ciclo de vida do salão são gerenciadas exclusivamente pelo sistema.';
        END IF;
    END LOOP;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_salon_billing_tampering_trigger ON public.salons;
CREATE TRIGGER prevent_salon_billing_tampering_trigger
    BEFORE UPDATE ON public.salons
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_salon_billing_tampering();

-- ------------------------------------------------------------------------------
-- 4. SEC-08: BLINDAGEM DE PRIVILÉGIOS E SENHA TEMPORÁRIA EM public.admin_users
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mark_password_changed(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() <> 'service_role' AND (
        auth.uid() IS NULL
        OR (auth.uid() <> p_user_id AND NOT public.is_superadmin())
    ) THEN
        RAISE EXCEPTION 'FORBIDDEN: Não é possível alterar outro usuário';
    END IF;

    PERFORM set_config('app.allow_mark_password_changed', 'on', true);

    UPDATE public.admin_users
    SET
        must_change_password = FALSE,
        password_changed_at = NOW(),
        updated_at = NOW()
    WHERE user_id = p_user_id;

    PERFORM set_config('app.allow_mark_password_changed', 'off', true);
END;
$$;

REVOKE ALL ON FUNCTION public.mark_password_changed(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_password_changed(UUID) TO authenticated, service_role;

-- Permite que owner/admin de salão ativo visualize a equipe do próprio salão,
-- mantendo os demais papéis restritos à própria linha.
DROP POLICY IF EXISTS "admin_users_select_own" ON public.admin_users;
CREATE POLICY "admin_users_select_own"
    ON public.admin_users
    FOR SELECT
    TO authenticated
    USING (
        public.is_superadmin()
        OR user_id = auth.uid()
        OR (
            salon_id IS NOT NULL
            AND public.user_has_active_salon_access(salon_id, 'admin')
        )
    );

-- Nota: Função NÃO é SECURITY DEFINER para que current_user reflita 'authenticated'
-- em chamadas REST diretas e 'postgres' apenas dentro de RPCs SECURITY DEFINER.
CREATE OR REPLACE FUNCTION public.prevent_admin_user_privilege_tampering()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
DECLARE
    v_old JSONB;
    v_new JSONB;
    v_col TEXT;
    v_identity_cols TEXT[] := ARRAY[
        'user_id',
        'salon_id',
        'role',
        'permissions',
        'email',
        'provisioned_at',
        'provisioned_by_request_id'
    ];
BEGIN
    IF auth.role() = 'service_role'
       OR public.is_superadmin()
       OR (current_user NOT IN ('anon', 'authenticated') AND auth.uid() IS NULL)
    THEN
        RETURN NEW;
    END IF;

    v_old := to_jsonb(OLD);
    v_new := to_jsonb(NEW);

    FOREACH v_col IN ARRAY v_identity_cols
    LOOP
        IF (v_old -> v_col) IS DISTINCT FROM (v_new -> v_col) THEN
            RAISE EXCEPTION 'FORBIDDEN: Você não tem permissão para alterar atributos de segurança, papel ou vínculo de tenant.';
        END IF;
    END LOOP;

    -- Fluxo controlado exclusivamente pela RPC mark_password_changed
    IF current_user NOT IN ('anon', 'authenticated')
       AND current_setting('app.allow_mark_password_changed', true) = 'on'
    THEN
        RETURN NEW;
    END IF;

    IF (v_old -> 'must_change_password') IS DISTINCT FROM (v_new -> 'must_change_password')
       OR (v_old -> 'password_changed_at') IS DISTINCT FROM (v_new -> 'password_changed_at')
    THEN
        RAISE EXCEPTION 'FORBIDDEN: O status de troca obrigatória de senha só pode ser atualizado pelo fluxo oficial.';
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_admin_user_privilege_tampering_trigger ON public.admin_users;
CREATE TRIGGER prevent_admin_user_privilege_tampering_trigger
    BEFORE UPDATE ON public.admin_users
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_admin_user_privilege_tampering();

-- Alinha os triggers legados (Migration 05 / 14 / 17) para reconhecer service_role e SQL Editor,
-- evitando falso bloqueio P0001 quando auth.uid() é NULL em chamadas internas do servidor.
CREATE OR REPLACE FUNCTION public.prevent_role_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() = 'service_role'
       OR public.is_superadmin()
       OR (current_user NOT IN ('anon', 'authenticated') AND auth.uid() IS NULL)
    THEN
        RETURN NEW;
    END IF;

    IF OLD.role IS DISTINCT FROM NEW.role THEN
        RAISE EXCEPTION 'Permission denied: cannot change role';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.prevent_admin_user_salon_id_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() = 'service_role'
       OR public.is_superadmin()
       OR (current_user NOT IN ('anon', 'authenticated') AND auth.uid() IS NULL)
    THEN
        RETURN NEW;
    END IF;

    IF OLD.salon_id IS DISTINCT FROM NEW.salon_id THEN
        RAISE EXCEPTION 'Permission denied: cannot change salon assignment';
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.audit_salon_reassignment_attempts()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    -- Só registra como tentativa FORBIDDEN se o autor NÃO for superadmin nem service_role
    IF TG_OP = 'UPDATE'
       AND OLD.salon_id IS DISTINCT FROM NEW.salon_id
       AND auth.role() <> 'service_role'
       AND NOT public.is_superadmin()
       AND NOT (current_user NOT IN ('anon', 'authenticated') AND auth.uid() IS NULL)
    THEN
        INSERT INTO public.audit_logs (
            operation,
            user_id,
            salon_id,
            target_table,
            target_id,
            status,
            metadata,
            created_at
        ) VALUES (
            'SALON_REASSIGNMENT_ATTEMPT',
            auth.uid(),
            OLD.salon_id,
            'admin_users',
            NEW.id,
            'FORBIDDEN',
            jsonb_build_object(
                'old_salon_id', OLD.salon_id,
                'new_salon_id', NEW.salon_id,
                'user_email', NEW.email,
                'attempted_by', auth.uid()
            ),
            NOW()
        );
    END IF;

    RETURN NEW;
END;
$$;

-- ------------------------------------------------------------------------------
-- 5. SEC-05: POLICIES AS RESTRICTIVE NAS TABELAS OPERACIONAIS DO SALÃO
-- ------------------------------------------------------------------------------

-- 5a. Tabelas financeiras e de catálogo (SELECT: 'read' | INSERT/UPDATE/DELETE: 'manage')
DO $$
DECLARE
    v_table TEXT;
    v_managed_tables TEXT[] := ARRAY['transactions', 'products', 'services', 'professionals'];
BEGIN
    FOREACH v_table IN ARRAY v_managed_tables
    LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_select', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_insert', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_update', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_delete', v_table);

            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''read''))',
                v_table || '_restrictive_select', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''manage''))',
                v_table || '_restrictive_insert', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''manage'')) WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''manage''))',
                v_table || '_restrictive_update', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''manage''))',
                v_table || '_restrictive_delete', v_table
            );
        END IF;
    END LOOP;
END $$;

-- 5b. Configurações visuais/operacionais do salão (SELECT liberado para tema antes da troca de senha)
DO $$
BEGIN
    IF to_regclass('public.salon_settings') IS NOT NULL THEN
        DROP POLICY IF EXISTS salon_settings_restrictive_select ON public.salon_settings;
        DROP POLICY IF EXISTS salon_settings_restrictive_insert ON public.salon_settings;
        DROP POLICY IF EXISTS salon_settings_restrictive_update ON public.salon_settings;
        DROP POLICY IF EXISTS salon_settings_restrictive_delete ON public.salon_settings;

        CREATE POLICY salon_settings_restrictive_select
            ON public.salon_settings
            AS RESTRICTIVE
            FOR SELECT
            TO authenticated
            USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'read_allow_pending_pw'));

        CREATE POLICY salon_settings_restrictive_insert
            ON public.salon_settings
            AS RESTRICTIVE
            FOR INSERT
            TO authenticated
            WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'manage'));

        CREATE POLICY salon_settings_restrictive_update
            ON public.salon_settings
            AS RESTRICTIVE
            FOR UPDATE
            TO authenticated
            USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'manage'))
            WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'manage'));

        CREATE POLICY salon_settings_restrictive_delete
            ON public.salon_settings
            AS RESTRICTIVE
            FOR DELETE
            TO authenticated
            USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'manage'));
    END IF;
END $$;

-- 5c. Agenda e clientes (SELECT: 'read' | INSERT/UPDATE: 'operate' | DELETE: 'manage')
DO $$
DECLARE
    v_table TEXT;
    v_operational_tables TEXT[] := ARRAY['appointments', 'clients'];
BEGIN
    FOREACH v_table IN ARRAY v_operational_tables
    LOOP
        IF to_regclass('public.' || v_table) IS NOT NULL THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_select', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_insert', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_update', v_table);
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', v_table || '_restrictive_delete', v_table);

            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR SELECT TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''read''))',
                v_table || '_restrictive_select', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''operate''))',
                v_table || '_restrictive_insert', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''operate'')) WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''operate''))',
                v_table || '_restrictive_update', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, ''manage''))',
                v_table || '_restrictive_delete', v_table
            );
        END IF;
    END LOOP;
END $$;

-- 5d. appointment_products (vinculada via appointment_id -> appointments.salon_id)
DO $$
BEGIN
    IF to_regclass('public.appointment_products') IS NOT NULL THEN
        DROP POLICY IF EXISTS appointment_products_restrictive_select ON public.appointment_products;
        DROP POLICY IF EXISTS appointment_products_restrictive_insert ON public.appointment_products;
        DROP POLICY IF EXISTS appointment_products_restrictive_update ON public.appointment_products;
        DROP POLICY IF EXISTS appointment_products_restrictive_delete ON public.appointment_products;

        CREATE POLICY appointment_products_restrictive_select
            ON public.appointment_products
            AS RESTRICTIVE
            FOR SELECT
            TO authenticated
            USING (
                public.is_superadmin()
                OR EXISTS (
                    SELECT 1 FROM public.appointments a
                    WHERE a.id = appointment_products.appointment_id
                      AND public.user_has_active_salon_access(a.salon_id, 'read')
                )
            );

        CREATE POLICY appointment_products_restrictive_insert
            ON public.appointment_products
            AS RESTRICTIVE
            FOR INSERT
            TO authenticated
            WITH CHECK (
                public.is_superadmin()
                OR EXISTS (
                    SELECT 1 FROM public.appointments a
                    WHERE a.id = appointment_id
                      AND public.user_has_active_salon_access(a.salon_id, 'operate')
                )
            );

        CREATE POLICY appointment_products_restrictive_update
            ON public.appointment_products
            AS RESTRICTIVE
            FOR UPDATE
            TO authenticated
            USING (
                public.is_superadmin()
                OR EXISTS (
                    SELECT 1 FROM public.appointments a
                    WHERE a.id = appointment_products.appointment_id
                      AND public.user_has_active_salon_access(a.salon_id, 'operate')
                )
            )
            WITH CHECK (
                public.is_superadmin()
                OR EXISTS (
                    SELECT 1 FROM public.appointments a
                    WHERE a.id = appointment_id
                      AND public.user_has_active_salon_access(a.salon_id, 'operate')
                )
            );

        CREATE POLICY appointment_products_restrictive_delete
            ON public.appointment_products
            AS RESTRICTIVE
            FOR DELETE
            TO authenticated
            USING (
                public.is_superadmin()
                OR EXISTS (
                    SELECT 1 FROM public.appointments a
                    WHERE a.id = appointment_products.appointment_id
                      AND public.user_has_active_salon_access(a.salon_id, 'manage')
                )
            );
    END IF;
END $$;

-- 5e. salon_integrations e webhook_delivery_logs (restritas a owner/admin de salão ativo)
DO $$
BEGIN
    IF to_regclass('public.salon_integrations') IS NOT NULL THEN
        DROP POLICY IF EXISTS salon_integrations_restrictive_all ON public.salon_integrations;
        CREATE POLICY salon_integrations_restrictive_all
            ON public.salon_integrations
            AS RESTRICTIVE
            FOR ALL
            TO authenticated
            USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'admin'))
            WITH CHECK (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'admin'));
    END IF;

    IF to_regclass('public.webhook_delivery_logs') IS NOT NULL THEN
        DROP POLICY IF EXISTS webhook_delivery_logs_restrictive_select ON public.webhook_delivery_logs;
        CREATE POLICY webhook_delivery_logs_restrictive_select
            ON public.webhook_delivery_logs
            AS RESTRICTIVE
            FOR SELECT
            TO authenticated
            USING (public.is_superadmin() OR public.user_has_active_salon_access(salon_id, 'admin'));
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 6. SEC-06 & SEC-09: BLINDAGEM DE CREDENCIAIS, WEBHOOKS OUTBOUND E RPCs PGP
-- ------------------------------------------------------------------------------

DO $$
BEGIN
    -- integration_credentials nunca deve ser lida ou escrita diretamente via JWT de cliente
    IF to_regclass('public.integration_credentials') IS NOT NULL THEN
        DROP POLICY IF EXISTS "Admins can insert credentials" ON public.integration_credentials;
        DROP POLICY IF EXISTS "Admins can update credentials" ON public.integration_credentials;
        DROP POLICY IF EXISTS "Admins can view credentials" ON public.integration_credentials;
        REVOKE ALL ON TABLE public.integration_credentials FROM PUBLIC, anon, authenticated;
        GRANT ALL ON TABLE public.integration_credentials TO service_role;
    END IF;

    -- webhooks_outbound: escrita somente via Server Action (service_role após validação anti-SSRF);
    -- leitura permitida apenas a owner/admin ativo SEM a coluna encrypted_secret.
    IF to_regclass('public.webhooks_outbound') IS NOT NULL THEN
        DROP POLICY IF EXISTS "Admins can view their webhooks" ON public.webhooks_outbound;
        DROP POLICY IF EXISTS webhooks_outbound_select_admin ON public.webhooks_outbound;

        REVOKE INSERT, UPDATE, DELETE ON TABLE public.webhooks_outbound FROM PUBLIC, anon, authenticated;
        REVOKE SELECT (encrypted_secret) ON TABLE public.webhooks_outbound FROM PUBLIC, anon, authenticated;
        GRANT SELECT (id, salon_id, url, events, is_active, created_at, updated_at)
            ON TABLE public.webhooks_outbound TO authenticated;
        GRANT ALL ON TABLE public.webhooks_outbound TO service_role;

        CREATE POLICY webhooks_outbound_select_admin
            ON public.webhooks_outbound
            FOR SELECT
            TO authenticated
            USING (
                public.is_superadmin()
                OR public.user_has_active_salon_access(salon_id, 'admin')
            );
    END IF;
END $$;

DO $$
BEGIN
    IF to_regprocedure('public.upsert_integration_credential(uuid, character varying, character varying, text, text, jsonb)') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.upsert_integration_credential(UUID, VARCHAR, VARCHAR, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.upsert_integration_credential(UUID, VARCHAR, VARCHAR, TEXT, TEXT, JSONB) TO service_role';
    END IF;

    IF to_regprocedure('public.upsert_webhook_outbound(uuid, text, text[], text, text)') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.upsert_webhook_outbound(UUID, TEXT, TEXT[], TEXT, TEXT) FROM PUBLIC, anon, authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.upsert_webhook_outbound(UUID, TEXT, TEXT[], TEXT, TEXT) TO service_role';
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
