import crypto from 'node:crypto'
import type { Json } from '@/lib/database.types'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCredentialsEncryptionKey } from '@/lib/security/crypto'
import { postPinnedWebhookJson, validateWebhookDestinationWithDns } from '@/lib/security/url'
import { log } from '@/lib/observability/logger'

export interface WebhookPayload {
  event: string
  data: Json
  timestamp: string
}

export class WebhookDispatcher {
  /**
   * Dispara um webhook para todas as URLs ativas do salão que escutam este evento
   */
  static async dispatch(salonId: string, eventName: string, data: Json) {
    const supabase = createAdminClient()

    // 1. Buscar webhooks configurados para o salão e para o evento
    const { data: webhooks, error } = await supabase
      .from('webhooks_outbound')
      .select('id, url, encrypted_secret, events')
      .eq('salon_id', salonId)
      .eq('is_active', true)
      .contains('events', [eventName])

    if (error) {
      log.error('Failed to fetch webhooks for dispatch', new Error(error.message), { salonId, eventName })
      return
    }

    if (!webhooks || webhooks.length === 0) return

    const payload: WebhookPayload = {
      event: eventName,
      data,
      timestamp: new Date().toISOString(),
    }

    const payloadString = JSON.stringify(payload)
    const encryptionKey = getCredentialsEncryptionKey()

    const promises = webhooks.map(async (webhook) => {
      let status = 'failed'
      let httpStatus: number | null = null
      let errorMessage: string | null = null

      try {
        // 2. Proteção SSRF + bloqueio de DNS rebinding para IPs internos/cloud metadata
        const destinationCheck = await validateWebhookDestinationWithDns(webhook.url)
        if (!destinationCheck.valid) {
          log.securityEvent('Blocked outbound webhook SSRF target', 'high', {
            salonId,
            webhookId: webhook.id,
            reason: destinationCheck.reason,
          })
          throw new Error(destinationCheck.reason)
        }

        const { data: decryptedSecret, error: decryptError } = await supabase.rpc('decrypt_secret', {
          p_encrypted: webhook.encrypted_secret,
          p_key: encryptionKey,
        })

        if (decryptError || typeof decryptedSecret !== 'string' || !decryptedSecret) {
          throw new Error('Failed to decrypt webhook secret')
        }

        const signature = crypto
          .createHmac('sha256', decryptedSecret)
          .update(payloadString)
          .digest('hex')

        const response = await postPinnedWebhookJson({
          url: destinationCheck.url,
          pinnedAddress: destinationCheck.resolvedAddresses[0],
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'PoderosaAgenda-Webhooks/1.0',
            'Poderosa-Signature': `sha256=${signature}`,
          },
          body: payloadString,
          timeoutMs: 5000,
        })

        httpStatus = response.status

        if (response.ok) {
          status = 'success'
        } else {
          errorMessage = response.bodyPreview
          throw new Error(`Webhook responded with status ${response.status}`)
        }
      } catch (err) {
        errorMessage = err instanceof Error ? err.message : String(err)
        log.error('Webhook delivery failed', err instanceof Error ? err : undefined, {
          webhookId: webhook.id,
          salonId,
        })
      } finally {
        await supabase.from('webhook_delivery_logs').insert({
          webhook_id: webhook.id,
          salon_id: salonId,
          event_type: eventName,
          payload: payload as unknown as Json,
          status,
          http_status: httpStatus,
          error_message: errorMessage,
          next_retry_at: status === 'failed' ? new Date(Date.now() + 5 * 60000).toISOString() : null,
        })
      }
    })

    await Promise.allSettled(promises)
  }
}
