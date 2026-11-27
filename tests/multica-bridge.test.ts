import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { connect } from './mcp-client.ts'
import { openSettings } from './settings-client.ts'
import { startConfiguredWorker, waitForAssertion } from './worker.ts'

const WORKSPACE_ID = '0f225ccd-f781-4f1d-945a-d7dcb6315bad'
const MUSE_TO_MULTICA_TOKEN = 'MCP_MUSE_TO_MULTICA_TOKEN-test'
const MULTICA_TO_MUSE_TOKEN = 'MCP_MULTICA_TO_MUSE_TOKEN-test'

const MIKA_ID = '8dcf43bf-fbc9-4d06-9647-17425c3311db'
const ENGINEER_ID = '9013fd02-e706-4939-ac45-b19f367c8613'
const REVIEWER_ID = 'b8c1d286-d43e-4860-afc0-ddefe8ba2875'
const LEAD_ID = 'c69580f9-f576-4aa3-b83d-41b65482786a'
const SQUAD_ID = '4be16a5b-e059-4ea4-8c3b-3fb52cd3573d'
const PROJECT_ID = '11111111-1111-4111-8111-111111111111'
const ISSUE_ID = '01a21a14-a7da-7eba-a403-27a3cb61ac53'
const COMMENT_ID = '01a21ba5-fd0c-711a-a4bd-de01c3d225f4'
const ANTIGRAVITY_ID = 'b1e233ff-4583-4b2e-93d5-492895c3bb96'
const CODEBUDDY_ID = '5fdc469e-ab62-4bec-be34-d80494ab6330'

function assertRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value))
}

function baseOverrides(extra: Record<string, string | undefined> = {}) {
  return {
    MCP_MUSE_TO_MULTICA_TOKEN: MUSE_TO_MULTICA_TOKEN,
    MCP_MULTICA_TO_MUSE_TOKEN: MULTICA_TO_MUSE_TOKEN,
    MULTICA_API_BASE_URL: 'https://multica.test',
    MULTICA_APP_URL: 'https://app.multica.test',
    MULTICA_WORKSPACE_ID: WORKSPACE_ID,
    MULTICA_PAT: 'mul_test_secret_pat',
    ...extra,
  }
}

test('health endpoint, base /mcp regression, and strict bearer token isolation', async (t) => {
  const worker = await startConfiguredWorker(undefined, baseOverrides())
  t.after(() => worker.close())

  const health = await fetch(new URL('/health', worker.url))
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: 'multica-muse-bridge' })

  // Base /mcp still works for MCP_ADMIN_TOKEN and MCP_TOKEN, and rejects unauthenticated subpaths with 401.
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  const reader = await connect(new URL('/mcp', worker.url), 'MCP_TOKEN-test')
  t.after(() => Promise.all([admin.close(), reader.close()]))
  assert.ok((await admin.listTools()).tools.some((tool) => tool.name === 'create_browser_setup_link'))
  assert.ok((await reader.listTools()).tools.some((tool) => tool.name === 'get_setup_status'))

  const unauthSubpath = await fetch(new URL('/mcp/anything', worker.url), { method: 'POST' })
  assert.equal(unauthSubpath.status, 401)

  for (const path of ['/mcp/multica', '/mcp/muse']) {
    const missing = await fetch(new URL(path, worker.url), { method: 'POST' })
    assert.equal(missing.status, 401)
    const wrong = await fetch(new URL(path, worker.url), {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token' },
    })
    assert.equal(wrong.status, 401)
  }

  // Cross-role tokens are rejected.
  assert.equal(
    (
      await fetch(new URL('/mcp/muse', worker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${MUSE_TO_MULTICA_TOKEN}` },
      })
    ).status,
    401,
  )
  assert.equal(
    (
      await fetch(new URL('/mcp/multica', worker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${MULTICA_TO_MUSE_TOKEN}` },
      })
    ).status,
    401,
  )

  for (const token of [MUSE_TO_MULTICA_TOKEN, MULTICA_TO_MUSE_TOKEN]) {
    const onAdminMcp = await fetch(new URL('/mcp', worker.url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(onAdminMcp.status, 401)
  }

  // Token collision matrix across bridge, admin, and webhook tokens returns 503.
  const collisionPairs: Record<string, string>[] = [
    { MCP_MULTICA_TO_MUSE_TOKEN: MUSE_TO_MULTICA_TOKEN },
    { MCP_MUSE_TO_MULTICA_TOKEN: 'MCP_ADMIN_TOKEN-test' },
    { MCP_MULTICA_TO_MUSE_TOKEN: 'HOOK_TOKEN-test' },
  ]
  for (const overrides of collisionPairs) {
    const collisionWorker = await startConfiguredWorker(undefined, baseOverrides(overrides))
    t.after(() => collisionWorker.close())
    for (const [path, token] of [
      ['/mcp', 'MCP_ADMIN_TOKEN-test'],
      ['/mcp/multica', overrides.MCP_MUSE_TO_MULTICA_TOKEN ?? MUSE_TO_MULTICA_TOKEN],
      ['/mcp/muse', overrides.MCP_MULTICA_TO_MUSE_TOKEN ?? MULTICA_TO_MUSE_TOKEN],
    ] as const) {
      const res = await fetch(new URL(path, collisionWorker.url), {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      assert.equal(res.status, 503, `${path} should fail closed with 503 on token collision`)
    }
  }
})

test('/mcp/multica handles real wire schemas, partial errors, config validation, and error mapping', async (t) => {
  let prShouldFail = false
  let upstreamStatusOverride: number | null = null
  const capturedRequests: { method: string; path: string; auth: string | null; workspace: string | null }[] = []

  const worker = await startConfiguredWorker(async (req) => {
    const url = new URL(req.url)
    capturedRequests.push({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      auth: req.headers.get('Authorization'),
      workspace: req.headers.get('X-Workspace-ID'),
    })

    if (upstreamStatusOverride !== null) {
      return Response.json({ error: 'Upstream failure' }, { status: upstreamStatusOverride })
    }

    if (url.pathname === '/api/issues' && req.method === 'GET') {
      return Response.json({
        total: 1,
        issues: [
          {
            id: ISSUE_ID,
            identifier: 'POLA-3',
            title: 'multica与muse打通',
            status: 'in_progress',
            priority: 'high',
            assignee_type: 'agent',
            assignee_id: MIKA_ID,
            project_id: PROJECT_ID,
            updated_at: '2026-11-27T08:00:00Z',
          },
        ],
      })
    }

    if (url.pathname === '/api/issues/search' && req.method === 'GET') {
      return Response.json({
        issues: [
          {
            id: ISSUE_ID,
            identifier: 'POLA-3',
            title: 'multica与muse打通',
            status: 'in_progress',
            priority: 'high',
            project_id: PROJECT_ID,
          },
          {
            id: '77777777-7777-4777-8777-777777777777',
            identifier: 'POLA-8',
            title: 'Closed match',
            status: 'done',
            priority: 'low',
            project_id: PROJECT_ID,
          },
        ],
      })
    }

    if (url.pathname === `/api/issues/${ISSUE_ID}` && req.method === 'GET') {
      return Response.json({
        id: ISSUE_ID,
        identifier: 'POLA-3',
        title: 'multica与muse打通',
        status: 'in_progress',
        priority: 'high',
        assignee_type: 'agent',
        assignee_id: MIKA_ID,
        project_id: PROJECT_ID,
        description: 'Line one\n' + 'x'.repeat(4200),
        updated_at: '2026-11-27T08:00:00Z',
      })
    }

    if (url.pathname === `/api/issues/${ISSUE_ID}/pull-requests` && req.method === 'GET') {
      if (prShouldFail) return Response.json({ error: 'PR sync unavailable' }, { status: 500 })
      return Response.json({
        pull_requests: [
          {
            number: 1,
            title: 'POLA-3: bridge',
            html_url: 'https://github.com/maple-qmp/multica-muse-bridge/pull/1',
            state: 'open',
            checks_conclusion: 'passed',
            mergeable_state: 'clean',
          },
        ],
      })
    }

    if (url.pathname === `/api/issues/${ISSUE_ID}/comments` && req.method === 'GET') {
      return Response.json([
        {
          id: COMMENT_ID,
          author_type: 'member',
          author_id: 'cd23cbdd-fcda-452b-8068-62f44c571d56',
          content: '确认 开干',
          reply_count: 2,
          created_at: '2026-11-27T09:00:00Z',
          last_activity_at: '2026-11-27T09:05:00Z',
        },
      ])
    }

    if (url.pathname === '/api/inbox' && req.method === 'GET') {
      // Matches verified Go InboxItemResponse wire fields
      return Response.json([
        {
          id: '22222222-2222-4222-8222-222222222222',
          type: 'status_changed',
          severity: 'info',
          title: 'POLA-3 in_review',
          body: 'Ready for sign-off on PR #1',
          issue_id: ISSUE_ID,
          issue_identifier: 'POLA-3',
          issue_status: 'in_review',
          issue_priority: 'high',
          actor_type: 'agent',
          actor_id: LEAD_ID,
          details: { comment_id: COMMENT_ID },
          read: false,
          created_at: '2026-11-27T09:10:00Z',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          type: 'mentioned',
          title: 'Old read item',
          body: 'Already read',
          issue_id: ISSUE_ID,
          issue_identifier: 'POLA-3',
          actor_type: 'member',
          actor_id: 'cd23cbdd-fcda-452b-8068-62f44c571d56',
          read: true,
          created_at: '2026-11-26T09:10:00Z',
        },
      ])
    }

    if (url.pathname === '/api/projects' && req.method === 'GET') {
      return Response.json({
        projects: [{ id: PROJECT_ID, name: 'Personal Website', status: 'active', description: 'Site' }],
      })
    }

    if (url.pathname === '/api/agents' && req.method === 'GET') {
      return Response.json([
        {
          id: MIKA_ID,
          name: 'Mika',
          description: 'Chief of Staff',
          status: 'idle',
          runtime_id: ANTIGRAVITY_ID,
          runtime_bound: true,
          instructions: 'SECRET_SYSTEM_PROMPT',
          custom_env: { SECRET_KEY: 'must-never-leak' },
          mcp_config: { token: 'must-never-leak' },
        },
        {
          id: '44444444-4444-4444-8444-444444444444',
          name: 'Archived Agent',
          archived_at: '2026-11-01T00:00:00Z',
        },
      ])
    }

    if (url.pathname === '/api/squads' && req.method === 'GET') {
      return Response.json([
        {
          id: SQUAD_ID,
          name: 'Website Team',
          description: 'Website build and review squad',
          leader_id: LEAD_ID,
          member_preview: [
            { member_id: LEAD_ID, member_type: 'agent', role: 'leader' },
            { member_id: ENGINEER_ID, member_type: 'agent', role: 'engineer' },
            { member_id: REVIEWER_ID, member_type: 'agent', role: 'reviewer' },
          ],
        },
      ])
    }

    return new Response('Not mocked: ' + url.pathname, { status: 404 })
  }, baseOverrides())
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), MUSE_TO_MULTICA_TOKEN)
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

  const listed = (await client.callTool({ name: 'list_issues', arguments: { status: 'in_progress' } })).structuredContent
  assertRecord(listed)
  assert.equal(listed.total, 1)
  assert.equal(listed.total_exact, true)

  const filteredSearch = (
    await client.callTool({
      name: 'list_issues',
      arguments: { query: 'POLA', project_id: PROJECT_ID, status: 'in_progress' },
    })
  ).structuredContent
  assertRecord(filteredSearch)
  assert.equal(filteredSearch.total, 1)
  assert.equal(filteredSearch.total_exact, false)
  assert.ok(capturedRequests.some((r) => r.path.includes('/api/issues/search?') && r.path.includes(`project_id=${PROJECT_ID}`)))

  const issue = (await client.callTool({ name: 'get_issue', arguments: { issue_id: 'POLA-3' } })).structuredContent
  assertRecord(issue)
  assert.equal(issue.id, ISSUE_ID)
  assert.equal(issue.description_truncated, true)
  assert.equal(issue.partial, false)
  assert.deepEqual(issue.warnings, [])

  prShouldFail = true
  const partialIssue = (await client.callTool({ name: 'get_issue', arguments: { issue_id: ISSUE_ID } })).structuredContent
  assertRecord(partialIssue)
  assert.equal(partialIssue.partial, true)
  assert.match((partialIssue.warnings as string[])[0], /pull requests/i)
  prShouldFail = false

  const inboxRes = (await client.callTool({ name: 'list_unread_inbox', arguments: {} })).structuredContent
  assertRecord(inboxRes)
  assert.equal(inboxRes.unread_total, 1)
  const item = (inboxRes.items as Record<string, unknown>[])[0]
  assert.equal(item.summary, 'Ready for sign-off on PR #1')
  assert.equal(item.actor, `agent:${LEAD_ID}`)
  assert.equal(item.issue_status, 'in_review')
  assert.equal(item.comment_id, COMMENT_ID)

  const catalog = (await client.callTool({ name: 'list_workspace_catalog' })).structuredContent
  assertRecord(catalog)
  const serialized = JSON.stringify(catalog)
  assert.ok(!serialized.includes('must-never-leak'))
  assert.ok(!serialized.includes('SECRET_SYSTEM_PROMPT'))

  // Upstream 401 and 500 error mapping without leaking MULTICA_PAT.
  for (const status of [401, 500]) {
    upstreamStatusOverride = status
    const res = await client.callTool({ name: 'list_issues', arguments: {} })
    assert.equal(res.isError, true)
    const msg = JSON.stringify(res.content)
    assert.match(msg, new RegExp(`Multica API error \\(${status}\\)`))
    assert.ok(!msg.includes('mul_test_secret_pat'))
  }
  upstreamStatusOverride = null

  // Missing MULTICA_PAT and insecure http:// MULTICA_API_BASE_URL fail cleanly with 503.
  for (const badOverrides of [{ MULTICA_PAT: '' }, { MULTICA_API_BASE_URL: 'http://api.multica.ai' }]) {
    const badWorker = await startConfiguredWorker(undefined, baseOverrides(badOverrides))
    t.after(() => badWorker.close())
    const badClient = await connect(new URL('/mcp/multica', badWorker.url), MUSE_TO_MULTICA_TOKEN)
    t.after(() => badClient.close())
    const errRes = await badClient.callTool({ name: 'list_issues', arguments: {} })
    assert.equal(errRes.isError, true)
    assert.match(JSON.stringify(errRes.content), /503/)
  }
})

test('check_execution_readiness handles issue_id, workspace mode, runtime_mode local, missing squad members, and 404', async (t) => {
  let codebuddyState: { status: string; seen: string } = {
    status: 'online',
    seen: new Date(Date.now() - 10_000).toISOString(),
  }
  let includeUnboundAgent = false
  let includeMissingSquadMember = false

  const worker = await startConfiguredWorker(async (req) => {
    const url = new URL(req.url)
    if (url.pathname === `/api/issues/${ISSUE_ID}`) {
      return Response.json({
        id: ISSUE_ID,
        identifier: 'POLA-3',
        title: 'Bridge',
        status: 'in_progress',
        assignee_type: 'squad',
        assignee_id: SQUAD_ID,
      })
    }
    if (url.pathname === '/api/runtimes') {
      return Response.json([
        {
          id: ANTIGRAVITY_ID,
          name: 'Custom Workstation',
          provider: 'antigravity',
          device_info: 'renamed-host · 1.5.15',
          runtime_mode: 'local',
          status: 'online',
          last_seen_at: new Date(Date.now() - 15_000).toISOString(),
        },
        {
          id: CODEBUDDY_ID,
          name: 'Codebuddy (Maple.local)',
          provider: 'codebuddy',
          device_info: 'Maple.local · 2.161.2',
          runtime_mode: 'local',
          status: codebuddyState.status,
          last_seen_at: codebuddyState.seen,
        },
      ])
    }
    if (url.pathname === '/api/agents') {
      return Response.json([
        { id: MIKA_ID, name: 'Mika', status: 'idle', runtime_id: ANTIGRAVITY_ID, runtime_bound: true },
        { id: LEAD_ID, name: 'Lead', status: 'idle', runtime_id: ANTIGRAVITY_ID, runtime_bound: true },
        { id: ENGINEER_ID, name: 'Engineer', status: 'idle', runtime_id: ANTIGRAVITY_ID, runtime_bound: true },
        { id: REVIEWER_ID, name: 'Reviewer', status: 'idle', runtime_id: CODEBUDDY_ID, runtime_bound: true },
        ...(includeUnboundAgent
          ? [{ id: '88888888-8888-4888-8888-888888888888', name: 'DraftAgent', status: 'idle', runtime_id: null, runtime_bound: false }]
          : []),
      ])
    }
    if (url.pathname === '/api/squads') {
      return Response.json([
        {
          id: SQUAD_ID,
          name: 'Website Team',
          leader_id: LEAD_ID,
          member_preview: [
            { member_id: LEAD_ID, member_type: 'agent', role: 'leader' },
            { member_id: ENGINEER_ID, member_type: 'agent', role: 'engineer' },
            { member_id: REVIEWER_ID, member_type: 'agent', role: 'reviewer' },
            ...(includeMissingSquadMember
              ? [{ member_id: '99999999-9999-4999-8999-999999999999', member_type: 'agent', role: 'qa' }]
              : []),
          ],
        },
      ])
    }
    return new Response(null, { status: 404 })
  }, baseOverrides())
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  // 1. runtime_mode === 'local' works even when name does not contain Maple.local, and issue_id resolves squad assignee
  const byIssue = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { issue_id: ISSUE_ID } })
  ).structuredContent
  assertRecord(byIssue)
  assert.equal(byIssue.maple_local_online, true)
  assert.equal(byIssue.ready_for_fast_execution, true)
  assert.deepEqual(byIssue.warnings, [])

  // 2. Workspace mode (no target): unbound agent warns, yet workspace stays ready because online agents exist
  includeUnboundAgent = true
  const workspaceWide = (
    await client.callTool({ name: 'check_execution_readiness', arguments: {} })
  ).structuredContent
  assertRecord(workspaceWide)
  assert.equal(workspaceWide.ready_for_fast_execution, true)
  assert.match((workspaceWide.warnings as string[])[0], /DraftAgent.*no bound runtime/i)
  includeUnboundAgent = false

  // 3. Missing/archived squad member emits explicit warning and marks squad not-ready
  includeMissingSquadMember = true
  const missingMember = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { squad_id: SQUAD_ID } })
  ).structuredContent
  assertRecord(missingMember)
  assert.equal(missingMember.ready_for_fast_execution, false)
  assert.match((missingMember.warnings as string[])[0], /missing or archived agent/i)
  includeMissingSquadMember = false

  // 4. Stale heartbeat treated as offline
  codebuddyState = { status: 'online', seen: new Date(Date.now() - 180_000).toISOString() }
  const staleSquad = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { squad_id: SQUAD_ID } })
  ).structuredContent
  assertRecord(staleSquad)
  assert.equal(staleSquad.ready_for_fast_execution, false)

  // 5. Unknown squad_id returns 404 tool error
  const unknownSquad = await client.callTool({
    name: 'check_execution_readiness',
    arguments: { squad_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
  })
  assert.equal(unknownSquad.isError, true)
  assert.match(JSON.stringify(unknownSquad.content), /404/)
})

test('/mcp/multica write tools enforce DO idempotency and rate limits', async (t) => {
  let issueCreateCount = 0
  let commentCreateCount = 0

  const worker = await startConfiguredWorker(async (req) => {
    const url = new URL(req.url)
    const rawBody = req.body ? await req.text() : ''
    const payload = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null

    if (url.pathname === '/api/agents') {
      return Response.json([{ id: MIKA_ID, name: 'Mika' }])
    }
    if (url.pathname === '/api/squads') {
      return Response.json([{ id: SQUAD_ID, name: 'Website Team' }])
    }
    if (url.pathname === '/api/issues' && req.method === 'POST') {
      issueCreateCount++
      return Response.json({
        id: `55555555-5555-4555-8555-55555555550${issueCreateCount}`,
        identifier: `POLA-${10 + issueCreateCount}`,
        title: payload?.title,
        status: payload?.status,
        priority: payload?.priority,
        assignee_type: payload?.assignee_type,
        assignee_id: payload?.assignee_id,
      })
    }
    if (url.pathname === `/api/issues/${ISSUE_ID}/comments` && req.method === 'POST') {
      commentCreateCount++
      return Response.json({
        id: `66666666-6666-4666-8666-66666666660${commentCreateCount}`,
        content: payload?.content,
        created_at: '2026-11-27T09:15:00Z',
      })
    }
    return new Response(null, { status: 404 })
  }, baseOverrides())
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  // Explicit idempotency_key deduplicates create_issue retries
  const createArgs = {
    title: 'Idempotent task',
    description: 'Run once',
    status: 'todo',
    assignee_id: SQUAD_ID,
    idempotency_key: 'req-create-1',
  }
  const firstCreate = (await client.callTool({ name: 'create_issue', arguments: createArgs })).structuredContent
  const retryCreate = (await client.callTool({ name: 'create_issue', arguments: createArgs })).structuredContent
  assertRecord(firstCreate)
  assertRecord(retryCreate)
  assert.equal(firstCreate.deduplicated, false)
  assert.equal(retryCreate.deduplicated, true)
  assert.equal(retryCreate.id, firstCreate.id)
  assert.equal(issueCreateCount, 1)

  // Automatic payload-hash deduplication catches immediate duplicate comment without explicit key
  const commentArgs = {
    issue_id: ISSUE_ID,
    parent_comment_id: COMMENT_ID,
    content: 'Approved by Maple.',
  }
  const firstComment = (await client.callTool({ name: 'add_issue_comment', arguments: commentArgs })).structuredContent
  const dupComment = (await client.callTool({ name: 'add_issue_comment', arguments: commentArgs })).structuredContent
  assertRecord(firstComment)
  assertRecord(dupComment)
  assert.equal(firstComment.deduplicated, false)
  assert.equal(dupComment.deduplicated, true)
  assert.equal(dupComment.comment_id, firstComment.comment_id)
  assert.equal(commentCreateCount, 1)

  // Disallowed status still rejected
  const disallowed = await client.callTool({
    name: 'create_issue',
    arguments: { title: 'Bad', description: 'Bad', status: 'done' },
  })
  assert.equal(disallowed.isError, true)

  // 2 writes consumed so far; 8 more distinct writes succeed, 11th in 1 minute is rate-limited
  for (let i = 0; i < 8; i++) {
    const ok = await client.callTool({
      name: 'add_issue_comment',
      arguments: { issue_id: ISSUE_ID, content: `Unique update ${i}` },
    })
    assert.notEqual(ok.isError, true)
  }
  const rateLimited = await client.callTool({
    name: 'add_issue_comment',
    arguments: { issue_id: ISSUE_ID, content: '11th write in minute' },
  })
  assert.equal(rateLimited.isError, true)
  assert.match(JSON.stringify(rateLimited.content), /rate limit/i)
})

test('/mcp/muse queues notifications, queries delivery status, validates bounds, and handles suppressed/rate_limited/breaker_open', async (t) => {
  // 1. Disabled breaker warning when CIRCUIT_BREAKER is unset
  const noBreakerWorker = await startConfiguredWorker(undefined, baseOverrides())
  t.after(() => noBreakerWorker.close())
  const noBreakerClient = await connect(new URL('/mcp/muse', noBreakerWorker.url), MULTICA_TO_MUSE_TOKEN)
  t.after(() => noBreakerClient.close())
  const noBreakerHealth = (await noBreakerClient.callTool({ name: 'check_muse_bridge_health' })).structuredContent
  assertRecord(noBreakerHealth)
  assert.equal(noBreakerHealth.breaker_configured, false)
  assert.equal(noBreakerHealth.breaker_state, 'disabled')
  assert.match(String(noBreakerHealth.warning), /disabled/i)

  // 2. Suppressed & rate_limited branches when source 'multica' is paused
  const pausedWorker = await startConfiguredWorker(
    undefined,
    baseOverrides({ CIRCUIT_BREAKER: '{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"suppressReturns":true}' }),
  )
  t.after(() => pausedWorker.close())
  const adminClient = await connect(new URL('/mcp', pausedWorker.url), 'MCP_ADMIN_TOKEN-test')
  const pausedMuseClient = await connect(new URL('/mcp/muse', pausedWorker.url), MULTICA_TO_MUSE_TOKEN)
  t.after(() => Promise.all([adminClient.close(), pausedMuseClient.close()]))

  const settings = await openSettings(pausedWorker.url, adminClient)
  assert.equal((await settings.pause('multica', true)).status, 303)
  for (let i = 0; i < 10; i++) {
    const suppressed = (
      await pausedMuseClient.callTool({
        name: 'notify_muse_sidechat',
        arguments: {
          event_type: 'digest',
          issue_key: 'POLA-3',
          issue_id: ISSUE_ID,
          title: `Digest ${i}`,
          summary: `Summary ${i}`,
          action_needed: 'Review',
        },
      })
    ).structuredContent
    assertRecord(suppressed)
    assert.equal(suppressed.status, 'suppressed')
  }
  const limited = (
    await pausedMuseClient.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        event_type: 'digest',
        issue_key: 'POLA-3',
        issue_id: ISSUE_ID,
        title: 'Digest 11',
        summary: 'Summary 11',
        action_needed: 'Review',
      },
    })
  ).structuredContent
  assertRecord(limited)
  assert.equal(limited.status, 'rate_limited')

  // 3. Full queued -> get_muse_delivery_status -> deduplicated -> breaker_open flow
  let releaseDelivery!: () => void
  const deliveryGate = new Promise<void>((resolve) => {
    releaseDelivery = resolve
  })

  const worker = await startConfiguredWorker(
    async (req) => {
      const path = new URL(req.url).pathname
      if (path === '/device_token/refresh') {
        await deliveryGate
        return Response.json({ access_token: 'test-access', refresh_token: 'new-refresh' })
      }
      if (path === '/fetch_vms') {
        return Response.json({
          vm_list: [{ vm_id: 'local-vm', vm_auth_token: 'test-vm-token', vm_ws_url: 'wss://example.test' }],
        })
      }
      return new Response(null, { status: 503 })
    },
    baseOverrides({ CIRCUIT_BREAKER: '{"maxAttempts":1}' }),
  )
  t.after(() => worker.close())

  const museClient = await connect(new URL('/mcp/muse', worker.url), MULTICA_TO_MUSE_TOKEN)
  t.after(() => museClient.close())

  const tools = (await museClient.listTools()).tools.map((tool) => tool.name).sort()
  assert.deepEqual(tools, ['check_muse_bridge_health', 'get_muse_delivery_status', 'notify_muse_sidechat'])

  const health = (await museClient.callTool({ name: 'check_muse_bridge_health' })).structuredContent
  assertRecord(health)
  assert.equal(health.breaker_configured, true)
  assert.equal(health.breaker_state, 'closed')

  // Validation rejections: only zero-width/bidi/control chars, unsafe pr_url with userinfo, IP literal, http://
  for (const badArgs of [
    {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: '\u200B\u202E\u0007',
      summary: 'Valid summary',
      action_needed: 'Confirm',
    },
    {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: 'Sign-off',
      summary: 'Valid summary',
      action_needed: 'Confirm',
      pr_url: 'https://user:pass@github.com/maple-qmp/multica-muse-bridge/pull/1',
    },
    {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: 'Sign-off',
      summary: 'Valid summary',
      action_needed: 'Confirm',
      pr_url: 'https://127.0.0.1/pull/1',
    },
    {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: 'Sign-off',
      summary: 'Valid summary',
      action_needed: 'Confirm',
      pr_url: 'http://github.com/maple-qmp/multica-muse-bridge/pull/1',
    },
  ]) {
    const rejected = await museClient.callTool({ name: 'notify_muse_sidechat', arguments: badArgs })
    assert.equal(rejected.isError, true)
  }

  const payload = {
    event_type: 'needs_signoff',
    issue_key: 'POLA-3',
    issue_id: ISSUE_ID,
    thread_id: COMMENT_ID,
    title: 'Bridge PR Ready\u202E',
    summary: 'All unit tests\u200B passed.\u0007',
    action_needed: 'Review and approve merge.',
    pr_url: 'https://github.com/maple-qmp/multica-muse-bridge/pull/1',
    no_callback_required: false,
    idempotency_key: 'explicit-muse-key-1',
  }

  const first = (await museClient.callTool({ name: 'notify_muse_sidechat', arguments: payload })).structuredContent
  assertRecord(first)
  assert.equal(first.status, 'queued')
  assert.equal(first.queue_state, 'queued')
  assert.equal(typeof first.delivery_id, 'string')

  const duplicate = (await museClient.callTool({ name: 'notify_muse_sidechat', arguments: payload })).structuredContent
  assertRecord(duplicate)
  assert.equal(duplicate.status, 'deduplicated')
  assert.equal(duplicate.delivery_id, first.delivery_id)

  const unknownStatus = await museClient.callTool({
    name: 'get_muse_delivery_status',
    arguments: { delivery_id: crypto.randomUUID() },
  })
  assert.equal(unknownStatus.isError, true)

  const deliveryStatus = (
    await museClient.callTool({
      name: 'get_muse_delivery_status',
      arguments: { delivery_id: first.delivery_id },
    })
  ).structuredContent
  assertRecord(deliveryStatus)
  assert.equal(deliveryStatus.id, first.delivery_id)
  assert.equal(deliveryStatus.source, 'multica')

  const stored = await worker.storedEvents()
  assert.equal(stored.length, 1)
  const storedJson = JSON.parse(stored[0].text) as Record<string, unknown>
  assert.equal(storedJson.title, 'Bridge PR Ready')
  assert.equal(storedJson.summary, 'All unit tests passed.')

  // Release the alarm delivery gate so the single breaker budget is consumed -> breaker opens
  releaseDelivery()
  await waitForAssertion(async () => {
    const h = (await museClient.callTool({ name: 'check_muse_bridge_health' })).structuredContent
    assertRecord(h)
    assert.equal(h.breaker_state, 'open')
  })

  const afterBreakerOpen = (
    await museClient.callTool({
      name: 'notify_muse_sidechat',
      arguments: {
        ...payload,
        idempotency_key: 'explicit-muse-key-2',
      },
    })
  ).structuredContent
  assertRecord(afterBreakerOpen)
  assert.equal(afterBreakerOpen.status, 'breaker_open')
})
