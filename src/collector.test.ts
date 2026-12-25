// Collector normalization tests: pure fixtures, no live Orca dependency.
import { assert, test } from 'orca/testing'
import {
  buildObservation,
  createLiveCollector,
  formatNeedsYouWaitNote,
  formatWaitingExternalNote,
  normalizeBotItems,
  normalizeNeedsYouItems,
  parseDispatchTime,
  workerIsActive,
} from './collector.ts'
import { buildBoard, buildSnapshot, createBoardMemory, dismissNode, reviewDismissals } from './board.ts'
import type { Observation } from './collector.ts'
import type { Dismissals } from './dismissals.ts'
import { BOT_QA, BOT_DEV, CHATS, WORKTREES, activeWorker, agent, dispatch, finishedWorker } from './fixtures.ts'

const snapshotOf = (observation: Observation, now: number) => buildSnapshot(buildBoard(observation, now), {}, now)

test('parseDispatchTime handles UTC strings, seconds and milliseconds', () => {
  assert.equal(parseDispatchTime('2026-12-22 05:00:32'), Date.parse('2026-12-22T05:00:32Z'))
  assert.equal(parseDispatchTime('2026-12-22T05:00:32.610Z'), Date.parse('2026-12-22T05:00:32.610Z'))
  assert.equal(parseDispatchTime(1797915632), 1797915632000)
  assert.equal(parseDispatchTime(1797915632610), 1797915632610)
  assert.equal(parseDispatchTime('nonsense'), null)
  assert.equal(parseDispatchTime(0), null)
})

test('collector normalizes bots/chats/agents/workers and attaches dual lineage', () => {
  const agents = [
    agent({ orcaSessionId: 'chat-task-dev', title: '开发工程师', worktreeId: 'folder:bot-dev', workspace: '开发工程师' }),
    // Assignee session of ctx_d1: must NOT become a plain session node.
    agent({ orcaSessionId: 'assignee-1', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature', title: '实现插件' }),
    // Assignee session of nested worker ctx_d2: also excluded.
    agent({ orcaSessionId: 'assignee-2', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature', title: '实现子任务' }),
    agent({ orcaSessionId: 'sess-direct-1', state: 'working', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '排查支付回调' }),
    agent({ orcaSessionId: 'sess-wait-1', state: 'blocked', worktreeId: 'wt-dev-1', workspace: 'dev-feature', title: '等审批' }),
    // Done agent that created an active worker: metadata still available for the session node.
    agent({ orcaSessionId: 'sess-done-creator', state: 'done', worktreeId: 'folder:bot-qa', workspace: '测试工程师', title: '测试工程师' }),
  ]
  const workers = [
    activeWorker({ dispatchId: 'ctx_d1', taskId: 'task_1', runId: 'run_1' }),
    activeWorker({
      dispatchId: 'ctx_d2',
      taskId: 'task_2',
      runId: 'run_1',
      resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_d2', endpointIncarnation: 'structured:assignee-2' },
    }),
    activeWorker({
      dispatchId: 'ctx_d3',
      taskId: 'task_3',
      runId: 'run_1',
      workerState: 'succeeded',
      dispatchStatus: 'completed',
      outcome: 'succeeded',
      terminalState: 'released',
      projection: { outcome: 'succeeded', liveness: { verdict: 'exited' }, stage: { worker: 'succeeded', activity: 'unknown' } },
      resource: { worktreeId: 'wt-dev-1', endpointIncarnation: 'structured:done-worker-assignee' },
    }),
    // A worker of another bot whose creator agent is done but still in the agent list.
    activeWorker({
      dispatchId: 'ctx_qa',
      taskId: 'task_qa',
      runId: 'run_qa',
      resource: { worktreeId: 'wt-qa-1', terminalHandle: 'term_ctx_qa', endpointIncarnation: 'structured:assignee-qa' },
      projection: { provider: { id: 'claude', model: 'sonnet' }, stage: { activity: 'working' }, outcome: 'in_progress', liveness: { verdict: 'live' } },
    }),
  ]
  const dispatches = {
    task_1: dispatch({ id: 'ctx_d1', task_id: 'task_1', creator_orca_session_id: 'chat-task-dev', assignee_orca_session_id: 'assignee-1' }),
    task_2: dispatch({
      id: 'ctx_d2', task_id: 'task_2', creator_orca_session_id: 'assignee-1', creator_dispatch_id: 'ctx_d1', assignee_orca_session_id: 'assignee-2',
    }),
    task_qa: dispatch({ id: 'ctx_qa', task_id: 'task_qa', creator_orca_session_id: 'sess-done-creator', assignee_orca_session_id: 'assignee-qa' }),
  }
  const observation = buildObservation({
    now: 2_000_000,
    bots: [BOT_DEV, BOT_QA],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers,
    dispatches,
    taskTitles: {
      run_1: { ctx_d1: '实现插件', ctx_d2: '实现子任务' },
      run_qa: { ctx_qa: '独立验收' },
    },
  })

  // Bot home chat ids are mapped from chat records.
  const dev = observation.bots.find((bot) => bot.name === '开发工程师')
  assert.ok(dev)
  assert.equal(dev.homeChatId, 'chat-home-dev')
  const qa = observation.bots.find((bot) => bot.name === '测试工程师')
  assert.ok(qa)
  assert.equal(qa.homeChatId, 'chat-home-qa')

  // Plain sessions: assignee sessions are excluded; direct session falls to pseudo-root mapping.
  const plainIds = observation.sessions.map((session) => session.orcaSessionId).sort()
  assert.deepEqual(plainIds, ['chat-task-dev', 'sess-direct-1', 'sess-done-creator', 'sess-wait-1'])

  const botSession = observation.sessions.find((session) => session.orcaSessionId === 'chat-task-dev')
  assert.ok(botSession)
  assert.equal(botSession.botName, '开发工程师')
  assert.equal(botSession.botId, 'bot-dev')
  assert.equal(botSession.chatId, 'chat-task-dev')
  assert.equal(botSession.name, '修复登录问题')
  assert.equal(botSession.where, 'Bot 会话')
  assert.equal(botSession.status, 'working')
  assert.equal(botSession.isDirect, false)

  const direct = observation.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')
  assert.ok(direct)
  assert.equal(direct.isDirect, true)
  assert.equal(direct.botId, null)
  assert.equal(direct.name, '排查支付回调')
  assert.equal(direct.where, 'workspace · direct-ws')

  const waiting = observation.sessions.find((session) => session.orcaSessionId === 'sess-wait-1')
  assert.ok(waiting)
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.waitNote, '等待你处理')
  // Mapped to the bot through the worktree's bot field even without a chat hit.
  assert.equal(waiting.botName, '开发工程师')

  // The succeeded worker has no lineage here, so there is nothing to show it by; the live ones do.
  assert.deepEqual(observation.workers.map((worker) => worker.dispatchId).sort(), ['ctx_d1', 'ctx_d2', 'ctx_qa'])
  const d1 = observation.workers.find((worker) => worker.dispatchId === 'ctx_d1')
  assert.ok(d1)
  assert.equal(d1.name, '实现插件')
  assert.equal(d1.agentLabel, 'pi · gpt-5')
  assert.equal(d1.creatorSessionId, 'chat-task-dev')
  assert.equal(d1.assigneeSessionId, 'assignee-1')
  assert.equal(d1.worktreeId, 'wt-dev-1')
  assert.equal(d1.status, 'working')
  assert.equal(d1.startedAt, Date.parse('2026-12-22T05:00:32Z'))

  const d2 = observation.workers.find((worker) => worker.dispatchId === 'ctx_d2')
  assert.ok(d2)
  assert.equal(d2.creatorDispatchId, 'ctx_d1')
  assert.equal(d2.creatorSessionId, 'assignee-1')
  assert.equal(d2.name, '实现子任务')

  // Metadata for the done creator session is available for the session node.
  assert.ok(observation.sessionMeta['sess-done-creator'])
  assert.equal(observation.sessionMeta['sess-done-creator'].botName, '测试工程师')

  // Hierarchy assembled by the board: worker attaches to bot chat session; nested worker under parent.
  const snapshot = snapshotOf(observation, 2_000_000)
  const devRoot = snapshot.roots.find((root) => root.id === 'bot:bot-dev')
  assert.ok(devRoot)
  const chatNode = devRoot.children.find((child) => child.id === 'session:chat-task-dev')
  assert.ok(chatNode)
  const workerNode = chatNode.children.find((child) => child.id === 'worker:ctx_d1')
  assert.ok(workerNode)
  assert.ok(workerNode.children.some((child) => child.id === 'worker:ctx_d2'))
  // Assignee sessions never appear as separate session nodes.
  const pseudoRoot = snapshot.roots.find((root) => root.id === 'pseudo:workspaces')
  assert.ok(pseudoRoot)
  assert.ok(pseudoRoot.children.some((child) => child.id === 'session:sess-direct-1'))
  assert.ok(!pseudoRoot.children.some((child) => child.id.includes('assignee-1')))
  assert.ok(!devRoot.children.some((child) => child.id === 'session:assignee-1'))

  const qaRoot = snapshot.roots.find((root) => root.id === 'bot:bot-qa')
  assert.ok(qaRoot)
  const qaSessions = qaRoot.children
  assert.equal(qaSessions.length, 1)
  assert.equal(qaSessions[0].id, 'session:sess-done-creator')
  assert.equal(qaSessions[0].status, 'working')
  assert.equal(qaSessions[0].children[0].name, '独立验收')
})

test('waiting and queued mapping covers agents, worker-show observation and projection attention', () => {
  const agents = [
    agent({ orcaSessionId: 'sess-wait', state: 'blocked', worktreeId: 'folder:bot-dev' }),
    agent({ orcaSessionId: 'sess-worker-a', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature' }),
    agent({ orcaSessionId: 'sess-worker-b', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature' }),
    agent({ orcaSessionId: 'sess-worker-c', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature' }),
  ]
  const workers = [
    activeWorker({
      dispatchId: 'ctx_wait',
      taskId: 'task_wait',
      workerState: 'ready',
      resource: { worktreeId: 'wt-dev-1', endpointIncarnation: 'structured:sess-worker-a' },
    }),
    activeWorker({
      dispatchId: 'ctx_queued',
      taskId: 'task_queued',
      workerState: 'queued',
      dispatchStatus: 'queued',
      terminalState: null,
      resource: { worktreeId: 'wt-dev-1', endpointIncarnation: 'structured:sess-worker-b' },
      projection: {
        stage: { worker: 'queued', dispatch: 'queued', activity: 'unknown' },
        outcome: 'queued',
        liveness: { verdict: 'pending' },
      },
    }),
    activeWorker({
      dispatchId: 'ctx_attention',
      taskId: 'task_attention',
      resource: { worktreeId: 'wt-dev-1', endpointIncarnation: 'structured:sess-worker-c' },
      projection: {
        provider: { id: 'pi' },
        stage: { worker: 'ready', dispatch: 'dispatched', activity: 'working' },
        outcome: 'in_progress',
        liveness: { verdict: 'live' },
        attention: { categories: ['input'], requiresAction: true },
      },
    }),
  ]
  const dispatches = {
    task_wait: dispatch({ id: 'ctx_wait', task_id: 'task_wait', creator_orca_session_id: 'sess-wait', assignee_orca_session_id: 'sess-worker-a' }),
    task_queued: dispatch({ id: 'ctx_queued', task_id: 'task_queued', creator_orca_session_id: 'sess-wait', assignee_orca_session_id: 'sess-worker-b' }),
    task_attention: dispatch({ id: 'ctx_attention', task_id: 'task_attention', creator_orca_session_id: 'sess-wait', assignee_orca_session_id: 'sess-worker-c' }),
  }
  const observation = buildObservation({
    now: 1_500_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers,
    dispatches,
    taskTitles: { run_1: { ctx_wait: '等待任务', ctx_queued: '排队任务', ctx_attention: '需要输入' } },
    waitByDispatch: {
      ctx_wait: { checked: true, agentWait: { reason: '等待你批准发布到 SIT', source: 'hook' } },
      ctx_queued: { checked: true, agentWait: null },
    },
  })

  const sessionWait = observation.sessions.find((session) => session.orcaSessionId === 'sess-wait')
  assert.ok(sessionWait)
  assert.equal(sessionWait.status, 'waiting')
  assert.equal(sessionWait.waitNote, '等待你处理')

  const waitWorker = observation.workers.find((worker) => worker.dispatchId === 'ctx_wait')
  assert.ok(waitWorker)
  assert.equal(waitWorker.status, 'waiting')
  assert.equal(waitWorker.waitNote, '等待你处理：等待你批准发布到 SIT')

  const queued = observation.workers.find((worker) => worker.dispatchId === 'ctx_queued')
  assert.ok(queued)
  assert.equal(queued.status, 'queued')
  assert.equal(queued.waitNote, null)

  const attention = observation.workers.find((worker) => worker.dispatchId === 'ctx_attention')
  assert.ok(attention)
  assert.equal(attention.status, 'waiting')
  assert.equal(attention.waitNote, '等待你处理')
  assert.equal(attention.agentLabel, 'pi')

  // A checked worker-show agentWait:null means clear, not waiting.
  const cleared = buildObservation({
    now: 1_500_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents: [agent({ orcaSessionId: 'sess-x', worktreeId: 'wt-dev-1' })],
    worktrees: WORKTREES,
    workers: [activeWorker({ dispatchId: 'ctx_clear', resource: { worktreeId: 'wt-dev-1', endpointIncarnation: 'structured:sess-x' } })],
    dispatches: { task_ctx_clear: dispatch({ id: 'ctx_clear', task_id: 'task_ctx_clear', creator_orca_session_id: 'sess-x' }) },
    waitByDispatch: { ctx_clear: { checked: true, agentWait: null } },
  })
  assert.equal(cleared.workers[0].status, 'working')

  // Stats: waiting counts waiting nodes; queued is separate from running workers.
  const snapshot = snapshotOf(observation, 1_500_000)
  assert.equal(snapshot.stats.liveSessions, 1)
  assert.equal(snapshot.stats.queuedWorkers, 1)
  assert.equal(snapshot.stats.runningWorkers, 2)
  assert.equal(snapshot.stats.waiting, 3) // blocked session + 2 waiting workers
})

test('workerIsActive ignores finished history and handles queued/starting workers', () => {
  assert.equal(workerIsActive(activeWorker({ dispatchId: 'a' })), true)
  assert.equal(workerIsActive({ workerState: 'queued', dispatchStatus: 'queued' }), true)
  assert.equal(workerIsActive({ workerState: 'starting' }), true)
  assert.equal(workerIsActive({ workerState: 'succeeded', dispatchStatus: 'completed' }), false)
  assert.equal(workerIsActive({ workerState: 'stopped', dispatchStatus: 'failed' }), false)
  assert.equal(workerIsActive({ workerState: 'ready', dispatchStatus: 'dispatched', terminalState: 'released' }), false)
  assert.equal(workerIsActive({ workerState: 'ready', dispatchStatus: 'dispatched', terminalState: 'active' }), true)
})

test('group chat member and folder/workspace mapping caveats stay best-effort', () => {
  const agents = [
    // Group member session id matches the special chat id in bot chats.
    agent({ orcaSessionId: 'bot-group-member-group-1', state: 'working', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    // Ordinary bot session whose agent is missing from chats: mapped by worktree bot only.
    agent({ orcaSessionId: 'orphan-bot-session', state: 'working', worktreeId: 'wt-dev-1', workspace: 'dev-feature', title: '无聊天记录' }),
  ]
  const observation = buildObservation({
    now: 2_000_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers: [],
  })
  const group = observation.sessions.find((session) => session.orcaSessionId === 'bot-group-member-group-1')
  assert.ok(group)
  assert.equal(group.botName, '开发工程师')
  assert.equal(group.where, '群聊 · 新版项目组')
  assert.equal(group.chatId, 'bot-group-member-group-1')
  const orphan = observation.sessions.find((session) => session.orcaSessionId === 'orphan-bot-session')
  assert.ok(orphan)
  assert.equal(orphan.botName, '开发工程师')
  assert.equal(orphan.where, 'workspace · dev-feature')
  assert.equal(orphan.chatId, 'orphan-bot-session')
  assert.equal(orphan.name, '无聊天记录')
})

test('Git 项目按仓库 ID 分组，项目下保留各工作区的会话', () => {
  const now = 2_500_000
  // 两个项目都有 main；第一个项目的 test 模拟 worktree ps 暂时缺少记录。
  const observation = buildObservation({
    now, bots: [], chats: [], workers: [],
    agents: [
      agent({ orcaSessionId: 'jira-main', state: 'working', workspace: 'main', worktreeId: 'jira::C:/jira' }),
      agent({ orcaSessionId: 'jira-test', state: 'working', workspace: 'test', worktreeId: 'jira::C:/jira-test', repo: 'jira-bug-extension' }),
      agent({ orcaSessionId: 'other-main', state: 'working', workspace: 'main', worktreeId: 'other::C:/other' }),
    ],
    worktrees: [
      { worktreeId: 'jira::C:/jira', repoId: 'jira', repo: 'jira-bug-extension', workspaceKind: 'git' },
      { worktreeId: 'other::C:/other', repoId: 'other', repo: 'other', workspaceKind: 'git' },
    ],
  })
  const projects = snapshotOf(observation, now).roots[0].children
  const jira = projects.find((node) => node.name === 'jira-bug-extension')
  assert.ok(jira)
  assert.deepEqual(jira.children.map((node) => [node.name, node.children[0].id]), [
    ['main', 'session:jira-main'], ['test', 'session:jira-test'],
  ])
  assert.equal(projects.find((node) => node.name === 'other')?.children[0].children[0].id, 'session:other-main')
})

test('finished workers with known lineage are reported with their real times and agent', () => {
  const observation = buildObservation({
    now: Date.parse('2026-12-22T06:00:00Z'),
    bots: [BOT_DEV],
    chats: CHATS,
    agents: [agent({ orcaSessionId: 'chat-task-dev' })],
    worktrees: WORKTREES,
    workers: [
      finishedWorker({ dispatchId: 'ctx_done', taskId: 'task_done' }),
      finishedWorker({ dispatchId: 'ctx_pending', taskId: 'task_pending' }),
    ],
    dispatches: {
      ctx_done: dispatch({ id: 'ctx_done', task_id: 'task_done', completed_at: '2026-12-22T05:10:00.000Z' }),
    },
    taskTitles: { run_1: { task_done: '已完成的任务' } },
    sessionModels: { 'assignee-ctx_done': { provider: 'pi', model: 'gpt-5', createdAt: null } },
  })
  // One whose lineage is still being read is held back rather than shown in the wrong place.
  assert.deepEqual(observation.workers.map((worker) => worker.dispatchId), ['ctx_done'])
  const [worker] = observation.workers
  assert.equal(worker.status, 'done')
  assert.equal(worker.name, '已完成的任务')
  assert.equal(worker.agentLabel, 'pi · gpt-5')
  assert.equal(worker.startedAt, Date.parse('2026-12-22T05:00:32Z'))
  assert.equal(worker.finishedAt, Date.parse('2026-12-22T05:10:00Z'))
  assert.equal(worker.creatorSessionId, 'chat-task-dev')
})

test('a retried task keeps each dispatch on its own record', () => {
  const observation = buildObservation({
    now: Date.parse('2026-12-22T06:00:00Z'),
    bots: [BOT_DEV], chats: CHATS, agents: [], worktrees: WORKTREES,
    workers: [finishedWorker({ dispatchId: 'ctx_second', taskId: 'task_same' }), finishedWorker({ dispatchId: 'ctx_first', taskId: 'task_same' })],
    dispatches: {
      ctx_second: dispatch({ id: 'ctx_second', created_at: '2026-12-22 05:30:00' }),
      ctx_first: dispatch({ id: 'ctx_first', created_at: '2026-12-22 05:00:00' }),
    },
  })
  assert.deepEqual(observation.workers.map((worker) => worker.createdAt), [
    Date.parse('2026-12-22T05:30:00Z'), Date.parse('2026-12-22T05:00:00Z'),
  ])
})

test('sessions normalize provider/model for bot chats, direct sessions and synthesized parents', () => {
  const agents = [
    agent({ orcaSessionId: 'chat-task-dev', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'sess-direct-1', agent: 'claude', state: 'working', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '排查回调' }),
    agent({ orcaSessionId: 'sess-opencode', agent: 'opencode', state: 'working', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '没有模型的 opencode' }),
    agent({ orcaSessionId: 'sess-only-model', agent: null, state: 'working', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '只有模型' }),
    // Done agent that created an active worker: its metadata still gets provider/model.
    agent({ orcaSessionId: 'sess-done-creator', agent: 'pi', state: 'done', worktreeId: 'folder:bot-qa', workspace: '测试工程师', title: '测试工程师' }),
  ]
  const workers = [
    activeWorker({
      dispatchId: 'ctx_qa',
      taskId: 'task_qa',
      runId: 'run_qa',
      resource: { worktreeId: 'wt-qa-1', terminalHandle: 'term_ctx_qa', endpointIncarnation: 'structured:assignee-qa' },
    }),
    activeWorker({
      dispatchId: 'ctx_ghost',
      taskId: 'task_ghost',
      runId: 'run_1',
      resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_ghost', endpointIncarnation: 'structured:assignee-ghost' },
    }),
  ]
  const observation = buildObservation({
    now: 2_500_000,
    bots: [BOT_DEV, BOT_QA],
    chats: CHATS,
    agents,
    worktrees: WORKTREES.map((entry) => entry.worktreeId === 'folder:direct'
      ? { ...entry, path: 'C:\\work\\direct-ws' }
      : entry),
    workers,
    dispatches: {
      task_qa: dispatch({ id: 'ctx_qa', task_id: 'task_qa', run_id: 'run_qa', creator_orca_session_id: 'sess-done-creator', assignee_orca_session_id: 'assignee-qa' }),
      task_ghost: dispatch({ id: 'ctx_ghost', task_id: 'task_ghost', run_id: 'run_1', creator_orca_session_id: 'ghost-session', assignee_orca_session_id: 'assignee-ghost' }),
    },
    taskTitles: {
      run_qa: { ctx_qa: '独立验收' },
      run_1: { ctx_ghost: '幽灵任务' },
    },
    sessionModels: {
      'chat-task-dev': { provider: 'pi', model: 'easyrouter-agent/deepseek-v4.1-flash', createdAt: null },
      'sess-direct-1': { provider: 'claude', model: 'claude-opus-5-5', createdAt: null },
      'sess-opencode': { provider: 'opencode', model: null, createdAt: null },
      'sess-only-model': { provider: null, model: 'only-model', createdAt: null },
      'sess-done-creator': { provider: 'pi', model: 'model-synth', createdAt: null },
      'ghost-session': { provider: 'codex', model: 'gpt-6.1-sol', createdAt: null },
    },
  })

  const botSession = observation.sessions.find((session) => session.orcaSessionId === 'chat-task-dev')
  assert.ok(botSession)
  assert.equal(botSession.agent, 'pi')
  assert.equal(botSession.model, 'easyrouter-agent/deepseek-v4.1-flash')

  const direct = observation.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')
  assert.ok(direct)
  assert.equal(direct.agent, 'claude')
  assert.equal(direct.model, 'claude-opus-5-5')
  assert.equal(direct.workspacePath, 'C:\\work\\direct-ws')

  const opencode = observation.sessions.find((session) => session.orcaSessionId === 'sess-opencode')
  assert.ok(opencode)
  assert.equal(opencode.agent, 'opencode')
  assert.equal(opencode.model, null)

  const onlyModel = observation.sessions.find((session) => session.orcaSessionId === 'sess-only-model')
  assert.ok(onlyModel)
  assert.equal(onlyModel.agent, null)
  assert.equal(onlyModel.model, 'only-model')

  const synthesized = observation.sessionMeta['sess-done-creator']
  assert.ok(synthesized)
  assert.equal(synthesized.agent, 'pi')
  assert.equal(synthesized.model, 'model-synth')

  const ghost = observation.sessionMeta['ghost-session']
  assert.ok(ghost)
  assert.equal(ghost.agent, 'codex')
  assert.equal(ghost.model, 'gpt-6.1-sol')

  const snapshot = snapshotOf(observation, 2_500_000)
  const devRoot = snapshot.roots.find((root) => root.id === 'bot:bot-dev')
  assert.ok(devRoot)
  const chatNode = devRoot.children.find((child) => child.id === 'session:chat-task-dev')
  assert.ok(chatNode)
  assert.equal(chatNode.agent, 'pi · easyrouter-agent/deepseek-v4.1-flash')

  const pseudo = snapshot.roots.find((root) => root.id === 'pseudo:workspaces')
  assert.ok(pseudo)
  const directNode = pseudo.children.find((child) => child.id === 'session:sess-direct-1')
  assert.ok(directNode)
  assert.equal(directNode.agent, 'claude · claude-opus-5-5')
  const opencodeNode = pseudo.children.find((child) => child.id === 'session:sess-opencode')
  assert.ok(opencodeNode)
  assert.equal(opencodeNode.agent, 'opencode')
  const onlyModelNode = pseudo.children.find((child) => child.id === 'session:sess-only-model')
  assert.ok(onlyModelNode)
  assert.equal(onlyModelNode.agent, 'only-model')
  const ghostNode = pseudo.children.find((child) => child.id === 'session:ghost-session')
  assert.ok(ghostNode)
  assert.equal(ghostNode.agent, 'codex · gpt-6.1-sol')

  const qaRoot = snapshot.roots.find((root) => root.id === 'bot:bot-qa')
  assert.ok(qaRoot)
  const synthesizedNode = qaRoot.children.find((child) => child.id === 'session:sess-done-creator')
  assert.ok(synthesizedNode)
  assert.equal(synthesizedNode.agent, 'pi · model-synth')
})

test('live collector queries models only for active sessions and worker creators and refreshes them', async () => {
  const modelCalls: string[][] = []
  let modelValue = 'model-a'
  const fakeCli = {
    async run(command: string) {
      switch (command) {
        case 'botList': return { bots: [BOT_DEV] }
        case 'worktreePs': return { worktrees: WORKTREES }
        case 'agentList': return {
          agents: [
            agent({ orcaSessionId: 'sess-direct-1', agent: 'claude', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '排查回调' }),
            agent({ orcaSessionId: 'assignee-ghost', agent: 'pi', worktreeId: 'wt-dev-1', workspace: 'dev-feature', title: '幽灵任务' }),
          ],
        }
        case 'workerList': return {
          workers: [activeWorker({
            dispatchId: 'ctx_ghost',
            taskId: 'task_ghost',
            runId: 'run_1',
            resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_ghost', endpointIncarnation: 'structured:assignee-ghost' },
          })],
          nextCursor: null,
        }
        case 'dispatchShow': return {
          dispatch: dispatch({
            id: 'ctx_ghost', task_id: 'task_ghost', run_id: 'run_1',
            creator_orca_session_id: 'ghost-session', assignee_orca_session_id: 'assignee-ghost',
          }),
        }
        case 'taskList': return { tasks: [{ id: 'task_ghost', title: '幽灵任务', dispatchId: 'ctx_ghost' }] }
        case 'workerShow': return { observation: {} }
        case 'botChats': return { chats: [] }
        default: throw new Error(`unexpected command ${command}`)
      }
    },
    async openBotChat() { return { opened: true } },
    async activateWorktree() { return { ok: true } },
  }
  const fakeReader = {
    async get(ids: string[]) {
      modelCalls.push(ids.slice().sort())
      const out: Record<string, { provider: string | null; model: string | null; createdAt: number | null }> = {}
      for (const id of ids) {
        if (id === 'sess-direct-1') out[id] = { provider: 'claude', model: modelValue, createdAt: null }
        if (id === 'ghost-session') out[id] = { provider: 'pi', model: 'ghost-model', createdAt: null }
      }
      return out
    },
  }
  let now = 1_000_000
  const collector = createLiveCollector({
    cli: fakeCli as any,
    sessionModelReader: fakeReader,
    now: () => now,
    log: () => {},
  })

  const first = await collector.collect()
  const direct = first.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')
  assert.ok(direct)
  assert.equal(direct.agent, 'claude')
  assert.equal(direct.model, 'model-a')
  // Assignee sessions are not queried as plain sessions; creator sessions are.
  assert.deepEqual(modelCalls[0], ['ghost-session', 'sess-direct-1'])
  const ghost = first.sessionMeta['ghost-session']
  assert.ok(ghost)
  assert.equal(ghost.agent, 'pi')
  assert.equal(ghost.model, 'ghost-model')
  // Active worker assignee still attaches to the worker, not as a plain session.
  assert.ok(!first.sessions.some((session) => session.orcaSessionId === 'assignee-ghost'))

  // Next refresh propagates a model change (the reader itself caches DB lookups by TTL).
  modelValue = 'model-b'
  now += 2_000
  const second = await collector.collect()
  assert.equal(second.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')?.model, 'model-b')
})

test('live collector keeps working when the session model reader fails', async () => {
  const fakeCli = {
    async run(command: string) {
      switch (command) {
        case 'botList': return { bots: [BOT_DEV] }
        case 'worktreePs': return { worktrees: WORKTREES }
        case 'agentList': return {
          agents: [agent({ orcaSessionId: 'sess-direct-1', agent: 'pi', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '排查回调' })],
        }
        case 'workerList': return { workers: [], nextCursor: null }
        case 'botChats': return { chats: [] }
        default: return {}
      }
    },
    async openBotChat() { return { opened: true } },
    async activateWorktree() { return { ok: true } },
  }
  const logs: string[] = []
  const collector = createLiveCollector({
    cli: fakeCli as any,
    sessionModelReader: { async get() { throw new Error('db exploded') } },
    now: () => 1_000_000,
    log: (message) => logs.push(message),
  })
  const observation = await collector.collect()
  const direct = observation.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')
  assert.ok(direct)
  assert.equal(direct.agent, 'pi')
  assert.equal(direct.model, null)
  assert.equal(logs.filter((line) => line.includes('读取会话模型失败')).length, 1)
})


test('needs_you items normalize defensively and format wait notes', () => {
  const items = normalizeNeedsYouItems(BOT_DEV, [
    {
      number: 218,
      status: 'needs_you',
      title: '落地 T04 方案',
      chat: { id: 'chat-218', title: '需求接单：DEMO-103' },
      updatedAt: 1797921316262,
    },
    { number: 219, status: 'needs_you', title: '同会话第二项', chat: { id: 'chat-218', title: '需求接单：DEMO-103' } },
    { number: 220, status: 'waiting', title: '不是 needs_you', chat: { id: 'chat-220', title: 'x' } },
    { number: 221, status: 'needs_you', title: '没有 chat', chat: null },
    '{bad row',
  ])
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], {
    status: 'needs_you',
    botId: 'bot-dev',
    botName: '开发工程师',
    number: 218,
    title: '落地 T04 方案',
    chatId: 'chat-218',
    chatTitle: '需求接单：DEMO-103',
    updatedAt: 1797921316262,
    waitText: null,
    waitAt: null,
  })
  assert.equal(formatNeedsYouWaitNote([items[0]]), '等你处理 Item #218')
  assert.equal(formatNeedsYouWaitNote(items), '等你处理 Item #218 等 2 项')
  assert.equal(
    formatNeedsYouWaitNote([{ ...items[0], number: null, chatTitle: null, title: '只有标题' }]),
    '等你处理 「只有标题」',
  )
  assert.equal(formatNeedsYouWaitNote([]), '')
})

test('needs_you items mark done bot/direct sessions waiting and synthesize missing chats', () => {
  const agents = [
    // Bot chat session whose agent already finished, with an open needs_you item.
    agent({ orcaSessionId: 'chat-task-dev', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    // Direct workspace session whose id matches another needs_you item; stays direct.
    agent({ orcaSessionId: 'sess-direct-1', state: 'done', agent: 'claude', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '排查回调' }),
    // Working agent with no needs_you item stays working; another blocked stays waiting.
    agent({ orcaSessionId: 'sess-working', state: 'working', agent: 'opencode', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '正在跑' }),
  ]
  const needsYou = [
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 218, title: '落地 T04', chatId: 'chat-task-dev', chatTitle: '需求接单：DEMO-103', updatedAt: null },
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 219, title: '同会话第二项', chatId: 'chat-task-dev', chatTitle: '需求接单：DEMO-103', updatedAt: null },
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 300, title: '直接会话待办', chatId: 'sess-direct-1', chatTitle: '直接会话标题', updatedAt: null },
    // Absent from agent list; surfaced under its Bot using item chat metadata.
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 400, title: '缺失会话待办', chatId: 'ghost-chat-400', chatTitle: null, updatedAt: null },
    // A waiting item does not downgrade an actively working agent.
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 500, title: '等待中不算', chatId: 'sess-working', chatTitle: null, updatedAt: null },
  ]
  const observation = buildObservation({
    now: 3_000_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers: [],
    sessionModels: {
      'ghost-chat-400': { provider: 'codex', model: 'gpt-6.1-sol', createdAt: null },
    },
    needsYou,
  })

  const botSession = observation.sessions.find((session) => session.orcaSessionId === 'chat-task-dev')
  assert.ok(botSession)
  assert.equal(botSession.status, 'waiting')
  assert.equal(botSession.waitNote, '等你处理 Item #218 等 2 项')
  assert.equal(botSession.botName, '开发工程师')
  assert.equal(botSession.name, '修复登录问题')

  const direct = observation.sessions.find((session) => session.orcaSessionId === 'sess-direct-1')
  assert.ok(direct)
  assert.equal(direct.status, 'waiting')
  assert.equal(direct.waitNote, '等你处理 Item #300')
  assert.equal(direct.isDirect, true)

  const working = observation.sessions.find((session) => session.orcaSessionId === 'sess-working')
  assert.ok(working)
  assert.equal(working.status, 'working')
  assert.equal(working.waitNote, null)

  const ghost = observation.sessions.find((session) => session.orcaSessionId === 'ghost-chat-400')
  assert.ok(ghost)
  assert.equal(ghost.status, 'waiting')
  assert.equal(ghost.waitNote, '等你处理 Item #400')
  assert.equal(ghost.botName, '开发工程师')
  assert.equal(ghost.name, '缺失会话待办')
  assert.equal(ghost.agent, 'codex')
  assert.equal(ghost.model, 'gpt-6.1-sol')

  const snapshot = snapshotOf(observation, 3_000_000)
  const devRoot = snapshot.roots.find((root) => root.id === 'bot:bot-dev')
  assert.ok(devRoot)
  assert.equal(devRoot.status, 'working')
  const botNode = devRoot.children.find((child) => child.id === 'session:chat-task-dev')
  assert.ok(botNode)
  assert.equal(botNode.status, 'waiting')
  assert.equal(botNode.waitNote, '等你处理 Item #218 等 2 项')
  const ghostNode = devRoot.children.find((child) => child.id === 'session:ghost-chat-400')
  assert.ok(ghostNode)
  assert.equal(ghostNode.status, 'waiting')
  assert.equal(ghostNode.agent, 'codex · gpt-6.1-sol')
  assert.equal(ghostNode.name, '缺失会话待办')
  const pseudo = snapshot.roots.find((root) => root.id === 'pseudo:workspaces')
  assert.ok(pseudo)
  assert.equal(pseudo.children.find((child) => child.id === 'session:sess-direct-1')?.status, 'waiting')
  assert.equal(snapshot.stats.waiting, 3)
})

/** Refreshes from raw input while closing records and in-process memory carry over. */
function player() {
  const memory = createBoardMemory()
  let board = buildBoard({ bots: [], sessions: [], sessionMeta: {}, workers: [], warnings: [], complete: true }, 0, memory)
  const run = {
    closed: {} as Dismissals,
    refresh(input: Omit<Parameters<typeof buildObservation>[0], 'bots' | 'chats' | 'worktrees' | 'workers'>) {
      board = buildBoard(buildObservation({ bots: [BOT_DEV], chats: CHATS, worktrees: WORKTREES, workers: [], ...input }), input.now, memory)
      run.closed = reviewDismissals(board, run.closed, input.now).dismissals
      return buildSnapshot(board, run.closed, input.now)
    },
    close(id: string, now: number) {
      run.closed = dismissNode(board, run.closed, id, now).dismissals
      return buildSnapshot(board, run.closed, now)
    },
  }
  return run
}

const taskAgent = (state: 'working' | 'done', updatedAt: number) => [
  agent({ orcaSessionId: 'chat-task-dev', state, worktreeId: 'folder:bot-dev', title: '开发工程师', updatedAt }),
]

test('needs_you items keep finished sessions waiting, revive closed ones and finish once resolved', () => {
  const needsYou = [{
    status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 218, title: '落地 T04',
    chatId: 'chat-task-dev', chatTitle: '需求接单：DEMO-103', updatedAt: null,
  }]
  const board = player()
  const t0 = Date.parse('2026-12-22T05:00:00Z')
  let snapshot = board.refresh({ now: t0, agents: taskAgent('working', t0) })
  assert.equal(snapshot.roots[0].children[0].status, 'working')

  // Agent finished and the needs_you item appears in the same refresh: waiting, not done.
  const agents = taskAgent('done', t0 + 5_000)
  snapshot = board.refresh({ now: t0 + 6_000, agents, needsYou })
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(snapshot.roots[0].children[0].status, 'waiting')
  assert.equal(snapshot.roots[0].children[0].waitNote, '等你处理 Item #218')
  assert.equal(snapshot.stats.waiting, 1)

  snapshot = board.refresh({ now: t0 + 10_000, agents })
  assert.equal(snapshot.roots[0].status, 'done')
  assert.equal(snapshot.roots[0].children[0].status, 'done')

  // Close the finished Bot root; a new needs_you item brings the session and its Bot back.
  assert.deepEqual(board.close('bot:bot-dev', t0 + 11_000).roots, [])
  snapshot = board.refresh({ now: t0 + 15_000, agents, needsYou })
  assert.deepEqual(board.closed, {})
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(snapshot.roots[0].children[0].status, 'waiting')
})

test('live collector fetches needs_you items with hot/idle TTLs and graceful failure', async () => {
  const itemCalls: Record<string, number> = {}
  let failDevItems = false
  let devItems: any[] = [{
    number: 218,
    status: 'needs_you',
    title: '落地 T04',
    chat: { id: 'ghost-chat-400', title: '需求接单：DEMO-103' },
    updatedAt: 1,
  }]
  const fakeCli = {
    async run(command: string, params: any) {
      switch (command) {
        case 'botList': return { bots: [BOT_DEV, BOT_QA] }
        case 'worktreePs': return { worktrees: WORKTREES }
        case 'agentList': return { agents: [] }
        case 'workerList': return { workers: [], nextCursor: null }
        case 'botChats': return { chats: [] }
        case 'botItems': {
          const name = String(params?.name)
          itemCalls[name] = (itemCalls[name] ?? 0) + 1
          if (name === '开发工程师') {
            if (failDevItems) throw new Error('item list boom')
            return { items: devItems }
          }
          return { items: [] }
        }
        default: return {}
      }
    },
    async openBotChat() { return { opened: true } },
    async activateWorktree() { return { ok: true } },
  }
  const logs: string[] = []
  let now = 1_000_000
  const collector = createLiveCollector({
    cli: fakeCli as any,
    sessionModelReader: { async get() { return {} } },
    now: () => now,
    log: (message) => logs.push(message),
  })

  // Initial sweep across all bots.
  const first = await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)
  assert.equal(itemCalls['测试工程师'], 1)
  const ghost = first.sessions.find((session) => session.orcaSessionId === 'ghost-chat-400')
  assert.ok(ghost)
  assert.equal(ghost.status, 'waiting')
  assert.equal(ghost.waitNote, '等你处理 Item #218')

  // Within TTL (hot 15s, idle 120s) no item CLI calls happen on the 2s poll.
  now += 2_000
  await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)
  assert.equal(itemCalls['测试工程师'], 1)

  // At 16s only the hot bot (has needs_you items) refreshes; idle QA stays cached.
  now += 14_000
  await collector.collect()
  assert.equal(itemCalls['开发工程师'], 2)
  assert.equal(itemCalls['测试工程师'], 1)

  // Failure keeps working with a warning/log once and no throw.
  failDevItems = true
  now += 16_000
  const failed = await collector.collect()
  assert.ok(failed.warnings.some((w) => w.includes('Needs-you 待办读取失败（开发工程师）')))
  assert.ok(logs.some((l) => l.includes('Needs-you 待办读取失败（开发工程师）')))
  // Previous cached item remains visible while the failure lasts.
  assert.ok(failed.sessions.some((session) => session.orcaSessionId === 'ghost-chat-400'))

  // Recovery: item resolved; hot refresh sees empty list and session drops out of active.
  failDevItems = false
  devItems = []
  now += 21_000
  const recovered = await collector.collect()
  assert.ok(!recovered.sessions.some((session) => session.orcaSessionId === 'ghost-chat-400'))

  // Idle QA bot refreshes around 120s.
  now += 121_000
  await collector.collect()
  assert.ok((itemCalls['测试工程师'] ?? 0) >= 2)
})

test('collector uses real session and dispatch creation times with safe fallbacks', () => {
  const created = Date.parse('2026-12-22T04:00:00Z')
  const dispatched = Date.parse('2026-12-22T05:00:00Z')
  const rawCreated = Date.parse('2026-12-22T03:00:00Z')
  const workers = [
    activeWorker({
      dispatchId: 'ctx_dispatch', taskId: 'task_dispatch', runId: 'run_1',
      resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_dispatch', endpointIncarnation: 'structured:assignee-d' },
    }),
    activeWorker({
      dispatchId: 'ctx_undated', taskId: 'task_undated', runId: 'run_1',
      resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_undated', endpointIncarnation: 'structured:assignee-h' },
    }),
    activeWorker({
      dispatchId: 'ctx_raw', taskId: 'task_raw', runId: 'run_1',
      resource: { worktreeId: 'wt-dev-1', terminalHandle: 'term_ctx_raw', endpointIncarnation: 'structured:assignee-r' },
      createdAt: '2026-12-22 03:00:00',
    }),
  ]
  const observation = buildObservation({
    now: 2_000_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents: [agent({ orcaSessionId: 'sess-created', state: 'working', worktreeId: 'folder:bot-dev', title: '创建时间' })],
    worktrees: WORKTREES,
    workers,
    dispatches: {
      task_dispatch: dispatch({
        id: 'ctx_dispatch', task_id: 'task_dispatch',
        creator_orca_session_id: 'sess-created', assignee_orca_session_id: 'assignee-d',
        created_at: '2026-12-22 04:00:00', dispatched_at: '2026-12-22 05:00:00',
      }),
      task_undated: dispatch({
        id: 'ctx_undated', task_id: 'task_undated',
        creator_orca_session_id: 'sess-created', assignee_orca_session_id: 'assignee-h',
        created_at: null, dispatched_at: null,
      }),
    },
    sessionModels: {
      'sess-created': { provider: 'pi', model: 'm', createdAt: 1_500_000_000_000 },
      'ghost-created': { provider: null, model: null, createdAt: 1_400_000_000_000 },
    },
    needsYou: [{
      status: 'needs_you', botId: 'bot-dev', botName: '开发工程师',
      number: 1, title: '缺会话待办', chatId: 'ghost-created', chatTitle: null, updatedAt: null,
    }],
  })

  const fromDispatch = observation.workers.find((worker) => worker.dispatchId === 'ctx_dispatch')
  assert.ok(fromDispatch)
  assert.equal(fromDispatch.createdAt, created)
  assert.equal(fromDispatch.startedAt, dispatched)
  const undated = observation.workers.find((worker) => worker.dispatchId === 'ctx_undated')
  assert.ok(undated)
  assert.equal(undated.createdAt, null)
  assert.equal(undated.startedAt, null)
  const fromRaw = observation.workers.find((worker) => worker.dispatchId === 'ctx_raw')
  assert.ok(fromRaw)
  assert.equal(fromRaw.createdAt, rawCreated)

  const session = observation.sessions.find((item) => item.orcaSessionId === 'sess-created')
  assert.ok(session)
  assert.equal(session.createdAt, 1_500_000_000_000)
  const ghost = observation.sessions.find((item) => item.orcaSessionId === 'ghost-created')
  assert.ok(ghost)
  assert.equal(ghost.createdAt, 1_400_000_000_000)
})

test('open bot items normalize waiting/in_progress statuses with collapsed wait text and 等待中 notes', () => {
  const items = normalizeBotItems(BOT_DEV, [
    {
      number: 222,
      status: 'waiting',
      title: '修复登录超时界面 UI 与原版不一致（DEMO-102）',
      chat: { id: '895676eb-787c-4800-8a8c-7dda1d6209a6', title: 'bug处理：DEMO-102' },
      wait: {
        text: '  评审 PASS，已记 REVIEW_PASS；SIT 部署租约被 DEMO-101 占用，\n已建 once wait 19:47 自动重试  ',
        at: 1797933011532,
      },
    },
    { number: 218, status: 'needs_you', title: '落地 T04', chat: { id: 'chat-218', title: '需求' }, updatedAt: 1797921316262 },
    { number: 223, status: 'waiting', title: '同会话第二项等待', chat: { id: '895676eb-787c-4800-8a8c-7dda1d6209a6', title: 'bug处理：DEMO-102' }, wait: { text: '', at: 1797933012000 } },
    { number: 300, status: 'planned', title: '未开始', chat: { id: 'chat-planned' } },
    { number: 301, status: 'in_progress', title: '进行中', chat: { id: 'chat-progress' } },
    { number: 302, status: 'waiting', title: '没有 chat', chat: null },
    '{bad row',
  ])
  assert.equal(items.length, 4)
  const waiting = items.find((item) => item.status === 'waiting' && item.number === 222)
  assert.ok(waiting)
  assert.equal(waiting.botId, 'bot-dev')
  assert.equal(waiting.botName, '开发工程师')
  assert.equal(waiting.chatId, '895676eb-787c-4800-8a8c-7dda1d6209a6')
  assert.equal(waiting.chatTitle, 'bug处理：DEMO-102')
  assert.equal(waiting.waitText, '评审 PASS，已记 REVIEW_PASS；SIT 部署租约被 DEMO-101 占用， 已建 once wait 19:47 自动重试')
  assert.equal(waiting.waitAt, 1797933011532)
  assert.equal(waiting.updatedAt, 1797933011532)
  const inProgress = items.find((item) => item.status === 'in_progress' && item.number === 301)
  assert.ok(inProgress)
  assert.equal(inProgress.title, '进行中')
  assert.equal(inProgress.chatId, 'chat-progress')
  assert.equal(inProgress.waitText, null)
  assert.equal(inProgress.waitAt, null)
  assert.ok(!items.some((item) => item.number === 300 || item.number === 302))

  const note = formatWaitingExternalNote([waiting])
  assert.ok(note.startsWith('等待中 Item #222 · '))
  assert.ok(note.includes('SIT 部署租约被 DEMO-101'))
  assert.ok(Array.from(note).length <= 78)
  assert.equal(formatWaitingExternalNote([{ ...waiting, waitText: null }]), '等待中 Item #222')
  const second = { ...waiting, number: 223, waitText: null }
  const twoNote = formatWaitingExternalNote([waiting, second])
  assert.ok(twoNote.includes('等待中 Item #222'))
  assert.ok(twoNote.includes('等 2 项'))
  assert.ok(Array.from(twoNote).length <= 78)
  const preferTextNote = formatWaitingExternalNote([second, { ...waiting, number: 224 }])
  assert.ok(preferTextNote.startsWith('等待中 Item #224 · '))
  assert.ok(preferTextNote.includes('等 2 项'))
  assert.ok(Array.from(preferTextNote).length <= 78)
  assert.equal(formatWaitingExternalNote([second, { ...waiting, number: 227, waitText: null }]), '等待中 Item #223 等 2 项')
  assert.equal(formatWaitingExternalNote([]), '')
})

test('in_progress items mark done sessions waiting_external, keep active work and synthesize only known chats', () => {
  const agents = [
    agent({ orcaSessionId: 'chat-inprog', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'chat-working', state: 'working', agent: 'opencode', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '正在跑' }),
    agent({ orcaSessionId: 'chat-blocked', state: 'blocked', agent: 'pi', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '阻塞中' }),
    agent({ orcaSessionId: 'chat-needs', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'chat-wait-note', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'chat-wait-plain', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
  ]
  const botItems = [
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 227, title: '修复登录流程异常（DEMO-104）', chatId: 'chat-inprog', chatTitle: '[demo:alpha:DEMO-104] 主控轮换', updatedAt: 1797947836837 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 228, title: '不降级工作', chatId: 'chat-working', chatTitle: null, updatedAt: 1797947836838 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 229, title: '不降级阻塞', chatId: 'chat-blocked', chatTitle: null, updatedAt: 1797947836839 },
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 300, title: '等你处理优先', chatId: 'chat-needs', chatTitle: '两者都有', updatedAt: 1797947836840 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 301, title: '也有进行中', chatId: 'chat-needs', chatTitle: '两者都有', updatedAt: 1797947836841 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 222, title: '等待有原因', chatId: 'chat-wait-note', chatTitle: '主控轮换', updatedAt: 1797947836842, waitText: 'SIT 部署租约被占用', waitAt: 1797947836842 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 331, title: '等待项优先', chatId: 'chat-wait-note', chatTitle: '主控轮换', updatedAt: 1797947836843 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 223, title: '等待无原因', chatId: 'chat-wait-plain', chatTitle: '主控轮换', updatedAt: 1797947836844, waitText: null, waitAt: 1797947836844 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 224, title: '无等待原因时取进行中', chatId: 'chat-wait-plain', chatTitle: '主控轮换', updatedAt: 1797947836845 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 400, title: '过期无会话', chatId: 'ghost-inprogress-400', chatTitle: 'stale', updatedAt: 1797947836846 },
    { status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 401, title: '残留群聊', chatId: 'bot-group-member-group-1', chatTitle: '新版项目组', updatedAt: 1797947836847 },
    { status: 'in_progress', botId: 'bot-qa', botName: '测试工程师', number: 402, title: '已知聊天进行中', chatId: 'chat-qa-open', chatTitle: '独立验收', updatedAt: 1797947836848 },
    { status: 'planned', botId: 'bot-dev', botName: '开发工程师', number: 146, title: '旧 planned 不应出现', chatId: 'chat-planned-old', chatTitle: '旧计划', updatedAt: 1797947836849 },
  ]
  const observation = buildObservation({
    now: 3_000_000,
    bots: [BOT_DEV, BOT_QA],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers: [],
    botItems,
  })

  const inProg = observation.sessions.find((session) => session.orcaSessionId === 'chat-inprog')
  assert.ok(inProg)
  assert.equal(inProg.status, 'waiting_external')
  assert.equal(inProg.waitNote, '等待中 Item #227')
  assert.deepEqual(inProg.waitItem, { botId: 'bot-dev', number: 227 })
  assert.equal(inProg.name, '[demo:alpha:DEMO-104] 主控轮换')

  const working = observation.sessions.find((session) => session.orcaSessionId === 'chat-working')
  assert.ok(working)
  assert.equal(working.status, 'working')
  assert.equal(working.waitNote, null)
  assert.equal(working.waitItem, null)

  const blocked = observation.sessions.find((session) => session.orcaSessionId === 'chat-blocked')
  assert.ok(blocked)
  assert.equal(blocked.status, 'waiting')
  assert.equal(blocked.waitNote, '等待你处理')
  assert.equal(blocked.waitItem, null)

  const needs = observation.sessions.find((session) => session.orcaSessionId === 'chat-needs')
  assert.ok(needs)
  assert.equal(needs.status, 'waiting')
  assert.equal(needs.waitNote, '等你处理 Item #300')
  assert.deepEqual(needs.waitItem, { botId: 'bot-dev', number: 300 })

  const waitNote = observation.sessions.find((session) => session.orcaSessionId === 'chat-wait-note')
  assert.ok(waitNote)
  assert.equal(waitNote.status, 'waiting_external')
  assert.ok(waitNote.waitNote?.startsWith('等待中 Item #222 · SIT 部署租约被占用'))
  assert.ok(waitNote.waitNote?.includes('等 2 项'))
  assert.deepEqual(waitNote.waitItem, { botId: 'bot-dev', number: 222 })

  const waitPlain = observation.sessions.find((session) => session.orcaSessionId === 'chat-wait-plain')
  assert.ok(waitPlain)
  assert.equal(waitPlain.status, 'waiting_external')
  assert.equal(waitPlain.waitNote, '等待中 Item #224 等 2 项')
  assert.deepEqual(waitPlain.waitItem, { botId: 'bot-dev', number: 224 })

  assert.ok(!observation.sessions.some((session) => session.orcaSessionId === 'ghost-inprogress-400'))
  assert.ok(!observation.sessions.some((session) => session.orcaSessionId === 'bot-group-member-group-1'))
  assert.ok(!observation.sessions.some((session) => session.orcaSessionId === 'chat-planned-old'))

  const knownChat = observation.sessions.find((session) => session.orcaSessionId === 'chat-qa-open')
  assert.ok(knownChat)
  assert.equal(knownChat.status, 'waiting_external')
  assert.equal(knownChat.waitNote, '等待中 Item #402')
  assert.equal(knownChat.botName, '测试工程师')
  assert.equal(knownChat.name, '独立验收')
})

test('in_progress items keep finished sessions 等待中, revive closed ones and resolve to done', () => {
  const inProgressItem = {
    status: 'in_progress', botId: 'bot-dev', botName: '开发工程师', number: 227,
    title: '修复登录流程异常（DEMO-104）', chatId: 'chat-task-dev',
    chatTitle: '修复登录问题', updatedAt: 1797947836837,
  }
  const board = player()
  const t0 = Date.parse('2026-12-22T05:00:00Z')
  board.refresh({ now: t0, agents: taskAgent('working', t0) })

  // Agent finished while the linked item is still in_progress: waiting_external, not done.
  const agents = taskAgent('done', t0 + 4_000)
  let snapshot = board.refresh({ now: t0 + 5_000, agents, botItems: [inProgressItem] })
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(snapshot.roots[0].children[0].status, 'waiting_external')
  assert.equal(snapshot.roots[0].children[0].waitNote, '等待中 Item #227')
  assert.deepEqual(snapshot.roots[0].children[0].waitItem, { botId: 'bot-dev', number: 227 })
  assert.equal(snapshot.stats.waitingExternal, 1)

  // An active worker descendant outranks waiting_external even with an in_progress item.
  const withWorker = snapshotOf(buildObservation({
    now: t0 + 6_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers: [activeWorker({ dispatchId: 'ctx_demo', taskId: 'task_ctx_demo', runId: 'run_1' })],
    dispatches: { task_ctx_demo: dispatch({ id: 'ctx_demo', task_id: 'task_ctx_demo', creator_orca_session_id: 'chat-task-dev' }) },
    botItems: [inProgressItem],
  }), t0 + 6_000).roots[0].children[0]
  assert.equal(withWorker.id, 'session:chat-task-dev')
  assert.equal(withWorker.status, 'working')
  assert.equal(withWorker.waitNote, null)

  // Item resolves: normal done transition resumes.
  snapshot = board.refresh({ now: t0 + 10_000, agents })
  assert.equal(snapshot.roots[0].status, 'done')

  // A closed finished session revives when the in_progress item reappears.
  assert.deepEqual(board.close('bot:bot-dev', t0 + 10_100).roots, [])
  snapshot = board.refresh({ now: t0 + 15_000, agents, botItems: [inProgressItem] })
  assert.deepEqual(board.closed, {})
  assert.equal(snapshot.roots[0].children[0].status, 'waiting_external')

  // A closed waiting session revives when its item changes to a new one, not before.
  board.close('session:chat-task-dev', t0 + 15_100)
  assert.deepEqual(board.refresh({ now: t0 + 16_000, agents, botItems: [inProgressItem] }).roots, [])
  snapshot = board.refresh({ now: t0 + 20_000, agents, botItems: [{ ...inProgressItem, number: 228, title: '后续 Item' }] })
  assert.equal(snapshot.roots[0].children[0].waitNote, '等待中 Item #228')
})

test('waiting items mark done sessions waiting_external, prefer needs_you and synthesize missing chats', () => {
  const agents = [
    agent({ orcaSessionId: 'chat-task-dev', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'sess-working', state: 'working', agent: 'opencode', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '正在跑' }),
    agent({ orcaSessionId: 'chat-both', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' }),
    agent({ orcaSessionId: 'sess-blocked', state: 'blocked', agent: 'pi', worktreeId: 'folder:direct', workspace: 'direct-ws', title: '阻塞中' }),
  ]
  const botItems = [
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 224, title: '较新的等待', chatId: 'chat-task-dev', chatTitle: '修复登录问题', updatedAt: 1797933019999, waitText: '较新的等待文案', waitAt: 1797933019999 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 222, title: '修复登录超时', chatId: 'chat-task-dev', chatTitle: '修复登录问题', updatedAt: 1797933011532, waitText: 'SIT 部署租约被 DEMO-101 占用', waitAt: 1797933011532 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 225, title: '不降级工作', chatId: 'sess-working', chatTitle: null, updatedAt: 1797933011532, waitText: '不应显示', waitAt: 1797933011532 },
    { status: 'needs_you', botId: 'bot-dev', botName: '开发工程师', number: 300, title: '等你处理优先', chatId: 'chat-both', chatTitle: '两者都有', updatedAt: 1797933011532 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 301, title: '也有等待', chatId: 'chat-both', chatTitle: '两者都有', updatedAt: 1797933011532, waitText: '等待项不应覆盖等你处理', waitAt: 1797933011532 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 400, title: '缺失会话待办', chatId: 'ghost-wait-400', chatTitle: '缺失等待会话', updatedAt: 1797933011532, waitText: '等待定时重试', waitAt: 1797933011532 },
    { status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 500, title: '阻塞代理', chatId: 'sess-blocked', chatTitle: null, updatedAt: 1797933011532, waitText: '外部等待', waitAt: 1797933011532 },
  ]
  const observation = buildObservation({
    now: 3_000_000,
    bots: [BOT_DEV],
    chats: CHATS,
    agents,
    worktrees: WORKTREES,
    workers: [],
    botItems,
  })

  const taskDev = observation.sessions.find((session) => session.orcaSessionId === 'chat-task-dev')
  assert.ok(taskDev)
  assert.equal(taskDev.status, 'waiting_external')
  assert.ok(taskDev.waitNote?.startsWith('等待中 Item #222 · SIT 部署租约被 DEMO-101'))
  assert.ok(taskDev.waitNote?.includes('等 2 项'))
  assert.ok(!taskDev.waitNote?.includes('较新的等待文案'))

  const working = observation.sessions.find((session) => session.orcaSessionId === 'sess-working')
  assert.ok(working)
  assert.equal(working.status, 'working')
  assert.equal(working.waitNote, null)

  const both = observation.sessions.find((session) => session.orcaSessionId === 'chat-both')
  assert.ok(both)
  assert.equal(both.status, 'waiting')
  assert.equal(both.waitNote, '等你处理 Item #300')

  const blocked = observation.sessions.find((session) => session.orcaSessionId === 'sess-blocked')
  assert.ok(blocked)
  assert.equal(blocked.status, 'waiting')
  assert.equal(blocked.waitNote, '等待你处理')

  const ghost = observation.sessions.find((session) => session.orcaSessionId === 'ghost-wait-400')
  assert.ok(ghost)
  assert.equal(ghost.status, 'waiting_external')
  assert.equal(ghost.waitNote, '等待中 Item #400 · 等待定时重试')
  assert.equal(ghost.botName, '开发工程师')
  assert.equal(ghost.name, '缺失等待会话')
})

test('live collector treats open waiting items as hot and resolves them within the hot TTL', async () => {
  const itemCalls: Record<string, number> = {}
  let devItems: any[] = [{
    number: 222,
    status: 'waiting',
    title: '修复登录超时界面 UI 与原版不一致（DEMO-102）',
    chat: { id: 'ghost-wait-400', title: '缺失等待会话' },
    wait: { text: 'SIT 部署租约被 DEMO-101 占用', at: 1797933011532 },
  }]
  const fakeCli = {
    async run(command: string, params: any) {
      switch (command) {
        case 'botList': return { bots: [BOT_DEV, BOT_QA] }
        case 'worktreePs': return { worktrees: WORKTREES }
        case 'agentList': return { agents: [] }
        case 'workerList': return { workers: [], nextCursor: null }
        case 'botChats': return { chats: [] }
        case 'botItems': {
          const name = String(params?.name)
          itemCalls[name] = (itemCalls[name] ?? 0) + 1
          return { items: name === '开发工程师' ? devItems : [] }
        }
        default: return {}
      }
    },
    async openBotChat() { return { opened: true } },
    async activateWorktree() { return { ok: true } },
  }
  let now = 5_000_000
  const collector = createLiveCollector({
    cli: fakeCli as any,
    sessionModelReader: { async get() { return {} } },
    now: () => now,
    log: () => {},
  })

  const first = await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)
  const ghost = first.sessions.find((session) => session.orcaSessionId === 'ghost-wait-400')
  assert.ok(ghost)
  assert.equal(ghost.status, 'waiting_external')
  assert.equal(ghost.waitNote, '等待中 Item #222 · SIT 部署租约被 DEMO-101 占用')

  // Within the 15s hot TTL the cached waiting item is reused.
  now += 2_000
  await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)

  // Open waiting items keep the bot hot: after ~15s the resolving refresh clears it.
  now += 14_000
  devItems = []
  const resolved = await collector.collect()
  assert.equal(itemCalls['开发工程师'], 2)
  assert.ok(!resolved.sessions.some((session) => session.orcaSessionId === 'ghost-wait-400'))
})

test('live collector treats open in_progress items as hot and resolves them within the hot TTL', async () => {
  const itemCalls: Record<string, number> = {}
  let devItems: any[] = [{
    number: 227,
    status: 'in_progress',
    title: '修复登录确认后 /checkout/anonymous/flow 与 billing 接口报 UNAUTHORIZED（DEMO-104）',
    chat: { id: 'chat-task-dev', title: '[demo:alpha:DEMO-104] 主控轮换' },
    updatedAt: 1797947836837,
    wait: null,
  }]
  const fakeCli = {
    async run(command: string, params: any) {
      switch (command) {
        case 'botList': return { bots: [BOT_DEV, BOT_QA] }
        case 'worktreePs': return { worktrees: WORKTREES }
        case 'agentList': return {
          agents: [agent({ orcaSessionId: 'chat-task-dev', state: 'done', agent: 'pi', worktreeId: 'folder:bot-dev', title: '开发工程师' })],
        }
        case 'workerList': return { workers: [], nextCursor: null }
        case 'botChats': return { chats: [] }
        case 'botItems': {
          const name = String(params?.name)
          itemCalls[name] = (itemCalls[name] ?? 0) + 1
          return { items: name === '开发工程师' ? devItems : [] }
        }
        default: return {}
      }
    },
    async openBotChat() { return { opened: true } },
    async activateWorktree() { return { ok: true } },
  }
  let now = 7_000_000
  const collector = createLiveCollector({
    cli: fakeCli as any,
    sessionModelReader: { async get() { return {} } },
    now: () => now,
    log: () => {},
  })

  const first = await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)
  const session = first.sessions.find((entry) => entry.orcaSessionId === 'chat-task-dev')
  assert.ok(session)
  assert.equal(session.status, 'waiting_external')
  assert.equal(session.waitNote, '等待中 Item #227')

  // Within the 15s hot TTL the cached in_progress item is reused.
  now += 2_000
  await collector.collect()
  assert.equal(itemCalls['开发工程师'], 1)

  // Open in_progress items keep the bot hot: after ~15s the resolving refresh clears it.
  now += 14_000
  devItems = []
  const resolved = await collector.collect()
  assert.equal(itemCalls['开发工程师'], 2)
  assert.equal(resolved.sessions.find((entry) => entry.orcaSessionId === 'chat-task-dev')?.status, 'done')
})

test('collector reports session activityAt as max of agent updatedAt and chat lastActivityAt', () => {
  const chats = CHATS.map((entry) => entry.chat.id === 'chat-task-dev'
    ? {
      ...entry,
      chat: {
        ...entry.chat,
        lastActivityAt: 1797937319573,
      },
    }
    : entry)
  const observation = buildObservation({
    now: 2_000_000,
    bots: [BOT_DEV],
    chats,
    agents: [
      agent({
        orcaSessionId: 'chat-task-dev', state: 'done', worktreeId: 'folder:bot-dev',
        title: '开发工程师', updatedAt: 1797937319000,
      }),
      agent({
        orcaSessionId: 'sess-direct-agent-newer', state: 'working', worktreeId: 'folder:direct',
        workspace: 'direct-ws', title: '直接会话', updatedAt: 1797937319999,
      }),
    ],
    worktrees: WORKTREES,
    workers: [],
    needsYou: [{
      status: 'needs_you', botId: 'bot-dev', botName: '开发工程师',
      number: 200, title: '主控轮换', chatId: 'chat-task-dev',
      chatTitle: '需求接单：DEMO-103', updatedAt: null,
    }],
  })

  const chatSession = observation.sessions.find((session) => session.orcaSessionId === 'chat-task-dev')
  assert.ok(chatSession)
  assert.equal(chatSession.activityAt, 1797937319573)
  const direct = observation.sessions.find((session) => session.orcaSessionId === 'sess-direct-agent-newer')
  assert.ok(direct)
  assert.equal(direct.activityAt, 1797937319999)
})

test('finished sessions are reported inside the 7-day window and dropped beyond it', () => {
  const now = Date.parse('2026-12-22T05:00:00Z')
  const week = 7 * 24 * 60 * 60 * 1000
  const chat = (id: string, patch: Record<string, unknown>) => ({
    botName: '开发工程师', chat: { id, title: `聊天 ${id}`, home: false, closed: true, lastAsked: '问题', lastSaid: '回答', ...patch },
  })
  const done = (orcaSessionId: string, updatedAt: number) => agent({
    orcaSessionId, state: 'done', worktreeId: 'folder:direct', workspace: 'direct-ws', title: orcaSessionId, updatedAt,
  })
  const observation = buildObservation({
    now,
    bots: [BOT_DEV],
    chats: [
      ...CHATS,
      chat('asleep-chat', { lastActivityAt: now - 1_000 }),
      chat('old-chat', { lastActivityAt: now - week - 1 }),
      chat('old-chat-with-item', { lastActivityAt: now - 3 * week }),
      chat('never-used', { lastActivityAt: now - 1_000, lastAsked: null, lastSaid: null }),
      chat('bot-group-member-9', { lastActivityAt: now - 1_000 }),
      chat('assignee-ctx_done', { lastActivityAt: now - 1_000 }),
      // The chat list knows about a message the agent list has not caught up with.
      chat('fresh-in-chat', { lastActivityAt: now - 1_000 }),
    ],
    agents: [
      done('edge', now - week), done('old', now - week - 1), done('fresh-in-chat', now - 2 * week),
      done('assignee-ctx_done', now - 1_000), agent({ orcaSessionId: 'elsewhere', state: 'done', updatedAt: now, hostId: 'other-host' }),
    ],
    worktrees: WORKTREES,
    workers: [finishedWorker({ dispatchId: 'ctx_done' })],
    botItems: [{
      status: 'waiting', botId: 'bot-dev', botName: '开发工程师', number: 5, title: '等外部', chatId: 'old-chat-with-item',
      chatTitle: null, updatedAt: null, waitText: '等租约', waitAt: null,
    }],
  })
  assert.deepEqual(observation.sessions.map((item) => [item.orcaSessionId, item.status]).sort(), [
    ['asleep-chat', 'done'], ['edge', 'done'], ['fresh-in-chat', 'done'], ['old-chat-with-item', 'waiting_external'],
  ])
  const asleep = observation.sessions.find((item) => item.orcaSessionId === 'asleep-chat')
  assert.equal(asleep?.name, '聊天 asleep-chat')
  assert.equal(asleep?.botName, '开发工程师')
  assert.equal(asleep?.activityAt, now - 1_000)
})

test('a live session starts when Orca says its current state began, if both lists agree on the state', () => {
  const at = Date.parse('2026-12-22T05:00:00Z')
  const startOf = (state: string, listed: string) => buildObservation({
    now: at + 60_000, bots: [BOT_DEV], chats: CHATS, workers: [],
    agents: [agent({ orcaSessionId: 'chat-task-dev', state, updatedAt: at + 50_000 })],
    worktrees: [{ ...WORKTREES[0], agents: [{ orcaSessionId: 'chat-task-dev', state: listed, stateStartedAt: at }] }],
  }).sessions[0].startedAt
  assert.equal(startOf('working', 'working'), at)
  assert.equal(startOf('working', 'done'), null)
  assert.equal(startOf('done', 'done'), null)
})
