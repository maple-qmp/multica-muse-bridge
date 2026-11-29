import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Response, WebSocketPair } from 'miniflare'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker, startWorker, waitForAssertion } from './worker.ts'

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value))
}

const DEFAULT_BRIDGE_ENV = {
  MULTICA_API_BASE_URL: 'https://multica.test',
  MULTICA_PAT: 'mul_test_secret_token_do_not_leak',
  MULTICA_WORKSPACE_ID: '0f225ccd-f781-4f1d-945a-d7dcb6315bad',
  MCP_MUSE_TO_MULTICA_TOKEN: 'muse-to-multica-token',
  MCP_MULTICA_TO_MUSE_TOKEN: 'multica-to-muse-token',
  ADMIN_RECOVERY_TOKEN: 'admin-recovery-token',
  CIRCUIT_BREAKER: JSON.stringify({
    enabled: true,
    maxAttempts: 100,
    maxAttemptsPerSource: 50,
    windowSeconds: 86400,
    suppressReturns: true,
  }),
}

const ISSUE_UUID = '01a21a14-a7da-7eba-a403-27a3cb61ac53'
const THREAD_UUID = '01a21ba5-fd0c-711a-a4bd-de01c3d225f4'
const AGENT_MIKA_UUID = '8dcf43bf-fbc9-4d06-9647-17425c3311db'
const AGENT_LEAD_UUID = 'c69580f9-f576-4aa3-b83d-41b65482786a'
const AGENT_ENG_UUID = '9013fd02-e706-4939-ac45-b19f367c8613'
const AGENT_REV_UUID = 'b8c1d286-d43e-4860-afc0-ddefe8ba2875'
const SQUAD_WEBSITE_UUID = '4be16a5b-e059-4ea4-8c3b-3fb52cd3573d'
const PROJECT_UUID = '11111111-2222-4333-8444-555555555555'
const RUNTIME_AGY_UUID = 'b1e233ff-4583-4b2e-93d5-492895c3bb96'
const RUNTIME_CB_UUID = '5fdc469e-ab62-4bec-be34-d80494ab6330'

function makeMulticaFixture(options: {
  codebuddyOnline?: boolean
  codebuddyStale?: boolean
  prShape?: 'object' | 'array' | 'malformed'
  failPrs?: boolean
  failComments?: boolean
  missingSquadMember?: boolean
  statusOverride?: Record<string, number>
  delayCreateIssue?: Promise<void>
  failFirstCreateIssue?: boolean
  onCreateIssue?: (body: Record<string, unknown>) => void
  onCreateComment?: (issueId: string, body: Record<string, unknown>) => void
} = {}) {
  const nowIso = new Date(Date.now() - 15_000).toISOString()
  const staleIso = new Date(Date.now() - 600_000).toISOString()
  let createdIssues = 0
  let createIssueAttempts = 0
  let createdComments = 0

  const handler = async (request: Request) => {
    const url = new URL(request.url)
    if (url.hostname === 'api.muse.ai') {
      if (url.pathname === '/device_token/refresh') {
        return Response.json({ access_token: 'muse-access', refresh_token: 'muse-refresh' })
      }
      if (url.pathname === '/fetch_vms') {
        return Response.json({
          vm_list: [{ vm_id: 'local-vm', vm_auth_token: 'vm-token', vm_url: 'https://vm.example' }],
        })
      }
      return new Response(null, { status: 503 })
    }
    if (url.hostname === 'hatch.metaaivm.com') {
      await request.arrayBuffer()
      const [client, peer] = Object.values(new WebSocketPair())
      peer.accept()
      peer.addEventListener('message', () => peer.close(1000))
      return new Response(null, { status: 101, webSocket: client })
    }
    if (url.hostname !== 'multica.test') {
      return new Response('Unexpected host: ' + url.hostname, { status: 502 })
    }

    assert.equal(request.headers.get('Authorization'), `Bearer ${DEFAULT_BRIDGE_ENV.MULTICA_PAT}`)
    assert.equal(request.headers.get('X-Workspace-ID'), DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID)

    const override = options.statusOverride?.[url.pathname]
    if (override) {
      return Response.json({ error: 'Forced upstream error' }, { status: override })
    }

    if (request.method === 'GET' && url.pathname === '/api/issues') {
      return Response.json({
        issues: [
          {
            id: ISSUE_UUID,
            workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
            number: 3,
            identifier: 'POLA-3',
            title: 'multica\u202E与muse打通',
            description: 'Main bridge description',
            status: 'in_progress',
            status_category: 'in_progress',
            priority: 'high',
            project_id: PROJECT_UUID,
            assignee_type: 'agent',
            assignee_id: AGENT_MIKA_UUID,
            blocked_count: 0,
            created_at: nowIso,
            updated_at: nowIso,
            last_activity_at: nowIso,
          },
        ],
        total: 1,
        limit: Number(url.searchParams.get('limit') ?? 15),
        offset: Number(url.searchParams.get('offset') ?? 0),
        has_more: false,
      })
    }

    if (request.method === 'GET' && url.pathname === '/api/issues/search') {
      const q = (url.searchParams.get('q') ?? '').toUpperCase()
      const matched = q.includes('POLA-3') || q.includes('MUSE')
      return Response.json({
        issues: matched
          ? [
              {
                id: ISSUE_UUID,
                workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
                number: 3,
                identifier: 'POLA-3',
                title: 'multica与muse打通',
                description: 'Main bridge description',
                status: 'in_progress',
                status_category: 'in_progress',
                priority: 'high',
                project_id: PROJECT_UUID,
                assignee_type: 'squad',
                assignee_id: SQUAD_WEBSITE_UUID,
                blocked_count: 0,
                created_at: nowIso,
                updated_at: nowIso,
                last_activity_at: nowIso,
                matched_snippet: 'Unified bridge snippet',
              },
            ]
          : [],
      })
    }

    if (request.method === 'GET' && url.pathname === `/api/issues/${ISSUE_UUID}`) {
      return Response.json({
        id: ISSUE_UUID,
        workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
        number: 3,
        identifier: 'POLA-3',
        title: 'multica与muse打通',
        description: 'A'.repeat(4500),
        status: 'in_review',
        status_category: 'in_review',
        priority: 'high',
        project_id: PROJECT_UUID,
        assignee_type: 'squad',
        assignee_id: SQUAD_WEBSITE_UUID,
        blocked_count: 0,
        created_at: nowIso,
        updated_at: nowIso,
        last_activity_at: nowIso,
      })
    }

    if (request.method === 'GET' && url.pathname === `/api/issues/${ISSUE_UUID}/pull-requests`) {
      if (options.failPrs) return Response.json({ error: 'PR fetch failed' }, { status: 500 })
      const prRows = [
        {
          id: 'pr-1',
          provider: 'github',
          repo_owner: 'maple-qmp',
          repo_name: 'multica-muse-bridge',
          number: 2,
          title: 'POLA-3: Phase 1 bridge',
          state: 'open',
          html_url: 'https://github.com/maple-qmp/multica-muse-bridge/pull/2',
          branch: 'pola-3/phase-1-unified-bridge',
          merged_at: null,
          closed_at: null,
          mergeable_state: null,
          merge_state_status: 'clean',
          pr_created_at: nowIso,
          pr_updated_at: nowIso,
        },
      ]
      if (options.prShape === 'array') return Response.json(prRows)
      if (options.prShape === 'malformed') return Response.json({ unexpected: true })
      return Response.json({
        auto_complete: {
          issue_disabled: false,
          pull_request_ids: ['pr-1'],
          state: 'waiting',
          target_status: 'done',
          workspace_enabled: true,
        },
        pull_requests: prRows,
      })
    }

    if (request.method === 'GET' && url.pathname === `/api/issues/${ISSUE_UUID}/comments`) {
      if (options.failComments) return Response.json({ error: 'Comments failed' }, { status: 500 })
      assert.equal(url.searchParams.get('roots_only'), 'true')
      assert.equal(url.searchParams.get('summary'), 'true')
      return Response.json([
        {
          id: THREAD_UUID,
          issue_id: ISSUE_UUID,
          author_type: 'member',
          author_id: 'cd23cbdd-fcda-452b-8068-62f44c571d56',
          content: 'Root comment\u200B summary',
          content_truncated: false,
          reply_count: 6,
          last_activity_at: nowIso,
          resolved_at: null,
          created_at: nowIso,
        },
      ])
    }

    if (request.method === 'POST' && url.pathname === '/api/issues') {
      createIssueAttempts++
      if (options.delayCreateIssue) await options.delayCreateIssue
      if (options.failFirstCreateIssue && createIssueAttempts === 1) {
        return Response.json({ error: 'Transient upstream error' }, { status: 503 })
      }
      createdIssues++
      const body = (await request.json()) as Record<string, unknown>
      options.onCreateIssue?.(body)
      return Response.json(
        {
          id: `01a21fff-0000-7000-8000-${String(createdIssues).padStart(12, '0')}`,
          identifier: `POLA-${100 + createdIssues}`,
          title: body.title,
          status: body.status ?? 'backlog',
          priority: body.priority ?? 'none',
          project_id: body.project_id ?? null,
          assignee_type: body.assignee_type ?? null,
          assignee_id: body.assignee_id ?? null,
        },
        { status: 201 },
      )
    }

    if (request.method === 'POST' && url.pathname === `/api/issues/${ISSUE_UUID}/comments`) {
      createdComments++
      const body = (await request.json()) as Record<string, unknown>
      options.onCreateComment?.(ISSUE_UUID, body)
      return Response.json(
        {
          id: `01a21ccc-0000-7000-8000-${String(createdComments).padStart(12, '0')}`,
          issue_id: ISSUE_UUID,
          parent_id: body.parent_id ?? null,
          content: body.content,
          created_at: nowIso,
        },
        { status: 201 },
      )
    }

    if (request.method === 'GET' && url.pathname === '/api/inbox') {
      return Response.json([
        {
          id: 'inbox-unread-1',
          workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
          recipient_type: 'member',
          recipient_id: 'cd23cbdd-fcda-452b-8068-62f44c571d56',
          type: 'new_comment',
          severity: 'action_required',
          issue_id: ISSUE_UUID,
          issue_identifier: 'POLA-3',
          title: 'Needs sign-off on POLA-3',
          body: 'PR ready for review\u202E',
          read: false,
          archived: false,
          created_at: nowIso,
          issue_status: 'in_review',
          issue_priority: 'high',
          actor_type: 'agent',
          actor_id: AGENT_LEAD_UUID,
          details: { comment_id: THREAD_UUID },
        },
        {
          id: 'inbox-read-2',
          workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
          recipient_type: 'member',
          recipient_id: 'cd23cbdd-fcda-452b-8068-62f44c571d56',
          type: 'status_changed',
          severity: 'info',
          issue_id: ISSUE_UUID,
          issue_identifier: 'POLA-3',
          title: 'Already read',
          body: 'Should not appear',
          read: true,
          archived: false,
          created_at: nowIso,
          issue_status: 'in_progress',
          issue_priority: 'medium',
          actor_type: 'agent',
          actor_id: AGENT_MIKA_UUID,
          details: {},
        },
      ])
    }

    if (request.method === 'GET' && url.pathname === '/api/projects') {
      return Response.json([
        {
          id: PROJECT_UUID,
          workspace_id: DEFAULT_BRIDGE_ENV.MULTICA_WORKSPACE_ID,
          title: 'Personal Website',
          description: 'Portfolio & docs',
          status: 'in_progress',
          priority: 'medium',
          issue_count: 5,
          done_count: 3,
        },
      ])
    }

    if (request.method === 'GET' && url.pathname === '/api/agents') {
      return Response.json([
        {
          id: AGENT_MIKA_UUID,
          name: 'Mika',
          description: 'Chief of Staff',
          status: 'idle',
          runtime_bound: true,
          runtime_id: RUNTIME_AGY_UUID,
          runtime_mode: 'local',
          max_concurrent_tasks: 3,
          system_key: 'mika',
          archived_at: null,
          instructions: 'SECRET_PROMPT',
          system_instructions: 'SECRET_SYS_PROMPT',
          mcp_config: { token: 'SECRET_MCP' },
          runtime_config: { apiKey: 'SECRET_KEY' },
        },
        {
          id: AGENT_LEAD_UUID,
          name: 'Lead',
          description: 'Website Team Leader',
          status: 'idle',
          runtime_bound: true,
          runtime_id: RUNTIME_AGY_UUID,
          runtime_mode: 'local',
          max_concurrent_tasks: 6,
          archived_at: null,
        },
        {
          id: AGENT_ENG_UUID,
          name: 'Engineer',
          description: 'Software Engineer',
          status: 'working',
          runtime_bound: true,
          runtime_id: RUNTIME_AGY_UUID,
          runtime_mode: 'local',
          max_concurrent_tasks: 6,
          archived_at: null,
        },
        ...(options.missingSquadMember
          ? []
          : [
              {
                id: AGENT_REV_UUID,
                name: 'Reviewer',
                description: 'Code Reviewer',
                status: 'idle',
                runtime_bound: true,
                runtime_id: RUNTIME_CB_UUID,
                runtime_mode: 'local',
                max_concurrent_tasks: 6,
                archived_at: null,
              },
            ]),
        {
          id: '99999999-9999-4999-8999-999999999999',
          name: 'Archived Bot',
          description: 'Old',
          status: 'offline',
          runtime_bound: false,
          runtime_id: '',
          runtime_mode: 'local',
          archived_at: staleIso,
        },
      ])
    }

    if (request.method === 'GET' && url.pathname === '/api/squads') {
      return Response.json([
        {
          id: SQUAD_WEBSITE_UUID,
          name: 'Website Team',
          description: 'Build, review, deliver',
          handoff_mode: 'leader',
          leader_id: AGENT_LEAD_UUID,
          member_count: 3,
          archived_at: null,
          member_preview: [
            { member_id: AGENT_LEAD_UUID, member_type: 'agent', role: 'leader' },
            { member_id: AGENT_ENG_UUID, member_type: 'agent', role: 'engineer' },
            { member_id: AGENT_REV_UUID, member_type: 'agent', role: 'reviewer' },
          ],
        },
      ])
    }

    if (request.method === 'GET' && url.pathname === `/api/squads/${SQUAD_WEBSITE_UUID}/members`) {
      return Response.json([
        { id: 'm1', squad_id: SQUAD_WEBSITE_UUID, member_type: 'agent', member_id: AGENT_LEAD_UUID, role: 'leader' },
        { id: 'm2', squad_id: SQUAD_WEBSITE_UUID, member_type: 'agent', member_id: AGENT_ENG_UUID, role: 'engineer' },
        { id: 'm3', squad_id: SQUAD_WEBSITE_UUID, member_type: 'agent', member_id: AGENT_REV_UUID, role: 'reviewer' },
      ])
    }

    if (request.method === 'GET' && url.pathname === '/api/runtimes') {
      const cbOnline = options.codebuddyOnline ?? true
      const cbStale = options.codebuddyStale ?? false
      return Response.json([
        {
          id: RUNTIME_AGY_UUID,
          name: 'Antigravity (Maple.local)',
          provider: 'antigravity',
          runtime_mode: 'local',
          device_info: 'Maple.local · 1.5.15',
          status: 'online',
          last_seen_at: nowIso,
        },
        {
          id: RUNTIME_CB_UUID,
          name: 'Codebuddy (Maple.local)',
          provider: 'codebuddy',
          runtime_mode: 'local',
          device_info: 'Maple.local · 2.161.2',
          status: cbOnline ? 'online' : 'offline',
          last_seen_at: cbOnline && !cbStale ? nowIso : staleIso,
        },
      ])
    }

    return new Response(`Unhandled fixture request: ${request.method} ${url.pathname}`, { status: 404 })
  }

  return {
    handler,
    get createdIssues() {
      return createdIssues
    },
    get createdComments() {
      return createdComments
    },
  }
}

test('health endpoint, role auth isolation, and token collision fail-closed matrix', async (t) => {
  const worker = await startConfiguredWorker(undefined, DEFAULT_BRIDGE_ENV)
  t.after(() => worker.close())

  const health = await fetch(new URL('/health', worker.url))
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: 'multica-muse-bridge' })

  // Cross-role tokens are rejected with 401
  assert.equal(
    (
      await fetch(new URL('/mcp/multica', worker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN}` },
      })
    ).status,
    401,
  )
  assert.equal(
    (
      await fetch(new URL('/mcp/muse', worker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN}` },
      })
    ).status,
    401,
  )
  assert.equal(
    (
      await fetch(new URL('/admin/status', worker.url), {
        headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN}` },
      })
    ).status,
    401,
  )
  // Unknown /mcp/* subpaths fail closed on base /mcp auth
  assert.equal(
    (
      await fetch(new URL('/mcp/unknown', worker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN}` },
      })
    ).status,
    401,
  )

  // Foreign Origin rejected with 403
  assert.equal(
    (
      await fetch(new URL('/mcp/multica', worker.url), {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN}`,
          Origin: 'https://evil.example',
        },
      })
    ).status,
    403,
  )

  // Missing dedicated tokens fail closed with 503
  const unconfigured = await startConfiguredWorker(undefined, {
    MCP_MUSE_TO_MULTICA_TOKEN: '',
    MCP_MULTICA_TO_MUSE_TOKEN: '',
    ADMIN_RECOVERY_TOKEN: '',
  })
  t.after(() => unconfigured.close())
  for (const [path, method] of [
    ['/mcp/multica', 'POST'],
    ['/mcp/muse', 'POST'],
    ['/admin/status', 'GET'],
  ] as const) {
    const res = await fetch(new URL(path, unconfigured.url), {
      method,
      headers: { Authorization: 'Bearer any-token' },
    })
    assert.equal(res.status, 503, `Expected 503 for unconfigured ${path}`)
  }

  // Token collision matrix fails closed with 503
  for (const collision of [
    { MCP_MULTICA_TO_MUSE_TOKEN: DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN },
    { MCP_MUSE_TO_MULTICA_TOKEN: DEFAULT_BRIDGE_ENV.MULTICA_PAT },
    { ADMIN_RECOVERY_TOKEN: 'MCP_ADMIN_TOKEN-test' },
  ]) {
    const collided = await startConfiguredWorker(undefined, { ...DEFAULT_BRIDGE_ENV, ...collision })
    t.after(() => collided.close())
    for (const path of ['/mcp/multica', '/mcp/muse', '/mcp']) {
      const res = await fetch(new URL(path, collided.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN}` },
      })
      assert.equal(res.status, 503, `Expected 503 on collision for ${path}`)
    }
  }
})

test('/mcp/multica exposes exact allowlisted tools and serves read tools accurately', async (t) => {
  const fixture = makeMulticaFixture()
  const worker = await startConfiguredWorker(fixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  const tools = (await client.listTools()).tools.map((tool) => tool.name).sort()
  assert.deepEqual(tools, [
    'add_issue_comment',
    'check_execution_readiness',
    'create_issue',
    'get_issue',
    'list_issues',
    'list_unread_inbox',
    'list_workspace_catalog',
  ])

  // list_issues (filtered)
  const listed = (await client.callTool({ name: 'list_issues', arguments: { status: 'in_progress', limit: 10 } }))
    .structuredContent
  assertRecord(listed)
  assert.equal(listed.total, 1)
  assert.equal(listed.total_exact, true)
  const issues = listed.issues as Array<Record<string, unknown>>
  assert.equal(issues.length, 1)
  assert.equal(issues[0].identifier, 'POLA-3')
  // Bidi control char stripped from title
  assert.equal(issues[0].title, 'multica与muse打通')

  // list_issues (search branch)
  const searched = (await client.callTool({ name: 'list_issues', arguments: { query: 'muse' } }))
    .structuredContent
  assertRecord(searched)
  assert.equal(searched.total_exact, false)
  assert.equal((searched.issues as unknown[]).length, 1)

  // get_issue by key (POLA-3)
  const detail = (await client.callTool({ name: 'get_issue', arguments: { issue_id: 'POLA-3' } }))
    .structuredContent
  assertRecord(detail)
  assert.equal(detail.id, ISSUE_UUID)
  assert.equal(detail.description_truncated, true)
  assert.equal(detail.partial, false)
  assert.equal((detail.pull_requests as Array<Record<string, unknown>>)[0].number, 2)
  assert.equal(
    (detail.recent_threads as Array<Record<string, unknown>>)[0].content,
    'Root comment summary',
  )

  // list_unread_inbox parses real InboxItemResponse and filters read items
  const inbox = (await client.callTool({ name: 'list_unread_inbox', arguments: { limit: 10 } }))
    .structuredContent
  assertRecord(inbox)
  const items = inbox.items as Array<Record<string, unknown>>
  assert.equal(items.length, 1)
  assert.equal(items[0].id, 'inbox-unread-1')
  assert.equal(items[0].body, 'PR ready for review')
  assert.equal(items[0].comment_id, THREAD_UUID)
  assert.equal(items[0].issue_status, 'in_review')
  assert.equal(items[0].severity, 'action_required')

  // list_workspace_catalog strips sensitive fields and archived agents
  const catalog = (await client.callTool({ name: 'list_workspace_catalog', arguments: {} }))
    .structuredContent
  assertRecord(catalog)
  const catalogJson = JSON.stringify(catalog)
  assert.doesNotMatch(catalogJson, /SECRET_PROMPT|SECRET_SYS_PROMPT|SECRET_MCP|SECRET_KEY|Archived Bot/)
  const catalogProjects = catalog.projects as Array<Record<string, unknown>>
  assert.equal(catalogProjects.length, 1)
  assert.equal(catalogProjects[0].title, 'Personal Website')
  assert.equal((catalog.agents as unknown[]).length, 4)
  assert.equal((catalog.squads as unknown[]).length, 1)
})

test('get_issue degrades gracefully when linked PRs or comments fail, and client blocks insecure config', async (t) => {
  const fixture = makeMulticaFixture({ failPrs: true, failComments: true })
  const worker = await startConfiguredWorker(fixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  const detail = (await client.callTool({ name: 'get_issue', arguments: { issue_id: ISSUE_UUID } }))
    .structuredContent
  assertRecord(detail)
  assert.equal(detail.partial, true)
  assert.equal((detail.warnings as string[]).length, 2)

  // Non-HTTPS API URL and missing PAT fail safely without leaking secrets
  for (const badEnv of [
    { MULTICA_API_BASE_URL: 'http://multica.test' },
    { MULTICA_API_BASE_URL: 'https://user:pass@multica.test' },
    { MULTICA_PAT: '' },
  ]) {
    const badWorker = await startConfiguredWorker(fixture.handler, { ...DEFAULT_BRIDGE_ENV, ...badEnv })
    t.after(() => badWorker.close())
    const badClient = await connect(
      new URL('/mcp/multica', badWorker.url),
      DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
    )
    t.after(() => badClient.close())
    const res = await badClient.callTool({ name: 'list_issues', arguments: {} })
    assert.equal(res.isError, true)
    assert.doesNotMatch(JSON.stringify(res.content), /mul_test_secret_token/)
  }
})

test('check_execution_readiness checks local runtimes, squad dual-runtime readiness, and missing members', async (t) => {
  // All online
  const onlineFixture = makeMulticaFixture({ codebuddyOnline: true })
  const onlineWorker = await startConfiguredWorker(onlineFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => onlineWorker.close())
  const onlineClient = await connect(
    new URL('/mcp/multica', onlineWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => onlineClient.close())

  const squadReady = (
    await onlineClient.callTool({
      name: 'check_execution_readiness',
      arguments: { squad_id: SQUAD_WEBSITE_UUID },
    })
  ).structuredContent
  assertRecord(squadReady)
  assert.equal(squadReady.maple_local_online, true)
  assert.equal(squadReady.ready_for_fast_execution, true)

  // Codebuddy offline -> Website Team NOT ready for fast execution (Reviewer blocked)
  const partialFixture = makeMulticaFixture({ codebuddyOnline: false })
  const partialWorker = await startConfiguredWorker(partialFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => partialWorker.close())
  const partialClient = await connect(
    new URL('/mcp/multica', partialWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => partialClient.close())

  const squadPartial = (
    await partialClient.callTool({
      name: 'check_execution_readiness',
      arguments: { issue_id: 'POLA-3' },
    })
  ).structuredContent
  assertRecord(squadPartial)
  assert.equal(squadPartial.maple_local_online, true)
  assert.equal(squadPartial.ready_for_fast_execution, false)
  assert.ok((squadPartial.warnings as string[]).some((w) => /Codebuddy|Reviewer/i.test(w)))

  // Agent on Antigravity (Mika) IS still ready even when Codebuddy is offline
  const mikaReady = (
    await partialClient.callTool({
      name: 'check_execution_readiness',
      arguments: { assignee_id: AGENT_MIKA_UUID },
    })
  ).structuredContent
  assertRecord(mikaReady)
  assert.equal(mikaReady.ready_for_fast_execution, true)

  // Missing squad member flags warning & ready_for_fast_execution: false
  const missingFixture = makeMulticaFixture({ missingSquadMember: true })
  const missingWorker = await startConfiguredWorker(missingFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => missingWorker.close())
  const missingClient = await connect(
    new URL('/mcp/multica', missingWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => missingClient.close())

  const squadMissing = (
    await missingClient.callTool({
      name: 'check_execution_readiness',
      arguments: { squad_id: SQUAD_WEBSITE_UUID },
    })
  ).structuredContent
  assertRecord(squadMissing)
  assert.equal(squadMissing.ready_for_fast_execution, false)
  assert.ok((squadMissing.warnings as string[]).length >= 1)
})

test('/mcp/multica write tools enforce backlog default, explicit todo, idempotency, and rate limit', async (t) => {
  const createdBodies: Record<string, unknown>[] = []
  const commentBodies: Array<{ issueId: string; body: Record<string, unknown> }> = []
  const fixture = makeMulticaFixture({
    onCreateIssue: (body) => createdBodies.push(body),
    onCreateComment: (issueId, body) => commentBodies.push({ issueId, body }),
  })
  const worker = await startConfiguredWorker(fixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  // Default status is backlog
  const created1 = (
    await client.callTool({
      name: 'create_issue',
      arguments: {
        title: 'Task from Muse',
        description: 'Details',
        assignee_id: SQUAD_WEBSITE_UUID,
        idempotency_key: 'create-key-1',
      },
    })
  ).structuredContent
  assertRecord(created1)
  assert.equal(created1.status, 'backlog')
  assert.equal(created1.deduplicated, false)
  assert.equal(createdBodies[0].assignee_type, 'squad')

  // Replay with same idempotency_key + same payload deduplicates without calling upstream
  const replay = (
    await client.callTool({
      name: 'create_issue',
      arguments: {
        title: 'Task from Muse',
        description: 'Details',
        assignee_id: SQUAD_WEBSITE_UUID,
        idempotency_key: 'create-key-1',
      },
    })
  ).structuredContent
  assertRecord(replay)
  assert.equal(replay.id, created1.id)
  assert.equal(replay.deduplicated, true)
  assert.equal(fixture.createdIssues, 1)

  // Replay with same key + different payload errors
  const conflict = await client.callTool({
    name: 'create_issue',
    arguments: {
      title: 'Different title',
      idempotency_key: 'create-key-1',
    },
  })
  assert.equal(conflict.isError, true)

  // Explicit status: "todo" allowed
  const todoIssue = (
    await client.callTool({
      name: 'create_issue',
      arguments: { title: 'Immediate task', status: 'todo', assignee_id: AGENT_MIKA_UUID },
    })
  ).structuredContent
  assertRecord(todoIssue)
  assert.equal(todoIssue.status, 'todo')
  assert.equal(createdBodies[1].assignee_type, 'agent')

  // Disallowed status rejected
  const badStatus = await client.callTool({
    name: 'create_issue',
    arguments: { title: 'Bad status', status: 'done' },
  })
  assert.equal(badStatus.isError, true)

  // add_issue_comment resolves key, rejects empty-after-sanitize, and deduplicates
  const emptyComment = await client.callTool({
    name: 'add_issue_comment',
    arguments: { issue_id: 'POLA-3', content: '\u200B\u202E   ' },
  })
  assert.equal(emptyComment.isError, true)

  const posted = (
    await client.callTool({
      name: 'add_issue_comment',
      arguments: {
        issue_id: 'POLA-3',
        parent_comment_id: THREAD_UUID,
        content: 'Maple approved PR #2',
        idempotency_key: 'comment-key-1',
      },
    })
  ).structuredContent
  assertRecord(posted)
  assert.equal(posted.issue_id, ISSUE_UUID)
  assert.equal(posted.parent_comment_id, THREAD_UUID)
  assert.equal(posted.deduplicated, false)
  assert.equal(commentBodies.length, 1)

  // Exhaust 10 writes/minute rate limit (3 writes already used: create1, todoIssue, posted)
  for (let i = 0; i < 7; i++) {
    const res = await client.callTool({
      name: 'add_issue_comment',
      arguments: { issue_id: ISSUE_UUID, content: `Update #${i}` },
    })
    assert.notEqual(res.isError, true)
  }
  const rateLimited = await client.callTool({
    name: 'add_issue_comment',
    arguments: { issue_id: ISSUE_UUID, content: 'Update #overflow' },
  })
  assert.equal(rateLimited.isError, true)
  assert.match(JSON.stringify(rateLimited.content), /rate limit/i)
})

test('/mcp/muse notifies side chat truthfully, deduplicates, guards PR URLs, and respects breaker + /admin rearm', async (t) => {
  const fixture = makeMulticaFixture()
  const worker = await startConfiguredWorker(fixture.handler, {
    ...DEFAULT_BRIDGE_ENV,
    CIRCUIT_BREAKER: JSON.stringify({
      enabled: true,
      maxAttempts: 2,
      maxAttemptsPerSource: 1,
      suppressReturns: true,
    }),
  })
  t.after(() => worker.close())

  const muse = await connect(
    new URL('/mcp/muse', worker.url),
    DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN,
  )
  t.after(() => muse.close())

  // Exact tool allowlist (NO rearm_delivery_breaker)
  assert.deepEqual((await muse.listTools()).tools.map((tool) => tool.name).sort(), [
    'check_muse_bridge_health',
    'get_muse_delivery_status',
    'notify_muse_sidechat',
  ])

  // Reject unsafe pr_url
  for (const badUrl of [
    'http://github.com/maple-qmp/repo/pull/1',
    'https://user:pass@github.com/maple-qmp/repo/pull/1',
    'https://localhost/pull/1',
    'https://maple.local/pull/1',
    'https://127.0.0.1/pull/1',
  ]) {
    const res = await muse.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'needs_signoff',
        issue_key: 'POLA-3',
        issue_id: ISSUE_UUID,
        title: 'Review PR',
        summary: 'Ready for review',
        action_needed: 'Confirm merge',
        pr_url: badUrl,
        no_callback_required: false,
      },
    })
    assert.equal(res.isError, true, `Expected rejection for pr_url=${badUrl}`)
  }

  // Enqueue valid notification -> truthful status: "queued"
  const notifyArgs = {
    event_type: 'needs_signoff',
    issue_key: 'POLA-3',
    issue_id: ISSUE_UUID,
    thread_id: THREAD_UUID,
    title: 'PR #2 ready for sign-off',
    summary: 'Phase 1 tests passed.\u202E',
    action_needed: 'Approve merge',
    pr_url: 'https://github.com/maple-qmp/multica-muse-bridge/pull/2',
    no_callback_required: false,
  }
  const sent = (await muse.callTool({ name: 'notify_muse_sidechat', arguments: notifyArgs }))
    .structuredContent
  assertRecord(sent)
  assert.equal(sent.status, 'queued')
  assert.equal(typeof sent.delivery_id, 'string')
  assert.equal(sent.side_chat_id, 'same-chat')
  assert.equal(sent.breaker_state, 'closed')

  // Duplicate call deduplicates
  const dup = (await muse.callTool({ name: 'notify_muse_sidechat', arguments: notifyArgs }))
    .structuredContent
  assertRecord(dup)
  assert.equal(dup.status, 'deduplicated')
  assert.equal(dup.delivery_id, sent.delivery_id)

  // Wait for DO alarm attempt to consume the single source budget -> breaker opens for multica
  await waitForAssertion(async () => {
    const status = (
      await muse.callTool({
        name: 'get_muse_delivery_status',
        arguments: { delivery_id: sent.delivery_id },
      })
    ).structuredContent
    assertRecord(status)
    assert.notEqual(status.state, 'queued')
  })

  // Next notification is suppressed due to source_open / breaker_open
  const blocked = (
    await muse.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        ...notifyArgs,
        summary: 'Second notification after breaker limit',
        no_callback_required: true,
      },
    })
  ).structuredContent
  assertRecord(blocked)
  assert.equal(blocked.status, 'breaker_open')

  // Health reports recent count and breaker state
  const health = (await muse.callTool({ name: 'check_muse_bridge_health', arguments: {} }))
    .structuredContent
  assertRecord(health)
  assert.equal(health.gadget_paired, true)
  assert.equal(health.side_chat_bound, true)
  assert.equal(typeof health.recent_1m_count, 'number')
  assert.ok((health.recent_1m_count as number) >= 2)

  // /admin/status and /admin/breaker/rearm allow human-only manual recovery
  const adminStatusRes = await fetch(new URL('/admin/status', worker.url), {
    headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}` },
  })
  assert.equal(adminStatusRes.status, 200)
  const adminStatus = (await adminStatusRes.json()) as {
    breaker: { generation: number }
  }
  assert.equal(adminStatus.breaker.generation, 1)

  const rearmRes = await fetch(new URL('/admin/breaker/rearm', worker.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expected_generation: 1 }),
  })
  assert.equal(rearmRes.status, 200)
  const rearmed = (await rearmRes.json()) as { ok: boolean; status: { generation: number; state: string } }
  assert.equal(rearmed.ok, true)
  assert.equal(rearmed.status.generation, 2)
  assert.equal(rearmed.status.state, 'closed')

  // /admin/settings-link issues a 10-minute browser link
  const settingsLinkRes = await fetch(new URL('/admin/settings-link', worker.url), {
    method: 'POST',
    headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}` },
  })
  assert.equal(settingsLinkRes.status, 200)
  const settingsLink = (await settingsLinkRes.json()) as { url: string; expires_at: string }
  assert.match(settingsLink.url, /\/v1\/setup\/settings\/[0-9a-f]{64}$/)
})

test('check_muse_bridge_health warns when CIRCUIT_BREAKER is disabled and isolates delivery status by source', async (t) => {
  const worker = await startConfiguredWorker(undefined, {
    ...DEFAULT_BRIDGE_ENV,
    CIRCUIT_BREAKER: undefined,
  })
  t.after(() => worker.close())

  const muse = await connect(
    new URL('/mcp/muse', worker.url),
    DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN,
  )
  t.after(() => muse.close())

  const health = (await muse.callTool({ name: 'check_muse_bridge_health', arguments: {} }))
    .structuredContent
  assertRecord(health)
  assert.equal(health.breaker_state, 'disabled')
  assert.ok((health.warnings as string[]).some((w) => /circuit breaker/i.test(w)))

  // Custom webhook receipt cannot be inspected via /mcp/muse get_muse_delivery_status
  const customHook = await fetch(new URL('/v1/hooks/custom', worker.url), {
    method: 'POST',
    headers: { Authorization: 'Bearer HOOK_TOKEN-test', 'X-Event-Type': 'opened' },
    body: 'non-multica event',
  })
  assert.equal(customHook.status, 202)
  const customReceipt = (await customHook.json()) as { id: string }

  const foreignDelivery = await muse.callTool({
    name: 'get_muse_delivery_status',
    arguments: { delivery_id: customReceipt.id },
  })
  assert.equal(foreignDelivery.isError, true)
})

test('upstream 401/500/redirect errors, auto payload-hash dedup, notify rate limit, and admin origin/setup checks', async (t) => {
  // Upstream 401, 500, and 302 redirect refusal never leak MULTICA_PAT
  for (const status of [401, 500, 302]) {
    const errWorker = await startConfiguredWorker(
      () =>
        status === 302
          ? new Response(null, { status: 302, headers: { Location: 'https://evil.example/steal' } })
          : Response.json({ error: 'Upstream failure' }, { status }),
      DEFAULT_BRIDGE_ENV,
    )
    t.after(() => errWorker.close())
    const client = await connect(
      new URL('/mcp/multica', errWorker.url),
      DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
    )
    t.after(() => client.close())
    const res = await client.callTool({ name: 'list_issues', arguments: {} })
    assert.equal(res.isError, true)
    assert.doesNotMatch(JSON.stringify(res.content), /mul_test_secret_token/)
  }

  // Auto payload-hash dedup when idempotency_key is omitted
  const fixture = makeMulticaFixture()
  const worker = await startConfiguredWorker(fixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => worker.close())
  const multicaClient = await connect(
    new URL('/mcp/multica', worker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => multicaClient.close())

  const autoFirst = (
    await multicaClient.callTool({
      name: 'create_issue',
      arguments: { title: 'Auto-dedup task', description: 'Same body' },
    })
  ).structuredContent
  assertRecord(autoFirst)
  assert.equal(autoFirst.deduplicated, false)

  const autoSecond = (
    await multicaClient.callTool({
      name: 'create_issue',
      arguments: { title: 'Auto-dedup task', description: 'Same body' },
    })
  ).structuredContent
  assertRecord(autoSecond)
  assert.equal(autoSecond.id, autoFirst.id)
  assert.equal(autoSecond.deduplicated, true)
  assert.equal(fixture.createdIssues, 1)

  // /mcp/muse ingress rate limit (10/min) returns truthful status: "rate_limited"
  const museClient = await connect(
    new URL('/mcp/muse', worker.url),
    DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN,
  )
  t.after(() => museClient.close())

  for (let i = 0; i < 10; i++) {
    const queued = (
      await museClient.callTool({
        name: 'notify_muse_sidechat',
        arguments: {
          event_type: 'digest',
          issue_key: 'POLA-3',
          issue_id: ISSUE_UUID,
          title: `Digest #${i}`,
          summary: `Digest summary #${i}`,
          action_needed: 'FYI only',
          no_callback_required: true,
        },
      })
    ).structuredContent
    assertRecord(queued)
    assert.equal(queued.status, 'queued')
  }
  const limited = (
    await museClient.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'digest',
        issue_key: 'POLA-3',
        issue_id: ISSUE_UUID,
        title: 'Digest #overflow',
        summary: 'Digest summary #overflow',
        action_needed: 'FYI only',
        no_callback_required: true,
      },
    })
  ).structuredContent
  assertRecord(limited)
  assert.equal(limited.status, 'rate_limited')
  assert.equal(limited.delivery_id, null)

  // /admin/breaker/rearm rejects foreign Origin and invalid generation
  const foreignRearm = await fetch(new URL('/admin/breaker/rearm', worker.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}`,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expected_generation: 1 }),
  })
  assert.equal(foreignRearm.status, 403)

  // /admin/setup-link returns 409 when already paired, and 200 with link when unpaired
  const alreadyPaired = await fetch(new URL('/admin/setup-link', worker.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ session_id: 'multica-ops-chat' }),
  })
  assert.equal(alreadyPaired.status, 409)

  const unpaired = await startWorker(undefined, {
    ...DEFAULT_BRIDGE_ENV,
    MUSE_NODE_ID: undefined,
    MUSE_REFRESH_TOKEN: undefined,
  })
  t.after(() => unpaired.close())
  const setupLinkRes = await fetch(new URL('/admin/setup-link', unpaired.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ session_id: 'multica-ops-chat' }),
  })
  assert.equal(setupLinkRes.status, 200)
  const setupLink = (await setupLinkRes.json()) as { url: string; session_id: string }
  assert.match(setupLink.url, /\/v1\/setup\/browser\/[0-9a-f]{64}$/)
  assert.equal(setupLink.session_id, 'multica-ops-chat')
})

test('review regressions: PR object/array/malformed shapes, stale heartbeat readiness, omitted inbox read flag, and concurrent write reservation', async (t) => {
  // B2: bare-array fallback still works AND malformed shape records warning + partial: true
  const arrayFixture = makeMulticaFixture({ prShape: 'array' })
  const arrayWorker = await startConfiguredWorker(arrayFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => arrayWorker.close())
  const arrayClient = await connect(
    new URL('/mcp/multica', arrayWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => arrayClient.close())
  const arrayDetail = (
    await arrayClient.callTool({ name: 'get_issue', arguments: { issue_id: ISSUE_UUID } })
  ).structuredContent
  assertRecord(arrayDetail)
  assert.equal(arrayDetail.partial, false)
  assert.equal((arrayDetail.pull_requests as Array<Record<string, unknown>>)[0].mergeable_state, 'clean')

  const malformedFixture = makeMulticaFixture({ prShape: 'malformed' })
  const malformedWorker = await startConfiguredWorker(malformedFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => malformedWorker.close())
  const malformedClient = await connect(
    new URL('/mcp/multica', malformedWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => malformedClient.close())
  const malformedDetail = (
    await malformedClient.callTool({ name: 'get_issue', arguments: { issue_id: ISSUE_UUID } })
  ).structuredContent
  assertRecord(malformedDetail)
  assert.equal(malformedDetail.partial, true)
  assert.ok((malformedDetail.warnings as string[]).some((w) => /pull-request/i.test(w)))

  // M3: runtime with status=online but stale heartbeat (>90s) is NOT ready unless threshold raised
  const staleFixture = makeMulticaFixture({ codebuddyOnline: true, codebuddyStale: true })
  const staleWorker = await startConfiguredWorker(staleFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => staleWorker.close())
  const staleClient = await connect(
    new URL('/mcp/multica', staleWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => staleClient.close())

  const staleSquad = (
    await staleClient.callTool({
      name: 'check_execution_readiness',
      arguments: { squad_id: SQUAD_WEBSITE_UUID },
    })
  ).structuredContent
  assertRecord(staleSquad)
  assert.equal(staleSquad.ready_for_fast_execution, false)
  assert.ok((staleSquad.warnings as string[]).some((w) => /stale/i.test(w)))

  const relaxedSquad = (
    await staleClient.callTool({
      name: 'check_execution_readiness',
      arguments: { squad_id: SQUAD_WEBSITE_UUID, max_heartbeat_age_sec: 1200 },
    })
  ).structuredContent
  assertRecord(relaxedSquad)
  assert.equal(relaxedSquad.ready_for_fast_execution, true)

  // M4: inbox item omitting `read` field is treated as unread
  const omittedReadWorker = await startConfiguredWorker(
    (req) => {
      if (new URL(req.url).pathname === '/api/inbox') {
        return Response.json([
          {
            id: 'inbox-omitted-read',
            type: 'mention',
            severity: 'action_required',
            issue_id: ISSUE_UUID,
            issue_identifier: 'POLA-3',
            title: 'Unread without explicit read flag',
            body: 'Check this',
            archived: false,
            created_at: new Date().toISOString(),
            issue_status: 'blocked',
          },
        ])
      }
      return new Response(null, { status: 404 })
    },
    DEFAULT_BRIDGE_ENV,
  )
  t.after(() => omittedReadWorker.close())
  const inboxClient = await connect(
    new URL('/mcp/multica', omittedReadWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => inboxClient.close())
  const inboxRes = (await inboxClient.callTool({ name: 'list_unread_inbox', arguments: {} }))
    .structuredContent
  assertRecord(inboxRes)
  assert.equal((inboxRes.items as unknown[]).length, 1)

  // M2: concurrent duplicate create_issue calls only trigger ONE upstream POST, and failed POST releases reservation
  let releasePost!: () => void
  const gate = new Promise<void>((resolve) => {
    releasePost = resolve
  })
  const concFixture = makeMulticaFixture({ delayCreateIssue: gate })
  const concWorker = await startConfiguredWorker(concFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => concWorker.close())
  const c1 = await connect(
    new URL('/mcp/multica', concWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  const c2 = await connect(
    new URL('/mcp/multica', concWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => Promise.all([c1.close(), c2.close()]))

  const reqArgs = { title: 'Concurrent create', idempotency_key: 'conc-key-1' }
  const p1 = c1.callTool({ name: 'create_issue', arguments: reqArgs })
  const p2 = c2.callTool({ name: 'create_issue', arguments: reqArgs })
  await new Promise((r) => setTimeout(r, 60))
  releasePost()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(concFixture.createdIssues, 1)
  const errors = [r1, r2].filter((r) => r.isError)
  const successes = [r1, r2].filter((r) => !r.isError)
  assert.equal(successes.length, 1)
  assert.equal(errors.length, 1)
  assert.match(JSON.stringify(errors[0].content), /in progress/i)

  // Failed first POST aborts reservation so retry with same idempotency_key succeeds
  const retryFixture = makeMulticaFixture({ failFirstCreateIssue: true })
  const retryWorker = await startConfiguredWorker(retryFixture.handler, DEFAULT_BRIDGE_ENV)
  t.after(() => retryWorker.close())
  const retryClient = await connect(
    new URL('/mcp/multica', retryWorker.url),
    DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
  )
  t.after(() => retryClient.close())

  const firstAttempt = await retryClient.callTool({
    name: 'create_issue',
    arguments: { title: 'Retryable task', idempotency_key: 'retry-key-1' },
  })
  assert.equal(firstAttempt.isError, true)
  const secondAttempt = await retryClient.callTool({
    name: 'create_issue',
    arguments: { title: 'Retryable task', idempotency_key: 'retry-key-1' },
  })
  assert.notEqual(secondAttempt.isError, true)
  assert.equal(retryFixture.createdIssues, 1)
})

test('list_workspace_catalog prefers project title, falls back to name, filters archived, and handles wrapped projects', async (t) => {
  const makeCatalogWorker = async (projectsResponse: unknown) => {
    const worker = await startConfiguredWorker((req) => {
      const { pathname } = new URL(req.url)
      if (pathname === '/api/projects') return Response.json(projectsResponse)
      if (pathname === '/api/agents' || pathname === '/api/squads') return Response.json([])
      return new Response(null, { status: 404 })
    }, DEFAULT_BRIDGE_ENV)
    t.after(() => worker.close())
    const client = await connect(
      new URL('/mcp/multica', worker.url),
      DEFAULT_BRIDGE_ENV.MCP_MUSE_TO_MULTICA_TOKEN,
    )
    t.after(() => client.close())
    const res = (await client.callTool({ name: 'list_workspace_catalog', arguments: {} }))
      .structuredContent
    assertRecord(res)
    return res.projects as Array<Record<string, unknown>>
  }

  const projects = await makeCatalogWorker([
    {
      id: '22222222-1111-4111-8111-111111111111',
      title: 'Multica\u202E-Muse Bridge',
      status: 'in_progress',
      priority: 'high',
      issue_count: 5,
      done_count: 1,
      archived_at: null,
    },
    {
      id: '22222222-1111-4111-8111-222222222222',
      title: 'Canonical Title',
      name: 'Legacy Name',
      status: 'in_progress',
    },
    {
      id: '22222222-1111-4111-8111-333333333333',
      name: 'Name Only Fallback',
      status: 'todo',
    },
    {
      id: '22222222-1111-4111-8111-444444444444',
      title: '  \u200B\u202E  ',
      name: 'Whitespace Title Fallback',
      status: 'todo',
    },
    {
      id: '22222222-1111-4111-8111-555555555555',
      title: 'Archived Project',
      archived_at: '2026-11-28T00:00:00Z',
    },
  ])

  assert.deepEqual(
    projects.map((p) => ({ id: p.id, title: p.title })),
    [
      { id: '22222222-1111-4111-8111-111111111111', title: 'Multica-Muse Bridge' },
      { id: '22222222-1111-4111-8111-222222222222', title: 'Canonical Title' },
      { id: '22222222-1111-4111-8111-333333333333', title: 'Name Only Fallback' },
      { id: '22222222-1111-4111-8111-444444444444', title: 'Whitespace Title Fallback' },
    ],
  )

  const wrappedProjects = await makeCatalogWorker({
    projects: [
      {
        id: '22222222-1111-4111-8111-666666666666',
        title: 'Wrapped Project',
        status: 'in_progress',
      },
    ],
  })
  assert.equal(wrappedProjects.length, 1)
  assert.equal(wrappedProjects[0].title, 'Wrapped Project')
})

test('/mcp/muse windowed circuit breaker exposes window metadata, auto-recovers after window expiry, and supports manual rearm', async (t) => {
  const fixture = makeMulticaFixture()
  const worker = await startConfiguredWorker(fixture.handler, {
    ...DEFAULT_BRIDGE_ENV,
    CIRCUIT_BREAKER: JSON.stringify({
      enabled: true,
      maxAttempts: 2,
      maxAttemptsPerSource: 1,
      windowSeconds: 1,
      suppressReturns: true,
    }),
  })
  t.after(() => worker.close())

  const muse = await connect(
    new URL('/mcp/muse', worker.url),
    DEFAULT_BRIDGE_ENV.MCP_MULTICA_TO_MUSE_TOKEN,
  )
  t.after(() => muse.close())

  // First notification delivers and consumes source budget (1/1)
  const first = (
    await muse.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'digest',
        issue_key: 'POLA-20',
        issue_id: ISSUE_UUID,
        title: 'Windowed test #1',
        summary: 'First notification in window 1',
        action_needed: 'FYI only',
        no_callback_required: true,
      },
    })
  ).structuredContent
  assertRecord(first)
  assert.equal(first.status, 'queued')

  await waitForAssertion(async () => {
    const status = (
      await muse.callTool({
        name: 'get_muse_delivery_status',
        arguments: { delivery_id: first.delivery_id },
      })
    ).structuredContent
    assertRecord(status)
    assert.notEqual(status.state, 'queued')
  })

  // Before 1s window expires, source is exhausted and health reports window metadata
  const blocked = (
    await muse.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'digest',
        issue_key: 'POLA-20',
        issue_id: ISSUE_UUID,
        title: 'Windowed test #2 (blocked)',
        summary: 'Second notification before window expires',
        action_needed: 'FYI only',
        no_callback_required: true,
      },
    })
  ).structuredContent
  assertRecord(blocked)
  assert.equal(blocked.status, 'breaker_open')

  const openHealth = (await muse.callTool({ name: 'check_muse_bridge_health', arguments: {} }))
    .structuredContent
  assertRecord(openHealth)
  assert.equal(openHealth.breaker_state, 'open')
  assert.equal(openHealth.breaker_window_seconds, 1)
  assert.equal(openHealth.breaker_multica_attempts, 1)
  assert.equal(openHealth.breaker_multica_limit, 1)
  assert.equal(typeof openHealth.breaker_window_reset_at, 'string')
  assert.ok((openHealth.warnings as string[]).some((w) => /auto-resets at/i.test(w)))

  // After the 1-second window expires, health and /admin/status automatically recover
  await new Promise((r) => setTimeout(r, 1150))
  const recoveredHealth = (
    await muse.callTool({ name: 'check_muse_bridge_health', arguments: {} })
  ).structuredContent
  assertRecord(recoveredHealth)
  assert.equal(recoveredHealth.breaker_state, 'closed')
  assert.equal(recoveredHealth.breaker_generation, 2)
  assert.equal(recoveredHealth.breaker_remaining, 2)
  assert.equal(recoveredHealth.breaker_multica_attempts, 0)
  assert.equal(recoveredHealth.breaker_window_reset_at, null)

  const adminStatusRes = await fetch(new URL('/admin/status', worker.url), {
    headers: { Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}` },
  })
  assert.equal(adminStatusRes.status, 200)
  const adminStatus = (await adminStatusRes.json()) as {
    breaker: { generation: number; remaining: number; windowSeconds: number; sourceAttempts: Record<string, number> }
  }
  assert.equal(adminStatus.breaker.generation, 2)
  assert.equal(adminStatus.breaker.remaining, 2)
  assert.equal(adminStatus.breaker.windowSeconds, 1)
  assert.deepEqual(adminStatus.breaker.sourceAttempts, {})

  // A new notification in generation 2 succeeds and can also be manually rearmed before expiry
  const second = (
    await muse.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'digest',
        issue_key: 'POLA-20',
        issue_id: ISSUE_UUID,
        title: 'Windowed test #3 (after reset)',
        summary: 'Notification in fresh window 2',
        action_needed: 'FYI only',
        no_callback_required: true,
      },
    })
  ).structuredContent
  assertRecord(second)
  assert.equal(second.status, 'queued')

  await waitForAssertion(async () => {
    const status = (
      await muse.callTool({
        name: 'get_muse_delivery_status',
        arguments: { delivery_id: second.delivery_id },
      })
    ).structuredContent
    assertRecord(status)
    assert.notEqual(status.state, 'queued')
  })

  const rearmRes = await fetch(new URL('/admin/breaker/rearm', worker.url), {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${DEFAULT_BRIDGE_ENV.ADMIN_RECOVERY_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ expected_generation: 2 }),
  })
  assert.equal(rearmRes.status, 200)
  const rearmed = (await rearmRes.json()) as {
    ok: boolean
    status: { generation: number; remaining: number; state: string }
  }
  assert.equal(rearmed.ok, true)
  assert.equal(rearmed.status.generation, 3)
  assert.equal(rearmed.status.remaining, 2)
  assert.equal(rearmed.status.state, 'closed')
})

