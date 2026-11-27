import type { WorkerEnv } from '../webhook.ts'

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const issueKeyPattern = /^[A-Z][A-Z0-9_-]{0,15}-\d{1,8}$/i

export const allowedIssueCreateStatuses = ['backlog', 'todo'] as const
export const allowedIssuePriorities = ['none', 'low', 'medium', 'high', 'urgent'] as const

export class MulticaApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'MulticaApiError'
  }
}

type MulticaIssueRaw = {
  id: string
  identifier?: string
  title: string
  description?: string | null
  status: string
  priority?: string
  assignee_type?: string | null
  assignee_id?: string | null
  project_id?: string | null
  created_at?: string
  updated_at?: string
}

type MulticaCommentRaw = {
  id: string
  author_type?: string
  author_id?: string
  content?: string
  created_at?: string
  last_activity_at?: string
  reply_count?: number
  type?: string
}

type MulticaPullRequestRaw = {
  number?: number
  title?: string
  html_url?: string
  state?: string
  checks_conclusion?: string | null
  mergeable_state?: string | null
}

type MulticaInboxRaw = {
  id: string
  type?: string
  severity?: string | null
  title?: string
  body?: string | null
  summary?: string | null
  issue_id?: string | null
  issue_identifier?: string | null
  issue_status?: string | null
  issue_priority?: string | null
  actor_type?: string | null
  actor_id?: string | null
  actor?: string | null
  comment_id?: string | null
  details?: Record<string, unknown> | null
  read?: boolean
  created_at?: string
}

type MulticaProjectRaw = {
  id: string
  name: string
  status?: string
  description?: string | null
}

type MulticaAgentRaw = {
  id: string
  name: string
  description?: string | null
  status?: string
  runtime_id?: string | null
  runtime_bound?: boolean
  max_concurrent_tasks?: number
  archived_at?: string | null
}

type MulticaSquadRaw = {
  id: string
  name: string
  description?: string | null
  leader_id?: string | null
  archived_at?: string | null
  member_preview?: { member_id?: string; member_type?: string; role?: string }[]
  members?: { agent_id?: string; member_id?: string; role?: string }[]
}

type MulticaRuntimeRaw = {
  id: string
  name: string
  provider?: string
  status?: string
  last_seen_at?: string | null
  device_info?: string | null
  runtime_mode?: string | null
}

function truncate(text: string | null | undefined, max: number): { text: string; truncated: boolean } {
  const value = (text ?? '').trim()
  if (value.length <= max) return { text: value, truncated: false }
  return { text: value.slice(0, Math.max(0, max - 1)).trimEnd() + '…', truncated: true }
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

function extractList<T>(raw: unknown, key: string): T[] {
  if (Array.isArray(raw)) return raw as T[]
  if (raw && typeof raw === 'object' && key in raw) {
    const nested = (raw as Record<string, unknown>)[key]
    if (Array.isArray(nested)) return nested as T[]
  }
  return []
}

function extractTotal(raw: unknown, fallback: number): number {
  if (raw && typeof raw === 'object' && 'total' in raw && typeof (raw as { total?: unknown }).total === 'number') {
    return (raw as { total: number }).total
  }
  return fallback
}

function summarizeAgent(agent: MulticaAgentRaw) {
  return {
    id: agent.id,
    name: agent.name,
    description: truncate(agent.description, 255).text,
    status: agent.status ?? 'unknown',
    runtime_id: agent.runtime_id ?? null,
    runtime_bound: Boolean(agent.runtime_bound ?? agent.runtime_id),
  }
}

function squadMemberAgentIds(squad: MulticaSquadRaw): string[] {
  const ids = new Set<string>()
  if (squad.leader_id) ids.add(squad.leader_id)
  for (const member of squad.member_preview ?? []) {
    if (member.member_id && (member.member_type ?? 'agent') === 'agent') ids.add(member.member_id)
  }
  for (const member of squad.members ?? []) {
    const id = member.agent_id ?? member.member_id
    if (id) ids.add(id)
  }
  return [...ids]
}

function isLocalRuntime(runtime: { runtime_mode: string | null; name: string; device_info: string | null }): boolean {
  if (runtime.runtime_mode) {
    return runtime.runtime_mode === 'local'
  }
  return runtime.name.includes('Maple.local') || (runtime.device_info?.includes('Maple.local') ?? false)
}

function formatInboxActor(item: MulticaInboxRaw): string | null {
  if (item.actor) return item.actor
  if (item.actor_type && item.actor_id) return `${item.actor_type}:${item.actor_id}`
  return item.actor_type ?? null
}

function extractInboxCommentId(item: MulticaInboxRaw): string | null {
  if (typeof item.comment_id === 'string' && item.comment_id) return item.comment_id
  const detailComment = item.details?.comment_id
  return typeof detailComment === 'string' && detailComment ? detailComment : null
}

export type MulticaClientConfig = {
  apiBaseUrl: string
  appUrl?: string
  workspaceId: string
  pat: string
}

export function resolveMulticaConfig(env: Partial<WorkerEnv['Bindings']>): MulticaClientConfig {
  const pat = env.MULTICA_PAT?.trim()
  const workspaceId = env.MULTICA_WORKSPACE_ID?.trim()
  if (!pat || !workspaceId) {
    throw new MulticaApiError(503, 'Configure MULTICA_PAT and MULTICA_WORKSPACE_ID in Worker secrets.')
  }
  const baseRaw = env.MULTICA_API_BASE_URL?.trim() || 'https://api.multica.ai'
  let parsedBase: URL
  try {
    parsedBase = new URL(baseRaw)
  } catch {
    throw new MulticaApiError(503, 'MULTICA_API_BASE_URL is not a valid URL.')
  }
  if (parsedBase.protocol !== 'https:' || parsedBase.username || parsedBase.password) {
    throw new MulticaApiError(503, 'MULTICA_API_BASE_URL must use https:// without embedded credentials.')
  }
  const appRaw = env.MULTICA_APP_URL?.trim()
  return {
    apiBaseUrl: baseRaw.replace(/\/+$/, ''),
    appUrl: appRaw ? appRaw.replace(/\/+$/, '') : undefined,
    workspaceId,
    pat,
  }
}

export class MulticaClient {
  constructor(private readonly config: MulticaClientConfig) {}

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers)
    headers.set('Authorization', `Bearer ${this.config.pat}`)
    headers.set('X-Workspace-ID', this.config.workspaceId)
    headers.set('X-Workspace-Slug', '')
    headers.set('Accept', 'application/json')
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    const response = await fetch(`${this.config.apiBaseUrl}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(15_000),
    })
    const bodyText = await response.text()
    let parsed: unknown = null
    if (bodyText) {
      try {
        parsed = JSON.parse(bodyText)
      } catch {
        parsed = bodyText
      }
    }
    if (!response.ok) {
      const serverMessage =
        parsed && typeof parsed === 'object' && 'error' in parsed && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : parsed && typeof parsed === 'object' && 'message' in parsed && typeof (parsed as { message?: unknown }).message === 'string'
            ? (parsed as { message: string }).message
            : typeof parsed === 'string' && parsed.trim()
              ? parsed.trim().slice(0, 200)
              : `Multica API request failed with status ${response.status}`
      throw new MulticaApiError(response.status, serverMessage)
    }
    return parsed as T
  }

  private async resolveIssueId(issueIdOrKey: string): Promise<string> {
    const value = issueIdOrKey.trim()
    if (uuidPattern.test(value)) return value
    if (!issueKeyPattern.test(value)) {
      throw new MulticaApiError(400, 'Expected an issue UUID or identifier like POLA-3.')
    }
    const raw = await this.request<unknown>(`/api/issues/search?q=${encodeURIComponent(value)}&include_closed=true&limit=10`)
    const candidates = extractList<MulticaIssueRaw>(raw, 'issues')
    const match = candidates.find((item) => item.identifier?.toUpperCase() === value.toUpperCase())
    if (!match) throw new MulticaApiError(404, `Issue ${value} was not found.`)
    return match.id
  }

  async listIssues(params: {
    status?: string
    project_id?: string
    priority?: string
    query?: string
    limit?: number
  }) {
    const limit = clamp(params.limit, 1, 30, 15)
    let issues: MulticaIssueRaw[]
    let total: number
    let totalExact = true

    if (params.query?.trim()) {
      const postFiltered = Boolean(params.status || params.priority)
      const searchLimit = postFiltered ? 50 : limit
      const search = new URLSearchParams({
        q: params.query.trim(),
        limit: String(searchLimit),
        include_closed: 'true',
      })
      if (params.project_id) search.set('project_id', params.project_id)
      const raw = await this.request<unknown>(`/api/issues/search?${search}`)
      issues = extractList<MulticaIssueRaw>(raw, 'issues')
      if (params.status) issues = issues.filter((issue) => issue.status === params.status)
      if (params.project_id) issues = issues.filter((issue) => issue.project_id === params.project_id)
      if (params.priority) issues = issues.filter((issue) => issue.priority === params.priority)
      total = postFiltered ? issues.length : extractTotal(raw, issues.length)
      totalExact = !postFiltered
    } else {
      const search = new URLSearchParams({ limit: String(limit) })
      if (params.status) search.set('status', params.status)
      if (params.project_id) search.set('project_id', params.project_id)
      if (params.priority) search.set('priority', params.priority)
      const raw = await this.request<unknown>(`/api/issues?${search}`)
      issues = extractList<MulticaIssueRaw>(raw, 'issues')
      total = extractTotal(raw, issues.length)
    }

    return {
      total,
      total_exact: totalExact,
      issues: issues.slice(0, limit).map((issue) => ({
        id: issue.id,
        identifier: issue.identifier ?? null,
        title: issue.title,
        status: issue.status,
        priority: issue.priority ?? 'none',
        assignee_type: issue.assignee_type ?? null,
        assignee_id: issue.assignee_id ?? null,
        project_id: issue.project_id ?? null,
        updated_at: issue.updated_at ?? null,
      })),
    }
  }

  async getIssue(params: {
    issue_id: string
    include_recent_threads?: boolean
    thread_limit?: number
  }) {
    const resolvedId = await this.resolveIssueId(params.issue_id)
    const includeThreads = params.include_recent_threads ?? true
    const threadLimit = clamp(params.thread_limit, 1, 10, 5)
    const warnings: string[] = []

    const [issue, pullRequestsRaw, commentsRaw] = await Promise.all([
      this.request<MulticaIssueRaw>(`/api/issues/${encodeURIComponent(resolvedId)}`),
      this.request<unknown>(`/api/issues/${encodeURIComponent(resolvedId)}/pull-requests`).catch((error) => {
        warnings.push(
          `Failed to load pull requests: ${error instanceof Error ? error.message : 'unknown error'}`,
        )
        return { pull_requests: [] }
      }),
      includeThreads
        ? this.request<unknown>(`/api/issues/${encodeURIComponent(resolvedId)}/comments?roots_only=true&summary=true`).catch(
            (error) => {
              warnings.push(
                `Failed to load comment threads: ${error instanceof Error ? error.message : 'unknown error'}`,
              )
              return []
            },
          )
        : Promise.resolve([]),
    ])

    const desc = truncate(issue.description, 4000)
    const prs = extractList<MulticaPullRequestRaw>(pullRequestsRaw, 'pull_requests').map((pr) => ({
      number: pr.number ?? null,
      title: pr.title ?? null,
      html_url: pr.html_url ?? null,
      state: pr.state ?? null,
      checks_conclusion: pr.checks_conclusion ?? null,
      mergeable_state: pr.mergeable_state ?? null,
    }))

    const threads = extractList<MulticaCommentRaw>(commentsRaw, 'comments')
      .slice(-threadLimit)
      .map((comment) => ({
        id: comment.id,
        author_type: comment.author_type ?? null,
        author_id: comment.author_id ?? null,
        content: truncate(comment.content, 400).text,
        reply_count: comment.reply_count ?? 0,
        created_at: comment.created_at ?? null,
        last_activity_at: comment.last_activity_at ?? null,
      }))

    return {
      id: issue.id,
      identifier: issue.identifier ?? null,
      title: issue.title,
      status: issue.status,
      priority: issue.priority ?? 'none',
      assignee_type: issue.assignee_type ?? null,
      assignee_id: issue.assignee_id ?? null,
      project_id: issue.project_id ?? null,
      description: desc.text,
      description_truncated: desc.truncated,
      updated_at: issue.updated_at ?? null,
      pull_requests: prs,
      recent_threads: threads,
      partial: warnings.length > 0,
      warnings,
    }
  }

  async listUnreadInbox(params: { limit?: number }) {
    const limit = clamp(params.limit, 1, 30, 15)
    const raw = await this.request<unknown>('/api/inbox')
    const all = extractList<MulticaInboxRaw>(raw, 'items')
    const unread = all.filter((item) => item.read !== true)
    return {
      unread_total: unread.length,
      returned: Math.min(unread.length, limit),
      items: unread.slice(0, limit).map((item) => ({
        id: item.id,
        type: item.type ?? 'notification',
        severity: item.severity ?? null,
        title: item.title ?? '',
        issue_id: item.issue_id ?? null,
        issue_identifier: item.issue_identifier ?? null,
        issue_status: item.issue_status ?? null,
        issue_priority: item.issue_priority ?? null,
        actor: formatInboxActor(item),
        summary: truncate(item.body ?? item.summary, 300).text,
        comment_id: extractInboxCommentId(item),
        created_at: item.created_at ?? null,
      })),
    }
  }

  async listWorkspaceCatalog() {
    const [projectsRaw, agentsRaw, squadsRaw] = await Promise.all([
      this.request<unknown>('/api/projects'),
      this.request<unknown>('/api/agents'),
      this.request<unknown>('/api/squads'),
    ])

    const projects = extractList<MulticaProjectRaw>(projectsRaw, 'projects').map((project) => ({
      id: project.id,
      name: project.name,
      status: project.status ?? 'active',
      description: truncate(project.description, 255).text,
    }))

    const agents = extractList<MulticaAgentRaw>(agentsRaw, 'agents')
      .filter((agent) => !agent.archived_at)
      .map(summarizeAgent)

    const squads = extractList<MulticaSquadRaw>(squadsRaw, 'squads')
      .filter((squad) => !squad.archived_at)
      .map((squad) => ({
        id: squad.id,
        name: squad.name,
        description: truncate(squad.description, 255).text,
        leader_id: squad.leader_id ?? null,
        member_agent_ids: squadMemberAgentIds(squad),
      }))

    return { projects, agents, squads }
  }

  async checkExecutionReadiness(params: {
    assignee_id?: string
    squad_id?: string
    issue_id?: string
    stale_threshold_sec?: number
  }) {
    const threshold = clamp(params.stale_threshold_sec, 30, 600, 90)
    const now = Date.now()

    const [runtimesRaw, agentsRaw, squadsRaw, issue] = await Promise.all([
      this.request<unknown>('/api/runtimes'),
      this.request<unknown>('/api/agents'),
      this.request<unknown>('/api/squads'),
      params.issue_id
        ? this.resolveIssueId(params.issue_id).then((id) =>
            this.request<MulticaIssueRaw>(`/api/issues/${encodeURIComponent(id)}`),
          )
        : Promise.resolve(null),
    ])

    const runtimes = extractList<MulticaRuntimeRaw>(runtimesRaw, 'runtimes').map((runtime) => {
      const seenMs = runtime.last_seen_at ? Date.parse(runtime.last_seen_at) : Number.NaN
      const heartbeatAgeSec = Number.isFinite(seenMs) ? Math.max(0, Math.round((now - seenMs) / 1000)) : null
      const effectiveOnline = runtime.status === 'online' && heartbeatAgeSec !== null && heartbeatAgeSec <= threshold
      return {
        id: runtime.id,
        name: runtime.name,
        provider: runtime.provider ?? null,
        device_info: runtime.device_info ?? null,
        runtime_mode: runtime.runtime_mode ?? null,
        status: runtime.status ?? 'unknown',
        last_seen_at: runtime.last_seen_at ?? null,
        heartbeat_age_sec: heartbeatAgeSec,
        effective_online: effectiveOnline,
      }
    })

    const runtimeById = new Map(runtimes.map((runtime) => [runtime.id, runtime]))
    const agents = extractList<MulticaAgentRaw>(agentsRaw, 'agents').filter((agent) => !agent.archived_at)
    const agentById = new Map(agents.map((agent) => [agent.id, agent]))
    const squads = extractList<MulticaSquadRaw>(squadsRaw, 'squads').filter((squad) => !squad.archived_at)
    const squadById = new Map(squads.map((squad) => [squad.id, squad]))

    const localRuntimes = runtimes.filter(isLocalRuntime)
    const mapleLocalOnline = localRuntimes.some((runtime) => runtime.effective_online)

    const effectiveSquadId =
      params.squad_id ?? (issue?.assignee_type === 'squad' && issue.assignee_id ? issue.assignee_id : undefined)
    const effectiveAssigneeId =
      params.assignee_id ?? (issue?.assignee_type === 'agent' && issue.assignee_id ? issue.assignee_id : undefined)

    type TargetEvaluation = {
      agent_id: string
      agent_name: string | null
      agent_status: string
      runtime_id: string | null
      runtime_name: string | null
      runtime_online: boolean
    }

    const warnings: string[] = []
    let targetDescription = 'workspace'
    let hasExplicitTarget = false
    let evaluatedTargets: TargetEvaluation[] = []

    const evaluateAgentList = (list: MulticaAgentRaw[], missingIds: string[] = []): TargetEvaluation[] => {
      const present = list.map((agent) => {
        const runtime = agent.runtime_id ? runtimeById.get(agent.runtime_id) ?? null : null
        const bound = Boolean(agent.runtime_bound ?? agent.runtime_id)
        const online = Boolean(bound && runtime?.effective_online)
        if (!bound) warnings.push(`Agent ${agent.name} has no bound runtime.`)
        else if (!runtime) warnings.push(`Agent ${agent.name} points to missing runtime ${agent.runtime_id}.`)
        else if (!runtime.effective_online) {
          warnings.push(
            `Runtime ${runtime.name} for ${agent.name} is ${runtime.status} (heartbeat age: ${runtime.heartbeat_age_sec ?? 'unknown'}s).`,
          )
        }
        return {
          agent_id: agent.id,
          agent_name: agent.name,
          agent_status: agent.status ?? 'unknown',
          runtime_id: agent.runtime_id ?? null,
          runtime_name: runtime?.name ?? null,
          runtime_online: online,
        }
      })

      const missing = missingIds.map((id) => {
        warnings.push(`Squad ${targetDescription.replace(/^squad:/, '')} references missing or archived agent ${id}.`)
        return {
          agent_id: id,
          agent_name: null,
          agent_status: 'missing',
          runtime_id: null,
          runtime_name: null,
          runtime_online: false,
        }
      })

      return [...present, ...missing]
    }

    if (effectiveSquadId) {
      const squad = squadById.get(effectiveSquadId)
      if (!squad) throw new MulticaApiError(404, `Squad ${effectiveSquadId} was not found.`)
      hasExplicitTarget = true
      targetDescription = `squad:${squad.name}`
      const memberIds = squadMemberAgentIds(squad)
      const found = memberIds.map((id) => agentById.get(id)).filter((a): a is MulticaAgentRaw => Boolean(a))
      const missingIds = memberIds.filter((id) => !agentById.has(id))
      if (!memberIds.length) warnings.push(`Squad ${squad.name} has no active agents.`)
      evaluatedTargets = evaluateAgentList(found, missingIds)
    } else if (effectiveAssigneeId) {
      hasExplicitTarget = true
      const squadFallback = squadById.get(effectiveAssigneeId)
      const agent = agentById.get(effectiveAssigneeId)
      if (squadFallback) {
        targetDescription = `squad:${squadFallback.name}`
        const memberIds = squadMemberAgentIds(squadFallback)
        const found = memberIds.map((id) => agentById.get(id)).filter((a): a is MulticaAgentRaw => Boolean(a))
        const missingIds = memberIds.filter((id) => !agentById.has(id))
        if (!memberIds.length) warnings.push(`Squad ${squadFallback.name} has no active agents.`)
        evaluatedTargets = evaluateAgentList(found, missingIds)
      } else if (agent) {
        targetDescription = `agent:${agent.name}`
        evaluatedTargets = evaluateAgentList([agent])
      } else {
        throw new MulticaApiError(404, `Assignee ${effectiveAssigneeId} was not found as an active agent or squad.`)
      }
    } else {
      evaluatedTargets = evaluateAgentList(agents)
    }

    const readyForFastExecution = hasExplicitTarget
      ? evaluatedTargets.length > 0 && evaluatedTargets.every((target) => target.runtime_online)
      : evaluatedTargets.some((target) => target.runtime_online)

    const reason = readyForFastExecution
      ? hasExplicitTarget
        ? `All required runtimes for ${targetDescription} are online within the ${threshold}s heartbeat threshold.`
        : `At least one workspace agent runtime is online within the ${threshold}s heartbeat threshold.`
      : warnings[0] ?? `No online runtime is ready for ${targetDescription}.`

    return {
      maple_local_online: mapleLocalOnline,
      ready_for_fast_execution: readyForFastExecution,
      stale_threshold_sec: threshold,
      reason,
      warnings,
      runtimes,
      target_agents: evaluatedTargets,
    }
  }

  async createIssue(params: {
    title: string
    description: string
    status?: (typeof allowedIssueCreateStatuses)[number]
    priority?: (typeof allowedIssuePriorities)[number]
    project_id?: string
    assignee_id?: string
    assignee_type?: 'agent' | 'squad'
  }) {
    const status = params.status ?? 'backlog'
    const priority = params.priority ?? 'none'
    let assigneeType = params.assignee_type

    if (params.assignee_id && !assigneeType) {
      const [agentsRaw, squadsRaw] = await Promise.all([
        this.request<unknown>('/api/agents'),
        this.request<unknown>('/api/squads'),
      ])
      const agents = extractList<MulticaAgentRaw>(agentsRaw, 'agents')
      const squads = extractList<MulticaSquadRaw>(squadsRaw, 'squads')
      if (agents.some((agent) => agent.id === params.assignee_id)) assigneeType = 'agent'
      else if (squads.some((squad) => squad.id === params.assignee_id)) assigneeType = 'squad'
      else throw new MulticaApiError(400, `Could not resolve assignee_id ${params.assignee_id} to an agent or squad.`)
    }

    const created = await this.request<MulticaIssueRaw>('/api/issues', {
      method: 'POST',
      body: JSON.stringify({
        title: params.title,
        description: params.description,
        status,
        priority,
        ...(params.project_id ? { project_id: params.project_id } : {}),
        ...(params.assignee_id ? { assignee_id: params.assignee_id, assignee_type: assigneeType } : {}),
      }),
    })

    return {
      id: created.id,
      identifier: created.identifier ?? null,
      title: created.title,
      status: created.status,
      priority: created.priority ?? priority,
      assignee_type: created.assignee_type ?? assigneeType ?? null,
      assignee_id: created.assignee_id ?? params.assignee_id ?? null,
      url: this.config.appUrl ? `${this.config.appUrl}/issues/${created.identifier ?? created.id}` : null,
    }
  }

  async addIssueComment(params: {
    issue_id: string
    content: string
    parent_comment_id?: string
  }) {
    const resolvedId = await this.resolveIssueId(params.issue_id)
    const created = await this.request<MulticaCommentRaw>(
      `/api/issues/${encodeURIComponent(resolvedId)}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: params.content,
          type: 'comment',
          ...(params.parent_comment_id ? { parent_id: params.parent_comment_id } : {}),
        }),
      },
    )

    return {
      comment_id: created.id,
      issue_id: resolvedId,
      parent_comment_id: params.parent_comment_id ?? null,
      created_at: created.created_at ?? null,
    }
  }
}

export function createMulticaClient(env: Partial<WorkerEnv['Bindings']>): MulticaClient {
  return new MulticaClient(resolveMulticaConfig(env))
}
