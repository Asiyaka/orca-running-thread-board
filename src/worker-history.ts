// Worker rows and their lineage (which session dispatched them, and when they ran).
//
// `worker-list` pages newest first and carries neither creator nor timestamps, so lineage takes one
// `dispatch-show` per Worker. A finished Worker's lineage never changes: it is cached for good, and
// the finished part can be saved outside the closing records so a restart does not re-read it.
import type { OrcaCli } from './orca-cli.ts'
import {
  asArray, errorMessage, mapLimit, parseDispatchTime, sessionOfIncarnation, str, workerIsActive,
  type JsonObject,
} from './orca-values.ts'

type RawWorker = JsonObject

export const WORKER_CACHE_KEY = 'board.cache.workers.v1'
export const MAX_WORKER_CACHE_BYTES = 128 * 1024

export type WorkerLineage = {
  creatorSessionId: string | null
  creatorDispatchId: string | null
  /** Only when the row itself does not name the session the Worker runs in. */
  assigneeSessionId: string | null
  createdAt: number | null
  startedAt: number | null
  finishedAt: number | null
  /** Read after the Worker finished, so it never needs reading again. */
  final: boolean
}

export type WorkerCacheStore = {
  load(): Promise<unknown>
  save(value: unknown): Promise<unknown>
}

export type WorkerHistory = {
  /** Every known row, newest first. */
  rows: RawWorker[]
  lineage: Map<string, WorkerLineage>
  /** False while some Worker newer than the cutoff is missing or has unknown lineage. */
  complete: boolean
}

export type WorkerHistoryReader = {
  /** Reads the newest page; pages back past `cutoff` only on first use and every few minutes. */
  refreshRows(at: number, cutoff: number, warnings: string[]): Promise<void>
  /** Resolves lineage for live Workers and those that may have been active since `cutoff`. */
  resolve(at: number, cutoff: number, activeSessionIds: Set<string>, warnings: string[]): Promise<WorkerHistory>
}

const FULL_TTL = 10 * 60_000
const FULL_RETRY = 30_000
const LINEAGE_RETRY = 30_000
/** Page further back than the cutoff, to recognise the sessions older Workers ran in. */
const PAGE_MARGIN_MS = 3 * 24 * 60 * 60 * 1000
/** Workers dispatched this long before the cutoff may still have finished after it. */
const LINEAGE_MARGIN_MS = 24 * 60 * 60 * 1000
const MAX_PAGES = 100
const LINEAGE_CONCURRENCY = 6
/** Per-refresh limit, well inside the panel's 15s request timeout; the rest continues next time. */
const LINEAGE_BUDGET_MS = 6_000
const SAVE_INTERVAL = 60_000

function idOf(row: RawWorker): string | null {
  return str(row?.dispatchId)
}

// ---------------------------------------------------------------------------
// Saved form: creators are interned (one session dispatches many Workers) and times are base-36
// seconds, about 45 bytes per Worker. Oldest entries are left out when over the size limit.

export function serializeWorkerCache(
  lineage: Map<string, WorkerLineage>,
  maxBytes = MAX_WORKER_CACHE_BYTES,
): Record<string, unknown> {
  const entries = [...lineage]
    .filter(([, item]) => item.final)
    .sort(([, a], [, b]) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const creators: string[] = []
  const creatorIndex = new Map<string, number>()
  const workers: Record<string, string> = {}
  const time = (value: number | null): string => value === null ? '' : Math.floor(value / 1000).toString(36)
  let bytes = 64
  for (const [id, item] of entries) {
    const creator = item.creatorSessionId
    const known = creator === null ? null : creatorIndex.get(creator)
    const index = creator === null ? '' : String(known ?? creators.length)
    const text = [
      index, time(item.createdAt), item.startedAt === item.createdAt ? '=' : time(item.startedAt),
      time(item.finishedAt), item.assigneeSessionId ?? '', item.creatorDispatchId ?? '',
    ].join(',').replace(/,+$/, '')
    const cost = JSON.stringify(id).length + JSON.stringify(text).length + 2
      + (creator !== null && known === undefined ? JSON.stringify(creator).length + 1 : 0)
    if (bytes + cost > maxBytes) break
    bytes += cost
    if (creator !== null && known === undefined) {
      creatorIndex.set(creator, creators.length)
      creators.push(creator)
    }
    workers[id] = text
  }
  return { version: 1, creators, workers }
}

/** Anything unreadable is simply skipped; the reader fetches it from Orca again. */
export function parseWorkerCache(raw: unknown): Map<string, WorkerLineage> {
  const out = new Map<string, WorkerLineage>()
  const value = (raw && typeof raw === 'object' ? raw : {}) as JsonObject
  if (value.version !== 1 || !value.workers || typeof value.workers !== 'object') return out
  const creators = asArray<unknown>(value.creators)
  const time = (text: string | undefined): number | null => {
    const seconds = text ? Number.parseInt(text, 36) : Number.NaN
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null
  }
  for (const [id, text] of Object.entries(value.workers)) {
    if (typeof text !== 'string') continue
    const parts = text.split(',')
    const creatorSessionId = parts[0] ? str(creators[Number(parts[0])]) : null
    const createdAt = time(parts[1])
    if (createdAt === null || (parts[0] && !creatorSessionId)) continue
    out.set(id, {
      creatorSessionId,
      creatorDispatchId: str(parts[5]),
      assigneeSessionId: str(parts[4]),
      createdAt,
      startedAt: parts[2] === '=' ? createdAt : time(parts[2]),
      finishedAt: time(parts[3]),
      final: true,
    })
  }
  return out
}

// ---------------------------------------------------------------------------

/** Accepts both `dispatch-show` (snake_case) and `worker-show` (camelCase) dispatch records. */
export function lineageOf(dispatch: JsonObject, row: RawWorker | undefined, final: boolean): WorkerLineage {
  const startedAt = parseDispatchTime(dispatch.dispatched_at ?? dispatch.dispatchedAt)
  const createdAt = parseDispatchTime(dispatch.created_at ?? dispatch.createdAt) ?? startedAt
  // Stopped Workers can lack completed_at; fall back to the last thing Orca recorded about them.
  const finishedAt = parseDispatchTime(dispatch.completed_at ?? dispatch.completedAt)
    ?? parseDispatchTime(dispatch.capability_revoked_at ?? dispatch.capabilityRevokedAt)
    ?? parseDispatchTime(row?.resource?.releaseRequestedAt)
    ?? parseDispatchTime(dispatch.last_heartbeat_at ?? dispatch.lastHeartbeatAt)
  const assignee = str(dispatch.assignee_orca_session_id) ?? str(dispatch.assigneeOrcaSessionId)
    ?? sessionOfIncarnation(dispatch.process_incarnation ?? dispatch.processIncarnation)
  return {
    creatorSessionId: str(dispatch.creator_orca_session_id) ?? str(dispatch.creatorSessionId),
    creatorDispatchId: str(dispatch.creator_dispatch_id) ?? str(dispatch.creatorDispatchId),
    assigneeSessionId: assignee === sessionOfIncarnation(row?.resource?.endpointIncarnation) ? null : assignee,
    createdAt,
    startedAt: startedAt ?? createdAt,
    finishedAt: final ? finishedAt : null,
    final,
  }
}

export type WorkerHistoryOptions = {
  cli: OrcaCli
  now: () => number
  ttl: (value: number) => number
  log: (message: string) => void
  cache?: WorkerCacheStore
}

export function createWorkerHistoryReader(options: WorkerHistoryOptions): WorkerHistoryReader {
  const { cli, now, ttl, log, cache } = options
  let rows: RawWorker[] = []
  let known = new Map<string, RawWorker>()
  let fullAt = -Infinity
  let fullRetryAt = -Infinity
  let pagedAll = false
  let lineage = new Map<string, WorkerLineage>()
  const retryAt = new Map<string, number>()
  let cacheLoaded = false
  let cacheDirty = false
  let savedAt = -Infinity
  let saving = false
  let cacheErrorLogged = false

  const cacheFailed = (action: string, error: unknown): void => {
    if (cacheErrorLogged) return
    cacheErrorLogged = true
    log(`Worker 归属缓存${action}失败，将在需要时重新读取：${errorMessage(error)}`)
  }

  async function loadCache(): Promise<void> {
    if (cacheLoaded) return
    cacheLoaded = true
    if (!cache) return
    try {
      lineage = parseWorkerCache(await cache.load())
    } catch (error) {
      cacheFailed('读取', error)
    }
  }

  // Never awaited: a slow or failing cache write must not hold up the board or closing records.
  function saveCache(at: number): void {
    if (!cache || !cacheDirty || saving || at - savedAt < SAVE_INTERVAL) return
    cacheDirty = false
    savedAt = at
    saving = true
    void Promise.resolve()
      .then(() => cache.save(serializeWorkerCache(lineage)))
      .catch((error) => {
        cacheDirty = true
        cacheFailed('保存', error)
      })
      .finally(() => { saving = false })
  }

  async function readPage(cursor?: string): Promise<{ rows: RawWorker[]; next: string | null }> {
    const result = (await cli.run('workerList', cursor ? { cursor } : {}) ?? {}) as JsonObject
    return {
      rows: asArray<RawWorker>(result.workers),
      next: str(result.page?.nextCursor) ?? str(result.nextCursor),
    }
  }

  async function readLineage(row: RawWorker): Promise<WorkerLineage | null> {
    const id = idOf(row)
    const taskId = str(row.taskId)
    if (!id || !taskId) return null
    const active = workerIsActive(row)
    const cached = lineage.get(id)
    if (cached && (cached.final || active)) return cached
    if (now() < (retryAt.get(id) ?? 0)) return cached ?? null
    try {
      const result = (await cli.run('dispatchShow', { taskId }) ?? {}) as JsonObject
      let dispatch = (result.dispatch ?? result) as JsonObject
      const latestId = str(dispatch.id)
      if (latestId && latestId !== id) {
        // A task keeps one creator across retries, but dispatch-show only reports its latest
        // dispatch; this older one's own times come from worker-show.
        const shown = (await cli.run('workerShow', { dispatchId: id }) ?? {}) as JsonObject
        dispatch = {
          creator_orca_session_id: dispatch.creator_orca_session_id,
          creator_dispatch_id: dispatch.creator_dispatch_id,
          ...(shown.dispatch ?? {}),
        }
      }
      const value = lineageOf(dispatch, row, !active)
      if (value.createdAt === null && !value.creatorSessionId) throw new Error('没有返回派发信息')
      lineage.set(id, value)
      retryAt.delete(id)
      if (value.final) cacheDirty = true
      return value
    } catch (error) {
      retryAt.set(id, now() + ttl(LINEAGE_RETRY))
      throw error
    }
  }

  async function createdAtOf(row: RawWorker | undefined): Promise<number | null> {
    if (!row) return null
    try {
      return (await readLineage(row))?.createdAt ?? null
    } catch {
      return null
    }
  }

  function commit(next: RawWorker[]): void {
    known = new Map()
    rows = []
    for (const row of next) {
      const id = idOf(row)
      if (!id || known.has(id)) continue
      known.set(id, row)
      rows.push(row)
    }
  }

  async function refreshRows(at: number, cutoff: number, warnings: string[]): Promise<void> {
    await loadCache()
    const [first, active] = await Promise.all([
      readPage().catch((error) => {
        if (rows.length === 0) throw error
        warnings.push(`Worker 列表读取失败，使用缓存：${errorMessage(error)}`)
        return null
      }),
      // Long-running Workers sit far behind the newest page; ask for live ones directly.
      cli.run('workerList', { terminalState: 'active' })
        .then((result) => asArray<RawWorker>((result as JsonObject)?.workers))
        .catch(() => [] as RawWorker[]),
    ])
    if (!first) return
    const full = at - fullAt >= ttl(FULL_TTL) && at >= fullRetryAt
    const fresh = [...first.rows]
    let next = first.next
    let reachedEnd = !next
    try {
      const boundary = cutoff - PAGE_MARGIN_MS
      for (let page = 1; next && page < MAX_PAGES; page += 1) {
        if (full) {
          const oldest = await createdAtOf(fresh.at(-1))
          if (oldest !== null && oldest < boundary) { reachedEnd = true; break }
        } else if (fresh.some((row) => known.has(idOf(row) ?? ''))) break
        const result = await readPage(next)
        fresh.push(...result.rows)
        next = result.next
        reachedEnd = !next
      }
      if (full) {
        fullAt = at
        pagedAll = reachedEnd
        if (!reachedEnd) warnings.push('Worker 历史过长，未能读完需要展示的部分')
      }
    } catch (error) {
      if (full) fullRetryAt = at + ttl(FULL_RETRY)
      if (rows.length === 0) pagedAll = false
      warnings.push(`Worker 历史读取不完整：${errorMessage(error)}`)
    }

    // Known rows keep their place behind the fresh ones, updated from the live list. A full read
    // replaces the finished past; live Workers beyond it are carried over until they end.
    const freshIds = new Set(fresh.map(idOf))
    const live = new Map(active.map((row) => [idOf(row), row]))
    const carried = rows
      .filter((row) => !freshIds.has(idOf(row)))
      .map((row) => live.get(idOf(row)) ?? row)
      .filter((row) => fullAt !== at || workerIsActive(row))
    // A Worker that was live but is no longer listed as such has probably just finished.
    const ended = carried.filter((row) => workerIsActive(row) && !live.has(idOf(row)))
    await mapLimit(ended, 3, async (row) => {
      try {
        const shown = (await cli.run('workerShow', { dispatchId: idOf(row) }) ?? {}) as JsonObject
        carried[carried.indexOf(row)] = {
          ...row,
          workerState: shown.projection?.stage?.worker ?? row.workerState,
          dispatchStatus: shown.dispatch?.status ?? row.dispatchStatus,
          projection: shown.projection ?? row.projection,
        }
      } catch {
        // Keep the last known row; the next refresh asks again.
      }
    })
    commit([...fresh, ...carried, ...active])
  }

  async function resolve(
    at: number,
    cutoff: number,
    activeSessionIds: Set<string>,
    warnings: string[],
  ): Promise<WorkerHistory> {
    // Rows are ordered by creation, so everything before the first Worker known to be too old may
    // be recent. Past it only live or just ended ones matter, and those whose own session was
    // active recently.
    let past = false
    const due: RawWorker[] = []
    for (const row of rows) {
      const id = idOf(row) ?? ''
      const item = lineage.get(id)
      const active = workerIsActive(row)
      if (!past && !active && item?.createdAt != null && item.createdAt < cutoff - LINEAGE_MARGIN_MS) past = true
      if (item && (item.final || active)) continue
      const assignee = sessionOfIncarnation(row?.resource?.endpointIncarnation)
      if (!past || active || item || (assignee && activeSessionIds.has(assignee))) due.push(row)
    }
    // Live Workers first, then those whose session cannot be recognised without lineage.
    const urgency = (row: RawWorker): number => workerIsActive(row) ? 0 : (row?.resource?.endpointIncarnation ? 2 : 1)
    due.sort((a, b) => urgency(a) - urgency(b))
    const deadline = now() + LINEAGE_BUDGET_MS
    let failure: unknown = null
    await mapLimit(due, LINEAGE_CONCURRENCY, async (row) => {
      if (now() > deadline) return
      try {
        await readLineage(row)
      } catch (error) {
        failure = error
      }
    })
    const missing = due.filter((row) => str(row.taskId) && !workerIsActive(row) && !lineage.get(idOf(row) ?? '')?.final)
    if (failure) warnings.push(`Worker 来源信息读取失败：${errorMessage(failure)}`)
    else if (missing.length > 0) warnings.push(`正在读取历史 Worker，还剩 ${missing.length} 个`)
    if (pagedAll) {
      for (const id of lineage.keys()) if (!known.has(id)) lineage.delete(id)
      for (const id of retryAt.keys()) if (!known.has(id)) retryAt.delete(id)
    }
    saveCache(at)
    return { rows, lineage, complete: pagedAll && missing.length === 0 }
  }

  return { refreshRows, resolve }
}
