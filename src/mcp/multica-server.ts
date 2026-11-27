import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  MulticaApiError,
  MulticaClient,
  MulticaConfigError,
  type MulticaClientConfig,
} from '../clients/multica-client.ts'
import { sanitizeRequiredText, sanitizeText, sha256Hex } from '../guards/sanitize.ts'
import type { Inbox } from '../inbox.ts'

type WriteGuard = Pick<
  DurableObjectStub<Inbox>,
  'prepareMulticaWrite' | 'commitMulticaWrite' | 'abortMulticaWrite'
>

const readOnly = { readOnlyHint: true, openWorldHint: false }
const controlledWrite = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

const EXPLICIT_KEY_TTL_MS = 24 * 60 * 60_000
const AUTO_KEY_TTL_MS = 5 * 60_000

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)

function ok(data: Record<string, unknown>): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] }
}

function fail(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

function mapError(error: unknown): CallToolResult {
  if (error instanceof MulticaConfigError || error instanceof MulticaApiError) {
    return fail(error.message)
  }
  if (error instanceof Error) {
    return fail(error.message)
  }
  return fail('Unexpected error communicating with Multica.')
}

async function runGuardedWrite<T extends Record<string, unknown>>(
  guard: WriteGuard,
  action: 'create_issue' | 'add_issue_comment',
  explicitKey: string | undefined,
  canonicalPayload: Record<string, unknown>,
  execute: () => Promise<T>,
): Promise<CallToolResult> {
  const payloadHash = await sha256Hex(JSON.stringify(canonicalPayload))
  const key = explicitKey ? `key:${explicitKey}` : `auto:${payloadHash}`
  const ttlMs = explicitKey ? EXPLICIT_KEY_TTL_MS : AUTO_KEY_TTL_MS

  const decision = await guard.prepareMulticaWrite({ action, key, payloadHash })
  if (decision.status === 'duplicate') {
    const cached = JSON.parse(decision.responseJson) as Record<string, unknown>
    return ok({ ...cached, deduplicated: true })
  }
  if (decision.status === 'in_flight') {
    return fail('An identical write request with this idempotency key is already in progress. Wait briefly and retry.')
  }
  if (decision.status === 'conflict') {
    return fail('idempotency_key was already used with a different request payload.')
  }
  if (decision.status === 'rate_limited') {
    return fail('Multica write rate limit reached (10 writes/minute). Retry in 60 seconds.')
  }

  let created: T
  try {
    created = await execute()
  } catch (error) {
    await guard.abortMulticaWrite({ action, key, payloadHash }).catch(() => {})
    throw error
  }
  await guard.commitMulticaWrite({
    action,
    key,
    payloadHash,
    responseJson: JSON.stringify(created),
    ttlMs,
  })
  return ok({ ...created, deduplicated: false })
}

export async function handleMulticaMcp(
  request: Request,
  env: MulticaClientConfig,
  guard: WriteGuard,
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
        'Search or filter Multica issues with bounded pagination. Read-only.',
      inputSchema: {
        status: z.string().trim().min(1).max(64).optional(),
        project_id: z.uuid().optional(),
        priority: z.enum(['urgent', 'high', 'medium', 'low', 'none']).optional(),
        assignee_id: z.uuid().optional(),
        query: z.string().trim().min(1).max(200).optional(),
        include_closed: z.boolean().optional(),
        limit: z.number().int().min(1).max(30).optional(),
        offset: z.number().int().min(0).max(500).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const client = new MulticaClient(env)
        return ok(
          await client.listIssues({
            status: args.status,
            project_id: args.project_id,
            priority: args.priority,
            assignee_id: args.assignee_id,
            query: args.query,
            include_closed: args.include_closed,
            limit: args.limit ?? 15,
            offset: args.offset ?? 0,
          }),
        )
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'get_issue',
    {
      description:
        'Fetch bounded details of a single Multica issue by UUID or key (e.g. POLA-3), including linked PR metadata and recent comment thread summaries. Read-only.',
      inputSchema: {
        issue_id: z.string().trim().min(1).max(64),
        include_recent_threads: z.boolean().optional(),
        thread_limit: z.number().int().min(1).max(10).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const client = new MulticaClient(env)
        return ok(
          await client.getIssue({
            issue_id: args.issue_id,
            include_recent_threads: args.include_recent_threads ?? true,
            thread_limit: args.thread_limit ?? 5,
          }),
        )
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'list_unread_inbox',
    {
      description:
        'List unread Multica inbox notifications to identify in_review sign-offs, blocked questions, and mentions. Read-only.',
      inputSchema: {
        limit: z.number().int().min(1).max(30).optional(),
        focus_actionable: z.boolean().optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const client = new MulticaClient(env)
        return ok(
          await client.listUnreadInbox({
            limit: args.limit ?? 15,
            focus_actionable: args.focus_actionable ?? false,
          }),
        )
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'list_workspace_catalog',
    {
      description:
        'List active Multica projects, agents, and squads (metadata only; all secrets, env, and prompts are stripped). Read-only.',
      annotations: readOnly,
    },
    async () => {
      try {
        const client = new MulticaClient(env)
        return ok(await client.listWorkspaceCatalog())
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'check_execution_readiness',
    {
      description:
        'Check whether Maple.local runtimes and target agent or squad are online and ready for fast execution. Strictly read-only.',
      inputSchema: {
        assignee_id: z.uuid().optional(),
        squad_id: z.uuid().optional(),
        issue_id: z.string().trim().min(1).max(64).optional(),
        max_heartbeat_age_sec: z.number().int().min(10).max(3600).optional(),
      },
      annotations: readOnly,
    },
    async (args) => {
      try {
        const client = new MulticaClient(env)
        return ok(await client.checkExecutionReadiness(args))
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'create_issue',
    {
      description:
        'Create a structured Multica issue. Defaults to status="backlog"; pass status="todo" only when the owner explicitly asks for immediate execution.',
      inputSchema: {
        title: z.string().min(1).max(200),
        description: z.string().max(8000).optional(),
        status: z.enum(['backlog', 'todo']).optional(),
        priority: z.enum(['urgent', 'high', 'medium', 'low', 'none']).optional(),
        project_id: z.uuid().optional(),
        assignee_id: z.uuid().optional(),
        assignee_type: z.enum(['agent', 'member', 'squad']).optional(),
        idempotency_key: idempotencyKeySchema.optional(),
      },
      annotations: controlledWrite,
    },
    async (args) => {
      try {
        const cleanTitle = sanitizeRequiredText(args.title, {
          field: 'title',
          multiline: false,
          maxLength: 200,
        }).text
        const cleanDescription =
          args.description !== undefined
            ? sanitizeText(args.description, { multiline: true, maxLength: 8000 }).text
            : undefined
        const status = args.status ?? 'backlog'
        const priority = args.priority ?? 'none'
        const client = new MulticaClient(env)

        return await runGuardedWrite(
          guard,
          'create_issue',
          args.idempotency_key,
          {
            title: cleanTitle,
            description: cleanDescription ?? null,
            status,
            priority,
            project_id: args.project_id ?? null,
            assignee_id: args.assignee_id ?? null,
            assignee_type: args.assignee_type ?? null,
          },
          () =>
            client.createIssue({
              title: cleanTitle,
              description: cleanDescription,
              status,
              priority,
              project_id: args.project_id,
              assignee_id: args.assignee_id,
              assignee_type: args.assignee_type,
            }),
        )
      } catch (error) {
        return mapError(error)
      }
    },
  )

  server.registerTool(
    'add_issue_comment',
    {
      description:
        'Add a comment to an existing Multica issue or reply in a specific comment thread (e.g. forwarding explicit human sign-off or answering a blocked question).',
      inputSchema: {
        issue_id: z.string().trim().min(1).max(64),
        parent_comment_id: z.uuid().optional(),
        content: z.string().min(1).max(4000),
        idempotency_key: idempotencyKeySchema.optional(),
      },
      annotations: controlledWrite,
    },
    async (args) => {
      try {
        const cleanContent = sanitizeRequiredText(args.content, {
          field: 'content',
          multiline: true,
          maxLength: 4000,
        }).text
        const client = new MulticaClient(env)

        return await runGuardedWrite(
          guard,
          'add_issue_comment',
          args.idempotency_key,
          {
            issue_id: args.issue_id.trim().toUpperCase(),
            parent_comment_id: args.parent_comment_id ?? null,
            content: cleanContent,
          },
          () =>
            client.addIssueComment({
              issue_id: args.issue_id,
              parent_comment_id: args.parent_comment_id,
              content: cleanContent,
            }),
        )
      } catch (error) {
        return mapError(error)
      }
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
