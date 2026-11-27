import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { sanitizeRequiredText, sha256Hex, validateHttpsUrl } from '../guards/sanitize.ts'
import type { Inbox } from '../inbox.ts'

type MuseBridgeInbox = Pick<
  DurableObjectStub<Inbox>,
  'enqueue' | 'status' | 'getMulticaBridgeHealth'
>

const readOnly = { readOnlyHint: true, openWorldHint: false }
const notifyWrite = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
}

const MULTICA_SOURCE = 'multica'

function ok(data: object): CallToolResult {
  return { structuredContent: { ...data }, content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

export async function handleMuseBridgeMcp(
  request: Request,
  inbox: MuseBridgeInbox,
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
        'Queue a structured Multica event (needs_signoff, blocked_question, digest) for delivery to the bound Muse Ops side chat. Protected by 7-day idempotency, rate limits, and a circuit breaker.',
      inputSchema: {
        event_type: z.enum(['needs_signoff', 'blocked_question', 'digest']),
        issue_key: z
          .string()
          .trim()
          .min(1)
          .max(32)
          .regex(/^[A-Za-z][A-Za-z0-9-]{0,31}$/),
        issue_id: z.uuid(),
        thread_id: z.uuid().optional(),
        title: z.string().min(1).max(120),
        summary: z.string().min(1).max(1000),
        action_needed: z.string().min(1).max(400),
        pr_url: z.string().trim().max(512).optional(),
        no_callback_required: z.boolean().default(false),
        idempotency_key: z
          .string()
          .trim()
          .min(1)
          .max(128)
          .regex(/^[!-~]{1,128}$/)
          .optional(),
        parent_delivery_id: z.uuid().optional(),
      },
      annotations: notifyWrite,
    },
    async (args) => {
      let cleanTitle: string
      let cleanSummary: string
      let cleanAction: string
      let validatedPrUrl: string | null = null

      try {
        cleanTitle = sanitizeRequiredText(args.title, {
          field: 'title',
          multiline: false,
          maxLength: 120,
        }).text
        cleanSummary = sanitizeRequiredText(args.summary, {
          field: 'summary',
          multiline: true,
          maxLength: 1000,
        }).text
        cleanAction = sanitizeRequiredText(args.action_needed, {
          field: 'action_needed',
          multiline: false,
          maxLength: 400,
        }).text
        if (args.pr_url) {
          validatedPrUrl = validateHttpsUrl(args.pr_url, {
            allowPrivateHost: false,
            label: 'pr_url',
          })
        }
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'Invalid notification input.')
      }

      const idempotencyKey =
        args.idempotency_key ??
        `${args.issue_id}:${args.event_type}:${(
          await sha256Hex(
            JSON.stringify({
              issue_id: args.issue_id,
              event_type: args.event_type,
              thread_id: args.thread_id ?? null,
              pr_url: validatedPrUrl,
              summary: cleanSummary,
            }),
          )
        ).slice(0, 32)}`

      const payload = {
        schema: 'multica.muse.notification.v1',
        event_type: args.event_type,
        issue_key: args.issue_key.toUpperCase(),
        issue_id: args.issue_id,
        thread_id: args.thread_id ?? null,
        title: cleanTitle,
        summary: cleanSummary,
        action_needed: cleanAction,
        pr_url: validatedPrUrl,
        no_callback_required: args.no_callback_required,
        approval_policy: 'human_confirmation_required',
      }

      const receipt = await inbox.enqueue({
        source: MULTICA_SOURCE,
        key: idempotencyKey,
        type: args.event_type,
        text: JSON.stringify(payload),
        parentId: args.parent_delivery_id?.toLowerCase(),
      })

      if ('invalidBreaker' in receipt) {
        return fail('Circuit breaker configuration is invalid. Fix CIRCUIT_BREAKER before sending.')
      }
      if ('credentialStorageUnavailable' in receipt) {
        return fail('Muse credential storage is unavailable. Check CREDENTIAL_ENCRYPTION_KEY.')
      }
      if ('missingDevice' in receipt) {
        return fail('Muse Gadget device is not paired. Complete pairing via /admin/setup-link first.')
      }
      if ('noDestination' in receipt) {
        return fail('No active Muse side chat is bound. Bind Multica Ops via /admin/settings-link first.')
      }

      const health = await inbox.getMulticaBridgeHealth()
      const sideChatId = health.active_side_chat?.session_id ?? null
      const sideChatName = health.active_side_chat?.name ?? null

      if ('limited' in receipt) {
        return ok({
          status: 'rate_limited',
          delivery_id: null,
          idempotency_key: idempotencyKey,
          side_chat_id: sideChatId,
          side_chat_name: sideChatName,
          breaker_state: health.breaker_state,
        })
      }

      if (receipt.duplicate) {
        return ok({
          status: 'deduplicated',
          delivery_id: receipt.id,
          idempotency_key: idempotencyKey,
          side_chat_id: sideChatId,
          side_chat_name: sideChatName,
          breaker_state: health.breaker_state,
        })
      }

      if (receipt.state === 'suppressed') {
        const delivery = await inbox.status(receipt.id)
        const isBreaker =
          delivery?.reason === 'circuit_open' || delivery?.reason === 'source_open'
        return ok({
          status: isBreaker ? 'breaker_open' : 'suppressed',
          delivery_id: receipt.id,
          idempotency_key: idempotencyKey,
          side_chat_id: sideChatId,
          side_chat_name: sideChatName,
          breaker_state: isBreaker ? 'open' : health.breaker_state,
          ...(delivery?.reason ? { reason: delivery.reason } : {}),
        })
      }

      return ok({
        status: 'queued',
        delivery_id: receipt.id,
        idempotency_key: idempotencyKey,
        side_chat_id: sideChatId,
        side_chat_name: sideChatName,
        breaker_state: health.breaker_state,
      })
    },
  )

  server.registerTool(
    'check_muse_bridge_health',
    {
      description:
        'Inspect Muse Gadget pairing status, bound Side Chat destination, 1-minute Multica ingress count, and circuit breaker state. Read-only.',
      annotations: readOnly,
    },
    async () => ok(await inbox.getMulticaBridgeHealth()),
  )

  server.registerTool(
    'get_muse_delivery_status',
    {
      description:
        'Check the current delivery state (queued, sending, sent, suppressed, expired, unknown) of a Multica notification by its delivery_id. Read-only.',
      inputSchema: {
        delivery_id: z.uuid(),
      },
      annotations: readOnly,
    },
    async ({ delivery_id }) => {
      const delivery = await inbox.status(delivery_id.toLowerCase())
      if (!delivery || delivery.source !== MULTICA_SOURCE) {
        return fail('No Multica delivery found for this delivery_id.')
      }
      return ok({
        delivery_id: delivery.id,
        event_type: delivery.type,
        state: delivery.state,
        created_at: new Date(delivery.createdAt).toISOString(),
        ...(delivery.reason ? { reason: delivery.reason } : {}),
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
