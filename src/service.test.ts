// Service/handler tests with fake storage, collector, opener and host.
import { assert, test } from 'orca/testing'
import { createBoardService } from './service.ts'
import type { Observation } from './collector.ts'
import { DISMISSALS_KEY, LEGACY_STATE_KEY, parseDismissals, type Dismissals } from './dismissals.ts'
import {
  BOT_DEV, WORKTREES, agent, dispatch, finishedWorker, legacyState, makeObservation, observedBot, observedSession,
  observedWorker,
} from './fixtures.ts'
import { WORKER_CACHE_KEY } from './worker-history.ts'

type ScriptItem = Observation | Error | (() => Observation | Promise<Observation>)

function scriptedCollector(script: ScriptItem[]) {
  let calls = 0
  let index = 0
  return {
    calls: () => calls,
    async collect(): Promise<Observation> {
      calls += 1
      const item = script[Math.min(index, script.length - 1)]
      index += 1
      if (item instanceof Error) throw item
      if (typeof item === 'function') return await item()
      return item
    },
  }
}

function fakeStorage(initial: Record<string, any> = {}) {
  const data: Record<string, any> = { ...initial }
  let getFailure = false
  let setFailure: string | true | false = false
  let writes = 0
  return {
    data,
    writes: () => writes,
    failGet(value = true) { getFailure = value },
    /** Fails every write, or only those to one key. */
    failSet(value: string | boolean = true) { setFailure = value },
    async get(key: string): Promise<any> {
      if (getFailure) throw new Error('storage read boom')
      return data[key] ?? null
    },
    async set(key: string, value: any): Promise<void> {
      if (setFailure === true || setFailure === key) throw new Error('storage write boom')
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

const closedIn = (storage: ReturnType<typeof fakeStorage>): Dismissals =>
  parseDismissals(storage.data[DISMISSALS_KEY])?.entries ?? {}

const activeObs = (now: number) => makeObservation({
  bots: [observedBot()],
  sessions: [observedSession('sess-1', { chatId: 'chat-sess-1', botId: 'bot-dev', botName: '开发工程师' })],
  workers: [observedWorker('w1', { startedAt: now - 5_000, creatorSessionId: 'sess-1' })],
})

const doneObs = (now: number) => makeObservation({
  bots: [observedBot()],
  sessions: [observedSession('sess-1', { chatId: 'chat-sess-1', status: 'done', activityAt: now })],
  workers: [observedWorker('w1', { status: 'done', startedAt: now - 15_000, finishedAt: now })],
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
  // Tasks are Orca's to remember; with nothing closed there is nothing to save.
  assert.equal(storage.writes(), 0)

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
    doneObs(now),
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

  // The next successful collection takes over again.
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

const serviceOn = (
  storage: ReturnType<typeof fakeStorage>,
  observation: ScriptItem | ScriptItem[],
  now: number | (() => number),
  logs: string[] = [],
) => createBoardService({
  orca: fakeOrca(storage),
  collector: scriptedCollector(Array.isArray(observation) ? observation : [observation]),
  opener: fakeOpener(),
  now: typeof now === 'function' ? now : () => now,
  ttlMs: 0,
  log: (message) => logs.push(message),
})

test('unreadable closing records never get overwritten and are merged once readable', async () => {
  const now = 4_000_000
  const storage = fakeStorage()
  await serviceOn(storage, activeObs(now), now).dismiss({ id: 'worker:w1' })
  const saved = JSON.stringify(storage.data)

  storage.failGet(true)
  const logs: string[] = []
  const service = serviceOn(storage, activeObs(now), now + 1_000, logs)
  const result = await service.get()
  assert.equal(result.ok, true)
  assert.ok(result.warnings?.some((text) => text.includes('关闭记录读取失败')))
  assert.equal(logs.filter((line) => line.includes('读取关闭记录失败')).length, 1)
  // Closing still works in memory, but must not replace records that could not be read.
  assert.deepEqual((await service.dismiss({ id: 'session:sess-1' })).snapshot?.roots, [])
  assert.equal(JSON.stringify(storage.data), saved)

  storage.failGet(false)
  const recovered = await service.get()
  assert.equal(recovered.warnings, undefined)
  assert.deepEqual(recovered.snapshot.roots, [])
  assert.deepEqual(Object.keys(closedIn(storage)).sort(), ['session:sess-1', 'worker:w1'])
})

test('a failed save keeps the closing in memory, warns, and is retried by the next refresh', async () => {
  const now = 4_500_000
  const storage = fakeStorage()
  const logs: string[] = []
  const service = serviceOn(storage, activeObs(now), now, logs)
  await service.get()
  storage.failSet(true)
  const hidden = await service.dismiss({ id: 'session:sess-1' })
  assert.equal(hidden.ok, true)
  assert.deepEqual(hidden.snapshot?.roots, [])
  assert.ok(hidden.warnings?.some((text) => text.includes('关闭记录保存失败')))
  assert.ok(logs.some((line) => line.includes('保存关闭记录失败')))

  storage.failSet(false)
  assert.deepEqual((await service.get()).snapshot.roots, [])
  assert.deepEqual(Object.keys(closedIn(storage)).sort(), ['session:sess-1', 'worker:w1'])
  const writes = storage.writes()
  // Saved: an unchanged refresh writes nothing.
  assert.equal((await service.get()).warnings, undefined)
  assert.equal(storage.writes(), writes)
})

test('an empty store rebuilds finished tasks after a restart; closings persist', async () => {
  const now = 5_000_000
  const storage = fakeStorage()
  const first = await serviceOn(storage, doneObs(now), now).get()
  const session = first.snapshot.roots[0].children[0]
  assert.equal(session.id, 'session:sess-1')
  assert.equal(session.children[0].durationSec, 15)
  assert.deepEqual(storage.data, {})

  // Nothing was stored, yet a new process shows the same board, and can act on it right away.
  const restarted = serviceOn(storage, doneObs(now), now + 20_000)
  assert.deepEqual((await restarted.get()).snapshot.roots, first.snapshot.roots)
  const hidden = await serviceOn(storage, doneObs(now), now + 21_000).dismiss({ id: 'session:sess-1' })
  assert.equal(hidden.ok, true)
  assert.deepEqual(hidden.snapshot?.roots, [])
  assert.deepEqual((await serviceOn(storage, doneObs(now), now + 30_000).get()).snapshot.roots, [])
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
    sessionRevealer: async (sessionId) => { opener.calls.push({ kind: 'session', params: { sessionId } }) },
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

  // 同项目内要传入直接会话 ID，打开项目无法切换到对应的会话标签页。
  const directView = await service.view({ id: 'session:direct-1' })
  assert.equal(directView.ok, true)
  assert.ok((directView.message ?? '').includes('会话 · 排查回调'))
  assert.deepEqual(opener.calls.at(-1), { kind: 'session', params: { sessionId: 'direct-1' } })

  // Invalid / missing targets.
  const missing = await service.view({ id: 'worker:missing' })
  assert.equal(missing.ok, false)
  assert.ok((missing.error ?? '').includes('找不到该节点'))
  const invalid = await service.view({ id: '' })
  assert.equal(invalid.ok, false)
  const pseudo = await service.view({ id: 'pseudo:workspaces' })
  assert.equal(pseudo.ok, false)
})

test('same-workspace views select each direct session and do not mask a failed selection with workspace success', async () => {
  const targets: string[] = []
  const host = fakeHost()
  const opener = fakeOpener()
  const service = createBoardService({
    orca: fakeOrca(fakeStorage(), host),
    collector: scriptedCollector([makeObservation({
      // 三个会话共用一个项目，模拟项目已打开时连续查看不同会话。
      sessions: ['first', 'second', 'gone'].map((id) => observedSession(id, {
        botId: null, botName: null, chatId: null, isDirect: true, worktreeId: 'folder:shared',
      })),
    })]),
    opener,
    sessionRevealer: async (id) => {
      targets.push(id)
      if (id === 'gone') throw new Error('会话已删除')
    },
    log: () => {},
  })
  try {
    assert.equal((await service.view({ id: 'session:first' })).ok, true)
    assert.equal((await service.view({ id: 'session:second' })).ok, true)
    const failed = await service.view({ id: 'session:gone' })
    assert.equal(failed.ok, false)
    assert.ok(failed.error?.includes('会话已删除'))
    assert.deepEqual(targets, ['first', 'second', 'gone'])
    // 精确定位失败不能用 workspace.open 的成功覆盖，否则会重现误导性成功提示。
    assert.deepEqual(host.calls, ['first', 'second', 'gone'].map(() => ({
      method: 'workspace.open', params: { workspaceId: 'folder:shared' },
    })))
    assert.deepEqual(opener.calls, [])
  } finally {
    service.dispose()
  }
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
  const service = serviceOn(storage, activeObs(now), now)
  await service.get()
  const hiddenActive = await service.dismiss({ id: 'worker:w1' })
  assert.equal(hiddenActive.ok, true)
  assert.equal(hiddenActive.message, '已从看板隐藏（不影响 Orca 真实任务）')
  assert.equal(hiddenActive.snapshot?.roots[0].children[0].children.length, 0)
  assert.deepEqual(closedIn(storage), { 'worker:w1': { at: now, status: 'working' } })

  assert.equal((await service.get()).snapshot.roots[0].children[0].children.length, 0)
  assert.equal((await service.dismiss({ id: 'worker:nope' })).ok, false)
  assert.equal((await service.dismiss({ nope: true })).ok, false)

  const restored = serviceOn(storage, activeObs(now), now + 2_000)
  assert.equal((await restored.get()).snapshot.roots[0].children[0].children.length, 0)
  assert.deepEqual((await restored.dismiss({ id: 'session:sess-1' })).snapshot?.roots, [])
  assert.deepEqual(Object.keys(closedIn(storage)).sort(), ['session:sess-1', 'worker:w1'])
})

test('upgrading keeps closed tasks closed, leaves the old state untouched and can be repeated', async () => {
  const now = 20_000_000
  const old = legacyState({
    'session:sess-1': { kind: 'session', status: 'done', finishedAt: now - 60_000 },
    'worker:w1': { kind: 'worker', status: 'done', parentId: 'session:sess-1' },
  }, { 'session:sess-1': { at: now - 50_000, status: 'done' } }, now - 40_000)
  const storage = fakeStorage({ [LEGACY_STATE_KEY]: old })
  const before = JSON.stringify(old)
  const observation = doneObs(now - 60_000)
  assert.deepEqual((await serviceOn(storage, observation, now).get()).snapshot.roots, [])
  assert.deepEqual(Object.keys(closedIn(storage)).sort(), ['session:sess-1', 'worker:w1'])
  assert.equal(JSON.stringify(storage.data[LEGACY_STATE_KEY]), before)
  const writes = storage.writes()
  assert.deepEqual((await serviceOn(storage, observation, now + 1_000).get()).snapshot.roots, [])
  assert.equal(storage.writes(), writes)

  // Activity after the closing brings the task back, and a restart does not re-close it.
  const active = doneObs(now + 5_000)
  for (const at of [now + 6_000, now + 7_000]) {
    assert.equal((await serviceOn(storage, active, at).get()).snapshot.roots[0].children[0].id, 'session:sess-1')
  }
  assert.equal(JSON.stringify(storage.data[LEGACY_STATE_KEY]), before)
})

test('an upgrade starts history where the old board did, for 7 days; a new install has no start', async () => {
  const day = 24 * 60 * 60 * 1000
  const since = Date.parse('2026-12-20T08:00:00Z')
  const now = since + day
  const old = legacyState({ 'session:seen': { kind: 'session', status: 'done', firstSeenAt: since } }, {}, now - 1_000)
  const obs = (activityAt: number) => makeObservation({
    sessions: [observedSession('early', { status: 'done', createdAt: since - day, activityAt })],
  })
  const early = obs(since - 1)
  const storage = fakeStorage({ [LEGACY_STATE_KEY]: old })
  const sinceIn = () => parseDismissals(storage.data[DISMISSALS_KEY])?.since
  for (const at of [now, now + 1_000]) {
    assert.deepEqual((await serviceOn(storage, early, at).get()).snapshot.roots, [])
    assert.equal(sinceIn(), since)
  }
  assert.equal((await serviceOn(storage, obs(now), now + 2_000).get()).snapshot.roots.length, 1)

  // The start is dropped once it is 7 days old, and the untouched old state does not restore it.
  for (const at of [since + 7 * day + 1, since + 8 * day]) {
    await serviceOn(storage, early, at).get()
    assert.equal(sinceIn(), null)
  }

  const invalid = legacyState({ 'session:seen': { kind: 'session', firstSeenAt: 'x' } }, {}, now - 1_000)
  for (const fresh of [fakeStorage(), fakeStorage({ [LEGACY_STATE_KEY]: invalid })]) {
    assert.equal((await serviceOn(fresh, early, now).get()).snapshot.roots.length, 1)
  }
})

test('the board starts with a damaged or missing legacy state', async () => {
  for (const broken of ['bad', 7, [], { version: 1 }, { version: 1, nodes: 3, dismissed: { 'session:x': 'y', junk: 1 } }]) {
    const storage = fakeStorage({ [LEGACY_STATE_KEY]: broken })
    const result = await serviceOn(storage, doneObs(9_000_000), 9_000_000).get()
    assert.equal(result.ok, true)
    assert.equal(result.snapshot.roots.length, 1)
    assert.deepEqual(storage.data[LEGACY_STATE_KEY], broken)
  }
})

// ---------------------------------------------------------------------------
// Service + live collector over a scripted Orca

function fakeOrcaCli(now: number) {
  const calls: Record<string, number> = {}
  const session = 'chat-short'
  return {
    calls,
    async run(command: string) {
      calls[command] = (calls[command] ?? 0) + 1
      switch (command) {
        case 'botList': return { bots: [BOT_DEV] }
        case 'worktreePs': return { worktrees: WORKTREES }
        // The session ran and finished before anyone looked.
        case 'agentList': return {
          agents: [
            agent({ orcaSessionId: session, state: 'done', title: '两分钟就跑完的会话', updatedAt: now - 60_000 }),
            agent({ orcaSessionId: 'assignee-ctx_1', state: 'done', worktreeId: 'wt-dev-1', updatedAt: now - 70_000 }),
          ],
        }
        case 'workerList': return { workers: [finishedWorker({ dispatchId: 'ctx_1', taskId: 'task_1' })], page: { nextCursor: null } }
        case 'dispatchShow': return {
          dispatch: dispatch({
            id: 'ctx_1', task_id: 'task_1', creator_orca_session_id: session, assignee_orca_session_id: 'assignee-ctx_1',
            created_at: now - 200_000, dispatched_at: now - 200_000, completed_at: now - 70_000,
          }),
        }
        case 'taskList': return { tasks: [{ id: 'task_1', title: '派出去的任务' }] }
        case 'botItems': return { items: [] }
        case 'botChats': return { chats: [] }
        default: throw new Error(`unexpected read ${command}`)
      }
    },
    async openBotChat() { throw new Error('must stay read-only') },
    async activateWorktree() { throw new Error('must stay read-only') },
    async openBotItem() { throw new Error('must stay read-only') },
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5))

test('a session and worker nobody saw running appear, and rebuild from nothing after a restart', async () => {
  const now = Date.parse('2026-12-22T06:00:00Z')
  for (const storage of [fakeStorage(), fakeStorage()]) {
    const service = createBoardService({ orca: fakeOrca(storage), cli: fakeOrcaCli(now), now: () => now, ttlMs: 0, log: () => {} })
    const { ok, snapshot, warnings } = await service.get()
    assert.equal(ok, true)
    assert.equal(warnings, undefined)
    const [found] = snapshot.roots[0].children
    assert.deepEqual([found.id, found.name, found.status], ['session:chat-short', '两分钟就跑完的会话', 'done'])
    assert.deepEqual(found.children.map((node) => [node.id, node.name, node.status, node.durationSec]), [
      ['worker:ctx_1', '派出去的任务', 'done', 130],
    ])
  }
})

test('worker cache lives in its own key, saves re-reading after a restart, and may fail or vanish', async () => {
  const now = Date.parse('2026-12-22T06:00:00Z')
  const open = (storage: ReturnType<typeof fakeStorage>, cli = fakeOrcaCli(now), logs: string[] = []) => ({
    cli, logs, service: createBoardService({ orca: fakeOrca(storage), cli, now: () => now, ttlMs: 0, log: (m) => logs.push(m) }),
  })
  const storage = fakeStorage()
  const first = open(storage)
  const { roots } = (await first.service.get()).snapshot
  await settle()
  assert.equal(first.cli.calls.dispatchShow, 1)
  assert.deepEqual(Object.keys(storage.data), [WORKER_CACHE_KEY])

  const second = open(storage)
  assert.deepEqual((await second.service.get()).snapshot.roots, roots)
  assert.equal(second.cli.calls.dispatchShow, undefined)

  // Damaged cache: read again from Orca.
  storage.data[WORKER_CACHE_KEY] = { version: 1, creators: 'x', workers: { ctx_1: 'zz,,,' } }
  assert.deepEqual((await open(storage).service.get()).snapshot.roots, roots)

  // A cache that cannot be written must not get in the way of closing tasks.
  const failing = fakeStorage()
  failing.failSet(WORKER_CACHE_KEY)
  const third = open(failing)
  await third.service.get()
  const hidden = await third.service.dismiss({ id: 'session:chat-short' })
  await settle()
  assert.deepEqual(hidden.snapshot?.roots, [])
  assert.equal(hidden.warnings, undefined)
  assert.deepEqual(Object.keys(failing.data), [DISMISSALS_KEY])
  assert.deepEqual(Object.keys(closedIn(failing)).sort(), ['session:chat-short', 'worker:ctx_1'])
  assert.ok(third.logs.some((line) => line.includes('归属缓存保存失败')))
})

test('with thousands of tasks, stored data stays far below the 256 KiB value limit', async () => {
  const now = Date.parse('2026-12-22T06:00:00Z')
  const id = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
  const sessions = Array.from({ length: 2_000 }, (_, index) => observedSession(id(index), {
    name: `会话 ${index} ${'很长的标题'.repeat(20)}`, status: 'done', createdAt: now - index * 1_000, activityAt: now - index * 1_000,
  }))
  const storage = fakeStorage()
  const service = serviceOn(storage, makeObservation({ sessions }), now)
  assert.equal((await service.get()).snapshot.roots[0].children.length, 2_000)
  // None of the tasks themselves are stored.
  assert.deepEqual(storage.data, {})
  // Worst case: every one of them is closed.
  await service.dismiss({ id: 'bot:bot-dev' })
  const bytes = Buffer.byteLength(JSON.stringify(storage.data[DISMISSALS_KEY]))
  assert.equal(Object.keys(closedIn(storage)).length, 2_001)
  assert.ok(bytes < 128 * 1024, `${bytes} bytes`)
})
