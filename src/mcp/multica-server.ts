import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { Inbox } from '../inbox.ts'
import {
  allowedIssueCreateStatuses,
  allowedIssuePriorities,
  createMulticaClient,
  MulticaApiError,
} from '../multica/client.ts'
import type { WorkerEnv } from '../webhook.ts'

export type MulticaWriteGuardControls = Pick<
  DurableObjectStub<Inbox>,
  'checkMulticaWrite' | 'recordMulticaWrite'
>

const readOnly = { readOnlyHint: true, openWorldHint: false }
const controlledWrite = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }

const explicitIdempotencyTtlMs = 24 * 60 * 60_000
const automaticIdempotencyTtlMs = 5 * 60_000

function result(data: object): CallToolResult {
  return { structuredContent: { ...data }, content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function failure(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

async function runTool<T extends object>(action: () => Promise<T>): Promise<CallToolResult> {
  try {
    return result(await action())
  } catch (error) {
    if (error instanceof MulticaApiError) {
      return failure(`Multica API error (${error.status}): ${error.message}`)
    }
    return failure('Unexpected error communicating with Multica.')
  }
}

async function computeWriteKey(operation: string, explicitKey: string | undefined, payload: unknown): Promise<{
  key: string
  ttlMs: number
}> {
  if (explicitKey) {
    return {
      key: `explicit:${operation}:${explicitKey}`,
      ttlMs: explicitIdempotencyTtlMs,
    }
  }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(payload)))
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return {
    key: `auto:${operation}:${hex.slice(0, 32)}`,
    ttlMs: automaticIdempotencyTtlMs,
  }
}

async function runGuardedWrite<T extends object>(
  inbox: MulticaWriteGuardControls,
  operation: string,
  explicitKey: string | undefined,
  canonicalPayload: unknown,
  action: () => Promise<T>,
): Promise<CallToolResult> {
  try {
    const { key, ttlMs } = await computeWriteKey(operation, explicitKey, canonicalPayload)
    const guard = await inbox.checkMulticaWrite(key, ttlMs)
    if (guard.status === 'duplicate') {
      const cached = JSON.parse(guard.resultJson) as Record<string, unknown>
      return result({ ...cached, deduplicated: true })
    }
    if (guard.status === 'rate_limited') {
      return failure('Multica write rate limit reached (max 10 writes/minute). Retry shortly.')
    }
    const created = await action()
    await inbox.recordMulticaWrite(key, JSON.stringify(created))
    return result({ ...created, deduplicated: false })
  } catch (error) {
    if (error instanceof MulticaApiError) {
      return failure(`Multica API error (${error.status}): ${error.message}`)
    }
    return failure('Unexpected error communicating with Multica.')
  }
}

export async function handleMulticaMcp(
  request: Request,
  env: WorkerEnv['Bindings'],
  inbox: MulticaWriteGuardControls,
): Promise<Response> {
  const origin = request.headers.get('Origin')
  if (origin !== null && origin !== new URL(request.url).origin) {
    return new Response('Forbidden origin', { status: 403 })
  }
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } })
  }

  const server = new McpServer({ name: 'multica-bridge', version: '0.1.0' })

  server.registerTool(
    'list_issues',
    {
      description:
        'List or search issues in the Multica workspace with bounded fields (id, identifier, title, status, priority, assignee, updated_at).',
      inputSchema: {
        status: z.string().trim().min(1).max(64).optional(),
        project_id: z.uuid().optional(),
        priority: z.enum(allowedIssuePriorities).optional(),
        query: z.string().trim().min(1).max(200).optional(),
        limit: z.number().int().min(1).max(30).default(15),
      },
      annotations: readOnly,
    },
    async (args) => runTool(() => createMulticaClient(env).listIssues(args)),
  )

  server.registerTool(
    'get_issue',
    {
      description:
        'Read one issue by UUID or identifier (e.g. POLA-3), returning bounded description, linked pull requests, and recent comment thread roots.',
      inputSchema: {
        issue_id: z.string().trim().min(1).max(64),
        include_recent_threads: z.boolean().default(true),
        thread_limit: z.number().int().min(1).max(10).default(5),
      },
      annotations: readOnly,
    },
    async (args) => runTool(() => createMulticaClient(env).getIssue(args)),
  )

  server.registerTool(
    'list_unread_inbox',
    {
      description:
        'List unread Multica inbox notifications for the token owner to spot in_review sign-offs, blockers, and mentions.',
      inputSchema: {
        limit: z.number().int().min(1).max(30).default(15),
      },
      annotations: readOnly,
    },
    async (args) => runTool(() => createMulticaClient(env).listUnreadInbox(args)),
  )

  server.registerTool(
    'list_workspace_catalog',
    {
      description:
        'List active projects, agents, and squads (names and UUIDs only; secrets and instructions redacted) for accurate issue routing.',
      annotations: readOnly,
    },
    async () => runTool(() => createMulticaClient(env).listWorkspaceCatalog()),
  )

  server.registerTool(
    'check_execution_readiness',
    {
      description:
        'Read-only check of whether Maple.local runtimes and target agents or squads are online with fresh heartbeats so an issue can execute immediately.',
      inputSchema: {
        assignee_id: z.uuid().optional(),
        squad_id: z.uuid().optional(),
        issue_id: z.string().trim().min(1).max(64).optional(),
        stale_threshold_sec: z.number().int().min(30).max(600).default(90),
      },
      annotations: readOnly,
    },
    async (args) => runTool(() => createMulticaClient(env).checkExecutionReadiness(args)),
  )

  server.registerTool(
    'create_issue',
    {
      description:
        'Create a structured issue in Multica. Defaults to backlog; pass status "todo" only when the user explicitly asks to start execution immediately. Protected by DO idempotency and rate limiting (10 writes/min).',
      inputSchema: {
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().min(1).max(8000),
        status: z.enum(allowedIssueCreateStatuses).default('backlog'),
        priority: z.enum(allowedIssuePriorities).default('none'),
        project_id: z.uuid().optional(),
        assignee_id: z.uuid().optional(),
        assignee_type: z.enum(['agent', 'squad']).optional(),
        idempotency_key: z.string().trim().regex(/^[!-~]{1,128}$/).optional(),
      },
      annotations: controlledWrite,
    },
    async ({ idempotency_key, ...payload }) =>
      runGuardedWrite(inbox, 'create_issue', idempotency_key, payload, () =>
        createMulticaClient(env).createIssue(payload),
      ),
  )

  server.registerTool(
    'add_issue_comment',
    {
      description:
        'Post a comment to an issue (preferring parent_comment_id to stay in the original thread) for follow-ups, blocker answers, or user-approved sign-offs. Protected by DO idempotency and rate limiting (10 writes/min).',
      inputSchema: {
        issue_id: z.string().trim().min(1).max(64),
        content: z.string().trim().min(1).max(4000),
        parent_comment_id: z.uuid().optional(),
        idempotency_key: z.string().trim().regex(/^[!-~]{1,128}$/).optional(),
      },
      annotations: controlledWrite,
    },
    async ({ idempotency_key, ...payload }) =>
      runGuardedWrite(inbox, 'add_issue_comment', idempotency_key, payload, () =>
        createMulticaClient(env).addIssueComment(payload),
      ),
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
