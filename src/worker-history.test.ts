// Worker history: paging to the retention boundary, lineage reads and the saved cache.
import { assert, test } from 'orca/testing'
import { activeWorker, dispatch, finishedWorker } from './fixtures.ts'
import {
  createWorkerHistoryReader,
  parseWorkerCache,
  serializeWorkerCache,
  type WorkerCacheStore,
  type WorkerLineage,
} from './worker-history.ts'

const NOW = Date.parse('2026-12-22T06:00:00Z')
const HOUR = 60 * 60 * 1000
const name = (index: number) => `ctx_${String(index).padStart(4, '0')}`

/** One Worker per hour, newest first, 10 to a page. Index 0 is the newest. */
function fakeHistory(count: number, options: { live?: number[]; pageSize?: number } = {}) {
  const live = new Set(options.live ?? [])
  const size = options.pageSize ?? 10
  const calls: string[] = []
  const fail = new Set<string>()
  let total = count
  const indexOf = (id: string) => Number(id.replace(/^\D+/, ''))
  const ids = () => Array.from({ length: total }, (_, position) => total - 1 - position)
  // Workers are numbered oldest-first here so that new ones do not rename the old.
  const createdAt = (index: number) => NOW - (count - 1 - index) * HOUR
  const row = (index: number) => (live.has(index) ? activeWorker : finishedWorker)({
    dispatchId: name(index), taskId: `task_${index}`,
  })
  return {
    calls, fail, live, createdAt,
    add() { total += 1; return total - 1 },
    count(command: string) { return calls.filter((call) => call.startsWith(command)).length },
    cli: {
      async run(command: string, params: any = {}) {
        calls.push(`${command} ${params.cursor ?? params.terminalState ?? params.taskId ?? params.dispatchId ?? ''}`.trim())
        if (fail.has(command)) throw new Error(`${command} down`)
        if (command === 'workerList') {
          if (params.terminalState) return { workers: ids().filter((index) => live.has(index)).map(row) }
          const from = Number(params.cursor ?? 0)
          const page = ids().slice(from, from + size)
          return { workers: page.map(row), page: { nextCursor: from + size < total ? String(from + size) : null } }
        }
        const index = indexOf(params.taskId ?? params.dispatchId)
        const record = dispatch({
          id: name(index), task_id: `task_${index}`, creator_orca_session_id: `creator-${index % 3}`,
          assignee_orca_session_id: `assignee-${name(index)}`, created_at: createdAt(index), dispatched_at: createdAt(index),
          completed_at: live.has(index) ? null : createdAt(index) + 1_000,
        })
        return command === 'dispatchShow' ? { dispatch: record } : {
          dispatch: { status: live.has(index) ? 'dispatched' : 'completed', createdAt: record.created_at, completedAt: record.completed_at },
          projection: row(index).projection,
        }
      },
    } as any,
  }
}

function reader(cli: any, cache?: WorkerCacheStore, clock = { now: NOW }) {
  const history = createWorkerHistoryReader({ cli, now: () => clock.now, ttl: (value) => value, log: () => {}, cache })
  const read = async (active = new Set<string>(), since = 0) => {
    const cutoff = Math.max(clock.now - 7 * 24 * HOUR, since)
    const warnings: string[] = []
    await history.refreshRows(clock.now, cutoff, warnings)
    return { ...await history.resolve(clock.now, cutoff, active, warnings), warnings }
  }
  return { clock, read }
}

test('first use pages just past the 7-day window, later refreshes read only the newest page', async () => {
  const orca = fakeHistory(500)
  const { clock, read } = reader(orca.cli)
  const first = await read()
  assert.equal(first.complete, true)
  assert.deepEqual(first.warnings, [])
  // 7 days are 168 hourly Workers. Lineage covers one more day, pages three; the rest is not read.
  assert.equal(first.rows.length, 250)
  const inWindow = first.rows.filter((row) => first.lineage.has(row.dispatchId))
  assert.ok(inWindow.length >= 193 && inWindow.length < 220, String(inWindow.length))
  const boundary = NOW - 7 * 24 * HOUR
  for (const item of first.rows.slice(0, 169)) assert.ok((first.lineage.get(item.dispatchId)?.createdAt ?? 0) >= boundary)

  orca.calls.length = 0
  clock.now += 2_000
  const fresh = orca.add()
  const second = await read()
  assert.equal(second.rows[0].dispatchId, name(fresh))
  assert.equal(second.rows.length, 251)
  assert.deepEqual(orca.calls.sort(), [`dispatchShow task_${fresh}`, 'workerList', 'workerList active'])
})

test('a later cutoff skips the lineage of older workers, but not of one that finished after it', async () => {
  const orca = fakeHistory(240)
  const cutoff = NOW - 24 * HOUR
  const { rows, lineage, complete } = await reader(orca.cli).read(new Set(), cutoff)
  assert.equal(complete, true)
  assert.ok(rows.length < 120, String(rows.length))
  assert.ok(orca.count('dispatchShow') < 70, String(orca.count('dispatchShow')))
  // Dispatched up to a day before the cutoff: only its lineage can tell when it finished.
  for (const row of rows.slice(0, 48)) assert.ok(lineage.has(row.dispatchId))
})

test('a gap wider than one page is filled, so nothing dispatched while the panel was hidden is lost', async () => {
  const orca = fakeHistory(20)
  const { clock, read } = reader(orca.cli)
  await read()
  const added = Array.from({ length: 35 }, () => name(orca.add()))
  clock.now += 60_000
  const ids = new Set((await read()).rows.map((row) => row.dispatchId))
  assert.equal(ids.size, 55)
  assert.ok(added.every((id) => ids.has(id)))
})

test('a live worker far beyond the window is tracked until it ends', async () => {
  const orca = fakeHistory(500, { live: [3] })
  const { clock, read } = reader(orca.cli)
  const first = await read()
  assert.equal(first.lineage.get(name(3))?.final, false)
  assert.equal(first.rows.at(-1)?.dispatchId, name(3))

  orca.live.delete(3)
  clock.now += 2_000
  const ended = await read()
  assert.equal(ended.rows.find((row) => row.dispatchId === name(3))?.dispatchStatus, 'completed')
  assert.deepEqual([ended.lineage.get(name(3))?.final, ended.lineage.get(name(3))?.finishedAt], [true, orca.createdAt(3) + 1_000])
})

test('an older worker whose own session was active recently is resolved too', async () => {
  const orca = fakeHistory(240)
  const id = name(33)
  assert.equal((await reader(orca.cli).read()).lineage.has(id), false)
  assert.equal((await reader(orca.cli).read(new Set([`assignee-${id}`]))).lineage.has(id), true)
})

test('an older dispatch of a retried task gets its own times', async () => {
  const at = (minutes: number) => NOW - minutes * 60_000
  const cli = {
    async run(command: string, params: any) {
      if (command === 'workerList') {
        return { workers: ['ctx_b', 'ctx_a'].map((dispatchId) => finishedWorker({ dispatchId, taskId: 'task_same' })) }
      }
      if (command === 'dispatchShow') return { dispatch: dispatch({ id: 'ctx_b', creator_orca_session_id: 'boss', created_at: at(10), completed_at: at(5) }) }
      assert.equal(params.dispatchId, 'ctx_a')
      return { dispatch: { id: 'ctx_a', createdAt: at(30), dispatchedAt: at(30), completedAt: at(20) } }
    },
  }
  const { lineage } = await reader(cli).read()
  assert.deepEqual([lineage.get('ctx_a')?.creatorSessionId, lineage.get('ctx_a')?.createdAt, lineage.get('ctx_a')?.finishedAt], ['boss', at(30), at(20)])
  assert.deepEqual([lineage.get('ctx_b')?.createdAt, lineage.get('ctx_b')?.finishedAt], [at(10), at(5)])
})

test('failed reads keep what is known, say so, and are retried later', async () => {
  const orca = fakeHistory(20)
  const { clock, read } = reader(orca.cli)
  orca.fail.add('dispatchShow')
  const failed = await read()
  assert.equal(failed.complete, false)
  assert.ok(failed.warnings.some((text) => text.includes('Worker 来源信息读取失败')))
  orca.fail.clear()
  clock.now += 31_000
  assert.equal((await read()).complete, true)
  orca.fail.add('workerList')
  clock.now += 2_000
  const cached = await read()
  assert.equal(cached.rows.length, 20)
  assert.ok(cached.warnings.some((text) => text.includes('使用缓存')))
  await reader(orca.cli).read().then(() => assert.ok(false, 'a first read cannot fall back'), () => {})
})

test('saved lineage is reused after a restart and survives being lost', async () => {
  const orca = fakeHistory(30, { live: [29] })
  let saved: unknown = null
  const cache = { load: async () => saved, save: async (value: unknown) => { saved = JSON.parse(JSON.stringify(value)) } }
  const first = await reader(orca.cli, cache).read()
  await new Promise((resolve) => setTimeout(resolve, 5))
  // A live Worker's record is not final yet, so only that one is read again.
  orca.calls.length = 0
  const second = await reader(orca.cli, cache).read()
  assert.deepEqual(orca.calls.filter((call) => call.startsWith('dispatchShow')), ['dispatchShow task_29'])
  assert.deepEqual(second.lineage.get(name(7)), first.lineage.get(name(7)))
  const broken = { load: async () => { throw new Error('gone') }, save: async () => { throw new Error('full') } }
  assert.deepEqual((await reader(orca.cli, broken).read()).lineage, first.lineage)
})

test('the saved cache keeps the newest workers within its size limit', () => {
  const lineage = new Map<string, WorkerLineage>()
  for (let index = 0; index < 5_000; index += 1) {
    lineage.set(`ctx_${index.toString(16).padStart(12, '0')}`, {
      creatorSessionId: `00000000-0000-4000-8000-${String(index % 400).padStart(12, '0')}`,
      creatorDispatchId: index % 50 === 0 ? 'ctx_parent' : null,
      assigneeSessionId: null,
      createdAt: NOW - (5_000 - index) * 1_000,
      startedAt: NOW - (5_000 - index) * 1_000 + (index % 2) * 1_000,
      finishedAt: index % 7 === 0 ? null : NOW,
      final: true,
    })
  }
  const limited = serializeWorkerCache(lineage)
  const bytes = Buffer.byteLength(JSON.stringify(limited))
  assert.ok(bytes <= 128 * 1024 && bytes > 120 * 1024, `${bytes} bytes`)
  const kept = parseWorkerCache(limited)
  assert.ok(kept.size > 2_500 && kept.size < 5_000)
  assert.equal([...kept.keys()][0], [...lineage.keys()].at(-1))
  for (const [id, item] of kept) assert.deepEqual(item, lineage.get(id))
  assert.equal(parseWorkerCache({ version: 2 }).size, 0)
  assert.equal(parseWorkerCache('junk').size, 0)
})
