import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import {
  allowedIssueCreateStatuses,
  allowedIssuePriorities,
  createMulticaClient,
  MulticaApiError,
} from '../multica/client.ts'
import type { WorkerEnv } from '../webhook.ts'

const readOnly = { readOnlyHint: true, openWorldHint: false }
const controlledWrite = { readOnlyHint: false, destructiveHint: false, openWorldHint: false }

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

export async function handleMulticaMcp(
  request: Request,
  env: WorkerEnv['Bindings'],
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
        'Create a structured issue in Multica. Defaults to backlog; pass status "todo" only when the user explicitly asks to start execution immediately.',
      inputSchema: {
        title: z.string().trim().min(1).max(200),
        description: z.string().trim().min(1).max(8000),
        status: z.enum(allowedIssueCreateStatuses).default('backlog'),
        priority: z.enum(allowedIssuePriorities).default('none'),
        project_id: z.uuid().optional(),
        assignee_id: z.uuid().optional(),
        assignee_type: z.enum(['agent', 'squad']).optional(),
      },
      annotations: controlledWrite,
    },
    async (args) => runTool(() => createMulticaClient(env).createIssue(args)),
  )

  server.registerTool(
    'add_issue_comment',
    {
      description:
        'Post a comment to an issue (preferring parent_comment_id to stay in the original thread) for follow-ups, blocker answers, or user-approved sign-offs.',
      inputSchema: {
        issue_id: z.string().trim().min(1).max(64),
        content: z.string().trim().min(1).max(4000),
        parent_comment_id: z.uuid().optional(),
      },
      annotations: controlledWrite,
    },
    async (args) => runTool(() => createMulticaClient(env).addIssueComment(args)),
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
