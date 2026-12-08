'use server'

import { z } from 'zod'
import { revalidatePath } from 'next/cache'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSalonOwnerOrAdmin } from '@/lib/auth/tenant'
import { AuthorizationError } from '@/lib/auth/authorization'
import { generateSecureToken, getCredentialsEncryptionKey, sha256Hex } from '@/lib/security/crypto'
import { validateWebhookDestinationWithDns } from '@/lib/security/url'
import { mapSupabaseError } from '@/lib/errors/mapper'
import type { Json } from '@/lib/database.types'

const credentialInputSchema = z.object({
  salonId: z.string().uuid('ID do salão inválido'),
  provider: z.string().trim().min(2).max(50).regex(/^[a-z0-9_]+$/i),
  credentialType: z.string().trim().min(2).max(50).regex(/^[a-z0-9_]+$/i),
  token: z.string().trim().min(1, 'Token é obrigatório').max(4096),
})

const webhookInputSchema = z.object({
  salonId: z.string().uuid('ID do salão inválido'),
  url: z.string().trim().min(8).max(1024),
  events: z
    .array(z.string().trim().min(2).max(100))
    .min(1, 'Selecione ao menos um evento')
    .max(25),
})

export async function saveIntegrationCredential(
  salonId: string,
  provider: string,
  credentialType: string,
  token: string,
  metadata: Record<string, Json> = {}
) {
  try {
    const parsed = credentialInputSchema.safeParse({ salonId, provider, credentialType, token })
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
    }

    const tenant = await requireSalonOwnerOrAdmin(parsed.data.salonId)
    const targetSalonId = tenant.salonId || parsed.data.salonId
    const encryptionKey = getCredentialsEncryptionKey()

    const enrichedMetadata: Record<string, Json> = {
      ...metadata,
      ...(parsed.data.credentialType === 'api_key' ? { token_hash: sha256Hex(parsed.data.token) } : {}),
    }

    const admin = createAdminClient()
    const { data, error } = await admin.rpc('upsert_integration_credential', {
      p_salon_id: targetSalonId,
      p_provider: parsed.data.provider,
      p_credential_type: parsed.data.credentialType,
      p_token: parsed.data.token,
      p_key: encryptionKey,
      p_metadata: enrichedMetadata as Json,
    })

    if (error) {
      const mappedError = mapSupabaseError(error, 'saveIntegrationCredential')
      return { success: false, error: mappedError.message }
    }

    revalidatePath('/salon/configuracoes')
    return { success: true, data }
  } catch (err: unknown) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    const mappedError = mapSupabaseError(err, 'saveIntegrationCredential catch')
    return { success: false, error: mappedError.message }
  }
}

export async function saveWebhookOutbound(
  salonId: string,
  url: string,
  events: string[]
) {
  try {
    const parsed = webhookInputSchema.safeParse({ salonId, url, events })
    if (!parsed.success) {
      return { success: false, error: parsed.error.issues[0]?.message || 'Dados inválidos' }
    }

    const tenant = await requireSalonOwnerOrAdmin(parsed.data.salonId)
    const targetSalonId = tenant.salonId || parsed.data.salonId

    const urlCheck = await validateWebhookDestinationWithDns(parsed.data.url)
    if (!urlCheck.valid) {
      return { success: false, error: urlCheck.reason }
    }

    const encryptionKey = getCredentialsEncryptionKey()
    const generatedSecret = generateSecureToken('whsec_', 24)

    const admin = createAdminClient()
    const { data, error } = await admin.rpc('upsert_webhook_outbound', {
      p_salon_id: targetSalonId,
      p_url: urlCheck.url.toString(),
      p_events: parsed.data.events,
      p_secret: generatedSecret,
      p_key: encryptionKey,
    })

    if (error) {
      const mappedError = mapSupabaseError(error, 'saveWebhookOutbound')
      return { success: false, error: mappedError.message }
    }

    revalidatePath('/salon/configuracoes')
    return { success: true, secret: generatedSecret, data }
  } catch (err: unknown) {
    if (err instanceof AuthorizationError) {
      return { success: false, error: err.message }
    }
    const mappedError = mapSupabaseError(err, 'saveWebhookOutbound catch')
    return { success: false, error: mappedError.message }
  }
}
