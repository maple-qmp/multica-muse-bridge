import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { Inbox } from '../inbox.ts'
import { buildMulticaNotification, notifyMuseInputSchema } from '../multica/sanitize.ts'

export type MuseMcpControls = Pick<
  DurableObjectStub<Inbox>,
  'enqueue' | 'status' | 'breakerStatus' | 'getSetupStatus' | 'listSideChats'
>

const readOnly = { readOnlyHint: true, openWorldHint: false }

function result(data: object): CallToolResult {
  return { structuredContent: { ...data }, content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

function isMulticaBreakerOpen(breaker: Awaited<ReturnType<MuseMcpControls['breakerStatus']>>): boolean {
  if (breaker.state === 'disabled') return false
  if (breaker.state === 'invalid' || breaker.state === 'open') return true
  if (!('sourceAttempts' in breaker)) return false
  return (breaker.sourceAttempts.multica ?? 0) >= breaker.maxAttemptsPerSource
}

export async function handleMuseMcp(
  request: Request,
  inbox: MuseMcpControls,
): Promise<Response> {
  const origin = request.headers.get('Origin')
  if (origin !== null && origin !== new URL(request.url).origin) {
    return new Response('Forbidden origin', { status: 403 })
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }

  const server = new McpServer({ name: 'muse-bridge', version: '0.1.0' })

  server.registerTool(
    'notify_muse_sidechat',
    {
      description:
        'Queue a sanitized, structured Multica notification (needs_signoff, blocked_question, or digest) for asynchronous delivery to the bound Muse Side Chat. Returns queued (use get_muse_delivery_status to verify final send), deduplicated, rate_limited, suppressed, or breaker_open.',
      inputSchema: notifyMuseInputSchema.shape,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      const [breaker, sideChats] = await Promise.all([inbox.breakerStatus(), inbox.listSideChats()])
      if (isMulticaBreakerOpen(breaker)) {
        return result({
          status: 'breaker_open',
          delivery_id: null,
          side_chat: sideChats.active,
          breaker_state: breaker.state,
        })
      }

      const built = await buildMulticaNotification(args)
      const receipt = await inbox.enqueue({
        source: 'multica',
        key: built.idempotencyKey,
        type: built.payload.event_type,
        text: built.payloadJson,
      })

      if ('invalidBreaker' in receipt) {
        return failure('Invalid CIRCUIT_BREAKER configuration; fix it and retry.')
      }
      if ('credentialStorageUnavailable' in receipt) {
        return failure('Credential storage is unavailable; check CREDENTIAL_ENCRYPTION_KEY.')
      }
      if ('missingDevice' in receipt) {
        return failure('Muse device is not paired yet. Complete setup via /mcp first.')
      }
      if ('noDestination' in receipt) {
        return failure('No active Muse Side Chat is bound. Register and select one in settings first.')
      }
      if ('limited' in receipt) {
        return result({
          status: 'rate_limited',
          delivery_id: null,
          side_chat: sideChats.active,
          breaker_state: breaker.state,
        })
      }
      if (receipt.state === 'suppressed') {
        const currentBreaker = await inbox.breakerStatus()
        const breakerBlocked = isMulticaBreakerOpen(currentBreaker)
        return result({
          status: breakerBlocked ? 'breaker_open' : 'suppressed',
          delivery_id: receipt.id,
          queue_state: receipt.state,
          side_chat: sideChats.active,
          breaker_state: currentBreaker.state,
        })
      }

      return result({
        status: receipt.duplicate ? 'deduplicated' : 'queued',
        delivery_id: receipt.id,
        queue_state: receipt.state,
        side_chat: sideChats.active,
        breaker_state: breaker.state,
      })
    },
  )

  server.registerTool(
    'get_muse_delivery_status',
    {
      description:
        'Look up the current delivery state (queued, sending, sent, unknown, suppressed, or expired) of a queued Muse notification by delivery_id.',
      inputSchema: {
        delivery_id: z.uuid(),
      },
      annotations: readOnly,
    },
    async ({ delivery_id }) => {
      const delivery = await inbox.status(delivery_id.toLowerCase())
      if (!delivery) return failure('No delivery found for this delivery_id.')
      return result(delivery)
    },
  )

  server.registerTool(
    'check_muse_bridge_health',
    {
      description:
        'Check whether the Muse Gadget pairing, active Side Chat destination, and circuit breaker are healthy before sending notifications.',
      annotations: readOnly,
    },
    async () => {
      const [setup, breaker, chats] = await Promise.all([
        inbox.getSetupStatus(),
        inbox.breakerStatus(),
        inbox.listSideChats(),
      ])
      const breakerConfigured = breaker.state !== 'disabled'
      return result({
        gadget_paired: setup.deviceConfigured,
        credential_storage_ready: setup.credentialStorageReady,
        side_chat_bound: chats.active !== null,
        active_side_chat: chats.active,
        ready: setup.ready,
        breaker_configured: breakerConfigured,
        breaker_state: breaker.state,
        breaker_remaining: 'remaining' in breaker ? breaker.remaining : null,
        multica_attempts: 'sourceAttempts' in breaker ? (breaker.sourceAttempts.multica ?? 0) : 0,
        ...(breakerConfigured ? {} : { warning: 'CIRCUIT_BREAKER is disabled; configure it to enforce loop protection.' }),
      })
    },
  )

  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    maxRequestBodySize: 32 * 1024,
  })
  await server.connect(transport)
  try {
    return await transport.handleRequest(request)
  } finally {
    await server.close()
  }
}
