// Board tests: rebuilding from one observation, retention, ordering, closing and reviving.
import { assert, test } from 'orca/testing'
import {
  buildBoard,
  buildSnapshot,
  createBoardMemory,
  dismissNode,
  reviewDismissals,
  type Board,
} from './board.ts'
import type { Observation } from './collector.ts'
import { RETENTION_MS, type Dismissals } from './dismissals.ts'
import { makeObservation, observedBot, observedSession, observedWorker } from './fixtures.ts'
import type { BoardSnapshot, BoardViewNode } from './protocol.ts'

function findNode(snapshot: BoardSnapshot, id: string): BoardViewNode | null {
  const visit = (nodes: BoardViewNode[]): BoardViewNode | null => {
    for (const node of nodes) {
      const found = node.id === id ? node : visit(node.children)
      if (found) return found
    }
    return null
  }
  return visit(snapshot.roots)
}

function mustFind(snapshot: BoardSnapshot, id: string): BoardViewNode {
  const node = findNode(snapshot, id)
  assert.ok(node, `expected ${id} on the board`)
  return node as BoardViewNode
}

/** Plays refreshes the way the service does: only the closing records carry over by contract. */
function simulate() {
  const sim = {
    memory: createBoardMemory(),
    board: { nodes: {}, complete: true } as Board,
    closed: {} as Dismissals,
    at: 0,
    refresh(observation: Observation, now: number): BoardSnapshot {
      sim.at = now
      sim.board = buildBoard(observation, now, sim.memory)
      sim.closed = reviewDismissals(sim.board, sim.closed, now).dismissals
      return sim.view()
    },
    view: (): BoardSnapshot => buildSnapshot(sim.board, sim.closed, sim.at),
    close(id: string, now: number): BoardSnapshot {
      const result = dismissNode(sim.board, sim.closed, id, now)
      assert.equal(result.error, undefined)
      sim.closed = result.dismissals
      return sim.view()
    },
    /** A plugin restart keeps nothing but the closing records. */
    restart(): void {
      sim.memory = createBoardMemory()
      sim.board = { nodes: {}, complete: true }
      sim.closed = JSON.parse(JSON.stringify(sim.closed))
    },
  }
  return sim
}

const T0 = Date.parse('2026-12-20T08:00:00Z')
const DAY = 24 * 60 * 60 * 1000

test('one observation builds Bot -> session -> worker', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: T0 })],
  }), T0)
  assert.equal(snapshot.roots.length, 1)
  const root = snapshot.roots[0]
  assert.equal(root.id, 'bot:bot-dev')
  assert.equal(root.kind, 'bot')
  assert.equal(root.status, 'working')
  assert.equal(root.name, '开发工程师')
  assert.equal(root.avatarColor, '#5b4bd0')
  assert.equal(root.canView, true)
  assert.equal(root.canDismiss, true)
  const session = root.children[0]
  assert.equal(session.id, 'session:sess-1')
  assert.equal(session.where, 'Bot 会话')
  assert.equal(session.startedAt, T0)
  const worker = session.children[0]
  assert.equal(worker.id, 'worker:w1')
  assert.equal(worker.agent, 'pi · gpt-5')
  assert.equal(worker.startedAt, T0)
  assert.equal(worker.canDismiss, true)
  assert.deepEqual(snapshot.stats, { liveSessions: 1, runningWorkers: 1, queuedWorkers: 0, waiting: 0, waitingExternal: 0 })
})

test('tasks that finished without ever being seen running are on the board', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [observedSession('sess-1', { status: 'done', createdAt: T0 - 9_000, activityAt: T0 - 1_000 })],
    workers: [observedWorker('w1', {
      status: 'done', createdAt: T0 - 8_000, startedAt: T0 - 8_000, finishedAt: T0 - 3_000,
    })],
  }), T0)
  assert.equal(snapshot.roots[0].status, 'done')
  const session = mustFind(snapshot, 'session:sess-1')
  assert.equal(session.status, 'done')
  assert.equal(session.canDismiss, true)
  // Orca does not say when an unobserved turn began, so no duration is made up for it.
  assert.equal(session.durationSec, null)
  const worker = mustFind(snapshot, 'worker:w1')
  assert.equal(worker.status, 'done')
  assert.equal(worker.durationSec, 5)
  assert.equal(worker.startedAt, null)
  assert.equal(snapshot.stats.liveSessions, 0)
})

test('finished tasks stay exactly 7 days after their last activity', () => {
  const observation = makeObservation({
    sessions: [
      observedSession('edge', { status: 'done', createdAt: 1, activityAt: T0 }),
      observedSession('older', { status: 'done', createdAt: 2, activityAt: T0 - 1 }),
      observedSession('parent', { status: 'done', createdAt: 3, activityAt: T0 - DAY }),
    ],
    workers: [
      observedWorker('w-recent', { creatorSessionId: 'parent', status: 'done', startedAt: T0 - DAY, finishedAt: T0 + DAY }),
      observedWorker('w-old', { creatorSessionId: 'parent', status: 'done', startedAt: T0 - DAY, finishedAt: T0 - DAY + 1 }),
    ],
  })
  const atEdge = simulate().refresh(observation, T0 + RETENTION_MS)
  // The aged-out parent is only there to hold its recent Worker.
  assert.deepEqual(atEdge.roots[0].children.map((node) => node.id), ['session:edge', 'session:parent'])
  assert.deepEqual(mustFind(atEdge, 'session:parent').children.map((node) => node.id), ['worker:w-recent'])
  const past = simulate().refresh(observation, T0 + RETENTION_MS + 1)
  assert.equal(findNode(past, 'session:edge'), null)
  assert.ok(findNode(past, 'worker:w-recent'))
  assert.deepEqual(simulate().refresh(observation, T0 + RETENTION_MS + DAY + 1).roots, [])
})

test('running, waiting and open-item tasks ignore the 7-day limit', () => {
  const longAgo = T0 - 30 * DAY
  const snapshot = simulate().refresh(makeObservation({
    sessions: [
      observedSession('s-run', { createdAt: longAgo, activityAt: longAgo }),
      observedSession('s-wait', { createdAt: longAgo, activityAt: longAgo, status: 'waiting', waitNote: '等待你处理' }),
      observedSession('s-item', { createdAt: longAgo, activityAt: longAgo, status: 'waiting_external', waitNote: '等待中 Item #7' }),
      observedSession('s-done', { createdAt: longAgo, activityAt: longAgo, status: 'done' }),
    ],
    workers: [observedWorker('w-run', { creatorSessionId: 's-done', startedAt: longAgo, createdAt: longAgo })],
  }), T0)
  assert.deepEqual(snapshot.roots[0].children.map((node) => [node.id, node.status]), [
    ['session:s-done', 'working'],
    ['session:s-item', 'waiting_external'],
    ['session:s-run', 'working'],
    ['session:s-wait', 'waiting'],
  ])
})

test('after an upgrade, tasks finished before the old board began are left out until active again', () => {
  const since = T0 - DAY
  const early = { createdAt: since - 9_000, activityAt: since - 1 }
  const observation = (patch: Parameters<typeof observedSession>[1] = {}) => makeObservation({
    sessions: [
      observedSession('early', { ...early, status: 'done', ...patch }),
      observedSession('edge', { ...early, status: 'done', activityAt: since }),
      observedSession('early-run', early),
      observedSession('early-item', { ...early, status: 'waiting_external', waitNote: '等待中 Item #7' }),
      observedSession('early-parent', { ...early, status: 'done' }),
    ],
    workers: [
      observedWorker('w-early', { creatorSessionId: 'early-parent', status: 'done', startedAt: since - 9_000, finishedAt: since - 1 }),
      observedWorker('w-across', { creatorSessionId: 'early-parent', status: 'done', startedAt: since - 9_000, finishedAt: since + 1 }),
    ],
  })
  const ids = (from: number | null, now = T0, patch = {}) => Object.keys(buildBoard(observation(patch), now, undefined, from).nodes)
    .filter((id) => !id.startsWith('bot:')).sort()
  const shown = ['session:early-item', 'session:early-parent', 'session:early-run', 'session:edge', 'worker:w-across']
  assert.deepEqual(ids(since), shown)
  assert.deepEqual(ids(since, T0, { activityAt: T0 - 5 }), ['session:early', ...shown])
  assert.deepEqual(ids(null), ['session:early', ...shown, 'worker:w-early'])
  // Past 7 days the start no longer matters.
  const later = since + RETENTION_MS + 1
  assert.deepEqual(ids(since, later), ids(null, later))
})

test('active to finished keeps tasks, computes durations and derives root state', () => {
  const sim = simulate()
  const worker = { startedAt: T0 - 5_000, createdAt: T0 - 5_000 }
  let snapshot = sim.refresh(makeObservation({
    sessions: [observedSession('sess-1', { activityAt: T0 })],
    workers: [observedWorker('w1', worker)],
  }), T0)
  assert.equal(mustFind(snapshot, 'worker:w1').startedAt, T0 - 5_000)

  // Agent done, worker still active: the session keeps running, timer included. The timer dates
  // from the Worker because the session cannot have started after it.
  const doneSession = observedSession('sess-1', { status: 'done', activityAt: T0 + 4_000 })
  snapshot = sim.refresh(makeObservation({ sessions: [doneSession], workers: [observedWorker('w1', worker)] }), T0 + 10_000)
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(mustFind(snapshot, 'session:sess-1').status, 'working')
  assert.equal(mustFind(snapshot, 'session:sess-1').startedAt, T0 - 5_000)

  const finished = makeObservation({
    sessions: [observedSession('sess-1', { status: 'done', activityAt: T0 + 20_000 })],
    workers: [observedWorker('w1', { ...worker, status: 'done', finishedAt: T0 + 19_000 })],
  })
  snapshot = sim.refresh(finished, T0 + 21_000)
  assert.equal(snapshot.roots[0].status, 'done')
  const session = mustFind(snapshot, 'session:sess-1')
  assert.equal(session.status, 'done')
  assert.equal(session.durationSec, 25)
  assert.equal(session.startedAt, null)
  assert.equal(mustFind(snapshot, 'worker:w1').durationSec, 24)
  assert.equal(snapshot.stats.runningWorkers, 0)

  // The same observation later changes nothing but the timestamp.
  assert.deepEqual(sim.refresh(finished, T0 + 60_000).roots, snapshot.roots)
})

test('a running session shows the real start reported by Orca', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [observedSession('sess-1', { startedAt: T0 - 90_000 })],
  }), T0)
  assert.equal(mustFind(snapshot, 'session:sess-1').startedAt, T0 - 90_000)
})

test('waiting and queued statuses are preserved and count in stats', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [observedSession('sess-wait', { status: 'waiting', waitNote: '等待你处理' })],
    workers: [
      observedWorker('w-q', { creatorSessionId: 'sess-wait', status: 'queued', startedAt: T0 }),
      observedWorker('w-w', { creatorSessionId: 'sess-wait', status: 'waiting', waitNote: '等待你处理：审批', startedAt: T0 }),
    ],
  }), T0)
  assert.equal(snapshot.stats.waiting, 2)
  assert.equal(snapshot.stats.queuedWorkers, 1)
  assert.equal(snapshot.stats.runningWorkers, 1)
  assert.equal(mustFind(snapshot, 'session:sess-wait').status, 'waiting')
  assert.equal(mustFind(snapshot, 'worker:w-q').startedAt, null)
  assert.equal(mustFind(snapshot, 'worker:w-w').waitNote, '等待你处理：审批')
})

test('worker nested under parent worker; missing creator session falls back under pseudo-root', () => {
  const snapshot = simulate().refresh(makeObservation({
    workers: [
      // Listed before its parent on purpose: order in the observation must not matter.
      observedWorker('child', { startedAt: T0 - 500, creatorDispatchId: 'parent', creatorSessionId: 'parent-assignee-session' }),
      observedWorker('parent', { startedAt: T0 - 1000 }),
      observedWorker('orphan', { startedAt: T0 - 200, creatorSessionId: 'ghost-session' }),
      observedWorker('unknown', { startedAt: T0 - 100, creatorSessionId: null }),
    ],
    sessionMeta: {
      'sess-1': observedSession('sess-1', { status: 'done' }),
      'ghost-session': observedSession('ghost-session', {
        name: '缺失的会话', botId: null, botName: null, isDirect: true, where: 'workspace · 未知工作区',
      }),
    },
  }), T0)
  const parentSession = mustFind(snapshot, 'session:sess-1')
  assert.equal(parentSession.status, 'working')
  assert.deepEqual(parentSession.children.map((node) => node.id), ['worker:parent'])
  assert.deepEqual(parentSession.children[0].children.map((node) => node.id), ['worker:child'])
  assert.equal(findNode(snapshot, 'session:parent-assignee-session'), null)
  const pseudo = mustFind(snapshot, 'pseudo:workspaces')
  assert.equal(pseudo.canView, false)
  assert.equal(pseudo.canDismiss, false)
  assert.deepEqual(pseudo.children.map((node) => node.name), ['缺失的会话', '会话 unknown-'])
})

test('direct workspace sessions live under the collapsible pseudo root', () => {
  const sim = simulate()
  const direct = (status: 'working' | 'done') => makeObservation({
    sessions: [observedSession('direct-1', {
      botId: null, botName: null, isDirect: true, where: 'workspace · direct-ws', name: '排查回调', status, activityAt: T0,
    })],
  })
  let snapshot = sim.refresh(direct('working'), T0)
  assert.deepEqual(snapshot.roots.map((root) => root.id), ['pseudo:workspaces'])
  assert.equal(snapshot.roots[0].name, '直接工作区（非 Bot）')
  assert.equal(snapshot.roots[0].children[0].where, 'workspace · direct-ws')
  snapshot = sim.refresh(direct('done'), T0 + 3_000)
  assert.equal(snapshot.roots[0].status, 'done')
  assert.deepEqual(sim.close('session:direct-1', T0 + 4_000).roots, [])
})

test('同名工作区按 ID 分组并显示实际路径，关闭最后一个会话后移除空组', () => {
  const sim = simulate()
  const snapshot = sim.refresh(makeObservation({
    sessions: [
      observedSession('direct-a', {
        botId: null, botName: null, isDirect: true, workspace: '项目', worktreeId: 'folder:a',
        workspacePath: 'C:\\team-a\\项目', name: 'hi', status: 'working',
      }),
      observedSession('direct-b', {
        botId: null, botName: null, isDirect: true, workspace: '项目', worktreeId: 'folder:b',
        workspacePath: 'D:\\team-b\\项目', name: 'hi', status: 'waiting', waitNote: '等你处理',
      }),
    ],
  }), T0)
  const pseudo = mustFind(snapshot, 'pseudo:workspaces')
  assert.deepEqual(pseudo.children.map((node) => [node.name, node.where]), [
    ['项目', 'C:\\team-a\\项目'], ['项目', 'D:\\team-b\\项目'],
  ])
  assert.equal(pseudo.children[0].children[0].id, 'session:direct-a')
  assert.equal(pseudo.children[1].children[0].id, 'session:direct-b')
  assert.equal(pseudo.children[1].status, 'working')
  assert.equal(snapshot.stats.waiting, 1)
  const remaining = sim.close('session:direct-a', T0 + 1)
  assert.deepEqual(remaining.roots[0].children.map((node) => node.id), [pseudo.children[1].id])
})

test('session agent/model labels follow the observation and skip empty parts', () => {
  const label = (agent: string | null, model: string | null) => mustFind(simulate().refresh(makeObservation({
    sessions: [observedSession('sess-1', { agent, model })],
  }), T0), 'session:sess-1').agent
  assert.equal(label('pi', 'model-a'), 'pi · model-a')
  assert.equal(label('claude', null), 'claude')
  assert.equal(label(null, 'model-only'), 'model-only')
  assert.equal(label(null, null), null)
})

test('sessions and workers order by real createdAt regardless of status, old first', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [
      observedSession('new', { createdAt: T0 - 1_000 }),
      observedSession('old', { createdAt: T0 - 9_000, status: 'done', activityAt: T0 }),
      observedSession('mid', { createdAt: T0 - 5_000, status: 'waiting', waitNote: '等待你处理' }),
    ],
    workers: [
      observedWorker('w3', { creatorSessionId: 'mid', createdAt: T0 - 100 }),
      observedWorker('w1', { creatorSessionId: 'mid', createdAt: T0 - 900, startedAt: T0 - 900, status: 'done', finishedAt: T0 }),
      observedWorker('w2', { creatorSessionId: 'mid', createdAt: T0 - 500, status: 'queued' }),
      observedWorker('n2', { creatorDispatchId: 'w3', createdAt: T0 - 10 }),
      observedWorker('n1', { creatorDispatchId: 'w3', createdAt: T0 - 50, status: 'waiting', waitNote: '等待你处理' }),
    ],
  }), T0)
  assert.deepEqual(snapshot.roots[0].children.map((node) => node.id), ['session:old', 'session:mid', 'session:new'])
  assert.deepEqual(mustFind(snapshot, 'session:mid').children.map((node) => node.id), ['worker:w1', 'worker:w2', 'worker:w3'])
  assert.deepEqual(mustFind(snapshot, 'worker:w3').children.map((node) => node.id), ['worker:n1', 'worker:n2'])
})

test('roots order by earliest descendant and stay stable across status changes and closing', () => {
  const sim = simulate()
  const sessions = (status: 'working' | 'done') => makeObservation({
    sessions: [
      observedSession('dev-old', { createdAt: T0 - 5_000, status, activityAt: T0 }),
      observedSession('dev-new', { createdAt: T0 - 1_000, activityAt: T0 }),
      observedSession('qa-old', { botId: 'bot-qa', botName: '测试工程师', createdAt: T0 - 3_000, status, activityAt: T0 }),
      observedSession('direct', { botId: null, botName: null, createdAt: T0 - 4_000, status, activityAt: T0 }),
    ],
  })
  const order = ['bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa']
  assert.deepEqual(sim.refresh(sessions('working'), T0).roots.map((root) => root.id), order)
  assert.deepEqual(sim.refresh(sessions('done'), T0 + 1_000).roots.map((root) => root.id), order)
  // Closing the oldest task keeps its Bot anchored where it was.
  const snapshot = sim.close('session:dev-old', T0 + 2_000)
  assert.deepEqual(snapshot.roots.map((root) => root.id), order)
  assert.equal(snapshot.roots[0].createdAt, T0 - 5_000)
  assert.deepEqual(snapshot.roots[0].children.map((node) => node.id), ['session:dev-new'])
  assert.deepEqual(sim.refresh(sessions('done'), T0 + 3_000).roots.map((root) => root.id), order)
})

test('a session without a known creation time keeps its place while its activity advances', () => {
  const sim = simulate()
  const at = (activityAt: number) => makeObservation({
    sessions: [
      observedSession('unknown', { createdAt: null, activityAt }),
      observedSession('known', { createdAt: T0 + 1_000 }),
      observedSession('from-worker', { createdAt: null, activityAt }),
    ],
    workers: [observedWorker('w1', { creatorSessionId: 'from-worker', createdAt: T0 - 8_000 })],
  })
  const ids = ['session:from-worker', 'session:unknown', 'session:known']
  assert.deepEqual(sim.refresh(at(T0), T0).roots[0].children.map((node) => node.id), ids)
  assert.deepEqual(sim.refresh(at(T0 + 9_000), T0 + 9_000).roots[0].children.map((node) => node.id), ids)
})

test('active worker descendants outrank waiting_external', () => {
  const snapshot = simulate().refresh(makeObservation({
    sessions: [observedSession('sess-1', { status: 'waiting_external', waitNote: '等待中 Item #222 · 租约占用' })],
    workers: [observedWorker('w1', { startedAt: T0 })],
  }), T0)
  const session = mustFind(snapshot, 'session:sess-1')
  assert.equal(session.status, 'working')
  assert.equal(session.waitNote, null)
  assert.equal(snapshot.stats.waitingExternal, 0)
})

// ---------------------------------------------------------------------------
// Closing and reviving

const session = (id: string, patch = {}) => observedSession(id, { createdAt: T0 - DAY, activityAt: T0 - 10_000, ...patch })
const only = (patch: Parameters<typeof observedSession>[1]) => makeObservation({ sessions: [session('s', patch)] })

test('closing hides any-status subtree and empty roots, and rejects unknown or pseudo nodes', () => {
  const sim = simulate()
  const observation = makeObservation({
    sessions: [session('sess-1')],
    workers: [observedWorker('w1'), observedWorker('w2', { creatorDispatchId: 'w1' }), observedWorker('w3')],
  })
  sim.refresh(observation, T0)
  let snapshot = sim.close('worker:w1', T0 + 1_000)
  assert.equal(findNode(snapshot, 'worker:w1'), null)
  assert.equal(findNode(snapshot, 'worker:w2'), null)
  assert.ok(findNode(snapshot, 'worker:w3'))
  assert.equal(snapshot.stats.runningWorkers, 1)
  // Repeated identical refreshes keep it hidden.
  snapshot = sim.refresh(observation, T0 + 2_000)
  assert.equal(findNode(snapshot, 'worker:w1'), null)
  assert.deepEqual(sim.close('session:sess-1', T0 + 3_000).roots, [])
  assert.deepEqual(Object.keys(sim.closed).sort(), ['session:sess-1', 'worker:w1', 'worker:w2', 'worker:w3'])
  assert.ok(dismissNode(sim.board, sim.closed, 'worker:nope', T0).error)
  assert.ok(dismissNode(sim.board, sim.closed, 'pseudo:workspaces', T0).error)
})

test('closing a finished Bot hides everything; a new session brings the Bot back without the old tasks', () => {
  const sim = simulate()
  const old = {
    sessions: [session('sess-1', { status: 'done' })],
    workers: [observedWorker('w1', { status: 'done', startedAt: T0 - 9_000, finishedAt: T0 - 8_000 })],
  }
  sim.refresh(makeObservation(old), T0)
  assert.deepEqual(sim.close('bot:bot-dev', T0 + 100).roots, [])
  const snapshot = sim.refresh(makeObservation({
    sessions: [...old.sessions, session('sess-2', { createdAt: T0 + 5_000, activityAt: T0 + 5_000 })],
    workers: [...old.workers, observedWorker('w2', { creatorSessionId: 'sess-2', startedAt: T0 + 6_000 })],
  }), T0 + 10_000)
  assert.deepEqual(snapshot.roots.map((root) => root.id), ['bot:bot-dev'])
  assert.deepEqual(snapshot.roots[0].children.map((node) => node.id), ['session:sess-2'])
  assert.ok(findNode(snapshot, 'worker:w2'))
  assert.equal(sim.closed['bot:bot-dev'], undefined)
  assert.ok(sim.closed['session:sess-1'])
  assert.ok(sim.closed['worker:w1'])
})

test('a new worker revives its closed session, even if it already finished; old workers stay hidden', () => {
  for (const status of ['working', 'done'] as const) {
    const sim = simulate()
    const base = session('sess-1', { status: 'done' })
    const w1 = observedWorker('w1', { status: 'done', createdAt: T0 - 9_000, startedAt: T0 - 9_000, finishedAt: T0 - 8_000 })
    sim.refresh(makeObservation({ sessions: [base], workers: [w1] }), T0)
    sim.close('session:sess-1', T0 + 100)
    sim.restart()
    const snapshot = sim.refresh(makeObservation({
      sessions: [base],
      workers: [w1, observedWorker('w2', {
        status, createdAt: T0 + 2_000, startedAt: T0 + 2_000, finishedAt: status === 'done' ? T0 + 3_000 : null,
      })],
    }), T0 + 5_000)
    assert.deepEqual(mustFind(snapshot, 'session:sess-1').children.map((node) => node.id), ['worker:w2'])
    assert.equal(sim.closed['session:sess-1'], undefined)
    assert.ok(sim.closed['worker:w1'])
  }
})

test('history first learned about after closing stays hidden, also once the session comes back', () => {
  const sim = simulate()
  const base = session('sess-1', { status: 'done' })
  sim.refresh(makeObservation({ sessions: [base] }), T0)
  sim.close('session:sess-1', T0 + 100)
  const late = observedWorker('w-late', { status: 'done', createdAt: T0 - 9_000, startedAt: T0 - 9_000, finishedAt: T0 - 8_000 })
  assert.deepEqual(sim.refresh(makeObservation({ sessions: [base], workers: [late] }), T0 + 2_000).roots, [])
  const snapshot = sim.refresh(makeObservation({
    sessions: [session('sess-1', { status: 'done', activityAt: T0 + 5_000 })], workers: [late],
  }), T0 + 6_000)
  assert.ok(findNode(snapshot, 'session:sess-1'))
  assert.equal(findNode(snapshot, 'worker:w-late'), null)
})

test('a new active child revives the closed path across restarts; known hidden children do not', () => {
  const sim = simulate()
  const obs = (ids: string[], extra: ReturnType<typeof session>[] = []) => makeObservation({
    sessions: [session('sess-1'), ...extra],
    workers: ids.map((id) => observedWorker(id, { startedAt: T0 - 5_000, createdAt: T0 - 5_000 })),
  })
  sim.refresh(obs(['w1']), T0)
  sim.close('session:sess-1', T0 + 100)
  assert.deepEqual(sim.refresh(obs(['w1']), T0 + 200).roots, [])
  let snapshot = sim.refresh(obs(['w1', 'w2']), T0 + 300)
  assert.deepEqual(mustFind(snapshot, 'session:sess-1').children.map((node) => node.id), ['worker:w2'])

  // An active Bot root can be closed too, and stays closed across a restart.
  assert.deepEqual(sim.close('bot:bot-dev', T0 + 400).roots, [])
  sim.restart()
  assert.deepEqual(sim.refresh(obs(['w1', 'w2']), T0 + 600).roots, [])
  snapshot = sim.refresh(obs(['w1', 'w2'], [session('sess-new')]), T0 + 700)
  assert.deepEqual(snapshot.roots[0].children.map((node) => node.id), ['session:sess-new'])
  assert.ok(sim.closed['worker:w2'])
})

test('closing a running task: its own progress and finish stay hidden, later activity revives', () => {
  const sim = simulate()
  sim.refresh(only({ startedAt: T0 - 20_000 }), T0)
  sim.close('session:s', T0 + 1_000)
  assert.deepEqual(sim.closed['session:s'], { at: T0 + 1_000, status: 'working' })
  // Activity advances while it keeps running, then the run ends well after it was closed.
  assert.deepEqual(sim.refresh(only({ startedAt: T0 - 20_000, activityAt: T0 + 5_000 }), T0 + 5_000).roots, [])
  const finished = only({ status: 'done', activityAt: T0 + 60_000 })
  assert.deepEqual(sim.refresh(finished, T0 + 61_000).roots, [])
  assert.deepEqual(sim.closed['session:s'], { at: T0 + 1_000, status: 'done', activityAt: T0 + 60_000 })
  sim.restart()
  assert.deepEqual(sim.refresh(finished, T0 + 90_000).roots, [])
  // A later turn that came and went between two refreshes is new activity.
  const snapshot = sim.refresh(only({ status: 'done', activityAt: T0 + 120_000 }), T0 + 125_000)
  assert.equal(mustFind(snapshot, 'session:s').status, 'done')
  assert.deepEqual(sim.closed, {})
})

test('closing a running task whose finish happens while the plugin is down stays hidden', () => {
  const sim = simulate()
  sim.refresh(only({}), T0)
  sim.close('session:s', T0 + 1_000)
  sim.restart()
  assert.deepEqual(sim.refresh(only({ status: 'done', activityAt: T0 + 60_000 }), T0 + DAY).roots, [])
})

test('a run that began after closing revives even if the closed run was never seen ending', () => {
  const sim = simulate()
  sim.refresh(only({ startedAt: T0 - 20_000 }), T0)
  sim.close('session:s', T0 + 1_000)
  sim.restart()
  assert.equal(mustFind(sim.refresh(only({ startedAt: T0 + 30_000 }), T0 + 40_000), 'session:s').status, 'working')
})

test('a closed coordinator woken by a worker it already had is still the closed run', () => {
  const sim = simulate()
  const worker = { createdAt: T0 - 9_000, startedAt: T0 - 9_000 }
  sim.refresh(makeObservation({ sessions: [session('sess-1', { status: 'done' })], workers: [observedWorker('w1', worker)] }), T0)
  sim.close('session:sess-1', T0 + 1_000)
  const woken = makeObservation({
    sessions: [session('sess-1', { startedAt: T0 + 5_000, activityAt: T0 + 6_000 })],
    workers: [observedWorker('w1', { ...worker, status: 'done', finishedAt: T0 + 5_000 })],
  })
  assert.deepEqual(sim.refresh(woken, T0 + 7_000).roots, [])
})

test('a finished closed session revives when it runs again or shows newer activity', () => {
  for (const patch of [
    { status: 'working' as const },
    { status: 'waiting' as const, waitNote: '等你处理 Item #300' },
    { status: 'waiting_external' as const, waitNote: '等待中 Item #222' },
    { status: 'done' as const, activityAt: T0 + 5_000 },
  ]) {
    const sim = simulate()
    sim.refresh(only({ status: 'done' }), T0)
    // Closing it through its Bot must behave the same as closing it directly.
    sim.close('bot:bot-dev', T0 + 1_000)
    assert.deepEqual(sim.refresh(only({ status: 'done' }), T0 + 2_000).roots, [])
    assert.equal(mustFind(sim.refresh(only(patch), T0 + 6_000), 'session:s').status, patch.status)
    assert.deepEqual(sim.closed, {})
  }
})

test('closed waiting tasks: same reason stays hidden; new reason, running again or new activity revives', () => {
  const A = { status: 'waiting_external' as const, waitNote: '等待中 Item #222 · A' }
  const closed = () => {
    const sim = simulate()
    sim.refresh(only(A), T0)
    assert.deepEqual(sim.close('session:s', T0 + 1_000).roots, [])
    assert.deepEqual(sim.refresh(only(A), T0 + 2_000).roots, [])
    return sim
  }
  for (const patch of [
    { ...A, waitNote: '等待中 Item #223 · B' },
    { status: 'waiting' as const, waitNote: '等你处理 Item #300' },
    { ...A, activityAt: T0 + 5_000 },
    { status: 'working' as const },
    { status: 'done' as const, activityAt: T0 + 5_000 },
  ]) assert.ok(findNode(closed().refresh(only(patch), T0 + 6_000), 'session:s'))

  // The item being resolved is not activity; waiting again afterwards is.
  const sim = closed()
  assert.deepEqual(sim.refresh(only({ status: 'done' }), T0 + 6_000).roots, [])
  assert.ok(findNode(sim.refresh(only(A), T0 + 8_000), 'session:s'))
})

test('a failed item read does not make a closed waiting task look finished', () => {
  const waiting = { status: 'waiting_external' as const, waitNote: '等待中 Item #222 · A' }
  const sim = simulate()
  sim.refresh(only(waiting), T0)
  sim.close('session:s', T0 + 1_000)
  sim.refresh(makeObservation({ sessions: [session('s', { status: 'done' })], complete: false }), T0 + 2_000)
  assert.deepEqual(sim.refresh(only(waiting), T0 + 3_000).roots, [])
})

test('closed running task that stops to wait stays hidden; resuming from the wait revives', () => {
  for (const patch of [
    { status: 'waiting' as const, waitNote: '等你处理 Item #301', activityAt: T0 + 5_000 },
    { status: 'waiting_external' as const, waitNote: '等待中 Item #400', activityAt: T0 + 5_000 },
  ]) {
    const sim = simulate()
    sim.refresh(only({}), T0)
    sim.close('session:s', T0 + 1_000)
    assert.deepEqual(sim.refresh(only(patch), T0 + 6_000).roots, [])
    assert.deepEqual(sim.refresh(only(patch), T0 + 7_000).roots, [])
    assert.ok(findNode(sim.refresh(only({ activityAt: T0 + 8_000 }), T0 + 9_000), 'session:s'))
  }
})

test('closed workers: running to done and queued to done stay hidden, queued to working revives', () => {
  const obs = (status: 'queued' | 'working' | 'done') => makeObservation({
    sessions: [session('sess-1')],
    workers: [observedWorker('w', {
      status, createdAt: T0 - 5_000, startedAt: T0 - 5_000, finishedAt: status === 'done' ? T0 + 50_000 : null,
    })],
  })
  for (const [from, to, visible] of [
    ['working', 'done', false], ['queued', 'done', false], ['queued', 'queued', false], ['queued', 'working', true],
  ] as const) {
    const sim = simulate()
    sim.refresh(obs(from), T0)
    sim.close('worker:w', T0 + 1_000)
    sim.refresh(obs(to), T0 + 60_000)
    const snapshot = sim.refresh(obs(to), T0 + 62_000)
    assert.equal(findNode(snapshot, 'worker:w') !== null, visible, `${from} -> ${to}`)
  }
})

test('closing records are dropped 7 days after they last mattered, but not for live or open-item tasks', () => {
  const sim = simulate()
  const item = { status: 'waiting_external' as const, waitNote: '等待中 Item #9' }
  const observation = (complete = true) => makeObservation({
    sessions: [
      session('done', { status: 'done' }),
      session('run'),
      session('item', { ...item, botId: 'bot-qa', botName: '测试工程师' }),
    ],
    complete,
  })
  sim.refresh(observation(), T0)
  sim.close('session:done', T0)
  sim.close('session:run', T0)
  sim.close('bot:bot-qa', T0)
  assert.deepEqual(sim.refresh(observation(), T0 + RETENTION_MS).roots, [])
  assert.ok(sim.closed['session:done'])

  const later = T0 + RETENTION_MS + 1
  // An incomplete read is no proof that a task is gone.
  sim.refresh(observation(false), later)
  assert.ok(sim.closed['session:done'])
  for (const now of [later, later + 60 * DAY]) {
    assert.deepEqual(sim.refresh(observation(), now).roots, [])
    assert.deepEqual(Object.keys(sim.closed).sort(), ['bot:bot-qa', 'session:item', 'session:run'])
  }
})

test('a worker bot unknown to the bot list still gets a root', () => {
  const snapshot = simulate().refresh(makeObservation({
    bots: [observedBot()],
    sessions: [session('s', { botId: 'bot-gone', botName: '已移除的 Bot' })],
  }), T0)
  assert.equal(snapshot.roots[0].name, '已移除的 Bot')
})
