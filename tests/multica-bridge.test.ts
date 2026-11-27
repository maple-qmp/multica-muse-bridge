import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { connect } from './mcp-client.ts'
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

test('health endpoint and strict bearer token isolation across /mcp, /mcp/multica, and /mcp/muse', async (t) => {
  const worker = await startConfiguredWorker(undefined, baseOverrides())
  t.after(() => worker.close())

  const health = await fetch(new URL('/health', worker.url))
  assert.equal(health.status, 200)
  assert.deepEqual(await health.json(), { ok: true, service: 'multica-muse-bridge' })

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
  const museTokenOnMuseEndpoint = await fetch(new URL('/mcp/muse', worker.url), {
    method: 'POST',
    headers: { Authorization: `Bearer ${MUSE_TO_MULTICA_TOKEN}` },
  })
  assert.equal(museTokenOnMuseEndpoint.status, 401)

  const multicaTokenOnMulticaEndpoint = await fetch(new URL('/mcp/multica', worker.url), {
    method: 'POST',
    headers: { Authorization: `Bearer ${MULTICA_TO_MUSE_TOKEN}` },
  })
  assert.equal(multicaTokenOnMulticaEndpoint.status, 401)

  for (const token of [MUSE_TO_MULTICA_TOKEN, MULTICA_TO_MUSE_TOKEN]) {
    const onAdminMcp = await fetch(new URL('/mcp', worker.url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(onAdminMcp.status, 401)
  }

  // Reusing the same token across two roles disables access with 503.
  const collisionWorker = await startConfiguredWorker(
    undefined,
    baseOverrides({ MCP_MULTICA_TO_MUSE_TOKEN: MUSE_TO_MULTICA_TOKEN }),
  )
  t.after(() => collisionWorker.close())
  for (const path of ['/mcp/multica', '/mcp/muse']) {
    const res = await fetch(new URL(path, collisionWorker.url), {
      method: 'POST',
      headers: { Authorization: `Bearer ${MUSE_TO_MULTICA_TOKEN}` },
    })
    assert.equal(res.status, 503)
  }
})

test('/mcp/multica exposes exact 7 whitelisted tools and executes read/write flows cleanly', async (t) => {
  const capturedRequests: { method: string; path: string; auth: string | null; workspace: string | null; body: unknown }[] = []

  const worker = await startConfiguredWorker(async (req) => {
    const url = new URL(req.url)
    const rawBody = req.body ? await req.text() : ''
    const parsedBody = rawBody ? JSON.parse(rawBody) : null
    capturedRequests.push({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      auth: req.headers.get('Authorization'),
      workspace: req.headers.get('X-Workspace-ID'),
      body: parsedBody,
    })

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
      return Response.json([
        {
          id: '22222222-2222-4222-8222-222222222222',
          type: 'status_changed',
          title: 'POLA-3 in_review',
          issue_id: ISSUE_ID,
          issue_identifier: 'POLA-3',
          actor: 'agent:Lead',
          summary: 'Ready for sign-off',
          comment_id: COMMENT_ID,
          read: false,
          created_at: '2026-11-27T09:10:00Z',
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          type: 'mentioned',
          title: 'Old read item',
          issue_id: ISSUE_ID,
          issue_identifier: 'POLA-3',
          actor: 'member:Maple',
          summary: 'Already read',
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

    if (url.pathname === '/api/issues' && req.method === 'POST') {
      const payload = parsedBody as Record<string, unknown>
      return Response.json({
        id: '55555555-5555-4555-8555-555555555555',
        identifier: 'POLA-9',
        title: payload.title,
        status: payload.status,
        priority: payload.priority,
        assignee_type: payload.assignee_type,
        assignee_id: payload.assignee_id,
      })
    }

    if (url.pathname === `/api/issues/${ISSUE_ID}/comments` && req.method === 'POST') {
      const payload = parsedBody as Record<string, unknown>
      return Response.json({
        id: '66666666-6666-4666-8666-666666666666',
        content: payload.content,
        created_at: '2026-11-27T09:15:00Z',
      })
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
  assert.equal((listed.issues as { identifier: string }[])[0].identifier, 'POLA-3')

  const issue = (await client.callTool({ name: 'get_issue', arguments: { issue_id: 'POLA-3' } })).structuredContent
  assertRecord(issue)
  assert.equal(issue.id, ISSUE_ID)
  assert.equal(issue.description_truncated, true)
  assert.equal((issue.pull_requests as unknown[]).length, 1)
  assert.equal((issue.recent_threads as unknown[]).length, 1)

  const inboxRes = (await client.callTool({ name: 'list_unread_inbox', arguments: {} })).structuredContent
  assertRecord(inboxRes)
  assert.equal(inboxRes.unread_total, 1)
  assert.equal((inboxRes.items as { id: string }[])[0].id, '22222222-2222-4222-8222-222222222222')

  const catalog = (await client.callTool({ name: 'list_workspace_catalog' })).structuredContent
  assertRecord(catalog)
  const serialized = JSON.stringify(catalog)
  assert.ok(!serialized.includes('must-never-leak'))
  assert.ok(!serialized.includes('SECRET_SYSTEM_PROMPT'))
  assert.equal((catalog.agents as unknown[]).length, 1)
  assert.equal((catalog.squads as { member_agent_ids: string[] }[])[0].member_agent_ids.length, 3)

  // create_issue defaults to backlog, infers squad assignee_type, and allows explicit todo.
  const createdBacklog = (
    await client.callTool({
      name: 'create_issue',
      arguments: {
        title: 'Default backlog task',
        description: 'Structured description',
        assignee_id: SQUAD_ID,
      },
    })
  ).structuredContent
  assertRecord(createdBacklog)
  assert.equal(createdBacklog.status, 'backlog')
  assert.equal(createdBacklog.assignee_type, 'squad')
  assert.equal(createdBacklog.url, 'https://app.multica.test/issues/POLA-9')

  const createdTodo = (
    await client.callTool({
      name: 'create_issue',
      arguments: {
        title: 'Immediate todo task',
        description: 'Run now',
        status: 'todo',
        assignee_id: MIKA_ID,
      },
    })
  ).structuredContent
  assertRecord(createdTodo)
  assert.equal(createdTodo.status, 'todo')
  assert.equal(createdTodo.assignee_type, 'agent')

  const disallowedStatus = await client.callTool({
    name: 'create_issue',
    arguments: {
      title: 'Invalid done',
      description: 'Should be rejected by schema',
      status: 'done',
    },
  })
  assert.equal(disallowedStatus.isError, true)

  const commented = (
    await client.callTool({
      name: 'add_issue_comment',
      arguments: {
        issue_id: 'POLA-3',
        parent_comment_id: COMMENT_ID,
        content: 'Approved by Maple.',
      },
    })
  ).structuredContent
  assertRecord(commented)
  assert.equal(commented.issue_id, ISSUE_ID)
  assert.equal(commented.parent_comment_id, COMMENT_ID)

  assert.ok(
    capturedRequests.every(
      (req) => req.auth === 'Bearer mul_test_secret_pat' && req.workspace === WORKSPACE_ID,
    ),
  )
})

test('check_execution_readiness checks Maple.local heartbeats and multi-runtime Squad dependencies', async (t) => {
  let codebuddyState: { status: string; seen: string } = {
    status: 'online',
    seen: new Date(Date.now() - 10_000).toISOString(),
  }

  const worker = await startConfiguredWorker(async (req) => {
    const url = new URL(req.url)
    if (url.pathname === '/api/runtimes') {
      return Response.json([
        {
          id: ANTIGRAVITY_ID,
          name: 'Antigravity (Maple.local)',
          provider: 'antigravity',
          device_info: 'Maple.local · 1.5.15',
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
          ],
        },
      ])
    }
    return new Response(null, { status: 404 })
  }, baseOverrides())
  t.after(() => worker.close())

  const client = await connect(new URL('/mcp/multica', worker.url), MUSE_TO_MULTICA_TOKEN)
  t.after(() => client.close())

  // 1. All online & fresh
  const allReady = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { squad_id: SQUAD_ID } })
  ).structuredContent
  assertRecord(allReady)
  assert.equal(allReady.maple_local_online, true)
  assert.equal(allReady.ready_for_fast_execution, true)
  assert.deepEqual(allReady.warnings, [])

  // 2. Codebuddy (Reviewer) offline -> squad not fully ready, Mika (Antigravity) still ready
  codebuddyState = { status: 'offline', seen: new Date(Date.now() - 300_000).toISOString() }
  const squadPartial = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { squad_id: SQUAD_ID } })
  ).structuredContent
  assertRecord(squadPartial)
  assert.equal(squadPartial.maple_local_online, true)
  assert.equal(squadPartial.ready_for_fast_execution, false)
  assert.match((squadPartial.warnings as string[])[0], /Reviewer/i)

  const mikaReady = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { assignee_id: MIKA_ID } })
  ).structuredContent
  assertRecord(mikaReady)
  assert.equal(mikaReady.ready_for_fast_execution, true)

  // 3. Stale heartbeat (>90s) even when status says online -> treated as offline
  codebuddyState = { status: 'online', seen: new Date(Date.now() - 180_000).toISOString() }
  const staleSquad = (
    await client.callTool({ name: 'check_execution_readiness', arguments: { squad_id: SQUAD_ID } })
  ).structuredContent
  assertRecord(staleSquad)
  assert.equal(staleSquad.ready_for_fast_execution, false)
})

test('/mcp/muse delivers sanitized events to Side Chat, deduplicates, validates bounds, and respects breaker', async (t) => {
  const worker = await startConfiguredWorker(
    (req) => {
      const path = new URL(req.url).pathname
      if (path === '/device_token/refresh') {
        return Response.json({ access_token: 'test-access', refresh_token: 'new-refresh' })
      }
      if (path === '/fetch_vms') {
        return Response.json({
          vm_list: [
            { vm_id: 'local-vm', vm_auth_token: 'test-vm-token', vm_ws_url: 'wss://example.test' },
          ],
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
  assert.deepEqual(tools, ['check_muse_bridge_health', 'notify_muse_sidechat'])

  const health = (await museClient.callTool({ name: 'check_muse_bridge_health' })).structuredContent
  assertRecord(health)
  assert.equal(health.gadget_paired, true)
  assert.equal(health.side_chat_bound, true)
  assert.equal(health.active_side_chat, 'Notifications')
  assert.equal(health.breaker_state, 'closed')

  // Reject oversized summary and non-https pr_url
  const oversized = await museClient.callTool({
    name: 'notify_muse_sidechat',
    arguments: {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: 'Sign-off',
      summary: 'x'.repeat(1001),
      action_needed: 'Confirm merge',
    },
  })
  assert.equal(oversized.isError, true)

  const badPrUrl = await museClient.callTool({
    name: 'notify_muse_sidechat',
    arguments: {
      event_type: 'needs_signoff',
      issue_key: 'POLA-3',
      issue_id: ISSUE_ID,
      title: 'Sign-off',
      summary: 'PR ready',
      action_needed: 'Confirm merge',
      pr_url: 'http://github.com/maple-qmp/multica-muse-bridge/pull/1',
    },
  })
  assert.equal(badPrUrl.isError, true)

  const payload = {
    event_type: 'needs_signoff',
    issue_key: 'POLA-3',
    issue_id: ISSUE_ID,
    thread_id: COMMENT_ID,
    title: 'Bridge PR Ready',
    summary: 'All unit tests passed.\u0007',
    action_needed: 'Review and approve merge.',
    pr_url: 'https://github.com/maple-qmp/multica-muse-bridge/pull/1',
    no_callback_required: false,
  }

  const first = (await museClient.callTool({ name: 'notify_muse_sidechat', arguments: payload })).structuredContent
  assertRecord(first)
  assert.equal(first.status, 'delivered')
  assert.equal(typeof first.delivery_id, 'string')

  // Duplicate idempotency check
  const duplicate = (await museClient.callTool({ name: 'notify_muse_sidechat', arguments: payload })).structuredContent
  assertRecord(duplicate)
  assert.equal(duplicate.status, 'deduplicated')
  assert.equal(duplicate.delivery_id, first.delivery_id)

  const stored = await worker.storedEvents()
  assert.equal(stored.length, 1)
  const storedJson = JSON.parse(stored[0].text) as Record<string, unknown>
  assert.equal(storedJson.summary, 'All unit tests passed.')
  assert.equal(storedJson.issue_key, 'POLA-3')

  // Wait for the single breaker budget to be consumed by the alarm delivery attempt -> breaker opens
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
        summary: 'Another notification after breaker opened',
      },
    })
  ).structuredContent
  assertRecord(afterBreakerOpen)
  assert.equal(afterBreakerOpen.status, 'breaker_open')
})
