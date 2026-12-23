// Small fixtures shared by tests. No live Orca dependency.
import type { Observation, ObservedBot, ObservedHiddenSession, ObservedSession, ObservedWorker, RawAgent, RawBot, RawChat, RawDispatch, RawWorker, RawWorktree } from './collector.ts'
import { MAX_TOMBSTONE_AGE_MS, type BoardState, type DismissedEntry, type StoredNode } from './board.ts'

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

export function storedNode(id: string, overrides: Partial<StoredNode> = {}): StoredNode {
  const kind = overrides.kind ?? (id.startsWith('bot:') ? 'bot'
    : id.startsWith('pseudo:') ? 'pseudo'
      : id.startsWith('worker:') ? 'worker' : 'session')
  return {
    id,
    kind,
    parentId: null,
    name: id,
    status: 'working',
    waitNote: null,
    waitItem: null,
    where: null,
    agentLabel: null,
    createdAt: 1,
    activityAt: null,
    startedAt: null,
    finishedAt: null,
    durationSec: null,
    firstSeenAt: 1,
    active: false,
    botId: null,
    botName: null,
    chatId: null,
    chatHome: false,
    orcaSessionId: null,
    worktreeId: null,
    terminalId: null,
    dispatchId: null,
    taskId: null,
    runId: null,
    taskTitle: null,
    creatorSessionId: null,
    creatorDispatchId: null,
    assigneeSessionId: null,
    lineageFetched: false,
    source: null,
    ...overrides,
  }
}

export function buildOversizedBoardState(now: number): BoardState {
  const base = now - 20_000_000
  const rootId = 'bot:bot-dev'
  const nodes: Record<string, StoredNode> = {}
  const dismissed: Record<string, DismissedEntry> = {}
  nodes[rootId] = storedNode(rootId, {
    kind: 'bot', name: '开发工程师', status: 'working', active: true,
    botId: 'bot-dev', botName: '开发工程师', chatId: 'chat-home-dev',
    createdAt: base - 1_000_000, firstSeenAt: base - 1_000_000,
  })
  nodes['session:active-sess'] = storedNode('session:active-sess', {
    parentId: rootId, name: '活跃会话', status: 'working', active: true,
    botId: 'bot-dev', botName: '开发工程师', chatId: 'active-sess', orcaSessionId: 'active-sess',
    worktreeId: 'wt-active', agentLabel: 'pi · model',
    createdAt: base - 900_000, startedAt: base - 900_000, firstSeenAt: base - 900_000,
    activityAt: base - 1_000,
  })
  nodes['worker:active-w'] = storedNode('worker:active-w', {
    kind: 'worker', parentId: 'session:active-sess', name: 'Active Worker',
    status: 'working', active: true, dispatchId: 'active-w', taskId: 'task-active',
    runId: 'run-active', creatorSessionId: 'active-sess', worktreeId: 'wt-active',
    createdAt: base - 900_000, startedAt: base - 900_000, firstSeenAt: base - 900_000,
  })
  nodes['session:wait-sess'] = storedNode('session:wait-sess', {
    parentId: rootId, name: '等待中会话', status: 'waiting_external', active: true,
    waitNote: '等待中 Item #222 · 租约', waitItem: { botId: 'bot-dev', number: 222 },
    botId: 'bot-dev', botName: '开发工程师', chatId: 'wait-sess', orcaSessionId: 'wait-sess',
    createdAt: base - 800_000, startedAt: base - 800_000, firstSeenAt: base - 800_000,
    activityAt: base - 2_000,
  })
  nodes['session:hidden-active'] = storedNode('session:hidden-active', {
    parentId: rootId, name: '隐藏运行中会话', status: 'working', active: true,
    botId: 'bot-dev', botName: '开发工程师', chatId: 'hidden-active', orcaSessionId: 'hidden-active',
    createdAt: base - 700_000, startedAt: base - 700_000, firstSeenAt: base - 700_000,
    activityAt: base - 1_500,
  })
  dismissed['session:hidden-active'] = { at: base - 1_000, status: 'working', activityAt: base - 2_000 }
  nodes['session:stale-done'] = storedNode('session:stale-done', {
    parentId: rootId, name: '陈旧隐藏已完成', status: 'done', active: false,
    botId: 'bot-dev', botName: '开发工程师', chatId: 'stale-done', orcaSessionId: 'stale-done',
    createdAt: base - 600_000, startedAt: base - 600_000, firstSeenAt: base - 600_000,
    finishedAt: base - 500_000, durationSec: 100,
  })
  dismissed['session:stale-done'] = {
    at: now - MAX_TOMBSTONE_AGE_MS - 60_000, status: 'done', activityAt: base - 500_000,
  }
  nodes['session:hidden-done'] = storedNode('session:hidden-done', {
    parentId: rootId, name: '最近关闭已完成', status: 'done', active: false,
    botId: 'bot-dev', botName: '开发工程师', chatId: 'hidden-done', orcaSessionId: 'hidden-done',
    createdAt: base - 100_000, startedAt: base - 100_000, firstSeenAt: base - 100_000,
    finishedAt: base + 900_000, durationSec: 1000,
  })
  dismissed['session:hidden-done'] = {
    at: base + 950_000, status: 'done', activityAt: base + 900_000,
  }
  for (let i = 0; i < 160; i += 1) {
    const tag = String(i).padStart(3, '0')
    const sid = `session:done-${tag}`
    const finished = base + i * 1_000
    nodes[sid] = storedNode(sid, {
      parentId: rootId,
      name: `已完成会话 ${tag} ${'x'.repeat(180)}`,
      status: 'done', active: false,
      botId: 'bot-dev', botName: '开发工程师', chatId: `chat-${tag}`, chatHome: i % 2 === 0,
      orcaSessionId: `done-${tag}`, worktreeId: `wt-${tag}`,
      agentLabel: `pi · ${'m'.repeat(80)}`, where: `workspace · ${'w'.repeat(100)}`,
      taskTitle: `任务 ${tag} ${'t'.repeat(180)}`,
      createdAt: base - 200_000 + i * 100, startedAt: base - 200_000 + i * 100,
      firstSeenAt: base - 200_000 + i * 100, finishedAt: finished, durationSec: 100 + i,
      source: 'agent',
    })
    nodes[`worker:done-w-${tag}`] = storedNode(`worker:done-w-${tag}`, {
      kind: 'worker', parentId: sid,
      name: `Worker ${tag} ${'y'.repeat(180)}`,
      status: 'done', active: false,
      dispatchId: `done-w-${tag}`, taskId: `task-${tag}`, runId: `run-${tag}`,
      taskTitle: `子任务 ${tag} ${'z'.repeat(180)}`, creatorSessionId: `done-${tag}`,
      worktreeId: `wt-${tag}`, agentLabel: `pi · model-${'q'.repeat(60)}`,
      createdAt: base - 190_000 + i * 100, startedAt: base - 190_000 + i * 100,
      firstSeenAt: base - 190_000 + i * 100, finishedAt: finished + 500, durationSec: 50,
      source: 'oracle-worker', lineageFetched: true,
    })
    if (i < 80) {
      dismissed[sid] = {
        at: now - 1_000_000 + i * 100, status: 'done', activityAt: finished - 1_000,
      }
    }
  }
  return { version: 1, nodes, dismissed, updatedAt: now }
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
