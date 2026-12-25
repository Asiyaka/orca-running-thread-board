// Worker handler wiring test with a fake Orca API and mocked collector/opener.
import { assert, test } from 'orca/testing'
import { activateWith, deactivate } from './worker.ts'
import { makeObservation, observedBot, observedSession, observedWorker } from './fixtures.ts'

test('worker registers board handlers and answers get/view/dismiss through them', async () => {
  const handlers = new Map<string, (input?: any, context?: any) => Promise<any>>()
  const storageData: Record<string, any> = {}
  const storage = {
    async get(key: string) { return storageData[key] ?? null },
    async set(key: string, value: any) { storageData[key] = JSON.parse(JSON.stringify(value)) },
  }
  const logs: string[] = []
  const fakeOrca: any = {
    storage,
    log: (message: string) => logs.push(message),
    panels: {
      handle(name: string, handler: (input?: any, context?: any) => Promise<any>) {
        handlers.set(name, handler)
        return { dispose() {} }
      },
      post() {},
    },
    host: {
      has: () => false,
      async call() { throw new Error('no host method') },
    },
  }

  let now = 10_000_000
  const observations = [
    makeObservation({
      bots: [observedBot({ homeChatId: 'chat-home-dev' })],
      sessions: [observedSession('sess-1', { chatId: 'sess-1', botName: '开发工程师' })],
      workers: [observedWorker('w1', { startedAt: now - 3000, creatorSessionId: 'sess-1' })],
    }),
    makeObservation({
      bots: [observedBot()],
      sessions: [observedSession('sess-1', { status: 'done', activityAt: now })],
      workers: [observedWorker('w1', {
        status: 'done', startedAt: now - 3000, finishedAt: now, creatorSessionId: 'sess-1',
      })],
    }),
  ]
  let collectCalls = 0
  const collector = {
    async collect() {
      const item = observations[Math.min(collectCalls, observations.length - 1)]
      collectCalls += 1
      return item
    },
  }
  const openerCalls: Array<{ kind: string; params: any }> = []
  const opener = {
    async openBotChat(params: any) { openerCalls.push({ kind: 'chat', params }); return { opened: true } },
    async activateWorktree(params: any) { openerCalls.push({ kind: 'worktree', params }); return { ok: true } },
    async openBotItem(params: any) { openerCalls.push({ kind: 'item', params }); return { opened: true } },
  }

  activateWith(fakeOrca, {
    collector,
    opener,
    now: () => now,
    ttlMs: 0,
    log: () => {},
  })

  assert.deepEqual([...handlers.keys()].sort(), [
    'board.closed.list', 'board.closed.open', 'board.dismiss', 'board.get', 'board.openItem', 'board.view',
  ])
  const get = handlers.get('board.get')!
  const view = handlers.get('board.view')!
  const openItem = handlers.get('board.openItem')!
  const dismiss = handlers.get('board.dismiss')!

  const first = await get()
  assert.equal(first.ok, true)
  assert.equal(first.snapshot.roots.length, 1)
  assert.equal(first.snapshot.roots[0].children[0].children[0].id, 'worker:w1')

  const viewed = await view({ id: 'session:sess-1' })
  assert.equal(viewed.ok, true)
  assert.deepEqual(openerCalls.at(-1), {
    kind: 'chat',
    params: { chatId: 'sess-1', botName: '开发工程师', focus: true },
  })

  const hiddenActive = await dismiss({ id: 'worker:w1' })
  assert.equal(hiddenActive.ok, true)
  assert.ok((hiddenActive.message ?? '').includes('已从看板隐藏'))
  assert.equal(hiddenActive.snapshot?.roots[0].children[0].children.length, 0)
  assert.ok(storageData['board.dismissed.v1'].closed.worker.w1)

  now += 5_000
  const finished = await get()
  assert.equal(finished.ok, true)
  assert.equal(finished.snapshot.roots[0].status, 'done')

  const hidden = await dismiss({ id: 'session:sess-1' })
  assert.equal(hidden.ok, true)
  assert.deepEqual(hidden.snapshot?.roots, [])
  assert.ok(storageData['board.dismissed.v1'].closed.session['sess-1'])
  assert.ok(storageData['board.dismissed.v1'].closed.worker.w1)

  const bad = await view({ id: 'session:nope' })
  assert.equal(bad.ok, false)
  assert.ok((bad.error ?? '').includes('找不到该节点'))

  const missingItem = await openItem({ id: 'session:sess-1' })
  assert.equal(missingItem.ok, false)
  assert.ok((missingItem.error ?? '').includes('没有可跳转'))

  assert.equal(storageData['board.state.v1'], undefined)

  deactivate()
})
