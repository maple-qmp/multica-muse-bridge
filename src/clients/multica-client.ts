import { sanitizeText, validateHttpsUrl } from '../guards/sanitize.ts'

export const DEFAULT_MULTICA_API_BASE_URL = 'https://api.multica.ai'
export const DEFAULT_MAX_HEARTBEAT_AGE_SEC = 90
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ISSUE_KEY_RE = /^[A-Za-z][A-Za-z0-9]{1,15}-\d+$/

export interface MulticaClientConfig {
  MULTICA_API_BASE_URL?: string
  MULTICA_PAT?: string
  MULTICA_WORKSPACE_ID?: string
  MULTICA_WORKSPACE_SLUG?: string
}

export class MulticaConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MulticaConfigError'
  }
}

export class MulticaApiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'MulticaApiError'
    this.status = status
  }
}

interface RawIssue {
  id: string
  identifier?: string
  title?: string
  description?: string | null
  status?: string
  status_category?: string
  status_name?: string
  priority?: string
  project_id?: string | null
  assignee_type?: string | null
  assignee_id?: string | null
  blocked_count?: number
  created_at?: string
  updated_at?: string
  last_activity_at?: string | null
  matched_snippet?: string | null
  matched_description_snippet?: string | null
  matched_comment_snippet?: string | null
}

interface RawPullRequest {
  id: string
  provider?: string
  repo_owner?: string
  repo_name?: string
  number?: number
  title?: string
  state?: string
  html_url?: string
  branch?: string | null
  merged_at?: string | null
  closed_at?: string | null
  mergeable_state?: string | null
  merge_state_status?: string | null
  pr_updated_at?: string
}

type RawPullRequestsResponse =
  | RawPullRequest[]
  | { pull_requests?: RawPullRequest[]; auto_complete?: unknown }

interface RawComment {
  id: string
  issue_id?: string
  author_type?: string
  author_id?: string
  content?: string
  content_truncated?: boolean
  parent_id?: string | null
  reply_count?: number
  last_activity_at?: string | null
  resolved_at?: string | null
  created_at?: string
}

interface RawInboxItem {
  id: string
  type?: string
  severity?: string
  issue_id?: string | null
  issue_identifier?: string | null
  title?: string
  body?: string | null
  read?: boolean
  archived?: boolean
  created_at?: string
  issue_status?: string | null
  issue_priority?: string | null
  actor_type?: string | null
  actor_id?: string | null
  details?: Record<string, unknown> | null
}

interface RawProject {
  id: string
  title?: string
  name?: string
  description?: string | null
  status?: string
  priority?: string
  issue_count?: number
  done_count?: number
  archived_at?: string | null
}

type RawProjectsResponse = RawProject[] | { projects?: RawProject[] }

interface RawAgent {
  id: string
  name?: string
  description?: string | null
  status?: string
  runtime_bound?: boolean
  runtime_id?: string | null
  runtime_mode?: string | null
  max_concurrent_tasks?: number | null
  system_key?: string | null
  archived_at?: string | null
}

interface RawSquadMemberPreview {
  member_id: string
  member_type: string
  role: string
}

interface RawSquad {
  id: string
  name?: string
  description?: string | null
  handoff_mode?: string
  leader_id?: string
  member_count?: number
  archived_at?: string | null
  member_preview?: RawSquadMemberPreview[]
}

interface RawRuntime {
  id: string
  name?: string
  provider?: string
  runtime_mode?: string
  device_info?: string | null
  status?: string
  last_seen_at?: string | null
}

function safeClean(value: string | null | undefined, maxLength: number, multiline = false): string {
  if (!value) return ''
  return sanitizeText(value, { multiline, maxLength }).text
}

function summarizeIssue(issue: RawIssue) {
  const snippet = issue.matched_snippet ?? issue.matched_comment_snippet ?? issue.matched_description_snippet
  return {
    id: issue.id,
    identifier: issue.identifier ?? issue.id,
    title: safeClean(issue.title, 200),
    status: issue.status ?? 'unknown',
    status_category: issue.status_category ?? null,
    priority: issue.priority ?? 'none',
    project_id: issue.project_id ?? null,
    assignee_type: issue.assignee_type ?? null,
    assignee_id: issue.assignee_id ?? null,
    blocked_count: issue.blocked_count ?? 0,
    updated_at: issue.updated_at ?? null,
    last_activity_at: issue.last_activity_at ?? null,
    ...(snippet ? { matched_snippet: safeClean(snippet, 300) } : {}),
  }
}

function computeHeartbeatAgeSec(lastSeenAt: string | null | undefined, nowMs: number): number | null {
  if (!lastSeenAt) return null
  const parsed = Date.parse(lastSeenAt)
  if (!Number.isFinite(parsed)) return null
  return Math.max(0, Math.round((nowMs - parsed) / 1000))
}

function isLocalRuntime(rt: RawRuntime): boolean {
  if (rt.runtime_mode) return rt.runtime_mode.toLowerCase() === 'local'
  const text = `${rt.name ?? ''} ${rt.device_info ?? ''}`
  return /maple\.local/i.test(text)
}

export class MulticaClient {
  private readonly baseUrl: string
  private readonly pat: string
  private readonly workspaceId?: string
  private readonly workspaceSlug?: string

  constructor(env: MulticaClientConfig) {
    const pat = env.MULTICA_PAT?.trim()
    if (!pat) {
      throw new MulticaConfigError('MULTICA_PAT is not configured on the bridge Worker.')
    }
    const rawBase = env.MULTICA_API_BASE_URL?.trim() || DEFAULT_MULTICA_API_BASE_URL
    try {
      this.baseUrl = validateHttpsUrl(rawBase, {
        allowPrivateHost: false,
        label: 'MULTICA_API_BASE_URL',
      }).replace(/\/+$/, '')
    } catch (error) {
      throw new MulticaConfigError(error instanceof Error ? error.message : 'Invalid MULTICA_API_BASE_URL.')
    }
    const workspaceId = env.MULTICA_WORKSPACE_ID?.trim()
    const workspaceSlug = env.MULTICA_WORKSPACE_SLUG?.trim()
    if (!workspaceId && !workspaceSlug) {
      throw new MulticaConfigError('Configure MULTICA_WORKSPACE_ID (or MULTICA_WORKSPACE_SLUG) on the bridge Worker.')
    }
    if (workspaceId && !UUID_RE.test(workspaceId)) {
      throw new MulticaConfigError('MULTICA_WORKSPACE_ID must be a valid UUID.')
    }
    this.pat = pat
    this.workspaceId = workspaceId
    this.workspaceSlug = workspaceSlug
  }

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.pat}`,
      Accept: 'application/json',
    }
    if (this.workspaceId) headers['X-Workspace-ID'] = this.workspaceId
    else if (this.workspaceSlug) headers['X-Workspace-Slug'] = this.workspaceSlug
    if (body !== undefined) headers['Content-Type'] = 'application/json'

    let response: Response
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new MulticaApiError(502, `Multica upstream request failed for ${method} ${path.split('?')[0]}.`)
    }

    if (response.status >= 300 && response.status < 400) {
      throw new MulticaApiError(502, 'Refused unexpected redirect from Multica API.')
    }

    if (!response.ok) {
      let detail = ''
      try {
        const errBody = (await response.json()) as { error?: string; message?: string }
        const rawMsg = errBody.error ?? errBody.message ?? ''
        if (rawMsg) detail = safeClean(rawMsg, 200)
      } catch {
        // Ignore non-JSON upstream errors.
      }
      if (response.status === 401 || response.status === 403) {
        throw new MulticaApiError(response.status, `Multica authentication or permission denied (${response.status}).`)
      }
      if (response.status === 404) {
        throw new MulticaApiError(404, detail || 'Requested Multica resource was not found.')
      }
      throw new MulticaApiError(
        response.status,
        detail
          ? `Multica API error (${response.status}): ${detail}`
          : `Multica API error (${response.status}).`,
      )
    }

    try {
      return (await response.json()) as T
    } catch {
      throw new MulticaApiError(502, 'Multica returned malformed JSON.')
    }
  }

  async resolveIssueId(issueIdOrKey: string): Promise<string> {
    const trimmed = issueIdOrKey.trim()
    if (UUID_RE.test(trimmed)) return trimmed
    if (!ISSUE_KEY_RE.test(trimmed)) {
      throw new MulticaApiError(400, 'issue_id must be a UUID or issue key (e.g. POLA-3).')
    }
    const qs = new URLSearchParams({
      q: trimmed,
      include_closed: 'true',
      limit: '10',
    })
    const res = await this.request<{ issues?: RawIssue[] }>('GET', `/api/issues/search?${qs.toString()}`)
    const target = trimmed.toUpperCase()
    const exact = (res.issues ?? []).find((item) => item.identifier?.toUpperCase() === target)
    if (!exact) {
      throw new MulticaApiError(404, `Issue ${target} was not found.`)
    }
    return exact.id
  }

  async listIssues(params: {
    status?: string
    project_id?: string
    priority?: string
    assignee_id?: string
    query?: string
    include_closed?: boolean
    limit: number
    offset: number
  }) {
    const query = params.query?.trim()
    if (query) {
      const qs = new URLSearchParams({
        q: query,
        limit: String(params.limit),
        offset: String(params.offset),
      })
      if (params.project_id) qs.set('project_id', params.project_id)
      if (params.include_closed) qs.set('include_closed', 'true')
      const res = await this.request<{ issues?: RawIssue[] }>('GET', `/api/issues/search?${qs.toString()}`)
      let rows = res.issues ?? []
      if (params.status) rows = rows.filter((i) => i.status === params.status)
      if (params.priority) rows = rows.filter((i) => i.priority === params.priority)
      if (params.assignee_id) rows = rows.filter((i) => i.assignee_id === params.assignee_id)
      const projected = rows.slice(0, params.limit).map(summarizeIssue)
      return {
        issues: projected,
        count: projected.length,
        total: projected.length,
        total_exact: false,
        limit: params.limit,
        offset: params.offset,
        has_more: rows.length >= params.limit,
      }
    }

    const qs = new URLSearchParams({
      limit: String(params.limit),
      offset: String(params.offset),
    })
    if (params.status) qs.set('status', params.status)
    if (params.project_id) qs.set('project_id', params.project_id)
    if (params.priority) qs.set('priority', params.priority)
    if (params.assignee_id) qs.set('assignee_id', params.assignee_id)

    const res = await this.request<{
      issues?: RawIssue[]
      total?: number
      limit?: number
      offset?: number
      has_more?: boolean
    }>('GET', `/api/issues?${qs.toString()}`)
    const projected = (res.issues ?? []).slice(0, params.limit).map(summarizeIssue)
    const totalExact = typeof res.total === 'number'
    return {
      issues: projected,
      count: projected.length,
      total: totalExact ? res.total! : projected.length,
      total_exact: totalExact,
      limit: res.limit ?? params.limit,
      offset: res.offset ?? params.offset,
      has_more: res.has_more ?? false,
    }
  }

  async getIssue(params: { issue_id: string; include_recent_threads: boolean; thread_limit: number }) {
    const resolvedId = await this.resolveIssueId(params.issue_id)
    const issue = await this.request<RawIssue>('GET', `/api/issues/${encodeURIComponent(resolvedId)}`)
    const warnings: string[] = []

    const [prsResult, commentsResult] = await Promise.allSettled([
      this.request<RawPullRequestsResponse>(
        'GET',
        `/api/issues/${encodeURIComponent(resolvedId)}/pull-requests`,
      ),
      params.include_recent_threads
        ? this.request<RawComment[]>(
            'GET',
            `/api/issues/${encodeURIComponent(resolvedId)}/comments?roots_only=true&summary=true`,
          )
        : Promise.resolve([] as RawComment[]),
    ])

    let pullRequests: Array<Record<string, unknown>> = []
    if (prsResult.status === 'fulfilled') {
      const value = prsResult.value
      const rawPrs = Array.isArray(value)
        ? value
        : value && typeof value === 'object' && Array.isArray(value.pull_requests)
          ? value.pull_requests
          : null
      if (rawPrs) {
        pullRequests = rawPrs.slice(0, 10).map((pr) => ({
          id: pr.id,
          provider: pr.provider ?? 'github',
          repo_owner: pr.repo_owner ?? null,
          repo_name: pr.repo_name ?? null,
          number: pr.number ?? null,
          title: safeClean(pr.title, 200),
          state: pr.state ?? 'unknown',
          html_url: pr.html_url ?? null,
          branch: pr.branch ? safeClean(pr.branch, 120) : null,
          merged_at: pr.merged_at ?? null,
          closed_at: pr.closed_at ?? null,
          mergeable_state: pr.mergeable_state ?? pr.merge_state_status ?? null,
        }))
      } else {
        warnings.push('Unexpected pull-request response shape from Multica API.')
      }
    } else {
      warnings.push('Failed to load linked pull requests.')
    }

    let recentThreads: Array<Record<string, unknown>> = []
    if (commentsResult.status === 'fulfilled') {
      if (Array.isArray(commentsResult.value)) {
        const sorted = [...commentsResult.value].sort((a, b) => {
          const ta = Date.parse(a.last_activity_at ?? a.created_at ?? '') || 0
          const tb = Date.parse(b.last_activity_at ?? b.created_at ?? '') || 0
          return tb - ta
        })
        recentThreads = sorted.slice(0, params.thread_limit).map((comment) => {
          const cleaned = sanitizeText(comment.content ?? '', { multiline: true, maxLength: 500 })
          return {
            id: comment.id,
            author_type: comment.author_type ?? null,
            author_id: comment.author_id ?? null,
            content: cleaned.text,
            content_truncated: Boolean(comment.content_truncated) || cleaned.truncated,
            reply_count: comment.reply_count ?? 0,
            last_activity_at: comment.last_activity_at ?? comment.created_at ?? null,
            resolved_at: comment.resolved_at ?? null,
            created_at: comment.created_at ?? null,
          }
        })
      } else {
        warnings.push('Unexpected comments response shape from Multica API.')
      }
    } else {
      warnings.push('Failed to load recent comment threads.')
    }

    const cleanedDesc = sanitizeText(issue.description ?? '', { multiline: true, maxLength: 4000 })
    return {
      id: issue.id,
      identifier: issue.identifier ?? issue.id,
      title: safeClean(issue.title, 200),
      description: cleanedDesc.text,
      description_truncated: cleanedDesc.truncated,
      status: issue.status ?? 'unknown',
      status_category: issue.status_category ?? null,
      priority: issue.priority ?? 'none',
      project_id: issue.project_id ?? null,
      assignee_type: issue.assignee_type ?? null,
      assignee_id: issue.assignee_id ?? null,
      blocked_count: issue.blocked_count ?? 0,
      created_at: issue.created_at ?? null,
      updated_at: issue.updated_at ?? null,
      last_activity_at: issue.last_activity_at ?? null,
      pull_requests: pullRequests,
      recent_threads: recentThreads,
      partial: warnings.length > 0,
      warnings,
    }
  }

  async listUnreadInbox(params: { limit: number; focus_actionable: boolean }) {
    const rawItems = await this.request<RawInboxItem[]>('GET', '/api/inbox')
    let unread = (Array.isArray(rawItems) ? rawItems : []).filter(
      (item) => item.read !== true && item.archived !== true,
    )
    if (params.focus_actionable) {
      const actionableStatuses = new Set(['in_review', 'blocked'])
      const actionableTypes = new Set(['mention', 'new_comment', 'issue_assigned', 'status_changed'])
      unread = unread.filter(
        (item) =>
          item.severity === 'action_required' ||
          (item.issue_status ? actionableStatuses.has(item.issue_status) : false) ||
          (item.type ? actionableTypes.has(item.type) : false),
      )
    }
    unread.sort((a, b) => (Date.parse(b.created_at ?? '') || 0) - (Date.parse(a.created_at ?? '') || 0))
    const projected = unread.slice(0, params.limit).map((item) => {
      const details = item.details && typeof item.details === 'object' ? item.details : null
      const commentId = typeof details?.comment_id === 'string' ? details.comment_id : null
      return {
        id: item.id,
        type: item.type ?? 'unknown',
        severity: item.severity ?? 'info',
        issue_id: item.issue_id ?? null,
        issue_identifier: item.issue_identifier ?? null,
        issue_status: item.issue_status ?? null,
        issue_priority: item.issue_priority ?? null,
        title: safeClean(item.title, 200),
        body: item.body ? safeClean(item.body, 400, true) : null,
        actor_type: item.actor_type ?? null,
        actor_id: item.actor_id ?? null,
        comment_id: commentId,
        created_at: item.created_at ?? null,
      }
    })
    return {
      items: projected,
      count: projected.length,
      total_unread: unread.length,
    }
  }

  async listWorkspaceCatalog() {
    const [projectsRaw, agentsRaw, squadsRaw] = await Promise.all([
      this.request<RawProjectsResponse>('GET', '/api/projects'),
      this.request<RawAgent[]>('GET', '/api/agents'),
      this.request<RawSquad[]>('GET', '/api/squads'),
    ])

    const projectList = Array.isArray(projectsRaw)
      ? projectsRaw
      : projectsRaw && typeof projectsRaw === 'object' && Array.isArray(projectsRaw.projects)
        ? projectsRaw.projects
        : []

    const projects = projectList
      .filter((p) => !p.archived_at)
      .map((p) => ({
        id: p.id,
        title: safeClean(p.title, 160) || safeClean(p.name, 160),
        description: p.description ? safeClean(p.description, 200) : null,
        status: p.status ?? 'unknown',
        priority: p.priority ?? 'none',
        issue_count: p.issue_count ?? 0,
        done_count: p.done_count ?? 0,
      }))

    const agents = (Array.isArray(agentsRaw) ? agentsRaw : [])
      .filter((a) => !a.archived_at)
      .map((a) => ({
        id: a.id,
        name: safeClean(a.name, 120),
        description: a.description ? safeClean(a.description, 200) : null,
        status: a.status ?? 'unknown',
        runtime_bound: Boolean(a.runtime_bound),
        runtime_id: a.runtime_id || null,
        runtime_mode: a.runtime_mode ?? null,
        max_concurrent_tasks: a.max_concurrent_tasks ?? null,
        system_key: a.system_key ?? null,
      }))

    const squads = (Array.isArray(squadsRaw) ? squadsRaw : [])
      .filter((s) => !s.archived_at)
      .map((s) => ({
        id: s.id,
        name: safeClean(s.name, 120),
        description: s.description ? safeClean(s.description, 200) : null,
        leader_id: s.leader_id ?? null,
        handoff_mode: s.handoff_mode ?? null,
        member_count: s.member_count ?? 0,
        members: (s.member_preview ?? []).map((m) => ({
          member_id: m.member_id,
          member_type: m.member_type,
          role: m.role,
        })),
      }))

    return { projects, agents, squads }
  }

  async checkExecutionReadiness(params: {
    assignee_id?: string
    squad_id?: string
    issue_id?: string
    max_heartbeat_age_sec?: number
  }) {
    const nowMs = Date.now()
    const maxHeartbeatAgeSec = params.max_heartbeat_age_sec ?? DEFAULT_MAX_HEARTBEAT_AGE_SEC
    const warnings: string[] = []

    const [runtimesRaw, agentsRaw] = await Promise.all([
      this.request<RawRuntime[]>('GET', '/api/runtimes'),
      this.request<RawAgent[]>('GET', '/api/agents'),
    ])
    const allRuntimes = Array.isArray(runtimesRaw) ? runtimesRaw : []
    const activeAgents = (Array.isArray(agentsRaw) ? agentsRaw : []).filter((a) => !a.archived_at)
    const runtimeById = new Map(allRuntimes.map((rt) => [rt.id, rt]))
    const agentById = new Map(activeAgents.map((a) => [a.id, a]))

    const evaluateRuntime = (rt: RawRuntime) => {
      const heartbeatAgeSec = computeHeartbeatAgeSec(rt.last_seen_at, nowMs)
      const heartbeatStale = heartbeatAgeSec === null || heartbeatAgeSec > maxHeartbeatAgeSec
      const healthy = rt.status === 'online' && !heartbeatStale
      return { heartbeatAgeSec, heartbeatStale, healthy }
    }

    const localRuntimes = allRuntimes.filter(isLocalRuntime)
    const candidateRuntimes = localRuntimes.length > 0 ? localRuntimes : allRuntimes
    const runtimesView = candidateRuntimes.map((rt) => {
      const { heartbeatAgeSec, heartbeatStale } = evaluateRuntime(rt)
      return {
        id: rt.id,
        name: safeClean(rt.name, 120),
        provider: rt.provider ?? 'unknown',
        runtime_mode: rt.runtime_mode ?? 'unknown',
        device_info: rt.device_info ? safeClean(rt.device_info, 120) : null,
        status: rt.status ?? 'offline',
        last_seen_at: rt.last_seen_at ?? null,
        heartbeat_age_sec: heartbeatAgeSec,
        heartbeat_stale: heartbeatStale,
      }
    })

    const mapleLocalOnline = candidateRuntimes.some((rt) => evaluateRuntime(rt).healthy)

    let targetType: 'agent' | 'squad' | 'member' | 'unassigned' | 'workspace' = 'workspace'
    let targetId: string | undefined = params.squad_id ?? params.assignee_id

    if (params.squad_id) {
      targetType = 'squad'
    } else if (params.assignee_id) {
      targetType = 'agent'
    } else if (params.issue_id) {
      const resolvedId = await this.resolveIssueId(params.issue_id)
      const issue = await this.request<RawIssue>('GET', `/api/issues/${encodeURIComponent(resolvedId)}`)
      if (issue.assignee_type === 'squad' && issue.assignee_id) {
        targetType = 'squad'
        targetId = issue.assignee_id
      } else if (issue.assignee_type === 'agent' && issue.assignee_id) {
        targetType = 'agent'
        targetId = issue.assignee_id
      } else if (issue.assignee_type === 'member' && issue.assignee_id) {
        targetType = 'member'
        targetId = issue.assignee_id
      } else {
        targetType = 'unassigned'
      }
    }

    const inspectAgent = (agentId: string, role?: string) => {
      const agent = agentById.get(agentId)
      if (!agent) {
        warnings.push(`Agent ${agentId}${role ? ` (${role})` : ''} is missing or archived.`)
        return {
          agent_id: agentId,
          name: null,
          role: role ?? null,
          agent_status: 'missing',
          runtime_id: null,
          runtime_name: null,
          runtime_status: 'missing',
          ready: false,
        }
      }
      if (!agent.runtime_bound || !agent.runtime_id) {
        warnings.push(`Agent ${safeClean(agent.name, 80)} has no bound runtime.`)
        return {
          agent_id: agent.id,
          name: safeClean(agent.name, 80),
          role: role ?? null,
          agent_status: agent.status ?? 'unknown',
          runtime_id: null,
          runtime_name: null,
          runtime_status: 'unbound',
          ready: false,
        }
      }
      const rt = runtimeById.get(agent.runtime_id)
      const rtEval = rt ? evaluateRuntime(rt) : null
      const rtOnline = rtEval?.healthy ?? false
      if (!rt) {
        warnings.push(`Runtime ${agent.runtime_id} bound to ${safeClean(agent.name, 80)} was not found.`)
      } else if (rt.status !== 'online') {
        warnings.push(
          `Runtime ${safeClean(rt.name, 80)} for ${safeClean(agent.name, 80)} is ${rt.status ?? 'offline'}.`,
        )
      } else if (rtEval?.heartbeatStale) {
        warnings.push(
          rtEval.heartbeatAgeSec === null
            ? `Runtime ${safeClean(rt.name, 80)} for ${safeClean(agent.name, 80)} has a stale/missing heartbeat.`
            : `Runtime ${safeClean(rt.name, 80)} for ${safeClean(agent.name, 80)} heartbeat is stale (${rtEval.heartbeatAgeSec}s > ${maxHeartbeatAgeSec}s).`,
        )
      }
      return {
        agent_id: agent.id,
        name: safeClean(agent.name, 80),
        role: role ?? null,
        agent_status: agent.status ?? 'unknown',
        runtime_id: agent.runtime_id,
        runtime_name: rt ? safeClean(rt.name, 80) : null,
        runtime_status: !rt
          ? 'missing'
          : rt.status === 'online' && rtEval?.heartbeatStale
            ? 'stale'
            : (rt.status ?? 'offline'),
        heartbeat_age_sec: rtEval?.heartbeatAgeSec ?? null,
        ready: rtOnline,
      }
    }

    let readyForFastExecution = false
    let targetStatus: Record<string, unknown>

    if (targetType === 'squad' && targetId) {
      const squadsRaw = await this.request<RawSquad[]>('GET', '/api/squads')
      const squad = (Array.isArray(squadsRaw) ? squadsRaw : []).find(
        (s) => s.id === targetId && !s.archived_at,
      )
      if (!squad) {
        warnings.push(`Squad ${targetId} was not found or is archived.`)
        targetStatus = { type: 'squad', id: targetId, status: 'missing', members: [] }
        readyForFastExecution = false
      } else {
        let agentMembers: Array<{ member_id: string; role: string }> = []
        try {
          const membersRaw = await this.request<
            Array<{ member_type: string; member_id: string; role: string }>
          >('GET', `/api/squads/${encodeURIComponent(squad.id)}/members`)
          agentMembers = (Array.isArray(membersRaw) ? membersRaw : [])
            .filter((m) => m.member_type === 'agent')
            .map((m) => ({ member_id: m.member_id, role: m.role }))
        } catch {
          warnings.push('Could not fetch full squad member list; fell back to member_preview.')
          agentMembers = (squad.member_preview ?? [])
            .filter((m) => m.member_type === 'agent')
            .map((m) => ({ member_id: m.member_id, role: m.role }))
        }
        if (squad.leader_id && !agentMembers.some((m) => m.member_id === squad.leader_id)) {
          agentMembers.unshift({ member_id: squad.leader_id, role: 'leader' })
        }
        const inspected = agentMembers.map((m) => inspectAgent(m.member_id, m.role))
        const allReady = inspected.length > 0 && inspected.every((m) => m.ready)
        const anyWorking = inspected.some((m) => m.agent_status === 'working')
        readyForFastExecution = allReady
        targetStatus = {
          type: 'squad',
          id: squad.id,
          name: safeClean(squad.name, 120),
          status: !allReady ? 'degraded' : anyWorking ? 'working' : 'idle',
          members: inspected,
        }
      }
    } else if (targetType === 'agent' && targetId) {
      const inspected = inspectAgent(targetId)
      readyForFastExecution = inspected.ready
      targetStatus = {
        type: 'agent',
        id: inspected.agent_id,
        name: inspected.name,
        status: inspected.ready ? inspected.agent_status : inspected.runtime_status,
        runtime_id: inspected.runtime_id,
        runtime_name: inspected.runtime_name,
        runtime_status: inspected.runtime_status,
      }
    } else if (targetType === 'member' && targetId) {
      readyForFastExecution = false
      warnings.push('Issue is assigned to a human member rather than an agent or squad.')
      targetStatus = { type: 'member', id: targetId, status: 'human_owned' }
    } else if (targetType === 'unassigned') {
      readyForFastExecution = mapleLocalOnline
      warnings.push('Issue currently has no assignee.')
      targetStatus = { type: 'unassigned', status: 'unassigned' }
    } else {
      const inspectedAgents = activeAgents.map((a) => inspectAgent(a.id))
      const readyAgents = inspectedAgents.filter((a) => a.ready)
      readyForFastExecution = mapleLocalOnline && readyAgents.length > 0
      const anyWorking = readyAgents.some((a) => a.agent_status === 'working')
      targetStatus = {
        type: 'workspace',
        status: !readyForFastExecution ? 'offline' : anyWorking ? 'working' : 'idle',
        online_agents: readyAgents.length,
        total_active_agents: inspectedAgents.length,
        agents: inspectedAgents,
      }
    }

    const summary = readyForFastExecution
      ? `Maple.local is online and target (${targetType}) is ready for fast execution.`
      : `Target (${targetType}) is not ready for fast execution: ${warnings[0] ?? 'local runtime offline.'}`

    return {
      checked_at: new Date(nowMs).toISOString(),
      max_heartbeat_age_sec: maxHeartbeatAgeSec,
      maple_local_online: mapleLocalOnline,
      ready_for_fast_execution: readyForFastExecution,
      runtimes: runtimesView,
      target_status: targetStatus,
      warnings,
      summary,
    }
  }

  async resolveAssigneeType(assigneeId: string): Promise<'agent' | 'squad'> {
    const [agentsRaw, squadsRaw] = await Promise.all([
      this.request<RawAgent[]>('GET', '/api/agents'),
      this.request<RawSquad[]>('GET', '/api/squads'),
    ])
    if ((Array.isArray(agentsRaw) ? agentsRaw : []).some((a) => a.id === assigneeId && !a.archived_at)) {
      return 'agent'
    }
    if ((Array.isArray(squadsRaw) ? squadsRaw : []).some((s) => s.id === assigneeId && !s.archived_at)) {
      return 'squad'
    }
    throw new MulticaApiError(
      400,
      'Could not resolve assignee_id to an active agent or squad; specify assignee_type explicitly.',
    )
  }

  async createIssue(input: {
    title: string
    description?: string
    status: 'backlog' | 'todo'
    priority: 'urgent' | 'high' | 'medium' | 'low' | 'none'
    project_id?: string
    assignee_id?: string
    assignee_type?: 'agent' | 'member' | 'squad'
  }) {
    let assigneeType = input.assignee_type
    if (input.assignee_id && !assigneeType) {
      assigneeType = await this.resolveAssigneeType(input.assignee_id)
    }
    const payload: Record<string, unknown> = {
      title: input.title,
      status: input.status,
      priority: input.priority,
    }
    if (input.description !== undefined) payload.description = input.description
    if (input.project_id) payload.project_id = input.project_id
    if (input.assignee_id) {
      payload.assignee_id = input.assignee_id
      payload.assignee_type = assigneeType
    }

    const created = await this.request<RawIssue>('POST', '/api/issues', payload)
    return {
      id: created.id,
      identifier: created.identifier ?? created.id,
      title: safeClean(created.title ?? input.title, 200),
      status: created.status ?? input.status,
      priority: created.priority ?? input.priority,
      project_id: created.project_id ?? input.project_id ?? null,
      assignee_type: created.assignee_type ?? assigneeType ?? null,
      assignee_id: created.assignee_id ?? input.assignee_id ?? null,
    }
  }

  async addIssueComment(input: {
    issue_id: string
    parent_comment_id?: string
    content: string
  }) {
    const resolvedId = await this.resolveIssueId(input.issue_id)
    const payload: Record<string, unknown> = {
      content: input.content,
      type: 'comment',
    }
    if (input.parent_comment_id) payload.parent_id = input.parent_comment_id

    const created = await this.request<RawComment>(
      'POST',
      `/api/issues/${encodeURIComponent(resolvedId)}/comments`,
      payload,
    )
    return {
      comment_id: created.id,
      issue_id: created.issue_id ?? resolvedId,
      parent_comment_id: created.parent_id ?? input.parent_comment_id ?? null,
      created_at: created.created_at ?? null,
    }
  }
}
