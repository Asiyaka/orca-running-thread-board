// Service/handler tests with fake storage, collector, opener and host.
import { assert, test } from 'orca/testing'
import { createBoardService } from './service.ts'
import {
  MAX_STORAGE_VALUE_BYTES,
  STORAGE_KEY,
  createEmptyState,
  dismissNode,
  loadState,
  reconcile,
  storageValueBytes,
} from './board.ts'
import type { Observation } from './collector.ts'
import { buildOversizedBoardState, makeObservation, observedBot, observedSession, observedWorker } from './fixtures.ts'

type ScriptItem = Observation | Error | ((hints?: unknown) => Observation | Promise<Observation>)

function scriptedCollector(script: ScriptItem[]) {
  let calls = 0
  let index = 0
  let trackedIds: unknown = null
  let hiddenIds: unknown = null
  return {
    calls: () => calls,
    trackedSessionIds: () => trackedIds,
    hiddenSessionIds: () => hiddenIds,
    async collect(hints?: unknown, trackedSessionIds?: unknown, hiddenSessionIds?: unknown): Promise<Observation> {
      calls += 1
      trackedIds = trackedSessionIds
      hiddenIds = hiddenSessionIds
      const item = script[Math.min(index, script.length - 1)]
      index += 1
      if (item instanceof Error) throw item
      if (typeof item === 'function') return await item(hints)
      return item
    },
  }
}

function fakeStorage(initial: Record<string, any> = {}) {
  const data: Record<string, any> = { ...initial }
  let getFailure = false
  let setFailure = false
  let writes = 0
  return {
    data,
    writes: () => writes,
    failGet(value = true) { getFailure = value },
    failSet(value = true) { setFailure = value },
    async get(key: string): Promise<any> {
      if (getFailure) throw new Error('storage read boom')
      return data[key] ?? null
    },
    async set(key: string, value: any): Promise<void> {
      if (setFailure) throw new Error('storage write boom')
      writes += 1
      data[key] = JSON.parse(JSON.stringify(value))
    },
  }
}

function fakeOpener(options: { failChat?: string; failWorktree?: string; failItem?: string } = {}) {
  const calls: Array<{ kind: string; params: any }> = []
  return {
    calls,
    async openBotChat(params: any) {
      calls.push({ kind: 'chat', params })
      if (options.failChat) throw new Error(options.failChat)
      return { opened: true }
    },
    async activateWorktree(params: any) {
      calls.push({ kind: 'worktree', params })
      if (options.failWorktree) throw new Error(options.failWorktree)
      return { ok: true }
    },
    async openBotItem(params: any) {
      calls.push({ kind: 'item', params })
      if (options.failItem) throw new Error(options.failItem)
      return { opened: true }
    },
  }
}

function fakeHost(options: { workspaceOpen?: boolean; terminalFocus?: boolean; failWorkspace?: string } = {}) {
  const calls: Array<{ method: string; params: any }> = []
  return {
    calls,
    has(method: string): boolean {
      if (method === 'workspace.open') return options.workspaceOpen !== false
      if (method === 'terminal.focus') return options.terminalFocus === true
      return false
    },
    async call(method: string, params?: any): Promise<any> {
      calls.push({ method, params })
      if (method === 'workspace.open') {
        if (options.failWorkspace) throw new Error(options.failWorkspace)
        return { opened: true }
      }
      if (method === 'terminal.focus') return { focused: true }
      throw new Error(`unknown method ${method}`)
    },
  }
}

function fakeOrca(storage: ReturnType<typeof fakeStorage>, host?: ReturnType<typeof fakeHost>) {
  const logs: string[] = []
  return {
    logs,
    storage,
    host,
    log(message: string) { logs.push(message) },
  }
}

const activeObs = (now: number) => makeObservation({
  bots: [observedBot()],
  sessions: [observedSession('sess-1', { chatId: 'chat-sess-1', botId: 'bot-dev', botName: '开发工程师' })],
  workers: [observedWorker('w1', { startedAt: now - 5_000, creatorSessionId: 'sess-1' })],
})

test('board.get returns a snapshot, caches with TTL and dedupes concurrent refreshes', async () => {
  let now = 1_000_000
  const storage = fakeStorage()
  const orca = fakeOrca(storage)
  const observation = activeObs(now)
  const collector = scriptedCollector([observation, observation, observation])
  const service = createBoardService({
    orca,
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 800,
    log: () => {},
  })

  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(first.snapshot.roots.length, 1)
  assert.equal(first.snapshot.roots[0].id, 'bot:bot-dev')
  assert.equal(collector.calls(), 1)
  // First material change persisted.
  assert.ok(storage.data[STORAGE_KEY])

  // Within TTL: served from the last good snapshot without calling the collector again.
  now += 500
  const cached = await service.get()
  assert.equal(cached.ok, true)
  assert.equal(collector.calls(), 1)

  now += 400
  await service.get()
  assert.equal(collector.calls(), 2)

  // Concurrent refreshes share one collection.
  let release: (obs: Observation) => void = () => {}
  const deferred = new Promise<Observation>((resolve) => { release = resolve })
  const concurrentCollector = scriptedCollector([observation, () => deferred])
  const concurrentStorage = fakeStorage()
  const concurrent = createBoardService({
    orca: fakeOrca(concurrentStorage),
    collector: concurrentCollector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 800,
    log: () => {},
  })
  const p1 = concurrent.get()
  const p2 = concurrent.get()
  release(observation)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(concurrentCollector.calls(), 1)
  assert.deepEqual(r1.snapshot.roots[0].id, r2.snapshot.roots[0].id)
})

test('board.get keeps last good snapshot on collector error and never blanks the board', async () => {
  let now = 2_000_000
  const storage = fakeStorage()
  const orca = fakeOrca(storage)
  const logs: string[] = []
  const collector = scriptedCollector([
    activeObs(now),
    new Error('orca cli down'),
    makeObservation({ bots: [observedBot()], sessions: [], workers: [] }),
  ])
  const service = createBoardService({
    orca,
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })

  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(first.snapshot.roots.length, 1)

  now += 2_000
  const failed = await service.get()
  assert.equal(failed.ok, false)
  assert.ok((failed.error ?? '').includes('orca cli down'))
  // Last good board stays visible, with a non-blocking warning.
  assert.equal(failed.snapshot.roots.length, 1)
  assert.equal(failed.snapshot.roots[0].children.length, 1)
  assert.ok((failed.warnings ?? []).some((text) => text.includes('刷新失败')))
  assert.ok(logs.some((line) => line.includes('刷新看板数据失败')))

  // A later successful collection keeps tracked finished nodes rather than wiping them.
  now += 2_000
  const recovered = await service.get()
  assert.equal(recovered.ok, true)
  const root = recovered.snapshot.roots[0]
  assert.equal(root.status, 'done')
  assert.equal(root.children[0].status, 'done')
})

test('an initial collection failure returns ok:false with an empty snapshot and no crash', async () => {
  const storage = fakeStorage()
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([new Error('no orca')]),
    opener: fakeOpener(),
    now: () => 3_000_000,
    ttlMs: 0,
    log: () => {},
  })
  const result = await service.get()
  assert.equal(result.ok, false)
  assert.deepEqual(result.snapshot.roots, [])
  assert.ok((result.error ?? '').includes('no orca'))
})

test('storage read and write failures are logged and do not crash the board', async () => {
  const now = 4_000_000
  const storage = fakeStorage()
  storage.failGet(true)
  storage.failSet(true)
  const logs: string[] = []
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([activeObs(now)]),
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })
  const result = await service.get()
  assert.equal(result.ok, true)
  assert.equal(result.snapshot.roots.length, 1)
  assert.ok(logs.some((line) => line.includes('读取看板状态失败')))
  assert.ok(logs.some((line) => line.includes('保存看板状态失败')))

  // Memory copy still works for later transitions and dismissals.
  const later = await service.get()
  assert.equal(later.ok, true)
  assert.ok(storage.data[STORAGE_KEY] === undefined)
})

test('persistence survives service restarts; dismissals are persisted', async () => {
  let now = 5_000_000
  const storage = fakeStorage()
  const logs: string[] = []
  const serviceA = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([
      activeObs(now),
      makeObservation({ bots: [observedBot()], sessions: [], workers: [] }),
    ]),
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })
  assert.equal((await serviceA.get()).ok, true)
  now += 10_000
  const finished = await serviceA.get()
  assert.equal(finished.ok, true)
  assert.equal(finished.snapshot.roots[0].status, 'done')
  const persisted = storage.data[STORAGE_KEY]
  assert.ok(persisted)
  assert.equal(persisted.nodes['worker:w1'].status, 'done')
  assert.equal(persisted.nodes['worker:w1'].durationSec, 15)

  // Service B starts from storage and sees the tracked finished nodes even though the live
  // collector reports no active work (no backfill, just persistence).
  const serviceB = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([makeObservation({ bots: [observedBot()], sessions: [], workers: [] })]),
    opener: fakeOpener(),
    now: () => now + 20_000,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })
  const restored = await serviceB.get()
  assert.equal(restored.ok, true)
  assert.equal(restored.snapshot.roots.length, 1)
  const root = restored.snapshot.roots[0]
  assert.equal(root.status, 'done')
  const session = root.children[0]
  assert.equal(session.id, 'session:sess-1')
  assert.equal(session.children[0].id, 'worker:w1')
  assert.equal(session.children[0].durationSec, 15)

  const hidden = await serviceB.dismiss({ id: 'session:sess-1' })
  assert.equal(hidden.ok, true)
  assert.deepEqual(hidden.snapshot?.roots, [])
  assert.ok(storage.data[STORAGE_KEY].dismissed['session:sess-1'])

  // Service C restarts again: dismissal persisted, nothing reappears.
  const serviceC = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([makeObservation({ bots: [observedBot()], sessions: [], workers: [] })]),
    opener: fakeOpener(),
    now: () => now + 30_000,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })
  const afterRestart = await serviceC.get()
  assert.equal(afterRestart.ok, true)
  assert.deepEqual(afterRestart.snapshot.roots, [])
})

test('board.view opens bots, bot sessions, direct sessions and workers; failures return useful errors', async () => {
  const now = 6_000_000
  const storage = fakeStorage()
  const host = fakeHost({ workspaceOpen: true, terminalFocus: true })
  const opener = fakeOpener()
  const direct = observedSession('direct-1', {
    botId: null,
    botName: null,
    isDirect: true,
    name: '排查回调',
    where: 'workspace · direct-ws',
    chatId: null,
    worktreeId: 'folder:direct',
  })
  const observation = makeObservation({
    bots: [observedBot({ homeChatId: 'chat-home-dev' })],
    sessions: [observedSession('sess-1', { chatId: 'sess-1', botName: '开发工程师' }), direct],
    workers: [observedWorker('w1', { startedAt: now, creatorSessionId: 'sess-1', worktreeId: 'wt-dev-1', terminalId: 'term_w1' })],
  })
  const service = createBoardService({
    orca: fakeOrca(storage, host),
    collector: scriptedCollector([observation]),
    opener,
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  assert.equal((await service.get()).ok, true)

  const botView = await service.view({ id: 'bot:bot-dev' })
  assert.equal(botView.ok, true)
  assert.equal(botView.message, '已在 Orca 中打开：Bot · 开发工程师')
  assert.deepEqual(opener.calls.at(-1), {
    kind: 'chat',
    params: { chatId: 'chat-home-dev', botName: '开发工程师', focus: true },
  })

  const sessionView = await service.view({ id: 'session:sess-1' })
  assert.equal(sessionView.ok, true)
  assert.ok((sessionView.message ?? '').startsWith('已在 Orca 中打开：会话'))
  assert.deepEqual(opener.calls.at(-1), {
    kind: 'chat',
    params: { chatId: 'sess-1', botName: '开发工程师', focus: true },
  })

  // Worker prefers focusing its terminal when the host offers it.
  const workerView = await service.view({ id: 'worker:w1' })
  assert.equal(workerView.ok, true)
  assert.ok((workerView.message ?? '').includes('Worker 终端'))
  assert.deepEqual(host.calls.at(-1), { method: 'terminal.focus', params: { terminalId: 'term_w1' } })

  // Direct workspace session opens through host workspace.open.
  const directView = await service.view({ id: 'session:direct-1' })
  assert.equal(directView.ok, true)
  assert.ok((directView.message ?? '').includes('会话 · 排查回调'))
  assert.deepEqual(host.calls.at(-1), { method: 'workspace.open', params: { workspaceId: 'folder:direct' } })

  // Invalid / missing targets.
  const missing = await service.view({ id: 'worker:missing' })
  assert.equal(missing.ok, false)
  assert.ok((missing.error ?? '').includes('找不到该节点'))
  const invalid = await service.view({ id: '' })
  assert.equal(invalid.ok, false)
  const pseudo = await service.view({ id: 'pseudo:workspaces' })
  assert.equal(pseudo.ok, false)
})

test('board.openItem opens the corresponding session and the Orca sidebar item deep link', async () => {
  const now = 6_500_000
  const storage = fakeStorage()
  const opener = fakeOpener()
  const observation = makeObservation({
    bots: [observedBot()],
    sessions: [observedSession('sess-item', {
      name: 'SDLC v3 流程复盘与优化建议',
      chatId: 'chat-item',
      botId: 'bot-dev',
      botName: '开发工程师',
      status: 'waiting_external',
      waitNote: '等待中 Item #199 · Batch A–E 已全部装 live',
      waitItem: { botId: 'bot-dev', number: 199 },
    })],
  })
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([observation]),
    opener,
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  const snapshot = await service.get()
  assert.equal(snapshot.ok, true)
  const session = snapshot.snapshot.roots[0].children[0]
  assert.deepEqual(session.waitItem, { botId: 'bot-dev', number: 199 })

  const opened = await service.openItem({ id: 'session:sess-item' })
  assert.equal(opened.ok, true)
  assert.ok((opened.message ?? '').includes('Item #199'))
  assert.deepEqual(opener.calls, [
    { kind: 'chat', params: { chatId: 'chat-item', botName: '开发工程师', focus: true } },
    { kind: 'item', params: { botId: 'bot-dev', itemNumber: 199 } },
  ])

  // A node with no item target cannot open an item link.
  const noItem = await service.openItem({ id: 'bot:bot-dev' })
  assert.equal(noItem.ok, false)
  assert.ok((noItem.error ?? '').includes('没有可跳转'))

  // Failures report useful text and still attempt both targets.
  const failService = createBoardService({
    orca: fakeOrca(fakeStorage()),
    collector: scriptedCollector([observation]),
    opener: fakeOpener({ failChat: 'chat gone', failItem: 'deep link rejected' }),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  await failService.get()
  const failed = await failService.openItem({ id: 'session:sess-item' })
  assert.equal(failed.ok, false)
  assert.ok((failed.error ?? '').includes('打开对应会话失败'))
  assert.ok((failed.error ?? '').includes('打开 Item #199 失败'))
})

test('board.view falls back to workspace and returns errors instead of throwing', async () => {
  const now = 7_000_000
  const storage = fakeStorage()
  const host = fakeHost({ workspaceOpen: true, terminalFocus: false })
  const opener = fakeOpener({ failChat: 'chat gone' })
  const observation = makeObservation({
    bots: [observedBot({ homeChatId: 'chat-home-dev' })],
    sessions: [observedSession('sess-1', { chatId: 'sess-1', botName: '开发工程师', worktreeId: 'wt-dev-1' })],
    workers: [observedWorker('w1', { startedAt: now, creatorSessionId: 'sess-1', worktreeId: 'wt-dev-1', terminalId: 'term_w1' })],
  })
  const service = createBoardService({
    orca: fakeOrca(storage, host),
    collector: scriptedCollector([observation]),
    opener,
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  await service.get()

  // Bot view cannot fall back: useful error.
  const botView = await service.view({ id: 'bot:bot-dev' })
  assert.equal(botView.ok, false)
  assert.ok((botView.error ?? '').includes('打开 Bot 失败'))

  // Bot session view falls back to its workspace after the chat open failed.
  const sessionView = await service.view({ id: 'session:sess-1' })
  assert.equal(sessionView.ok, true)
  assert.deepEqual(host.calls.at(-1), { method: 'workspace.open', params: { workspaceId: 'wt-dev-1' } })

  // Worker without terminal focus opens its workspace through host workspace.open.
  const workerView = await service.view({ id: 'worker:w1' })
  assert.equal(workerView.ok, true)
  assert.ok((workerView.message ?? '').includes('Worker 工作区'))
  assert.deepEqual(host.calls.at(-1), { method: 'workspace.open', params: { workspaceId: 'wt-dev-1' } })

  // CLI fallback when host workspace.open fails.
  const failingHost = fakeHost({ workspaceOpen: true, failWorkspace: 'host unavailable' })
  const cliOpener = fakeOpener({ failChat: 'chat gone' })
  const serviceNoHost = createBoardService({
    orca: fakeOrca(fakeStorage(), failingHost),
    collector: scriptedCollector([observation]),
    opener: cliOpener,
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  await serviceNoHost.get()
  const fallback = await serviceNoHost.view({ id: 'session:sess-1' })
  // Chat fails first, workspace host fails, CLI activate succeeds.
  assert.equal(fallback.ok, true)
  assert.deepEqual(cliOpener.calls.at(-1), { kind: 'worktree', params: { worktreeId: 'wt-dev-1' } })
})

test('board.dismiss allows active nodes, hides immediately and stays hidden across polls and restarts', async () => {
  const now = 8_000_000
  const storage = fakeStorage()
  const observation = activeObs(now)
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([observation, observation]),
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  await service.get()
  const writesBefore = storage.writes()

  // Active worker can be dismissed; the node disappears from the returned snapshot.
  const hiddenActive = await service.dismiss({ id: 'worker:w1' })
  assert.equal(hiddenActive.ok, true)
  assert.equal(hiddenActive.message, '已从看板隐藏（不影响 Orca 真实任务）')
  assert.ok(storage.writes() > writesBefore)
  assert.equal(hiddenActive.snapshot?.roots.length, 1)
  assert.equal(hiddenActive.snapshot?.roots[0].children[0].children.length, 0)
  const persisted = storage.data[STORAGE_KEY]
  assert.ok(persisted.dismissed['worker:w1'])
  assert.ok(persisted.nodes['worker:w1'])

  // Repeated identical active refresh must not revive the still-running hidden worker.
  const again = await service.get()
  assert.equal(again.ok, true)
  assert.equal(again.snapshot.roots[0].children[0].children.length, 0)
  assert.equal((await service.dismiss({ id: 'worker:nope' })).ok, false)
  assert.equal((await service.dismiss({ nope: true })).ok, false)

  // Restart from persisted state with the same active observation: still hidden.
  const serviceB = createBoardService({
    orca: fakeOrca(storage),
    collector: scriptedCollector([observation]),
    opener: fakeOpener(),
    now: () => now + 2_000,
    ttlMs: 0,
    log: () => {},
  })
  const restored = await serviceB.get()
  assert.equal(restored.ok, true)
  assert.equal(restored.snapshot.roots.length, 1)
  assert.equal(restored.snapshot.roots[0].children[0].children.length, 0)
  assert.ok(storage.data[STORAGE_KEY].dismissed['worker:w1'])

  // Dismissing an active session hides its whole visible subtree immediately.
  const hiddenSession = await serviceB.dismiss({ id: 'session:sess-1' })
  assert.equal(hiddenSession.ok, true)
  assert.deepEqual(hiddenSession.snapshot?.roots, [])
  assert.ok(storage.data[STORAGE_KEY].dismissed['session:sess-1'])
  assert.ok(storage.data[STORAGE_KEY].dismissed['worker:w1'])
  assert.ok(storage.data[STORAGE_KEY].nodes['session:sess-1'])
})

test('board.get passes tracked session ids and backfills finished-session createdAt from the DB map', async () => {
  const now = 11_000_000
  let legacyState = reconcile(createEmptyState(0), makeObservation({
    sessions: [observedSession('sess-old')],
    workers: [],
  }), now - 10_000).state
  legacyState = reconcile(legacyState, makeObservation({
    bots: [observedBot()], sessions: [], workers: [],
  }), now - 5_000).state
  const legacy = JSON.parse(JSON.stringify(legacyState))
  for (const node of Object.values(legacy.nodes)) delete node.createdAt
  assert.equal(legacy.nodes['session:sess-old'].status, 'done')

  const storage = fakeStorage({ [STORAGE_KEY]: legacy })
  const collector = scriptedCollector([
    makeObservation({
      bots: [observedBot()],
      sessions: [],
      workers: [],
      sessionCreatedAt: { 'sess-old': now - 50_000 },
    }),
  ])
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  const result = await service.get()
  assert.equal(result.ok, true)
  assert.deepEqual(collector.trackedSessionIds(), ['sess-old'])
  const root = result.snapshot.roots.find((node) => node.id === 'bot:bot-dev')
  assert.ok(root)
  const session = root.children.find((child) => child.id === 'session:sess-old')
  assert.ok(session)
  assert.equal(session.status, 'done')
  assert.equal(session.createdAt, now - 50_000)
  assert.equal(storage.data[STORAGE_KEY].nodes['session:sess-old'].createdAt, now - 50_000)
})

test('board.get passes effectively dismissed session ids (own or dismissed ancestor) to collector', async () => {
  const now = 12_000_000
  const storage = fakeStorage()
  const active = activeObs(now)
  const finished = makeObservation({ bots: [observedBot()], sessions: [], workers: [] })
  const collector = scriptedCollector([active, finished, finished])
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  await service.get()
  assert.deepEqual(collector.hiddenSessionIds(), [])

  // Own dismissal of a finished session passes its id as hidden.
  const dismissed = await service.dismiss({ id: 'session:sess-1' })
  assert.equal(dismissed.ok, true)
  await service.get()
  assert.deepEqual(collector.trackedSessionIds(), ['sess-1'])
  assert.deepEqual(collector.hiddenSessionIds(), ['sess-1'])

  // A session hidden only by a dismissed Bot-root ancestor is also passed (legacy state shape).
  let rootDismissed = dismissNode(reconcile(createEmptyState(0), active, now).state, 'bot:bot-dev', now + 1_000).state
  const legacy = JSON.parse(JSON.stringify(rootDismissed))
  delete legacy.dismissed['session:sess-1']
  delete legacy.dismissed['worker:w1']
  rootDismissed = legacy
  const ancestorStorage = fakeStorage({ [STORAGE_KEY]: rootDismissed })
  const ancestorCollector = scriptedCollector([finished])
  const ancestorService = createBoardService({
    orca: fakeOrca(ancestorStorage),
    collector: ancestorCollector,
    opener: fakeOpener(),
    now: () => now + 2_000,
    ttlMs: 0,
    log: () => {},
  })
  await ancestorService.get()
  assert.deepEqual(ancestorCollector.hiddenSessionIds(), ['sess-1'])
})

test('legacy verbose state gets one compact save on refresh even when reconcile changes nothing', async () => {
  const now = 13_000_000
  const active = activeObs(now)
  const verbose = JSON.parse(JSON.stringify(reconcile(createEmptyState(0), active, now).state))
  const storage = fakeStorage({ [STORAGE_KEY]: verbose })
  const collector = scriptedCollector([active, active])
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(collector.calls(), 1)
  assert.equal(storage.writes(), 1)
  const saved = storage.data[STORAGE_KEY]
  assert.ok(saved)
  assert.ok(storageValueBytes(saved) < storageValueBytes(verbose))
  assert.ok(loadState(saved, now).nodes['session:sess-1'])

  // Needs-save flag cleared after compact success: identical refresh does not rewrite.
  const second = await service.get()
  assert.equal(second.ok, true)
  assert.equal(storage.writes(), 1)
})

test('failed save sets a retry flag so the next unchanged refresh persists and clears it', async () => {
  const now = 13_500_000
  const active = activeObs(now)
  const storage = fakeStorage()
  storage.failSet(true)
  const logs: string[] = []
  const collector = scriptedCollector([active, active, active])
  const service = createBoardService({
    orca: fakeOrca(storage),
    collector,
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: (message) => logs.push(message),
  })
  const first = await service.get()
  assert.equal(first.ok, true)
  assert.equal(storage.data[STORAGE_KEY], undefined)
  assert.ok(logs.some((line) => line.includes('保存看板状态失败')))

  storage.failSet(false)
  const second = await service.get()
  assert.equal(second.ok, true)
  assert.ok(storage.data[STORAGE_KEY])
  assert.equal(storage.writes(), 1)
  assert.ok(storageValueBytes(storage.data[STORAGE_KEY]) <= MAX_STORAGE_VALUE_BYTES)

  // Retry flag is cleared once the compact save succeeds.
  const third = await service.get()
  assert.equal(third.ok, true)
  assert.equal(storage.writes(), 1)
})

test('oversized legacy load is compacted and saved through a hard 262144-byte storage cap', async () => {
  const now = 14_000_000
  const oversized = buildOversizedBoardState(now)
  const raw = JSON.parse(JSON.stringify(oversized))
  assert.ok(storageValueBytes(raw) > MAX_STORAGE_VALUE_BYTES)
  const baseStorage = fakeStorage({ [STORAGE_KEY]: raw })
  const setBytes: number[] = []
  const cappedStorage = {
    ...baseStorage,
    async get(key: string): Promise<any> {
      return baseStorage.get(key)
    },
    async set(key: string, value: any): Promise<void> {
      const bytes = storageValueBytes(value)
      setBytes.push(bytes)
      if (bytes > 262_144) throw new Error('value exceeds 262144 bytes')
      return baseStorage.set(key, value)
    },
  }
  const observation = makeObservation({
    bots: [observedBot()],
    sessions: [
      observedSession('active-sess', {
        createdAt: oversized.nodes['session:active-sess'].createdAt,
        activityAt: oversized.nodes['session:active-sess'].activityAt,
        botId: 'bot-dev', botName: '开发工程师', chatId: 'active-sess', worktreeId: 'wt-active',
      }),
      observedSession('wait-sess', {
        createdAt: oversized.nodes['session:wait-sess'].createdAt,
        activityAt: oversized.nodes['session:wait-sess'].activityAt,
        status: 'waiting_external', waitNote: '等待中 Item #222 · 租约',
        waitItem: { botId: 'bot-dev', number: 222 },
        botId: 'bot-dev', botName: '开发工程师', chatId: 'wait-sess',
      }),
      observedSession('hidden-active', {
        createdAt: oversized.nodes['session:hidden-active'].createdAt,
        activityAt: oversized.nodes['session:hidden-active'].activityAt,
        botId: 'bot-dev', botName: '开发工程师', chatId: 'hidden-active',
      }),
    ],
    workers: [observedWorker('active-w', {
      startedAt: oversized.nodes['worker:active-w'].createdAt,
      createdAt: oversized.nodes['worker:active-w'].createdAt,
      creatorSessionId: 'active-sess', worktreeId: 'wt-active',
    })],
  })
  const service = createBoardService({
    orca: fakeOrca(cappedStorage),
    collector: scriptedCollector([observation]),
    opener: fakeOpener(),
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })
  const result = await service.get()
  assert.equal(result.ok, true)
  assert.ok(setBytes.length >= 1)
  assert.ok(setBytes.every((bytes) => bytes <= MAX_STORAGE_VALUE_BYTES))
  const saved = baseStorage.data[STORAGE_KEY]
  assert.ok(saved)
  assert.ok(storageValueBytes(saved) <= MAX_STORAGE_VALUE_BYTES)
  const reloaded = loadState(saved, now)
  for (const id of ['bot:bot-dev', 'session:active-sess', 'worker:active-w', 'session:wait-sess', 'session:hidden-active']) {
    assert.ok(reloaded.nodes[id], `expected ${id} persisted`)
  }
  assert.ok(reloaded.dismissed['session:hidden-active'])
  assert.equal(reloaded.nodes['session:done-000'], undefined)
})
