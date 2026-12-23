// Small fixtures shared by tests. No live Orca dependency.
import type { Observation, ObservedBot, ObservedHiddenSession, ObservedSession, ObservedWorker, RawAgent, RawBot, RawChat, RawDispatch, RawWorker, RawWorktree } from './collector.ts'

export const BOT_DEV: RawBot = { id: 'bot-dev', name: '开发工程师', agent: 'pi', paused: false }
export const BOT_QA: RawBot = { id: 'bot-qa', name: '测试工程师', agent: 'claude', paused: false }

export const CHATS: Array<{ botName: string; chat: RawChat }> = [
  { botName: '开发工程师', chat: { id: 'chat-home-dev', title: 'Home', home: true, closed: false } },
  { botName: '开发工程师', chat: { id: 'chat-task-dev', title: '修复登录问题', home: false, closed: false } },
  { botName: '开发工程师', chat: { id: 'bot-group-member-group-1', title: '新版项目组', home: false, closed: false } },
  { botName: '测试工程师', chat: { id: 'chat-home-qa', title: 'Home', home: true, closed: false } },
  { botName: '测试工程师', chat: { id: 'chat-qa-open', title: '独立验收', home: false, closed: false } },
]

export const WORKTREES: RawWorktree[] = [
  { worktreeId: 'folder:bot-dev', bot: '开发工程师', botHome: true, displayName: '开发工程师', repo: 'Bots' },
  { worktreeId: 'folder:bot-qa', bot: '测试工程师', botHome: true, displayName: '测试工程师', repo: 'Bots' },
  { worktreeId: 'wt-dev-1', bot: '开发工程师', displayName: 'dev-feature', repo: 'app' },
  { worktreeId: 'wt-qa-1', bot: '测试工程师', displayName: 'qa-feature', repo: 'app' },
  { worktreeId: 'folder:direct', displayName: 'direct-ws', repo: 'misc' },
]

export function agent(overrides: Partial<RawAgent> & { orcaSessionId: string }): RawAgent {
  return {
    kind: 'chat',
    agent: 'pi',
    state: 'working',
    worktreeId: 'folder:bot-dev',
    workspace: '开发工程师',
    hostId: 'local',
    title: '开发工程师',
    updatedAt: 1000,
    ...overrides,
  }
}

export function dispatch(overrides: Partial<RawDispatch> & { id: string }): RawDispatch {
  return {
    task_id: `task_${overrides.id}`,
    run_id: 'run_1',
    status: 'dispatched',
    creator_orca_session_id: 'chat-task-dev',
    creator_dispatch_id: null,
    assignee_orca_session_id: null,
    dispatched_at: '2026-12-22 05:00:32',
    created_at: '2026-12-22 05:00:32',
    ...overrides,
  }
}

export function activeWorker(overrides: Partial<RawWorker> & { dispatchId: string }): RawWorker {
  const id = overrides.dispatchId
  return {
    taskId: `task_${id}`,
    runId: 'run_1',
    workerState: 'ready',
    dispatchStatus: 'dispatched',
    terminalState: 'active',
    outcome: 'in_progress',
    workerTerminalState: 'active',
    terminalHandle: `term_${id}`,
    agentTerminalHandle: `term_${id}`,
    resource: { worktreeId: 'wt-dev-1', terminalHandle: `term_${id}`, endpointIncarnation: 'structured:assignee-1' },
    projection: {
      provider: { id: 'pi', model: 'gpt-5' },
      workspace: { id: 'wt-dev-1', kind: 'folder_or_worktree' },
      stage: { worker: 'ready', dispatch: 'dispatched', detail: 'input_accepted', activity: 'working' },
      outcome: 'in_progress',
      liveness: { verdict: 'live' },
      attention: { categories: [], requiresAction: false },
    },
    ...overrides,
  }
}

export function observedSession(orcaSessionId: string, overrides: Partial<ObservedSession> = {}): ObservedSession {
  return {
    orcaSessionId,
    name: `任务 ${orcaSessionId}`,
    title: `任务 ${orcaSessionId}`,
    where: 'Bot 会话',
    createdAt: null,
    activityAt: null,
    status: 'working',
    waitNote: null,
    waitItem: null,
    agent: 'pi',
    model: null,
    workspace: '开发工程师',
    worktreeId: 'wt-dev-1',
    botId: 'bot-dev',
    botName: '开发工程师',
    chatId: orcaSessionId,
    chatTitle: null,
    chatHome: false,
    isDirect: false,
    ...overrides,
  }
}

export function observedHiddenSession(
  orcaSessionId: string,
  overrides: Partial<ObservedHiddenSession> = {},
): ObservedHiddenSession {
  return {
    orcaSessionId,
    activityAt: null,
    name: `任务 ${orcaSessionId}`,
    title: `任务 ${orcaSessionId}`,
    where: 'Bot 会话',
    agent: 'pi',
    model: null,
    workspace: '开发工程师',
    worktreeId: 'wt-dev-1',
    botId: 'bot-dev',
    botName: '开发工程师',
    chatId: orcaSessionId,
    chatTitle: null,
    chatHome: false,
    ...overrides,
  }
}

export function observedWorker(dispatchId: string, overrides: Partial<ObservedWorker> = {}): ObservedWorker {
  return {
    dispatchId,
    taskId: `task_${dispatchId}`,
    runId: 'run_1',
    name: `Worker ${dispatchId}`,
    title: `Worker ${dispatchId}`,
    agentLabel: 'pi · gpt-5',
    status: 'working',
    waitNote: null,
    startedAt: 1_000_000,
    createdAt: null,
    worktreeId: 'wt-dev-1',
    terminalId: `term_${dispatchId}`,
    creatorSessionId: 'sess-1',
    creatorDispatchId: null,
    assigneeSessionId: `assignee-${dispatchId}`,
    ...overrides,
  }
}

export function observedBot(overrides: Partial<ObservedBot> = {}): ObservedBot {
  return {
    id: 'bot-dev',
    name: '开发工程师',
    agent: 'pi',
    homeChatId: 'chat-home-dev',
    ...overrides,
  }
}

export function makeObservation(input: {
  sessions?: ObservedSession[]
  workers?: ObservedWorker[]
  sessionMeta?: Record<string, ObservedSession>
  hiddenSessions?: ObservedHiddenSession[]
  sessionCreatedAt?: Record<string, number>
  bots?: ObservedBot[]
  warnings?: string[]
} = {}): Observation {
  const sessions = input.sessions ?? []
  const sessionMeta: Record<string, ObservedSession> = { ...(input.sessionMeta ?? {}) }
  const sessionCreatedAt: Record<string, number> = { ...(input.sessionCreatedAt ?? {}) }
  for (const session of sessions) {
    sessionMeta[session.orcaSessionId] = session
    if (typeof session.createdAt === 'number' && Number.isFinite(session.createdAt)) {
      sessionCreatedAt[session.orcaSessionId] = session.createdAt
    }
  }
  return {
    bots: input.bots ?? [observedBot(), observedBot({ id: 'bot-qa', name: '测试工程师', agent: 'claude', homeChatId: 'chat-home-qa' })],
    sessions,
    sessionMeta,
    hiddenSessions: input.hiddenSessions ?? [],
    sessionCreatedAt,
    workers: input.workers ?? [],
    warnings: input.warnings ?? [],
  }
}
