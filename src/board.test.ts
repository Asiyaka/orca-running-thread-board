// Pure board lifecycle tests: seeding, transitions, dismissal, persistence shapes.
import { assert, test } from 'orca/testing'
import {
  MAX_STORAGE_VALUE_BYTES,
  MAX_TOMBSTONE_AGE_MS,
  buildSnapshot,
  createEmptyState,
  dismissNode,
  fitStateToStorageBudget,
  loadState,
  reconcile,
  serializeStateForStorage,
  storageValueBytes,
  workerHints,
} from './board.ts'
import type { Observation } from './collector.ts'
import { buildOversizedBoardState, makeObservation, observedBot, observedHiddenSession, observedSession, observedWorker, storedNode } from './fixtures.ts'
import type { BoardSnapshot, BoardViewNode } from './protocol.ts'

function findNode(snapshot: BoardSnapshot, id: string): BoardViewNode | null {
  const visit = (node: BoardViewNode): BoardViewNode | null => {
    if (node.id === id) return node
    for (const child of node.children) {
      const found = visit(child)
      if (found) return found
    }
    return null
  }
  for (const root of snapshot.roots) {
    const found = visit(root)
    if (found) return found
  }
  return null
}

function activeTree(now: number, workerPatch = {}): Observation {
  return makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: now, ...workerPatch })],
  })
}

test('first seed tracks only active nodes and builds Bot -> session -> worker', () => {
  const now = 1_000_000
  const state = createEmptyState(0)
  const { state: next, changed } = reconcile(state, activeTree(now), now)
  assert.equal(changed, true)
  const snapshot = buildSnapshot(next, now)
  assert.equal(snapshot.roots.length, 1)
  const root = snapshot.roots[0]
  assert.equal(root.id, 'bot:bot-dev')
  assert.equal(root.kind, 'bot')
  assert.equal(root.status, 'working')
  assert.equal(root.name, '开发工程师')
  assert.equal(root.avatarColor, '#5b4bd0')
  assert.equal(root.canView, true)
  assert.equal(root.canDismiss, true)
  assert.equal(root.children.length, 1)
  const session = root.children[0]
  assert.equal(session.id, 'session:sess-1')
  assert.equal(session.where, 'Bot 会话')
  assert.equal(session.startedAt, now)
  assert.equal(session.children.length, 1)
  const worker = session.children[0]
  assert.equal(worker.id, 'worker:w1')
  assert.equal(worker.agent, 'pi · gpt-5')
  assert.equal(worker.startedAt, now)
  assert.equal(worker.canDismiss, true)
  assert.equal(snapshot.stats.liveSessions, 1)
  assert.equal(snapshot.stats.runningWorkers, 1)
  assert.equal(snapshot.stats.waiting, 0)
})

test('active to finished transition keeps nodes, computes durations and derives root state', () => {
  const t0 = 1_000_000
  let state = createEmptyState(0)
  const first = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: t0 - 5_000 })],
  }), t0)
  assert.equal(first.changed, true)
  state = first.state
  let snapshot = buildSnapshot(state, t0)
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(findNode(snapshot, 'worker:w1').startedAt, t0 - 5_000)

  // Agent done, worker still active: session stays active because of active descendant.
  const t1 = t0 + 10_000
  const second = reconcile(state, makeObservation({ sessions: [], workers: [observedWorker('w1', { startedAt: t0 - 5_000 })] }), t1)
  state = second.state
  snapshot = buildSnapshot(state, t1)
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(findNode(snapshot, 'session:sess-1').status, 'working')
  assert.equal(findNode(snapshot, 'session:sess-1').startedAt, t0)
  assert.equal(findNode(snapshot, 'worker:w1').status, 'working')
  assert.equal(findNode(snapshot, 'worker:w1').canDismiss, true)

  // Worker gone: worker done, session then done (no active workers), root done.
  const t2 = t0 + 20_000
  const third = reconcile(state, makeObservation({ sessions: [], workers: [] }), t2)
  state = third.state
  snapshot = buildSnapshot(state, t2)
  const root = snapshot.roots[0]
  assert.equal(root.status, 'done')
  assert.equal(root.durationSec, 20)
  const session = findNode(snapshot, 'session:sess-1')
  assert.equal(session.status, 'done')
  assert.equal(session.durationSec, 20)
  assert.equal(session.startedAt, null)
  assert.equal(session.canDismiss, true)
  const worker = findNode(snapshot, 'worker:w1')
  assert.equal(worker.status, 'done')
  assert.equal(worker.durationSec, 25)
  assert.equal(worker.startedAt, null)
  assert.equal(worker.canDismiss, true)
  assert.equal(snapshot.stats.liveSessions, 0)
  assert.equal(snapshot.stats.runningWorkers, 0)

  // No material change on the same observation later (does not rewrite state every poll).
  const fourth = reconcile(state, makeObservation({ sessions: [], workers: [] }), t2 + 5_000)
  assert.equal(fourth.changed, false)
})

test('a session with an active agent and no workers finishes when its agent is done', () => {
  const t0 = 500_000
  let state = createEmptyState(0)
  state = reconcile(state, makeObservation({ sessions: [observedSession('solo')], workers: [] }), t0).state
  let snapshot = buildSnapshot(state, t0)
  assert.equal(snapshot.roots[0].status, 'working')
  assert.equal(findNode(snapshot, 'session:solo').status, 'working')

  const t1 = t0 + 7_000
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1).state
  snapshot = buildSnapshot(state, t1)
  const session = findNode(snapshot, 'session:solo')
  assert.equal(session.status, 'done')
  assert.equal(session.durationSec, 7)
  assert.equal(snapshot.roots[0].status, 'done')
})

test('waiting and queued statuses are preserved and count in stats', () => {
  const now = 2_000_000
  const observation = makeObservation({
    sessions: [observedSession('sess-wait', { status: 'waiting', waitNote: '等待你处理' })],
    workers: [
      observedWorker('w-q', { status: 'queued', waitNote: null, startedAt: now }),
      observedWorker('w-w', { status: 'waiting', waitNote: '等待你处理：审批', startedAt: now }),
    ],
  })
  const { state } = reconcile(createEmptyState(0), observation, now)
  const snapshot = buildSnapshot(state, now)
  assert.equal(snapshot.stats.waiting, 2)
  assert.equal(snapshot.stats.queuedWorkers, 1)
  assert.equal(snapshot.stats.runningWorkers, 1)
  assert.equal(findNode(snapshot, 'session:sess-wait').status, 'waiting')
  assert.equal(findNode(snapshot, 'worker:w-q').status, 'queued')
  assert.equal(findNode(snapshot, 'worker:w-q').startedAt, null)
  assert.equal(findNode(snapshot, 'worker:w-w').waitNote, '等待你处理：审批')
  assert.equal(findNode(snapshot, 'worker:w-w').status, 'waiting')
})

test('worker nested under parent worker; missing creator session falls back under pseudo-root', () => {
  const now = 3_000_000
  const parent = observedWorker('parent', { startedAt: now - 1000 })
  const child = observedWorker('child', {
    startedAt: now - 500,
    creatorDispatchId: 'parent',
    creatorSessionId: 'parent-assignee-session',
  })
  const orphan = observedWorker('orphan', {
    startedAt: now - 200,
    creatorDispatchId: null,
    creatorSessionId: 'ghost-session',
  })
  const observation = makeObservation({
    sessions: [],
    workers: [parent, child, orphan],
    sessionMeta: {
      'sess-1': observedSession('sess-1'),
      'ghost-session': observedSession('ghost-session', {
        name: '缺失的会话',
        botId: null,
        botName: null,
        isDirect: true,
        where: 'workspace · 未知工作区',
      }),
    },
  })
  const { state } = reconcile(createEmptyState(0), observation, now)
  const snapshot = buildSnapshot(state, now)

  // parent/child started from no observed session: parent creates a worker session under bot-dev.
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  const parentSession = root.children.find((node) => node.id === 'session:sess-1')
  assert.ok(parentSession)
  const parentNode = parentSession.children.find((node) => node.id === 'worker:parent')
  assert.ok(parentNode)
  assert.ok(parentNode.children.some((node) => node.id === 'worker:child'))
  // No extra session node for the parent worker's assignee session.
  assert.ok(!root.children.some((node) => node.id.includes('parent-assignee-session')))

  // Worker whose creator session cannot be found attaches under the pseudo-root.
  const pseudo = snapshot.roots.find((node) => node.id === 'pseudo:workspaces')
  assert.ok(pseudo)
  const ghost = pseudo.children.find((node) => node.id === 'session:ghost-session')
  assert.ok(ghost)
  assert.equal(ghost.name, '缺失的会话')
  assert.ok(ghost.children.some((node) => node.id === 'worker:orphan'))
})

test('dismiss hides any-status subtree, keeps hidden nodes updating and hides empty roots', () => {
  const t0 = 4_000_000
  let state = createEmptyState(0)
  const obsActive = makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: t0 }), observedWorker('w2', { startedAt: t0 })],
  })
  state = reconcile(state, obsActive, t0).state

  // An active worker can be dismissed; it stays tracked internally while hidden.
  const hideW1 = dismissNode(state, 'worker:w1', t0 + 1000)
  assert.equal(hideW1.changed, true)
  assert.equal(hideW1.error, undefined)
  assert.deepEqual(hideW1.hidden, ['worker:w1'])
  assert.equal(hideW1.state.dismissed['worker:w1'].at, t0 + 1000)
  assert.ok(hideW1.state.nodes['worker:w1'])
  assert.equal(hideW1.state.nodes['worker:w1'].status, 'working')
  let snapshot = buildSnapshot(hideW1.state, t0 + 1000)
  assert.equal(findNode(snapshot, 'worker:w1'), null)
  assert.ok(findNode(snapshot, 'worker:w2'))

  // Repeated identical active refresh keeps it hidden.
  state = reconcile(hideW1.state, obsActive, t0 + 2000).state
  assert.equal(state.dismissed['worker:w1'].at, t0 + 1000)
  assert.equal(state.nodes['worker:w1'].status, 'working')
  assert.equal(findNode(buildSnapshot(state, t0 + 2000), 'worker:w1'), null)

  // Working -> done while hidden updates the hidden node but does not revive it.
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t0 + 12_000).state
  assert.ok(state.dismissed['worker:w1'])
  assert.equal(state.nodes['worker:w1'].status, 'done')
  snapshot = buildSnapshot(state, t0 + 12_000)
  assert.equal(findNode(snapshot, 'worker:w1'), null)
  assert.equal(findNode(snapshot, 'session:sess-1').status, 'done')

  // Dismiss the other worker and the session subtree: root is retained internally
  // but the snapshot shows no empty Bot root.
  const hideW2 = dismissNode(state, 'worker:w2', t0 + 13_000)
  assert.equal(hideW2.changed, true)
  const hideSession = dismissNode(hideW2.state, 'session:sess-1', t0 + 14_000)
  assert.equal(hideSession.changed, true)
  assert.ok(hideSession.hidden.includes('session:sess-1'))
  assert.ok(hideSession.hidden.includes('worker:w2'))
  assert.ok(hideSession.state.dismissed['session:sess-1'])
  assert.ok(hideSession.state.dismissed['worker:w2'])
  assert.ok(hideSession.state.nodes['session:sess-1'])
  assert.ok(hideSession.state.nodes['bot:bot-dev'])
  snapshot = buildSnapshot(hideSession.state, t0 + 14_000)
  assert.equal(snapshot.roots.length, 0)

  // Unknown id and pseudo root refusal.
  assert.ok(dismissNode(hideSession.state, 'worker:nope', t0).error)
  assert.ok(dismissNode(state, 'pseudo:workspaces', t0).error)
})

test('dismissing a finished Bot root hides everything; re-activity brings it back and clears ancestors', () => {
  const t0 = 5_000_000
  let state = createEmptyState(0)
  const obsActive = {
    bots: [observedBot()],
    sessions: [observedSession('sess-1')],
    sessionMeta: {},
    workers: [observedWorker('w1', { startedAt: t0 })],
    warnings: [],
  }
  state = reconcile(state, obsActive, t0).state
  const t1 = t0 + 5_000
  state = reconcile(state, makeObservation({ bots: [observedBot()], sessions: [], workers: [] }), t1).state
  assert.ok(buildSnapshot(state, t1).roots.length === 1)
  const rootDismiss = dismissNode(state, 'bot:bot-dev', t1 + 100)
  assert.equal(rootDismiss.changed, true)
  assert.ok(rootDismiss.state.nodes['bot:bot-dev'])
  assert.deepEqual(buildSnapshot(rootDismiss.state, t1 + 100).roots, [])
  assert.ok(rootDismiss.state.dismissed['bot:bot-dev'])
  assert.ok(rootDismiss.state.dismissed['session:sess-1'])
  assert.ok(rootDismiss.state.dismissed['worker:w1'])
  state = rootDismiss.state

  // New activity under the same bot: root and new session reappear, old dismissed children do not.
  const t2 = t1 + 10_000
  state = reconcile(state, makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-2')],
    workers: [observedWorker('w2', { startedAt: t2, creatorSessionId: 'sess-2' })],
  }), t2).state
  assert.equal(state.dismissed['bot:bot-dev'], undefined)
  assert.equal(state.dismissed['session:sess-2'], undefined)
  assert.ok(state.dismissed['worker:w1'], 'old dismissed worker tombstone remains')
  const snapshot = buildSnapshot(state, t2)
  assert.equal(snapshot.roots.length, 1)
  assert.equal(snapshot.roots[0].id, 'bot:bot-dev')
  const visibleIds = snapshot.roots[0].children.map((child) => child.id)
  assert.deepEqual(visibleIds, ['session:sess-2'])
  assert.ok(snapshot.roots[0].children[0].children.some((child) => child.id === 'worker:w2'))
  assert.ok(!findNode(snapshot, 'worker:w1'))
})

test('dismissed finished session reappears when the same session gets a new active worker', () => {
  const t0 = 6_000_000
  let state = createEmptyState(0)
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: t0 })],
  }), t0).state
  const t1 = t0 + 5_000
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1).state
  const hide = dismissNode(state, 'session:sess-1', t1 + 100)
  assert.equal(hide.changed, true)
  // Hidden nodes stay tracked internally; the root has no visible children so it is not shown.
  assert.ok(hide.state.nodes['session:sess-1'])
  assert.ok(hide.state.nodes['bot:bot-dev'])
  assert.ok(hide.state.dismissed['session:sess-1'])
  assert.ok(!hide.state.dismissed['bot:bot-dev'], 'root itself was not dismissed')
  assert.equal(buildSnapshot(hide.state, t1 + 100).roots.length, 0)
  state = hide.state

  // Same session id becomes active again (new worker; session agent is done/not in sessions).
  const t2 = t1 + 10_000
  state = reconcile(state, makeObservation({
    sessions: [],
    workers: [observedWorker('w2', { startedAt: t2, creatorSessionId: 'sess-1' })],
    sessionMeta: { 'sess-1': observedSession('sess-1', { botId: 'bot-dev', botName: '开发工程师' }) },
  }), t2).state
  assert.equal(state.dismissed['session:sess-1'], undefined)
  const snapshot = buildSnapshot(state, t2)
  assert.ok(snapshot.roots.find((root) => root.id === 'bot:bot-dev'))
  assert.ok(findNode(snapshot, 'session:sess-1'))
  assert.ok(findNode(snapshot, 'worker:w2'))
  assert.ok(!findNode(snapshot, 'worker:w1'))
})

test('direct workspace sessions live under the collapsible pseudo root', () => {
  const t0 = 7_000_000
  const direct = observedSession('direct-1', {
    botId: null,
    botName: null,
    isDirect: true,
    where: 'workspace · direct-ws',
    name: '排查回调',
    worktreeId: 'folder:direct',
  })
  const observation: Observation = {
    bots: [observedBot()],
    sessions: [direct],
    sessionMeta: { 'direct-1': direct },
    workers: [],
    warnings: [],
  }
  const { state } = reconcile(createEmptyState(0), observation, t0)
  const snapshot = buildSnapshot(state, t0)
  assert.equal(snapshot.roots.length, 1)
  const pseudo = snapshot.roots[0]
  assert.equal(pseudo.id, 'pseudo:workspaces')
  assert.equal(pseudo.kind, 'pseudo')
  assert.equal(pseudo.name, '直接工作区（非 Bot）')
  assert.equal(pseudo.canView, false)
  assert.equal(pseudo.canDismiss, false)
  assert.equal(pseudo.children[0].id, 'session:direct-1')
  assert.equal(pseudo.children[0].where, 'workspace · direct-ws')

  // Finishing the pseudo session makes the pseudo root done, then dismiss prunes it.
  const t1 = t0 + 3000
  const doneState = reconcile(state, makeObservation({ bots: [observedBot()], sessions: [], workers: [] }), t1).state
  let doneSnapshot = buildSnapshot(doneState, t1)
  assert.equal(doneSnapshot.roots[0].status, 'done')
  const hide = dismissNode(doneState, 'session:direct-1', t1 + 1000)
  assert.equal(hide.changed, true)
  doneSnapshot = buildSnapshot(hide.state, t1 + 1000)
  assert.equal(doneSnapshot.roots.length, 0)
})

test('tombstones older than 30 days are pruned and state survives JSON round-trip', () => {
  const t0 = 8_000_000
  let state = createEmptyState(0)
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: t0 })],
  }), t0).state
  const t1 = t0 + 1000
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1).state
  const hide = dismissNode(state, 'worker:w1', t1)
  state = hide.state
  assert.ok(state.dismissed['worker:w1'])

  // Round-trip through JSON and loadState keeps tracked nodes and dismissals.
  const loaded = loadState(JSON.parse(JSON.stringify(state)), t1)
  assert.ok(loaded.nodes['session:sess-1'])
  assert.ok(loaded.dismissed['worker:w1'])
  assert.ok(loaded.nodes['worker:w1'])
  assert.equal(buildSnapshot(loaded, t1).roots.length, 1)
  assert.equal(findNode(buildSnapshot(loaded, t1), 'worker:w1'), null)

  // A later reconcile prunes the old tombstone and its hidden node, keeping live tracked nodes.
  const later = t1 + MAX_TOMBSTONE_AGE_MS + 1000
  const afterPrune = reconcile(loaded, makeObservation({ sessions: [], workers: [] }), later).state
  assert.equal(afterPrune.dismissed['worker:w1'], undefined)
  assert.equal(afterPrune.nodes['worker:w1'], undefined)
  assert.ok(afterPrune.nodes['session:sess-1'])

  // Invalid stored shapes reset safely.
  assert.deepEqual(loadState(null, 0).nodes, {})
  assert.deepEqual(loadState({ version: 99, nodes: {} }, 0).nodes, {})
  assert.deepEqual(loadState('bad', 0).dismissed, {})
})

test('workerHints exposes persisted lineage for newly observed active workers', () => {
  const now = 9_000_000
  const { state } = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('sess-1')],
    workers: [observedWorker('w1', { startedAt: now })],
  }), now)
  const hints = workerHints(state)
  assert.ok(hints.w1)
  assert.equal(hints.w1.creatorSessionId, 'sess-1')
  assert.equal(hints.w1.taskTitle, 'Worker w1')
  assert.equal(hints.w1.startedAt, now)
  assert.equal(hints.w1.lineageFetched, true)
})

test('session agent/model labels update on refresh, preserve stale models and skip empty parts', () => {
  const t0 = 10_000_000
  let state = createEmptyState(0)
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { agent: 'pi', model: 'model-a' })],
    workers: [],
  }), t0).state
  let snapshot = buildSnapshot(state, t0)
  assert.equal(findNode(snapshot, 'session:sess-1').agent, 'pi · model-a')

  const t1 = t0 + 20_000
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { agent: 'pi', model: 'model-b' })],
    workers: [],
  }), t1).state
  snapshot = buildSnapshot(state, t1)
  assert.equal(findNode(snapshot, 'session:sess-1').agent, 'pi · model-b')

  // DB lookup temporarily unavailable: keep the model already persisted for this provider.
  const t2 = t1 + 20_000
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { agent: 'pi', model: null })],
    workers: [],
  }), t2).state
  snapshot = buildSnapshot(state, t2)
  assert.equal(findNode(snapshot, 'session:sess-1').agent, 'pi · model-b')

  const t3 = t2 + 20_000
  state = reconcile(state, makeObservation({
    sessions: [
      observedSession('sess-1', { agent: 'pi', model: null }),
      observedSession('sess-agent-only', { agent: 'opencode', model: null }),
      observedSession('sess-model-only', { agent: null, model: 'only-model' }),
      observedSession('sess-none', { agent: null, model: null }),
    ],
    workers: [],
  }), t3).state
  snapshot = buildSnapshot(state, t3)
  assert.equal(findNode(snapshot, 'session:sess-agent-only').agent, 'opencode')
  assert.equal(findNode(snapshot, 'session:sess-model-only').agent, 'only-model')
  assert.equal(findNode(snapshot, 'session:sess-none').agent, null)
})

test('sessions under a Bot stay ordered by real createdAt regardless of done or waiting status', () => {
  const base = 20_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('s-old', { createdAt: base - 50_000 })],
  }), base).state
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), base + 1_000).state
  state = reconcile(state, makeObservation({
    sessions: [
      observedSession('s-new', { createdAt: base - 10_000, status: 'working' }),
      observedSession('s-mid', { createdAt: base - 30_000, status: 'waiting', waitNote: '等待你处理' }),
    ],
  }), base + 2_000).state
  let snapshot = buildSnapshot(state, base + 2_000)
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.deepEqual(root.children.map((child) => child.id), ['session:s-old', 'session:s-mid', 'session:s-new'])
  assert.equal(root.children[0].status, 'done')
  assert.equal(root.children[0].createdAt, base - 50_000)
  assert.equal(root.children[1].status, 'waiting')
  assert.equal(root.children[2].status, 'working')

  // Toggling waiting/working status must not reorder siblings.
  state = reconcile(state, makeObservation({
    sessions: [
      observedSession('s-new', { createdAt: base - 10_000, status: 'waiting', waitNote: '等待你处理' }),
      observedSession('s-mid', { createdAt: base - 30_000, status: 'working' }),
    ],
  }), base + 3_000).state
  snapshot = buildSnapshot(state, base + 3_000)
  const toggled = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(toggled)
  assert.deepEqual(toggled.children.map((child) => child.id), ['session:s-old', 'session:s-mid', 'session:s-new'])
})

test('workers under a session order by createdAt with mixed statuses', () => {
  const base = 21_000_000
  let state = createEmptyState(0)
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 100_000 })],
    workers: [observedWorker('w-old', {
      startedAt: base - 90_000, createdAt: base - 90_000, creatorSessionId: 'sess-1',
    })],
  }), base).state
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 100_000 })],
    workers: [],
  }), base + 1_000).state
  const workers = [
    observedWorker('w-work', { startedAt: base - 10_000, createdAt: base - 10_000, creatorSessionId: 'sess-1', status: 'working' }),
    observedWorker('w-wait', {
      startedAt: base - 30_000, createdAt: base - 30_000, creatorSessionId: 'sess-1',
      status: 'waiting', waitNote: '等待你处理',
    }),
    observedWorker('w-mid', { startedAt: base - 20_000, createdAt: base - 20_000, creatorSessionId: 'sess-1', status: 'working' }),
    observedWorker('w-queue', {
      startedAt: base - 5_000, createdAt: base - 5_000, creatorSessionId: 'sess-1',
      status: 'queued', waitNote: null,
    }),
  ]
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 100_000 })],
    workers,
  }), base + 2_000).state
  let snapshot = buildSnapshot(state, base + 2_000)
  let session = findNode(snapshot, 'session:sess-1')
  assert.ok(session)
  assert.deepEqual(session.children.map((child) => child.id), [
    'worker:w-old', 'worker:w-wait', 'worker:w-mid', 'worker:w-work', 'worker:w-queue',
  ])
  assert.deepEqual(session.children.map((child) => child.status), ['done', 'waiting', 'working', 'working', 'queued'])
  assert.equal(session.children[0].createdAt, base - 90_000)

  // Status transitions keep the chronological order fixed.
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 100_000 })],
    workers: [
      observedWorker('w-work', { startedAt: base - 10_000, createdAt: base - 10_000, creatorSessionId: 'sess-1', status: 'waiting', waitNote: '等待你处理' }),
      observedWorker('w-wait', { startedAt: base - 30_000, createdAt: base - 30_000, creatorSessionId: 'sess-1', status: 'working' }),
      observedWorker('w-mid', { startedAt: base - 20_000, createdAt: base - 20_000, creatorSessionId: 'sess-1', status: 'queued', waitNote: null }),
      observedWorker('w-queue', { startedAt: base - 5_000, createdAt: base - 5_000, creatorSessionId: 'sess-1', status: 'working' }),
    ],
  }), base + 3_000).state
  snapshot = buildSnapshot(state, base + 3_000)
  session = findNode(snapshot, 'session:sess-1')
  assert.ok(session)
  assert.deepEqual(session.children.map((child) => child.id), [
    'worker:w-old', 'worker:w-wait', 'worker:w-mid', 'worker:w-work', 'worker:w-queue',
  ])
})

test('nested workers order by createdAt regardless of status', () => {
  const base = 22_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 1_000 })],
    workers: [
      observedWorker('parent', { startedAt: base - 900, createdAt: base - 900, creatorSessionId: 'sess-1' }),
      observedWorker('child-old', {
        startedAt: base - 700, createdAt: base - 700, creatorSessionId: 'sess-1', creatorDispatchId: 'parent',
      }),
    ],
  }), base).state
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 1_000 })],
    workers: [
      observedWorker('parent', { startedAt: base - 900, createdAt: base - 900, creatorSessionId: 'sess-1' }),
      observedWorker('child-new', {
        startedAt: base - 500, createdAt: base - 500, creatorSessionId: 'sess-1', creatorDispatchId: 'parent',
        status: 'waiting', waitNote: '等待你处理',
      }),
    ],
  }), base + 1_000).state
  let snapshot = buildSnapshot(state, base + 1_000)
  const parent = findNode(snapshot, 'worker:parent')
  assert.ok(parent)
  assert.deepEqual(parent.children.map((child) => child.id), ['worker:child-old', 'worker:child-new'])
  assert.equal(parent.children[0].status, 'done')
  assert.equal(parent.children[1].status, 'waiting')
})

test('roots order by earliest descendant createdAt and stay stable across status changes and dismissal', () => {
  const base = 23_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    sessions: [
      observedSession('dev-old', { botId: 'bot-dev', botName: '开发工程师', createdAt: base - 5_000 }),
      observedSession('qa-old', { botId: 'bot-qa', botName: '测试工程师', createdAt: base - 3_000 }),
      observedSession('direct-old', {
        botId: null, botName: null, isDirect: true, where: 'workspace · direct-ws', createdAt: base - 4_000,
      }),
    ],
  }), base).state
  let snapshot = buildSnapshot(state, base)
  assert.deepEqual(snapshot.roots.map((root) => root.id), [
    'bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa',
  ])
  assert.deepEqual(snapshot.roots.map((root) => root.createdAt), [base - 5_000, base - 4_000, base - 3_000])

  // Status changes (waiting, done) do not reorder roots.
  state = reconcile(state, makeObservation({
    sessions: [
      observedSession('dev-old', {
        botId: 'bot-dev', botName: '开发工程师', createdAt: base - 5_000, status: 'waiting', waitNote: '等待你处理',
      }),
      observedSession('qa-old', { botId: 'bot-qa', botName: '测试工程师', createdAt: base - 3_000 }),
    ],
  }), base + 1_000).state
  snapshot = buildSnapshot(state, base + 1_000)
  assert.deepEqual(snapshot.roots.map((root) => root.id), [
    'bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa',
  ])
  assert.equal(findNode(snapshot, 'session:direct-old').status, 'done')

  // dev-old finishes while a newer dev task is active: bot-dev stays anchored first.
  state = reconcile(state, makeObservation({
    sessions: [
      observedSession('dev-new', { botId: 'bot-dev', botName: '开发工程师', createdAt: base - 1_000 }),
      observedSession('qa-old', { botId: 'bot-qa', botName: '测试工程师', createdAt: base - 3_000 }),
    ],
  }), base + 2_000).state
  snapshot = buildSnapshot(state, base + 2_000)
  assert.deepEqual(snapshot.roots.map((root) => root.id), [
    'bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa',
  ])
  assert.equal(findNode(snapshot, 'session:dev-old').status, 'done')
  const devRoot = snapshot.roots.find((root) => root.id === 'bot:bot-dev')
  assert.ok(devRoot)
  assert.deepEqual(devRoot.children.map((child) => child.id), ['session:dev-old', 'session:dev-new'])

  // Dismissing the oldest finished dev task keeps bot-dev's root creation anchor.
  const hidden = dismissNode(state, 'session:dev-old', base + 2_100)
  assert.equal(hidden.changed, true)
  state = hidden.state
  snapshot = buildSnapshot(state, base + 2_100)
  assert.deepEqual(snapshot.roots.map((root) => root.id), [
    'bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa',
  ])
  assert.equal(snapshot.roots[0].createdAt, base - 5_000)
  assert.deepEqual(snapshot.roots[0].children.map((child) => child.id), ['session:dev-new'])

  // Everything finishes: roots stay ordered by their creation anchors.
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), base + 3_000).state
  snapshot = buildSnapshot(state, base + 3_000)
  assert.deepEqual(snapshot.roots.map((root) => root.id), [
    'bot:bot-dev', 'pseudo:workspaces', 'bot:bot-qa',
  ])
  assert.ok(snapshot.roots.every((root) => root.status === 'done'))
})

test('missing createdAt falls back to startedAt/firstSeenAt, old state loads and DB backfill updates done nodes', () => {
  const base = 24_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    sessions: [
      observedSession('sess-a', { createdAt: null }),
      observedSession('sess-b', { createdAt: null }),
    ],
    workers: [observedWorker('w-a', {
      startedAt: base - 100, createdAt: null, creatorSessionId: 'sess-a',
    })],
  }), base).state
  let snapshot = buildSnapshot(state, base)
  assert.equal(findNode(snapshot, 'session:sess-a').createdAt, base)
  assert.equal(findNode(snapshot, 'worker:w-a').createdAt, base - 100)

  // Old persisted state without createdAt still loads with a safe fallback.
  const legacy = JSON.parse(JSON.stringify(state))
  for (const node of Object.values(legacy.nodes)) delete node.createdAt
  const loaded = loadState(legacy, base)
  assert.equal(loaded.nodes['session:sess-a'].createdAt, base)
  assert.equal(loaded.nodes['worker:w-a'].createdAt, base - 100)
  assert.ok(findNode(buildSnapshot(loaded, base), 'session:sess-a'))

  const t1 = base + 1_000
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1).state
  assert.equal(state.nodes['session:sess-a'].status, 'done')
  const fallbackCreatedAt = state.nodes['session:sess-a'].createdAt

  // A later observation without createdAt must not erase the persisted value.
  const unchanged = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1 + 1_000).state
  assert.equal(unchanged.nodes['session:sess-a'].createdAt, fallbackCreatedAt)

  // DB-sourced createdAt backfills already-tracked finished sessions.
  state = reconcile(unchanged, makeObservation({
    sessions: [], workers: [], sessionCreatedAt: { 'sess-a': base - 5_000 },
  }), t1 + 2_000).state
  assert.equal(state.nodes['session:sess-a'].createdAt, base - 5_000)
  snapshot = buildSnapshot(state, t1 + 2_000)
  assert.equal(findNode(snapshot, 'session:sess-a').createdAt, base - 5_000)

  // Reviving with no createdAt keeps the known real value; malformed values are ignored.
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-a', { createdAt: null })],
    workers: [],
  }), t1 + 3_000).state
  assert.equal(state.nodes['session:sess-a'].createdAt, base - 5_000)
  const malformed = reconcile(state, makeObservation({
    sessions: [], workers: [], sessionCreatedAt: { 'sess-a': Number.NaN },
  }), t1 + 4_000).state
  assert.equal(malformed.nodes['session:sess-a'].createdAt, base - 5_000)
})

test('waiting_external stays active, resolves to done, revives after dismissal and round-trips state', () => {
  const base = 30_000_000
  const waitingSession = (note: string) => observedSession('sess-wait', {
    createdAt: base - 5_000,
    status: 'waiting_external',
    waitNote: note,
  })
  let state = reconcile(createEmptyState(0), makeObservation({
    sessions: [waitingSession('等待中 Item #222 · SIT 部署租约被 DEMO-101 占用')],
    workers: [],
  }), base).state
  let snapshot = buildSnapshot(state, base)
  let root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.status, 'working')
  let session = findNode(snapshot, 'session:sess-wait')
  assert.ok(session)
  assert.equal(session.status, 'waiting_external')
  assert.equal(session.waitNote, '等待中 Item #222 · SIT 部署租约被 DEMO-101 占用')
  assert.equal(session.canDismiss, true)
  assert.equal(snapshot.stats.liveSessions, 1)
  assert.equal(snapshot.stats.waiting, 0)
  assert.equal(snapshot.stats.waitingExternal, 1)

  // Persisted state round-trip keeps the new status and note.
  const loaded = loadState(JSON.parse(JSON.stringify(state)), base + 200)
  assert.equal(loaded.nodes['session:sess-wait'].status, 'waiting_external')
  snapshot = buildSnapshot(loaded, base + 200)
  assert.equal(findNode(snapshot, 'session:sess-wait').status, 'waiting_external')

  // Waiting item resolves while agent stays done: normal done transition.
  const t1 = base + 1_000
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), t1).state
  snapshot = buildSnapshot(state, t1)
  root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.status, 'done')
  session = findNode(snapshot, 'session:sess-wait')
  assert.equal(session.status, 'done')
  assert.equal(session.waitNote, null)
  assert.equal(session.durationSec, 1)
  assert.equal(snapshot.stats.waitingExternal, 0)

  // Dismiss finished session, then a waiting item revives it (and clears dismissal).
  const hidden = dismissNode(state, 'session:sess-wait', t1 + 100)
  assert.equal(hidden.changed, true)
  assert.equal(buildSnapshot(hidden.state, t1 + 100).roots.length, 0)
  state = hidden.state
  const t2 = t1 + 5_000
  state = reconcile(state, makeObservation({
    sessions: [waitingSession('等待中 Item #222 · 租约释放后自动重试')],
    workers: [],
  }), t2).state
  assert.equal(state.dismissed['session:sess-wait'], undefined)
  snapshot = buildSnapshot(state, t2)
  root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.status, 'working')
  session = findNode(snapshot, 'session:sess-wait')
  assert.ok(session)
  assert.equal(session.status, 'waiting_external')
  assert.equal(session.waitNote, '等待中 Item #222 · 租约释放后自动重试')
  assert.equal(snapshot.stats.waitingExternal, 1)
})

test('active worker descendants outrank waiting_external and are not downgraded', () => {
  const now = 31_000_000
  const state = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('sess-1', {
      status: 'waiting_external',
      waitNote: '等待中 Item #222 · 租约占用',
    })],
    workers: [observedWorker('w1', { startedAt: now, createdAt: now, creatorSessionId: 'sess-1' })],
  }), now).state
  const snapshot = buildSnapshot(state, now)
  const session = findNode(snapshot, 'session:sess-1')
  assert.ok(session)
  assert.equal(session.status, 'working')
  assert.equal(session.waitNote, null)
  assert.equal(snapshot.stats.waitingExternal, 0)
  assert.equal(snapshot.stats.liveSessions, 1)
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.status, 'working')
})

test('dismissed active session stays hidden across identical polls and finish, revives on new run', () => {
  const base = 40_000_000
  const activeObs = () => makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 50_000 })],
    workers: [observedWorker('w1', {
      startedAt: base - 40_000, createdAt: base - 40_000, creatorSessionId: 'sess-1',
    })],
  })
  let state = reconcile(createEmptyState(0), activeObs(), base).state

  // Active session can be dismissed; both it and its worker disappear immediately.
  const hidden = dismissNode(state, 'session:sess-1', base + 500)
  assert.equal(hidden.changed, true)
  assert.equal(hidden.error, undefined)
  assert.ok(hidden.state.dismissed['session:sess-1'])
  assert.ok(hidden.state.dismissed['worker:w1'])
  assert.ok(hidden.state.nodes['session:sess-1'])
  assert.equal(hidden.state.nodes['session:sess-1'].status, 'working')
  assert.deepEqual(buildSnapshot(hidden.state, base + 500).roots, [])
  state = hidden.state

  // Repeated identical active refresh keeps both hidden.
  state = reconcile(state, activeObs(), base + 1_000).state
  assert.ok(state.dismissed['session:sess-1'])
  assert.ok(state.dismissed['worker:w1'])
  assert.equal(state.nodes['worker:w1'].status, 'working')
  assert.deepEqual(buildSnapshot(state, base + 1_000).roots, [])

  // Working -> done while hidden updates state but does not revive.
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), base + 2_000).state
  assert.ok(state.dismissed['session:sess-1'])
  assert.equal(state.nodes['session:sess-1'].status, 'done')
  assert.equal(state.nodes['worker:w1'].status, 'done')
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  // Done -> active revives the session (its previously dismissed worker stays hidden).
  state = reconcile(state, makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 50_000 })],
    workers: [],
  }), base + 3_000).state
  assert.equal(state.dismissed['session:sess-1'], undefined)
  assert.ok(state.dismissed['worker:w1'])
  const snapshot = buildSnapshot(state, base + 3_000)
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.children.length, 1)
  assert.equal(root.children[0].id, 'session:sess-1')
  assert.equal(root.children[0].status, 'working')
  assert.equal(findNode(snapshot, 'worker:w1'), null)
})

test('hidden transition rules: wait reason changes and waiting/queued to working revive, working to waiting stays hidden', () => {
  const base = 41_000_000
  const waitObs = (status: 'working' | 'waiting' | 'waiting_external', waitNote: string | null) => makeObservation({
    sessions: [observedSession('sess-w', { createdAt: base - 10_000, status, waitNote })],
    workers: [],
  })
  let state = reconcile(createEmptyState(0), waitObs('waiting_external', '等待中 Item #222 · A'), base).state

  // Dismissed waiting_external with the same reason stays hidden.
  state = dismissNode(state, 'session:sess-w', base + 100).state
  assert.deepEqual(buildSnapshot(state, base + 100).roots, [])
  state = reconcile(state, waitObs('waiting_external', '等待中 Item #222 · A'), base + 200).state
  assert.ok(state.dismissed['session:sess-w'])
  assert.deepEqual(buildSnapshot(state, base + 200).roots, [])

  // New waiting reason/item revives the node.
  state = reconcile(state, waitObs('waiting_external', '等待中 Item #223 · B'), base + 300).state
  assert.equal(state.dismissed['session:sess-w'], undefined)
  let session = findNode(buildSnapshot(state, base + 300), 'session:sess-w')
  assert.equal(session.status, 'waiting_external')
  assert.equal(session.waitNote, '等待中 Item #223 · B')

  // needs_you appearing (waiting_external -> waiting with new note) revives.
  state = dismissNode(state, 'session:sess-w', base + 400).state
  state = reconcile(state, waitObs('waiting', '等你处理 Item #300'), base + 500).state
  assert.equal(state.dismissed['session:sess-w'], undefined)
  session = findNode(buildSnapshot(state, base + 500), 'session:sess-w')
  assert.equal(session.status, 'waiting')
  assert.equal(session.waitNote, '等你处理 Item #300')

  // waiting -> working resumes running and revives.
  state = dismissNode(state, 'session:sess-w', base + 600).state
  state = reconcile(state, waitObs('working', null), base + 700).state
  assert.equal(state.dismissed['session:sess-w'], undefined)
  assert.equal(findNode(buildSnapshot(state, base + 700), 'session:sess-w').status, 'working')

  // working -> waiting stays hidden; waiting -> working revives.
  state = dismissNode(state, 'session:sess-w', base + 800).state
  state = reconcile(state, waitObs('waiting', '等你处理 Item #301'), base + 900).state
  assert.ok(state.dismissed['session:sess-w'])
  assert.equal(state.nodes['session:sess-w'].status, 'waiting')
  assert.deepEqual(buildSnapshot(state, base + 900).roots, [])
  state = reconcile(state, waitObs('working', null), base + 1_000).state
  assert.equal(state.dismissed['session:sess-w'], undefined)
  assert.equal(findNode(buildSnapshot(state, base + 1_000), 'session:sess-w').status, 'working')

  // working -> waiting_external also stays hidden; waiting_external -> working revives.
  state = dismissNode(state, 'session:sess-w', base + 1_100).state
  state = reconcile(state, waitObs('waiting_external', '等待中 Item #400'), base + 1_200).state
  assert.ok(state.dismissed['session:sess-w'])
  assert.equal(state.nodes['session:sess-w'].status, 'waiting_external')
  assert.equal(findNode(buildSnapshot(state, base + 1_200), 'session:sess-w'), null)
  state = reconcile(state, waitObs('working', null), base + 1_300).state
  assert.equal(state.dismissed['session:sess-w'], undefined)
  assert.equal(findNode(buildSnapshot(state, base + 1_300), 'session:sess-w').status, 'working')

  // Queued worker keeps hidden while identical, revives when queued -> working.
  const qbase = 41_500_000
  const queuedObs = (status: 'queued' | 'working') => makeObservation({
    sessions: [observedSession('sess-q', { createdAt: qbase - 5_000 })],
    workers: [observedWorker('w-q', {
      startedAt: qbase - 4_000, createdAt: qbase - 4_000, creatorSessionId: 'sess-q',
      status, waitNote: null,
    })],
  })
  let queuedState = reconcile(createEmptyState(0), queuedObs('queued'), qbase).state
  queuedState = dismissNode(queuedState, 'worker:w-q', qbase + 100).state
  assert.equal(findNode(buildSnapshot(queuedState, qbase + 100), 'worker:w-q'), null)
  queuedState = reconcile(queuedState, queuedObs('queued'), qbase + 200).state
  assert.ok(queuedState.dismissed['worker:w-q'])
  assert.equal(findNode(buildSnapshot(queuedState, qbase + 200), 'worker:w-q'), null)
  queuedState = reconcile(queuedState, queuedObs('working'), qbase + 300).state
  assert.equal(queuedState.dismissed['worker:w-q'], undefined)
  assert.equal(findNode(buildSnapshot(queuedState, qbase + 300), 'worker:w-q').status, 'working')
})

test('new active child under dismissed parent revives ancestor path; old hidden children and restarts stay hidden', () => {
  const base = 42_000_000
  const activeObs = (workers = ['w1']) => makeObservation({
    sessions: [observedSession('sess-1', { createdAt: base - 20_000 })],
    workers: workers.map((id) => observedWorker(id, {
      startedAt: id === 'w1' ? base - 15_000 : base - 5_000,
      createdAt: id === 'w1' ? base - 15_000 : base - 5_000,
      creatorSessionId: 'sess-1',
    })),
  })
  let state = reconcile(createEmptyState(0), activeObs(), base).state
  state = dismissNode(state, 'session:sess-1', base + 100).state
  assert.deepEqual(buildSnapshot(state, base + 100).roots, [])

  // Existing hidden children alone do not revive the path.
  state = reconcile(state, activeObs(), base + 200).state
  assert.ok(state.dismissed['session:sess-1'])
  assert.ok(state.dismissed['worker:w1'])
  assert.deepEqual(buildSnapshot(state, base + 200).roots, [])

  // A new active worker inside the dismissed session revives the session and ancestor path;
  // the previously existing hidden worker stays hidden.
  state = reconcile(state, activeObs(['w1', 'w2']), base + 300).state
  assert.equal(state.dismissed['session:sess-1'], undefined)
  assert.ok(state.dismissed['worker:w1'])
  assert.equal(state.dismissed['worker:w2'], undefined)
  let snapshot = buildSnapshot(state, base + 300)
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.children.length, 1)
  assert.equal(root.children[0].id, 'session:sess-1')
  assert.deepEqual(root.children[0].children.map((child) => child.id), ['worker:w2'])
  assert.equal(findNode(snapshot, 'worker:w1'), null)

  // Active Bot root can be dismissed too; all descendants disappear immediately.
  const rootDismiss = dismissNode(state, 'bot:bot-dev', base + 400)
  assert.equal(rootDismiss.changed, true)
  assert.ok(rootDismiss.state.dismissed['bot:bot-dev'])
  assert.ok(rootDismiss.state.dismissed['session:sess-1'])
  assert.ok(rootDismiss.state.dismissed['worker:w2'])
  assert.deepEqual(buildSnapshot(rootDismiss.state, base + 400).roots, [])

  // Restart from persisted state: repeated identical active obs stays hidden.
  let restarted = loadState(JSON.parse(JSON.stringify(rootDismiss.state)), base + 500)
  restarted = reconcile(restarted, activeObs(['w1', 'w2']), base + 600).state
  assert.ok(restarted.dismissed['bot:bot-dev'])
  assert.deepEqual(buildSnapshot(restarted, base + 600).roots, [])

  // After restart a new session + worker under the dismissed Bot revives the root path;
  // old dismissed nodes stay hidden.
  restarted = reconcile(restarted, makeObservation({
    sessions: [observedSession('sess-new', { createdAt: base - 1_000 })],
    workers: [observedWorker('w-new', {
      startedAt: base - 900, createdAt: base - 900, creatorSessionId: 'sess-new',
    })],
  }), base + 700).state
  assert.equal(restarted.dismissed['bot:bot-dev'], undefined)
  assert.equal(restarted.dismissed['session:sess-new'], undefined)
  assert.ok(restarted.dismissed['session:sess-1'])
  assert.ok(restarted.dismissed['worker:w2'])
  snapshot = buildSnapshot(restarted, base + 700)
  const newRoot = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(newRoot)
  assert.deepEqual(newRoot.children.map((child) => child.id), ['session:sess-new'])
  assert.deepEqual(newRoot.children[0].children.map((child) => child.id), ['worker:w-new'])
  assert.equal(findNode(snapshot, 'session:sess-1'), null)
})

test('dismissed waiting and waiting_external sessions revive on newer observed activity', () => {
  const base = 50_000_000
  const waitObs = (activityAt: number) => makeObservation({
    sessions: [observedSession('sess-wait', {
      createdAt: base - 50_000, status: 'waiting', waitNote: '等你处理 Item #200', activityAt,
    })],
    workers: [],
  })
  let state = reconcile(createEmptyState(0), waitObs(base - 10_000), base).state
  const hidden = dismissNode(state, 'session:sess-wait', base + 1_000)
  assert.deepEqual(hidden.state.dismissed['session:sess-wait'], {
    at: base + 1_000, status: 'waiting', activityAt: base - 10_000,
  })
  state = hidden.state
  assert.deepEqual(buildSnapshot(state, base + 1_000).roots, [])

  // Same activity (not newer than baseline) keeps it hidden.
  state = reconcile(state, waitObs(base - 10_000), base + 2_000).state
  assert.ok(state.dismissed['session:sess-wait'])
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  // Newer activity after dismissal revives the waiting session and ancestor path.
  state = reconcile(state, waitObs(base + 5_000), base + 3_000).state
  assert.equal(state.dismissed['session:sess-wait'], undefined)
  assert.equal(state.nodes['session:sess-wait'].activityAt, base + 5_000)
  let snapshot = buildSnapshot(state, base + 3_000)
  assert.equal(snapshot.roots.length, 1)
  let session = findNode(snapshot, 'session:sess-wait')
  assert.equal(session.status, 'waiting')
  assert.equal(session.waitNote, '等你处理 Item #200')

  // waiting_external follows the same activity revival rule.
  const ebase = base + 100_000
  const extObs = (activityAt: number) => makeObservation({
    sessions: [observedSession('sess-ext', {
      createdAt: ebase - 50_000, status: 'waiting_external',
      waitNote: '等待中 Item #222 · 租约占用', activityAt,
    })],
    workers: [],
  })
  let extState = reconcile(createEmptyState(0), extObs(ebase - 10_000), ebase).state
  extState = dismissNode(extState, 'session:sess-ext', ebase + 1_000).state
  assert.deepEqual(buildSnapshot(extState, ebase + 1_000).roots, [])
  extState = reconcile(extState, extObs(ebase - 10_000), ebase + 2_000).state
  assert.ok(extState.dismissed['session:sess-ext'])
  extState = reconcile(extState, extObs(ebase + 5_000), ebase + 3_000).state
  assert.equal(extState.dismissed['session:sess-ext'], undefined)
  snapshot = buildSnapshot(extState, ebase + 3_000)
  session = findNode(snapshot, 'session:sess-ext')
  assert.equal(session.status, 'waiting_external')
  assert.equal(session.waitNote, '等待中 Item #222 · 租约占用')
})

test('dismissed Bot root revives when a hidden waiting session gets newer activity', () => {
  const base = 51_000_000
  const obs = (activityAt: number) => makeObservation({
    sessions: [observedSession('sess-1', {
      createdAt: base - 50_000, status: 'waiting', waitNote: '等你处理 Item #200', activityAt,
    })],
    workers: [],
  })
  let state = reconcile(createEmptyState(0), obs(base - 10_000), base).state
  const hidden = dismissNode(state, 'bot:bot-dev', base + 1_000)
  assert.equal(hidden.state.dismissed['bot:bot-dev'].status, 'working')
  assert.deepEqual(hidden.state.dismissed['session:sess-1'], {
    at: base + 1_000, status: 'waiting', activityAt: base - 10_000,
  })
  state = hidden.state
  assert.deepEqual(buildSnapshot(state, base + 1_000).roots, [])

  // Old activity and repeated identical refresh stay hidden.
  state = reconcile(state, obs(base - 10_000), base + 2_000).state
  assert.ok(state.dismissed['bot:bot-dev'])
  assert.ok(state.dismissed['session:sess-1'])
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  // Activity on the hidden session revives both the session and its dismissed Bot root.
  state = reconcile(state, obs(base + 5_000), base + 3_000).state
  assert.equal(state.dismissed['bot:bot-dev'], undefined)
  assert.equal(state.dismissed['session:sess-1'], undefined)
  const snapshot = buildSnapshot(state, base + 3_000)
  assert.equal(snapshot.roots.length, 1)
  assert.equal(snapshot.roots[0].id, 'bot:bot-dev')
  assert.equal(snapshot.roots[0].children[0].id, 'session:sess-1')
  assert.equal(snapshot.roots[0].children[0].status, 'waiting')
})

test('dismissed-while-working ignores advancing activity and finish, then revives on a new run', () => {
  const base = 52_000_000
  const workingObs = (activityAt: number) => makeObservation({
    sessions: [observedSession('sess-work', {
      createdAt: base - 50_000, status: 'working', waitNote: null, activityAt,
    })],
    workers: [],
  })
  let state = reconcile(createEmptyState(0), workingObs(base - 10_000), base).state
  const hidden = dismissNode(state, 'session:sess-work', base + 1_000)
  assert.deepEqual(hidden.state.dismissed['session:sess-work'], {
    at: base + 1_000, status: 'working', activityAt: base - 10_000,
  })
  state = hidden.state
  assert.deepEqual(buildSnapshot(state, base + 1_000).roots, [])

  // Advancing activity while still working must not revive it.
  state = reconcile(state, workingObs(base + 5_000), base + 2_000).state
  assert.ok(state.dismissed['session:sess-work'])
  assert.equal(state.nodes['session:sess-work'].activityAt, base + 5_000)
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  // Finishing (working -> done) also stays hidden, and moves the baseline so the
  // completion activity itself cannot trigger activity revival.
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), base + 3_000).state
  assert.ok(state.dismissed['session:sess-work'])
  assert.equal(state.nodes['session:sess-work'].status, 'done')
  assert.equal(state.dismissed['session:sess-work'].status, 'done')
  assert.equal(state.dismissed['session:sess-work'].activityAt, base + 5_000)
  assert.deepEqual(buildSnapshot(state, base + 3_000).roots, [])
  state = reconcile(state, makeObservation({ sessions: [], workers: [] }), base + 4_000).state
  assert.ok(state.dismissed['session:sess-work'])
  assert.deepEqual(buildSnapshot(state, base + 4_000).roots, [])

  // A later genuine new run (done -> active) revives it.
  state = reconcile(state, workingObs(base + 7_000), base + 5_000).state
  assert.equal(state.dismissed['session:sess-work'], undefined)
  const session = findNode(buildSnapshot(state, base + 5_000), 'session:sess-work')
  assert.equal(session.status, 'working')
})

test('legacy numeric dismissal entries migrate to baseline records and revive on newer activity', () => {
  const base = 53_000_000
  const waitingObs = (activityAt: number) => makeObservation({
    sessions: [observedSession('sess-live', {
      createdAt: base - 50_000, status: 'waiting', waitNote: '等你处理 Item #200', activityAt,
    })],
    workers: [],
  })
  let state = reconcile(createEmptyState(0), waitingObs(base - 10_000), base).state
  const legacy = JSON.parse(JSON.stringify(state))
  delete legacy.nodes['session:sess-live'].activityAt
  delete legacy.nodes['bot:bot-dev'].activityAt
  legacy.dismissed = {
    'session:sess-live': base + 1_000,
    'bot:bot-dev': base + 1_000,
  }
  const loaded = loadState(legacy, base + 2_000)
  assert.deepEqual(loaded.dismissed['session:sess-live'], {
    at: base + 1_000, status: 'waiting', activityAt: base + 1_000,
  })
  assert.deepEqual(loaded.dismissed['bot:bot-dev'], {
    at: base + 1_000, status: 'working', activityAt: base + 1_000,
  })

  // Old activity does not revive; newer-than-dismissal activity does.
  state = reconcile(loaded, waitingObs(base - 5_000), base + 3_000).state
  assert.ok(state.dismissed['session:sess-live'])
  assert.deepEqual(buildSnapshot(state, base + 3_000).roots, [])
  state = reconcile(state, waitingObs(base + 5_000), base + 4_000).state
  assert.equal(state.dismissed['session:sess-live'], undefined)
  assert.equal(state.dismissed['bot:bot-dev'], undefined)
  const snapshot = buildSnapshot(state, base + 4_000)
  assert.equal(snapshot.roots.length, 1)
  const session = findNode(snapshot, 'session:sess-live')
  assert.equal(session.status, 'waiting')
  assert.equal(session.waitNote, '等你处理 Item #200')

  // A legacy numeric entry whose node finished after dismissal infers a working
  // baseline, so completion does not spuriously revive it.
  const legacyWorkBase = base + 200_000
  let workState = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('sess-legacy-work', { createdAt: legacyWorkBase - 50_000, status: 'working' })],
    workers: [],
  }), legacyWorkBase).state
  workState = reconcile(workState, makeObservation({ sessions: [], workers: [] }), legacyWorkBase + 2_000).state
  const legacyWork = JSON.parse(JSON.stringify(workState))
  delete legacyWork.nodes['session:sess-legacy-work'].activityAt
  legacyWork.dismissed = { 'session:sess-legacy-work': legacyWorkBase + 1_000 }
  const loadedWork = loadState(legacyWork, legacyWorkBase + 3_000)
  assert.equal(loadedWork.dismissed['session:sess-legacy-work'].status, 'working')
  assert.equal(loadedWork.dismissed['session:sess-legacy-work'].activityAt, legacyWorkBase + 1_000)

  // New dismissal shape survives JSON persistence round-trip.
  const dismissed = dismissNode(state, 'session:sess-live', base + 5_000)
  const round = loadState(JSON.parse(JSON.stringify(dismissed.state)), base + 5_000)
  assert.deepEqual(round.dismissed['session:sess-live'], {
    at: base + 5_000, status: 'waiting', activityAt: base + 5_000,
  })
  assert.equal(round.dismissed['bot:bot-dev'], undefined)
})

test('dismissed done session revives when a later done-only observation has newer activity', () => {
  const base = 54_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-1', { createdAt: base - 50_000, activityAt: base - 10_000 })],
    workers: [],
  }), base).state
  state = reconcile(state, makeObservation({ bots: [observedBot()], sessions: [], workers: [] }), base + 1_000).state
  assert.equal(state.nodes['session:sess-1'].status, 'done')
  const hidden = dismissNode(state, 'session:sess-1', base + 2_000)
  assert.deepEqual(hidden.state.dismissed['session:sess-1'], {
    at: base + 2_000, status: 'done', activityAt: base - 10_000,
  })
  state = hidden.state
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  // Same activity keeps it hidden.
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-1', { activityAt: base - 10_000 })],
  }), base + 2_500).state
  assert.ok(state.dismissed['session:sess-1'])
  assert.deepEqual(buildSnapshot(state, base + 2_500).roots, [])

  // No poll ever saw it working: a done-only observation newer than the baseline revives it as done.
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-1', { activityAt: base + 5_000, agent: 'pi', model: 'm1' })],
  }), base + 3_000).state
  assert.equal(state.dismissed['session:sess-1'], undefined)
  assert.equal(state.nodes['session:sess-1'].status, 'done')
  assert.equal(state.nodes['session:sess-1'].active, false)
  assert.equal(state.nodes['session:sess-1'].activityAt, base + 5_000)
  assert.equal(state.nodes['session:sess-1'].agentLabel, 'pi · m1')
  const snapshot = buildSnapshot(state, base + 3_000)
  const root = snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  assert.equal(root.status, 'done')
  const session = findNode(snapshot, 'session:sess-1')
  assert.ok(session)
  assert.equal(session.status, 'done')
})

test('dismissed Bot root revives when a hidden descendant done observation has newer activity', () => {
  const base = 55_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-desc', { createdAt: base - 50_000, activityAt: base - 10_000 })],
    workers: [],
  }), base).state
  state = reconcile(state, makeObservation({ bots: [observedBot()], sessions: [], workers: [] }), base + 1_000).state
  const hidden = dismissNode(state, 'bot:bot-dev', base + 2_000)
  assert.equal(hidden.changed, true)
  assert.ok(hidden.state.dismissed['bot:bot-dev'])
  assert.deepEqual(hidden.state.dismissed['session:sess-desc'], {
    at: base + 2_000, status: 'done', activityAt: base - 10_000,
  })
  state = hidden.state
  assert.deepEqual(buildSnapshot(state, base + 2_000).roots, [])

  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-desc', { activityAt: base - 10_000 })],
  }), base + 2_500).state
  assert.ok(state.dismissed['bot:bot-dev'])
  assert.ok(state.dismissed['session:sess-desc'])

  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-desc', { activityAt: base + 6_000 })],
  }), base + 3_000).state
  assert.equal(state.dismissed['bot:bot-dev'], undefined)
  assert.equal(state.dismissed['session:sess-desc'], undefined)
  const snapshot = buildSnapshot(state, base + 3_000)
  assert.equal(snapshot.roots.length, 1)
  assert.equal(snapshot.roots[0].id, 'bot:bot-dev')
  assert.equal(snapshot.roots[0].children[0].id, 'session:sess-desc')
  assert.equal(snapshot.roots[0].children[0].status, 'done')
})

test('dismissed waiting and waiting_external sessions still revive on newer activity', () => {
  const base = 56_000_000
  for (const [index, status] of (['waiting', 'waiting_external'] as const).entries()) {
    const b = base + index * 50_000
    const obs = (activityAt: number) => makeObservation({
      bots: [observedBot()],
      sessions: [observedSession(`sess-${status}`, {
        createdAt: b - 50_000, status, waitNote: '等待原因', activityAt,
      })],
      workers: [],
    })
    let state = reconcile(createEmptyState(0), obs(b - 10_000), b).state
    state = dismissNode(state, `session:sess-${status}`, b + 1_000).state
    assert.equal(state.dismissed[`session:sess-${status}`].status, status)
    assert.deepEqual(buildSnapshot(state, b + 1_000).roots, [])

    // Same/older activity (including a hidden done observation) stays hidden.
    state = reconcile(state, makeObservation({
      bots: [observedBot()], sessions: [], workers: [],
      hiddenSessions: [observedHiddenSession(`sess-${status}`, { activityAt: b - 10_000 })],
    }), b + 2_000).state
    assert.ok(state.dismissed[`session:sess-${status}`])
    assert.deepEqual(buildSnapshot(state, b + 2_000).roots, [])

    // Newer activity revives the hidden session.
    state = reconcile(state, makeObservation({
      bots: [observedBot()], sessions: [], workers: [],
      hiddenSessions: [observedHiddenSession(`sess-${status}`, { activityAt: b + 5_000 })],
    }), b + 3_000).state
    assert.equal(state.dismissed[`session:sess-${status}`], undefined)
    const snapshot = buildSnapshot(state, b + 3_000)
    assert.equal(snapshot.roots.length, 1)
    assert.ok(findNode(snapshot, `session:sess-${status}`))
  }
})

test('dismissed-while-working done observation stays hidden and rebases baseline, then later newer done activity revives', () => {
  const base = 57_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-work', {
      createdAt: base - 50_000, status: 'working', activityAt: base - 10_000,
    })],
    workers: [],
  }), base).state
  state = dismissNode(state, 'session:sess-work', base + 1_000).state
  assert.deepEqual(state.dismissed['session:sess-work'], {
    at: base + 1_000, status: 'working', activityAt: base - 10_000,
  })
  assert.deepEqual(buildSnapshot(state, base + 1_000).roots, [])

  // Finish observed only as a done hidden observation: no revive, baseline rebased to done/finish activity.
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-work', { activityAt: base + 2_000 })],
  }), base + 3_000).state
  assert.ok(state.dismissed['session:sess-work'])
  assert.equal(state.nodes['session:sess-work'].status, 'done')
  assert.equal(state.nodes['session:sess-work'].active, false)
  assert.equal(state.nodes['session:sess-work'].activityAt, base + 2_000)
  assert.deepEqual(state.dismissed['session:sess-work'], {
    at: base + 1_000, status: 'done', activityAt: base + 2_000,
  })
  assert.deepEqual(buildSnapshot(state, base + 3_000).roots, [])

  // Repeated identical done observation stays hidden.
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-work', { activityAt: base + 2_000 })],
  }), base + 4_000).state
  assert.ok(state.dismissed['session:sess-work'])
  assert.deepEqual(buildSnapshot(state, base + 4_000).roots, [])

  // A later newer done observation is a new turn and revives as done.
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-work', { activityAt: base + 7_000 })],
  }), base + 5_000).state
  assert.equal(state.dismissed['session:sess-work'], undefined)
  assert.equal(state.nodes['session:sess-work'].status, 'done')
  assert.equal(state.nodes['session:sess-work'].activityAt, base + 7_000)
  const snapshot = buildSnapshot(state, base + 5_000)
  assert.equal(snapshot.roots.length, 1)
  assert.ok(findNode(snapshot, 'session:sess-work'))
})

test('hidden done observations never create nodes or alter non-dismissed tracked sessions', () => {
  const base = 58_000_000
  // Never-tracked done session is ignored and does not seed a ghost node.
  let state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('ghost-sess', { activityAt: base + 5_000 })],
  }), base).state
  assert.equal(state.nodes['session:ghost-sess'], undefined)
  assert.deepEqual(buildSnapshot(state, base).roots, [])

  // Non-dismissed tracked done session is not updated by a stray hidden observation.
  state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-done', {
      createdAt: base - 50_000, activityAt: base - 10_000, agent: 'pi', model: 'old',
    })],
    workers: [],
  }), base).state
  state = reconcile(state, makeObservation({ bots: [observedBot()], sessions: [], workers: [] }), base + 1_000).state
  assert.equal(state.nodes['session:sess-done'].status, 'done')
  state = reconcile(state, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
    hiddenSessions: [observedHiddenSession('sess-done', {
      activityAt: base + 9_000, agent: 'claude', model: 'new',
    })],
  }), base + 2_000).state
  assert.equal(state.nodes['session:sess-done'].activityAt, base - 10_000)
  assert.equal(state.nodes['session:sess-done'].agentLabel, 'pi · old')
  assert.equal(state.nodes['session:sess-done'].status, 'done')

  // Active observation wins over a conflicting hidden observation for the same id.
  state = reconcile(state, makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-active', {
      createdAt: base - 40_000, status: 'working', activityAt: base + 1_000,
    })],
    workers: [],
  }), base + 3_000).state
  const keysBefore = Object.keys(state.nodes).sort()
  state = reconcile(state, makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-active', {
      createdAt: base - 40_000, status: 'working', activityAt: base + 2_000,
    })],
    workers: [],
    hiddenSessions: [observedHiddenSession('sess-active', { activityAt: base + 8_000 })],
  }), base + 4_000).state
  assert.deepEqual(Object.keys(state.nodes).sort(), keysBefore)
  assert.equal(state.nodes['session:sess-active'].status, 'working')
  assert.equal(state.nodes['session:sess-active'].active, true)
  assert.equal(state.nodes['session:sess-active'].activityAt, base + 2_000)
  assert.equal(findNode(buildSnapshot(state, base + 4_000), 'session:sess-active').status, 'working')
})

test('compact storage serialization round-trips baselines, waitItem and activity timestamps', () => {
  const base = 59_000_000
  let state = reconcile(createEmptyState(0), makeObservation({
    bots: [observedBot()],
    sessions: [
      observedSession('sess-live', { createdAt: base - 50_000, activityAt: base - 10_000 }),
      observedSession('sess-done', { createdAt: base - 40_000, activityAt: base - 9_000 }),
      observedSession('sess-wait', {
        createdAt: base - 30_000, status: 'waiting_external',
        waitNote: '等待中 Item #222 · 租约', waitItem: { botId: 'bot-dev', number: 222 },
        activityAt: base - 8_000,
      }),
    ],
    workers: [observedWorker('w1', { startedAt: base - 45_000, createdAt: base - 45_000, creatorSessionId: 'sess-live' })],
  }), base).state
  state = reconcile(state, makeObservation({
    bots: [observedBot()],
    sessions: [
      observedSession('sess-live', { createdAt: base - 50_000, activityAt: base - 10_000 }),
      observedSession('sess-wait', {
        createdAt: base - 30_000, status: 'waiting_external',
        waitNote: '等待中 Item #222 · 租约', waitItem: { botId: 'bot-dev', number: 222 },
        activityAt: base - 8_000,
      }),
    ],
    workers: [observedWorker('w1', { startedAt: base - 45_000, createdAt: base - 45_000, creatorSessionId: 'sess-live' })],
  }), base + 1_000).state
  state = dismissNode(state, 'session:sess-done', base + 2_000).state

  const compact = serializeStateForStorage(state)
  const compactNodes = compact.nodes as Record<string, Record<string, unknown>>
  const compactDismissed = compact.dismissed as Record<string, Record<string, unknown>>
  // Default/null/false fields and derivable ids are omitted in compact form.
  assert.ok(!('id' in compactNodes['session:sess-live']))
  assert.ok(!('orcaSessionId' in compactNodes['session:sess-live']))
  assert.ok(!('dispatchId' in compactNodes['worker:w1']))
  assert.ok(!('waitItem' in compactNodes['session:sess-live']))
  assert.ok(!('parentId' in compactNodes['bot:bot-dev']))
  assert.ok(!('active' in compactNodes['session:sess-done']))
  assert.deepEqual(compactNodes['session:sess-wait'].waitItem, { botId: 'bot-dev', number: 222 })
  assert.equal(compactNodes['session:sess-wait'].activityAt, base - 8_000)
  assert.deepEqual(compactDismissed['session:sess-done'], {
    at: base + 2_000, status: 'done', activityAt: base - 9_000,
  })
  assert.ok(storageValueBytes(compact) < storageValueBytes(state))

  // Compact state loads back to identical normalized state and behavior.
  const loaded = loadState(JSON.parse(JSON.stringify(compact)), base + 3_000)
  assert.deepEqual(loaded, state)
  assert.ok(buildSnapshot(loaded, base + 3_000).roots.some((root) => root.id === 'bot:bot-dev'))

  // Old verbose state remains loadable.
  const legacyVerbose = JSON.parse(JSON.stringify(state))
  assert.deepEqual(loadState(legacyVerbose, base + 3_000), state)
})

test('oversized state fits storage budget by evicting oldest finished data and stale tombstones while keeping live nodes', () => {
  const now = 60_000_000
  const state = buildOversizedBoardState(now)
  assert.ok(storageValueBytes(serializeStateForStorage(state)) > MAX_STORAGE_VALUE_BYTES)

  const fitted = fitStateToStorageBudget(state, now)
  assert.ok(fitted.bytes <= MAX_STORAGE_VALUE_BYTES)
  assert.equal(storageValueBytes(fitted.value), fitted.bytes)
  assert.ok(fitted.evicted.length > 0)
  assert.ok(fitted.prunedTombstones >= 1)
  assert.equal(fitted.trimmed, false)

  // Active/waiting/queued nodes and protected dismissals survive untouched.
  for (const id of ['bot:bot-dev', 'session:active-sess', 'worker:active-w', 'session:wait-sess', 'session:hidden-active']) {
    assert.ok(fitted.state.nodes[id], `expected ${id} preserved`)
  }
  assert.deepEqual(fitted.state.dismissed['session:hidden-active'], {
    at: now - 20_000_000 - 1_000, status: 'working', activityAt: now - 20_000_000 - 2_000,
  })
  assert.equal(fitted.state.nodes['session:wait-sess'].status, 'waiting_external')
  assert.deepEqual(fitted.state.nodes['session:wait-sess'].waitItem, { botId: 'bot-dev', number: 222 })

  // Stale tombstone/node pruned; newest hidden done tombstone kept; oldest done data evicted.
  assert.equal(fitted.state.nodes['session:stale-done'], undefined)
  assert.equal(fitted.state.dismissed['session:stale-done'], undefined)
  assert.ok(fitted.state.nodes['session:hidden-done'])
  assert.deepEqual(fitted.state.dismissed['session:hidden-done'], {
    at: now - 20_000_000 + 950_000, status: 'done', activityAt: now - 20_000_000 + 900_000,
  })
  assert.equal(fitted.state.nodes['session:done-000'], undefined)
  assert.equal(fitted.state.nodes['worker:done-w-000'], undefined)
  assert.ok(fitted.evicted.includes('session:done-000') || fitted.evicted.includes('worker:done-w-000'))
  assert.ok(fitted.state.nodes['session:done-159'], 'newest finished node retained')

  // Root order anchor is recomputed from remaining descendants after oldest eviction.
  const root = fitted.state.nodes['bot:bot-dev']
  assert.ok(root)
  const snapshot = buildSnapshot(fitted.state, now)
  assert.ok(snapshot.roots.some((entry) => entry.id === 'bot:bot-dev'))

  // Persisted compact shape loads cleanly and preserves live nodes.
  const persisted = JSON.parse(JSON.stringify(fitted.value))
  assert.ok(storageValueBytes(persisted) <= MAX_STORAGE_VALUE_BYTES)
  const reloaded = loadState(persisted, now)
  assert.ok(reloaded.nodes['session:active-sess'])
  assert.ok(reloaded.nodes['session:hidden-active'])
  assert.ok(reloaded.dismissed['session:hidden-active'])
  assert.ok(reloaded.nodes['worker:active-w'])
  assert.equal(reloaded.nodes['session:done-000'], undefined)
})

test('pathological oversized live-only state is trimmed below budget while keeping live nodes', () => {
  const now = 61_000_000
  const nodes: Record<string, ReturnType<typeof storedNode>> = {
    'bot:bot-dev': storedNode('bot:bot-dev', {
      kind: 'bot', name: '开发工程师', status: 'working', active: true,
      botId: 'bot-dev', botName: '开发工程师', createdAt: now - 1_000_000, firstSeenAt: now - 1_000_000,
    }),
  }
  for (let i = 0; i < 80; i += 1) {
    const tag = String(i).padStart(3, '0')
    const sid = `session:live-${tag}`
    nodes[sid] = storedNode(sid, {
      parentId: 'bot:bot-dev', status: 'working', active: true,
      name: `活跃会话 ${tag} ${'n'.repeat(5_000)}`,
      where: `workspace · ${'w'.repeat(5_000)}`,
      agentLabel: `pi · ${'m'.repeat(2_000)}`,
      taskTitle: `任务 ${'t'.repeat(5_000)}`,
      botId: 'bot-dev', botName: '开发工程师', chatId: `chat-${tag}`,
      orcaSessionId: `live-${tag}`, worktreeId: 'wt-active',
      createdAt: now - 100_000 + i, startedAt: now - 100_000 + i, firstSeenAt: now - 100_000 + i,
    })
  }
  const state = { version: 1, nodes, dismissed: {}, updatedAt: now }
  assert.ok(storageValueBytes(serializeStateForStorage(state)) > 500_000)
  const fitted = fitStateToStorageBudget(state, now)
  assert.ok(fitted.bytes <= MAX_STORAGE_VALUE_BYTES)
  assert.equal(fitted.trimmed, true)
  assert.equal(Object.keys(fitted.state.nodes).length, 81)
  const reloaded = loadState(JSON.parse(JSON.stringify(fitted.value)), now)
  assert.equal(Object.keys(reloaded.nodes).length, 81)
  assert.ok(reloaded.nodes['session:live-000'])
  assert.equal(reloaded.nodes['session:live-000'].status, 'working')
})
