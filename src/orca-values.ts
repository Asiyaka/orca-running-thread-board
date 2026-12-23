// Small readers for the loosely typed JSON the Orca CLI returns.
export type JsonObject = Record<string, any>

export function asArray<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

export function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

// dispatch-dispatched_at comes as a UTC "YYYY-MM-DD HH:mm:ss" string; numeric values may be
// epoch seconds or milliseconds.
export function parseDispatchTime(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e11 ? Math.round(value * 1000) : value
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text) return null
  if (/^\d+(?:\.\d+)?$/.test(text)) return parseDispatchTime(Number(text))
  const hasZone = /[zZ]$|[+-]\d\d:?\d\d$/.test(text)
  const iso = hasZone ? text : `${text.replace(' ', 'T')}Z`
  const at = Date.parse(iso)
  return Number.isFinite(at) ? at : null
}

export function finiteTimestamp(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** `structured:<session id>` names the chat session a Worker runs in. */
export function sessionOfIncarnation(value: unknown): string | null {
  return /^structured:(.+)$/i.exec(str(value) ?? '')?.[1] ?? null
}

const TERMINAL_WORKER_STATES = new Set([
  'succeeded', 'failed', 'stopped', 'cancelled', 'canceled', 'abandoned', 'completed',
  'done', 'exited', 'lost', 'closed', 'aborted',
])
const ACTIVE_WORKER_STATES = new Set([
  'ready', 'queued', 'starting', 'running', 'waiting', 'pending', 'active', 'in_progress', 'blocked',
])

export function workerIsActive(worker: JsonObject): boolean {
  const workerState = lower(worker?.workerState)
  const dispatchStatus = lower(worker?.dispatchStatus)
  const outcome = lower(worker?.projection?.outcome)
  const liveness = lower(worker?.projection?.liveness?.verdict)
  const terminalState = lower(worker?.terminalState)

  if (TERMINAL_WORKER_STATES.has(workerState)) return false
  if (TERMINAL_WORKER_STATES.has(dispatchStatus)) return false
  if (TERMINAL_WORKER_STATES.has(outcome)) return false
  if (liveness === 'exited') return false
  if (terminalState === 'released') return false

  if (terminalState === 'active' || terminalState === 'reclaimable' || terminalState === 'retained'
    || terminalState === 'release_pending' || terminalState === 'release_unknown') return true
  if (workerState && ACTIVE_WORKER_STATES.has(workerState)) return true
  if (dispatchStatus && ['dispatched', 'running', 'in_progress', 'queued', 'starting', 'pending', 'active'].includes(dispatchStatus)) return true
  if (outcome === 'in_progress') return true
  if (liveness === 'live') return true
  const stageActivity = lower(worker?.projection?.stage?.activity)
  if (stageActivity && stageActivity !== 'done' && stageActivity !== 'unknown') return true
  return false
}

export async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let index = 0
  const workers: Promise<void>[] = []
  const run = async (): Promise<void> => {
    while (index < items.length) {
      const current = items[index]
      index += 1
      await fn(current)
    }
  }
  const count = Math.max(1, Math.min(limit, items.length))
  for (let i = 0; i < count; i += 1) workers.push(run())
  await Promise.all(workers)
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
