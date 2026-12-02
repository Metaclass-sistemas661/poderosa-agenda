-- ==============================================================================
-- MIGRATION: 29-enterprise-security-hardening.sql
-- DESCRIPTION: Consolidated Enterprise Security, Multi-Tenant RLS, and Reliability
--              Hardening Migration (idempotent).
-- EXECUTION:   Run in Supabase SQL Editor (not wrapped in BEGIN/COMMIT because of
--              ALTER TYPE ... ADD VALUE IF NOT EXISTS).
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. EXTENSIONS, ENUM & SCHEMA CONSISTENCY
-- ------------------------------------------------------------------------------

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Ensure email_status enum exists and supports 'processing' for concurrency-safe workers
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname = 'public' AND t.typname = 'email_status'
    ) THEN
        CREATE TYPE public.email_status AS ENUM ('pending', 'processing', 'sent', 'failed');
    END IF;
END $$;

ALTER TYPE public.email_status ADD VALUE IF NOT EXISTS 'processing';

-- Ensure email_outbox table exists even if 09-queue/21-email-outbox.sql has not been run yet
CREATE TABLE IF NOT EXISTS public.email_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    to_email TEXT NOT NULL,
    subject TEXT NOT NULL,
    html_body TEXT NOT NULL,
    status public.email_status NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE OR REPLACE FUNCTION public.handle_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
    NEW.updated_at = timezone('utc'::text, now());
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS handle_email_outbox_updated_at ON public.email_outbox;
CREATE TRIGGER handle_email_outbox_updated_at
    BEFORE UPDATE ON public.email_outbox
    FOR EACH ROW
    EXECUTE FUNCTION public.handle_updated_at();

ALTER TABLE public.email_outbox ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_email_outbox_pending_created_at
    ON public.email_outbox (created_at ASC)
    WHERE status = 'pending';

-- Align admin_users.role CHECK constraint with all SaaS + salon roles
ALTER TABLE public.admin_users DROP CONSTRAINT IF EXISTS admin_users_role_check;
ALTER TABLE public.admin_users
    ADD CONSTRAINT admin_users_role_check
    CHECK (role IN (
        'superadmin',
        'owner',
        'admin',
        'manager',
        'support',
        'viewer',
        'employee',
        'receptionist',
        'professional'
    ));

-- Fast lookup index for hashed ERP API keys in integration_credentials.metadata
DO $$
BEGIN
    IF to_regclass('public.integration_credentials') IS NOT NULL THEN
        EXECUTE $sql$
            CREATE INDEX IF NOT EXISTS idx_integration_credentials_api_token_hash
                ON public.integration_credentials (credential_type, ((metadata->>'token_hash')))
                WHERE credential_type = 'api_key'
        $sql$;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 2. FIX P0 TENANT DATA LEAK: salons_hide_deleted MUST BE RESTRICTIVE
-- ------------------------------------------------------------------------------
-- Previously created as PERMISSIVE USING (deleted_at IS NULL), which PostgreSQL ORed
-- with tenant RLS policies and exposed all salons across tenants.
ALTER TABLE public.salons ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE public.salons ADD COLUMN IF NOT EXISTS deleted_by UUID DEFAULT NULL REFERENCES auth.users(id);
ALTER TABLE public.salons ADD COLUMN IF NOT EXISTS deactivation_reason TEXT DEFAULT NULL;

DROP POLICY IF EXISTS salons_hide_deleted ON public.salons;
CREATE POLICY salons_hide_deleted
    ON public.salons
    AS RESTRICTIVE
    FOR SELECT
    TO authenticated
    USING (deleted_at IS NULL OR public.is_superadmin());

-- ------------------------------------------------------------------------------
-- 3. HARDEN SECURITY HELPER FUNCTIONS (FIXED search_path)
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_superadmin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.admin_users
        WHERE user_id = auth.uid()
          AND role = 'superadmin'
    );
$$;

CREATE OR REPLACE FUNCTION public.get_user_salon_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT salon_id
    FROM public.admin_users
    WHERE user_id = auth.uid()
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.get_user_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT role::text
    FROM public.admin_users
    WHERE user_id = auth.uid()
    LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.user_belongs_to_salon(p_salon_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF public.is_superadmin() THEN
        RETURN TRUE;
    END IF;

    RETURN EXISTS (
        SELECT 1
        FROM public.admin_users
        WHERE user_id = auth.uid()
          AND salon_id = p_salon_id
    );
END;
$$;

-- ------------------------------------------------------------------------------
-- 4. FIX P0 AUTH BYPASS + AUDIT COLUMN MISMATCH IN SALON LIFECYCLE RPCs
-- ------------------------------------------------------------------------------
-- Fixes:
--   a) p_actor_id DEFAULT NULL previously bypassed superadmin validation completely
--   b) Non-service callers cannot spoof p_actor_id; always verified from auth.uid()
--   c) audit_logs column is `metadata`, not nonexistent `context`

CREATE OR REPLACE FUNCTION public.change_salon_status(
    p_salon_id UUID,
    p_new_status TEXT,
    p_reason TEXT DEFAULT NULL,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_effective_actor_id UUID;
    v_current_status TEXT;
    v_actor_role TEXT;
    v_salon_name TEXT;
BEGIN
    v_effective_actor_id := CASE
        WHEN auth.role() = 'service_role' THEN COALESCE(p_actor_id, auth.uid())
        ELSE auth.uid()
    END;

    IF v_effective_actor_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'UNAUTHORIZED: Authentication required');
    END IF;

    SELECT role INTO v_actor_role
    FROM public.admin_users
    WHERE user_id = v_effective_actor_id;

    IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'FORBIDDEN: Only superadmins can change salon status');
    END IF;

    IF p_new_status NOT IN ('active', 'inactive', 'suspended') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid status. Must be: active, inactive, or suspended');
    END IF;

    SELECT status, name INTO v_current_status, v_salon_name
    FROM public.salons
    WHERE id = p_salon_id AND deleted_at IS NULL;

    IF v_current_status IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Salon not found or already deleted');
    END IF;

    IF v_current_status = p_new_status THEN
        RETURN jsonb_build_object(
            'success', true,
            'message', 'Status unchanged (already ' || p_new_status || ')',
            'salon_id', p_salon_id
        );
    END IF;

    UPDATE public.salons
    SET
        status = p_new_status::VARCHAR(20),
        deactivation_reason = CASE
            WHEN p_new_status IN ('inactive', 'suspended') THEN COALESCE(p_reason, 'Status changed by admin')
            ELSE NULL
        END,
        updated_at = NOW()
    WHERE id = p_salon_id;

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
        'SALON_STATUS_CHANGE',
        v_effective_actor_id,
        p_salon_id,
        'salons',
        p_salon_id,
        'SUCCESS',
        jsonb_build_object(
            'old_status', v_current_status,
            'new_status', p_new_status,
            'reason', p_reason,
            'salon_name', v_salon_name
        ),
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Salon status changed from ' || v_current_status || ' to ' || p_new_status,
        'salon_id', p_salon_id,
        'old_status', v_current_status,
        'new_status', p_new_status
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.soft_delete_salon(
    p_salon_id UUID,
    p_reason TEXT DEFAULT 'Deleted by admin',
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_effective_actor_id UUID;
    v_actor_role TEXT;
    v_salon_name TEXT;
    v_salon_status TEXT;
BEGIN
    v_effective_actor_id := CASE
        WHEN auth.role() = 'service_role' THEN COALESCE(p_actor_id, auth.uid())
        ELSE auth.uid()
    END;

    IF v_effective_actor_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'UNAUTHORIZED: Authentication required');
    END IF;

    SELECT role INTO v_actor_role
    FROM public.admin_users
    WHERE user_id = v_effective_actor_id;

    IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'FORBIDDEN: Only superadmins can delete salons');
    END IF;

    SELECT name, status INTO v_salon_name, v_salon_status
    FROM public.salons
    WHERE id = p_salon_id AND deleted_at IS NULL;

    IF v_salon_name IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Salon not found or already deleted');
    END IF;

    UPDATE public.salons
    SET
        deleted_at = NOW(),
        deleted_by = v_effective_actor_id,
        status = 'inactive',
        deactivation_reason = p_reason,
        updated_at = NOW()
    WHERE id = p_salon_id;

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
        'SALON_SOFT_DELETE',
        v_effective_actor_id,
        p_salon_id,
        'salons',
        p_salon_id,
        'SUCCESS',
        jsonb_build_object(
            'salon_name', v_salon_name,
            'previous_status', v_salon_status,
            'reason', p_reason
        ),
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Salon "' || v_salon_name || '" has been soft deleted',
        'salon_id', p_salon_id,
        'deleted_at', NOW()
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.restore_deleted_salon(
    p_salon_id UUID,
    p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_effective_actor_id UUID;
    v_actor_role TEXT;
    v_salon_name TEXT;
    v_deleted_at TIMESTAMPTZ;
BEGIN
    v_effective_actor_id := CASE
        WHEN auth.role() = 'service_role' THEN COALESCE(p_actor_id, auth.uid())
        ELSE auth.uid()
    END;

    IF v_effective_actor_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'UNAUTHORIZED: Authentication required');
    END IF;

    SELECT role INTO v_actor_role
    FROM public.admin_users
    WHERE user_id = v_effective_actor_id;

    IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'FORBIDDEN: Only superadmins can restore salons');
    END IF;

    SELECT name, deleted_at INTO v_salon_name, v_deleted_at
    FROM public.salons
    WHERE id = p_salon_id;

    IF v_salon_name IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Salon not found');
    END IF;

    IF v_deleted_at IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Salon is not deleted');
    END IF;

    UPDATE public.salons
    SET
        deleted_at = NULL,
        deleted_by = NULL,
        status = 'active',
        deactivation_reason = NULL,
        updated_at = NOW()
    WHERE id = p_salon_id;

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
        'SALON_RESTORED',
        v_effective_actor_id,
        p_salon_id,
        'salons',
        p_salon_id,
        'SUCCESS',
        jsonb_build_object(
            'salon_name', v_salon_name,
            'was_deleted_at', v_deleted_at
        ),
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Salon "' || v_salon_name || '" has been restored',
        'salon_id', p_salon_id
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.check_salon_access(
    p_user_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_role TEXT;
    v_salon_id UUID;
    v_salon_status TEXT;
    v_salon_deleted_at TIMESTAMPTZ;
    v_salon_name TEXT;
    v_deactivation_reason TEXT;
BEGIN
    IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR (auth.uid() <> p_user_id AND NOT public.is_superadmin())) THEN
        RETURN jsonb_build_object('allowed', false, 'reason', 'FORBIDDEN', 'message', 'Acesso negado');
    END IF;

    SELECT role, salon_id INTO v_role, v_salon_id
    FROM public.admin_users
    WHERE user_id = p_user_id
    LIMIT 1;

    IF v_role = 'superadmin' AND v_salon_id IS NULL THEN
        RETURN jsonb_build_object('allowed', true, 'role', 'superadmin');
    END IF;

    IF v_salon_id IS NULL THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'reason', 'NO_SALON_FOUND',
            'message', 'User is not associated with any salon'
        );
    END IF;

    SELECT status, deleted_at, name, deactivation_reason
    INTO v_salon_status, v_salon_deleted_at, v_salon_name, v_deactivation_reason
    FROM public.salons
    WHERE id = v_salon_id;

    IF v_salon_deleted_at IS NOT NULL THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'reason', 'SALON_DELETED',
            'message', 'This salon has been removed from the system',
            'salon_name', v_salon_name
        );
    END IF;

    IF v_salon_status IN ('inactive', 'suspended') THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'reason', CASE WHEN v_salon_status = 'suspended' THEN 'SALON_SUSPENDED' ELSE 'SALON_INACTIVE' END,
            'message', 'Salon access blocked',
            'salon_name', v_salon_name,
            'deactivation_reason', v_deactivation_reason
        );
    END IF;

    RETURN jsonb_build_object(
        'allowed', true,
        'salon_id', v_salon_id,
        'salon_name', v_salon_name,
        'status', v_salon_status
    );
END;
$$;

CREATE OR REPLACE FUNCTION public.update_salon_details(
    p_salon_id UUID,
    p_actor_id UUID,
    p_name VARCHAR DEFAULT NULL,
    p_owner_name VARCHAR DEFAULT NULL,
    p_phone VARCHAR DEFAULT NULL,
    p_city VARCHAR DEFAULT NULL,
    p_state VARCHAR DEFAULT NULL,
    p_plan VARCHAR DEFAULT NULL,
    p_status VARCHAR DEFAULT NULL,
    p_cnpj VARCHAR DEFAULT NULL,
    p_owner_cpf VARCHAR DEFAULT NULL,
    p_address TEXT DEFAULT NULL,
    p_professionals_count VARCHAR DEFAULT NULL,
    p_email VARCHAR DEFAULT NULL,
    p_zip_code VARCHAR DEFAULT NULL,
    p_address_number VARCHAR DEFAULT NULL,
    p_neighborhood VARCHAR DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_effective_actor_id UUID;
    v_actor_role TEXT;
    v_old_record JSONB;
    v_new_record JSONB;
    v_changes JSONB := '{}'::JSONB;
    v_salon_name TEXT;
BEGIN
    v_effective_actor_id := CASE
        WHEN auth.role() = 'service_role' THEN COALESCE(p_actor_id, auth.uid())
        ELSE auth.uid()
    END;

    IF v_effective_actor_id IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'UNAUTHORIZED: Authentication required');
    END IF;

    SELECT role INTO v_actor_role
    FROM public.admin_users
    WHERE user_id = v_effective_actor_id;

    IF v_actor_role IS NULL OR v_actor_role <> 'superadmin' THEN
        RETURN jsonb_build_object('success', false, 'error', 'FORBIDDEN: Only superadmins can update salon details');
    END IF;

    SELECT jsonb_build_object(
        'name', name,
        'owner_name', owner_name,
        'email', email,
        'phone', phone,
        'city', city,
        'state', state,
        'plan', plan,
        'status', status,
        'cnpj', cnpj,
        'owner_cpf', owner_cpf,
        'address', address,
        'professionals_count', professionals_count,
        'zip_code', zip_code,
        'address_number', address_number,
        'neighborhood', neighborhood
    ), name INTO v_old_record, v_salon_name
    FROM public.salons
    WHERE id = p_salon_id AND deleted_at IS NULL;

    IF v_old_record IS NULL THEN
        RETURN jsonb_build_object('success', false, 'error', 'Salon not found or has been deleted');
    END IF;

    IF p_plan IS NOT NULL AND p_plan NOT IN ('starter', 'basic', 'pro', 'enterprise') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid plan');
    END IF;

    IF p_status IS NOT NULL AND p_status NOT IN ('active', 'inactive', 'suspended') THEN
        RETURN jsonb_build_object('success', false, 'error', 'Invalid status. Must be: active, inactive, or suspended');
    END IF;

    UPDATE public.salons SET
        name = COALESCE(p_name, name),
        owner_name = COALESCE(p_owner_name, owner_name),
        phone = COALESCE(p_phone, phone),
        city = COALESCE(p_city, city),
        state = COALESCE(p_state, state),
        plan = COALESCE(p_plan, plan),
        status = COALESCE(p_status, status),
        cnpj = COALESCE(p_cnpj, cnpj),
        owner_cpf = COALESCE(p_owner_cpf, owner_cpf),
        address = COALESCE(p_address, address),
        professionals_count = COALESCE(p_professionals_count, professionals_count),
        email = COALESCE(p_email, email),
        zip_code = COALESCE(p_zip_code, zip_code),
        address_number = COALESCE(p_address_number, address_number),
        neighborhood = COALESCE(p_neighborhood, neighborhood),
        updated_at = NOW()
    WHERE id = p_salon_id;

    SELECT jsonb_build_object(
        'name', name,
        'owner_name', owner_name,
        'email', email,
        'phone', phone,
        'city', city,
        'state', state,
        'plan', plan,
        'status', status,
        'cnpj', cnpj,
        'owner_cpf', owner_cpf,
        'address', address,
        'professionals_count', professionals_count,
        'zip_code', zip_code,
        'address_number', address_number,
        'neighborhood', neighborhood
    ) INTO v_new_record
    FROM public.salons
    WHERE id = p_salon_id;

    IF v_old_record->>'name' IS DISTINCT FROM v_new_record->>'name' THEN v_changes := v_changes || jsonb_build_object('name', jsonb_build_object('old', v_old_record->>'name', 'new', v_new_record->>'name')); END IF;
    IF v_old_record->>'plan' IS DISTINCT FROM v_new_record->>'plan' THEN v_changes := v_changes || jsonb_build_object('plan', jsonb_build_object('old', v_old_record->>'plan', 'new', v_new_record->>'plan')); END IF;
    IF v_old_record->>'status' IS DISTINCT FROM v_new_record->>'status' THEN v_changes := v_changes || jsonb_build_object('status', jsonb_build_object('old', v_old_record->>'status', 'new', v_new_record->>'status')); END IF;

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
        'SALON_DETAILS_UPDATED',
        v_effective_actor_id,
        p_salon_id,
        'salons',
        p_salon_id,
        'SUCCESS',
        jsonb_build_object('salon_name', v_salon_name, 'changes', v_changes),
        NOW()
    );

    RETURN jsonb_build_object(
        'success', true,
        'message', 'Salon "' || COALESCE(p_name, v_salon_name) || '" updated successfully',
        'salon_id', p_salon_id,
        'changes_count', (SELECT count(*) FROM jsonb_object_keys(v_changes))
    );
END;
$$;

REVOKE ALL ON FUNCTION public.change_salon_status(UUID, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.change_salon_status(UUID, TEXT, TEXT, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.soft_delete_salon(UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.soft_delete_salon(UUID, TEXT, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.restore_deleted_salon(UUID, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.restore_deleted_salon(UUID, UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.check_salon_access(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.check_salon_access(UUID) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.update_salon_details(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, TEXT, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.update_salon_details(UUID, UUID, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, TEXT, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. HARDEN mark_password_changed & provision_tenant
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.mark_password_changed(p_user_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() <> 'service_role' AND (auth.uid() IS NULL OR (auth.uid() <> p_user_id AND NOT public.is_superadmin())) THEN
        RAISE EXCEPTION 'FORBIDDEN: Não é possível alterar outro usuário';
    END IF;

    UPDATE public.admin_users
    SET
        must_change_password = FALSE,
        password_changed_at = NOW(),
        updated_at = NOW()
    WHERE user_id = p_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_password_changed(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_password_changed(UUID) TO authenticated, service_role;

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
    v_request  RECORD;
    v_salon_id UUID;
    v_admin_id UUID;
    v_plan     TEXT;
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

    INSERT INTO public.salons (name, owner_name, email, phone, city, state, professionals_count, plan, status)
    VALUES (
        v_request.salon_name,
        v_request.owner_name,
        v_request.email,
        v_request.phone,
        v_request.city,
        v_request.state,
        v_request.professionals,
        v_plan,
        'active'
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
        provisioned_salon_id  = v_salon_id,
        provisioned_user_id   = p_auth_user_id,
        provisioning_error    = NULL,
        provisioning_attempts = COALESCE(provisioning_attempts, 0) + 1,
        payment_id            = COALESCE(p_payment->>'id', payment_id),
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
                'payment_id', p_payment->>'id'
            ),
            NOW()
        );
    EXCEPTION WHEN undefined_table THEN NULL;
    END;

    RETURN jsonb_build_object('success', true, 'salon_id', v_salon_id, 'admin_user_id', v_admin_id);
END;
$$;

REVOKE ALL ON FUNCTION public.provision_tenant(UUID, UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.provision_tenant(UUID, UUID, UUID, JSONB) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. HARDEN ENCRYPTION, INTEGRATIONS, AND OUTBOX WORKER RPCs
-- ------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.encrypt_secret(p_secret TEXT, p_key TEXT)
RETURNS TEXT
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
    SELECT pgp_sym_encrypt(p_secret, p_key)::TEXT;
$$;

CREATE OR REPLACE FUNCTION public.decrypt_secret(p_encrypted TEXT, p_key TEXT)
RETURNS TEXT
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
    SELECT pgp_sym_decrypt(p_encrypted::bytea, p_key);
$$;

REVOKE ALL ON FUNCTION public.encrypt_secret(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.encrypt_secret(TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.decrypt_secret(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decrypt_secret(TEXT, TEXT) TO service_role;

CREATE OR REPLACE FUNCTION public.upsert_integration_credential(
    p_salon_id UUID,
    p_provider VARCHAR,
    p_credential_type VARCHAR,
    p_token TEXT,
    p_key TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_encrypted_token TEXT;
BEGIN
    IF auth.role() <> 'service_role' AND NOT EXISTS (
        SELECT 1 FROM public.admin_users
        WHERE user_id = auth.uid()
          AND (
              role = 'superadmin'
              OR (salon_id = p_salon_id AND role IN ('owner', 'admin'))
          )
    ) THEN
        RAISE EXCEPTION 'Não autorizado. Apenas administradores podem gerenciar integrações.';
    END IF;

    v_encrypted_token := public.encrypt_secret(p_token, p_key);

    INSERT INTO public.integration_credentials (
        salon_id, provider, credential_type, encrypted_token, metadata, updated_at
    ) VALUES (
        p_salon_id, p_provider, p_credential_type, v_encrypted_token, p_metadata, NOW()
    )
    ON CONFLICT (salon_id, provider, credential_type)
    DO UPDATE SET
        encrypted_token = EXCLUDED.encrypted_token,
        metadata = EXCLUDED.metadata,
        updated_at = NOW();

    RETURN jsonb_build_object('success', true, 'message', 'Credencial salva com segurança.');
END;
$$;

CREATE OR REPLACE FUNCTION public.upsert_webhook_outbound(
    p_salon_id UUID,
    p_url TEXT,
    p_events TEXT[],
    p_secret TEXT,
    p_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
    v_encrypted_secret TEXT;
BEGIN
    IF auth.role() <> 'service_role' AND NOT EXISTS (
        SELECT 1 FROM public.admin_users
        WHERE user_id = auth.uid()
          AND (
              role = 'superadmin'
              OR (salon_id = p_salon_id AND role IN ('owner', 'admin'))
          )
    ) THEN
        RAISE EXCEPTION 'Não autorizado. Apenas administradores podem gerenciar webhooks.';
    END IF;

    IF p_url IS NULL OR p_url !~* '^https?://' THEN
        RAISE EXCEPTION 'URL de webhook inválida.';
    END IF;

    v_encrypted_secret := public.encrypt_secret(p_secret, p_key);

    INSERT INTO public.webhooks_outbound (
        salon_id, url, events, encrypted_secret, updated_at
    ) VALUES (
        p_salon_id, p_url, p_events, v_encrypted_secret, NOW()
    );

    RETURN jsonb_build_object('success', true, 'message', 'Webhook criado com sucesso.');
END;
$$;

REVOKE ALL ON FUNCTION public.upsert_integration_credential(UUID, VARCHAR, VARCHAR, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_integration_credential(UUID, VARCHAR, VARCHAR, TEXT, TEXT, JSONB) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.upsert_webhook_outbound(UUID, TEXT, TEXT[], TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.upsert_webhook_outbound(UUID, TEXT, TEXT[], TEXT, TEXT) TO authenticated, service_role;

DO $$
BEGIN
    IF to_regprocedure('public.mark_contact_email_sent(uuid, text, text)') IS NOT NULL THEN
        EXECUTE 'REVOKE ALL ON FUNCTION public.mark_contact_email_sent(UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated';
        EXECUTE 'GRANT EXECUTE ON FUNCTION public.mark_contact_email_sent(UUID, TEXT, TEXT) TO service_role';
    END IF;
END $$;

-- Atomic concurrency-safe email outbox claiming RPC
CREATE OR REPLACE FUNCTION public.claim_pending_emails(p_limit INTEGER DEFAULT 20)
RETURNS SETOF public.email_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    RETURN QUERY
    WITH next_batch AS (
        SELECT id
        FROM public.email_outbox
        WHERE status = 'pending'
        ORDER BY created_at ASC
        LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 100))
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.email_outbox e
    SET
        status = 'processing',
        updated_at = NOW()
    FROM next_batch
    WHERE e.id = next_batch.id
    RETURNING e.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_pending_emails(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_pending_emails(INTEGER) TO service_role;

-- ------------------------------------------------------------------------------
-- 7. HARDEN AUDIT LOGS & SYSTEM SETTINGS RLS
-- ------------------------------------------------------------------------------

DO $$
BEGIN
    IF to_regclass('public.audit_logs') IS NOT NULL THEN
        EXECUTE $sql$DROP POLICY IF EXISTS audit_logs_insert ON public.audit_logs$sql$;
        EXECUTE $sql$
            CREATE POLICY audit_logs_insert
                ON public.audit_logs
                FOR INSERT
                TO authenticated
                WITH CHECK (
                    user_id = auth.uid()
                    AND (salon_id IS NULL OR public.user_belongs_to_salon(salon_id))
                )
        $sql$;
    END IF;
END $$;

DO $$
BEGIN
    IF to_regclass('public.audit_log') IS NOT NULL THEN
        EXECUTE 'DROP POLICY IF EXISTS "System can insert audit logs" ON public.audit_log';
        EXECUTE 'DROP POLICY IF EXISTS audit_log_insert ON public.audit_log';
        EXECUTE '
            CREATE POLICY audit_log_insert ON public.audit_log
            FOR INSERT TO authenticated
            WITH CHECK (
                (salon_id IS NULL AND public.is_superadmin())
                OR public.user_belongs_to_salon(salon_id)
            )
        ';
    END IF;
END $$;

-- Restrict full system_settings row selection away from anon callers
DO $$
BEGIN
    IF to_regclass('public.system_settings') IS NOT NULL THEN
        EXECUTE $sql$DROP POLICY IF EXISTS "Permitir leitura pública das configurações de sistema" ON public.system_settings$sql$;
        EXECUTE $sql$DROP POLICY IF EXISTS "Authenticated users can read system settings" ON public.system_settings$sql$;
        EXECUTE $sql$
            CREATE POLICY "Authenticated users can read system settings"
                ON public.system_settings
                FOR SELECT
                TO authenticated
                USING (true)
        $sql$;
        EXECUTE $sql$REVOKE ALL ON public.system_settings FROM anon$sql$;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 8. STORAGE HARDENING (REMOVE SVG XSS VECTOR & RESTRICT MIME/SIZE)
-- ------------------------------------------------------------------------------

DO $$
BEGIN
    IF to_regclass('storage.buckets') IS NOT NULL THEN
        UPDATE storage.buckets
        SET
            file_size_limit = 2097152,
            allowed_mime_types = ARRAY['image/jpeg', 'image/jpg', 'image/png', 'image/webp']
        WHERE id IN ('salon-logos', 'salon_assets');
    END IF;

    IF to_regclass('storage.objects') IS NOT NULL THEN
        EXECUTE $sql$DROP POLICY IF EXISTS "Admins do salão podem fazer upload de assets" ON storage.objects$sql$;
        EXECUTE $sql$
            CREATE POLICY "Admins do salão podem fazer upload de assets"
            ON storage.objects FOR INSERT
            TO authenticated
            WITH CHECK (
                bucket_id = 'salon_assets'
                AND split_part(name, '/', 1) ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
                AND (
                    public.is_superadmin()
                    OR auth.uid() IN (
                        SELECT user_id
                        FROM public.admin_users
                        WHERE salon_id::text = split_part(name, '/', 1)
                          AND role IN ('superadmin', 'owner', 'admin', 'manager')
                    )
                )
            )
        $sql$;
    END IF;
END $$;

NOTIFY pgrst, 'reload schema';
