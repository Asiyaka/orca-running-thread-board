// The only authoritative data this plugin persists: which tasks the user closed, when, and the
// few baseline fields needed to tell genuinely new activity from the closed run settling down.
// Everything else on the board is rebuilt from Orca on every refresh.
import type { NodeStatus } from './protocol.ts'

/** Finished tasks stay on the board for this long after their last activity. */
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const DISMISSALS_KEY = 'board.dismissed.v1'
export const DISMISSALS_VERSION = 1
/** Whole-board state written by plugin <= 0.1.1. Read for migration only; never written or deleted. */
export const LEGACY_STATE_KEY = 'board.state.v1'

export type Dismissal = {
  /** When the user closed the task (epoch ms). */
  at: number
  /** Task status the closing applies to; follows a hidden task as it winds down. */
  status: NodeStatus
  /** Latest activity known to belong to the closed run, only when it is later than `at`. */
  activityAt?: number
  /** Digest of the wait note that was closed; a different note is a new reason to show the task. */
  note?: string
}

export type Dismissals = Record<string, Dismissal>

export type DismissalStore = {
  entries: Dismissals
  /** `updatedAt` of the legacy state already merged; null when none has been merged yet. */
  legacyMergedAt: number | null
  /**
   * Upgrades only: when the old plugin first saw a task. Tasks that finished before it were never
   * on the user's board and stay off it. Null for new installs, and once retention passes it.
   */
  since: number | null
}

export function isWithinRetention(activityAt: number | null | undefined, now: number): boolean {
  return typeof activityAt === 'number' && Number.isFinite(activityAt) && now - activityAt <= RETENTION_MS
}

/** Finished tasks whose last activity is older than this are not shown. */
export function historyCutoff(now: number, since: number | null): number {
  return Math.max(now - RETENTION_MS, since ?? 0)
}

export function isWaitingFamily(status: NodeStatus): boolean {
  return status === 'waiting' || status === 'waiting_external'
}

/** Short stable digest (FNV-1a, 53 bits kept) so wait texts are compared without being stored. */
export function noteDigest(note: string | null | undefined): string {
  const mask = (1n << 64n) - 1n
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(note ?? '', 'utf8')) {
    hash = ((hash ^ BigInt(byte)) * 0x100000001b3n) & mask
  }
  return (hash >> 11n).toString(36)
}

/** Activity newer than this did not belong to the closed run. */
export function dismissalBaseline(entry: Dismissal): number {
  return Math.max(entry.at, entry.activityAt ?? 0)
}

export function makeDismissal(
  at: number,
  status: NodeStatus,
  waitNote: string | null | undefined,
  activityAt?: number | null,
): Dismissal {
  const entry: Dismissal = { at, status }
  if (typeof activityAt === 'number' && Number.isFinite(activityAt) && activityAt > at) entry.activityAt = activityAt
  if (isWaitingFamily(status)) entry.note = noteDigest(waitNote)
  return entry
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

// ---------------------------------------------------------------------------
// Storage encoding: entries are grouped by node kind (so ids carry no prefix) and the common
// "closed when finished" record is just its timestamp.

const STATUS_CODES: Record<NodeStatus, string> = {
  working: 'r', waiting: 'w', waiting_external: 'x', queued: 'q', done: 'd',
}
const CODE_STATUSES = new Map(Object.entries(STATUS_CODES).map(([status, code]) => [code, status as NodeStatus]))
const NODE_ID = /^(bot|session|worker):(.+)$/

export function serializeDismissals(store: DismissalStore): Record<string, unknown> {
  const groups: Record<string, Record<string, unknown>> = {}
  for (const [id, entry] of Object.entries(store.entries)) {
    const match = NODE_ID.exec(id)
    if (!match) continue
    const group = groups[match[1]] ??= {}
    if (entry.status === 'done' && entry.activityAt === undefined) group[match[2]] = entry.at
    else {
      const tuple: unknown[] = [entry.at, STATUS_CODES[entry.status], entry.activityAt ?? 0, entry.note ?? '']
      while (tuple.length > 2 && !tuple.at(-1)) tuple.pop()
      group[match[2]] = tuple
    }
  }
  return { version: DISMISSALS_VERSION, legacyMergedAt: store.legacyMergedAt, since: store.since, closed: groups }
}

/** Returns null when the value is missing or not a store this version understands. */
export function parseDismissals(raw: unknown): DismissalStore | null {
  const value = record(raw)
  const closed = record(value?.closed)
  if (!value || !closed || value.version !== DISMISSALS_VERSION) return null
  const entries: Dismissals = {}
  for (const [kind, group] of Object.entries(closed)) {
    for (const [key, item] of Object.entries(record(group) ?? {})) {
      const id = `${kind}:${key}`
      if (!NODE_ID.test(id)) continue
      const tuple = Array.isArray(item) ? item : [item, 'd']
      const at = finite(tuple[0])
      const status = CODE_STATUSES.get(String(tuple[1]))
      if (at === null || !status) continue
      const entry: Dismissal = { at, status }
      const activityAt = finite(tuple[2])
      if (activityAt !== null) entry.activityAt = activityAt
      if (typeof tuple[3] === 'string' && tuple[3]) entry.note = tuple[3]
      entries[id] = entry
    }
  }
  const merged = value.legacyMergedAt
  return {
    entries,
    legacyMergedAt: typeof merged === 'number' && Number.isFinite(merged) ? merged : null,
    since: finite(value.since),
  }
}

// ---------------------------------------------------------------------------
// Migration from the legacy whole-board state

const STATUSES = new Set<string>(Object.keys(STATUS_CODES))

// Reads the closing records out of a legacy state. Nodes hidden only through a closed ancestor
// get a record of their own, because the new board no longer remembers which nodes it had seen.
export function readLegacyDismissals(
  raw: unknown,
): { entries: Dismissals; updatedAt: number; since: number | null } | null {
  const state = record(raw)
  const dismissed = record(state?.dismissed)
  if (!state || !dismissed || state.version !== 1) return null
  const nodes = record(state.nodes) ?? {}

  const convert = (id: string, value: unknown): Dismissal | null => {
    const entry = record(value)
    const at = finite(entry ? entry.at : value)
    if (at === null) return null
    const node = record(nodes[id])
    const nodeStatus = STATUSES.has(String(node?.status)) ? node?.status as NodeStatus : null
    const ownStatus = STATUSES.has(String(entry?.status)) ? entry?.status as NodeStatus : null
    let status = nodeStatus ?? ownStatus ?? 'done'
    // A timestamp-only record of a task that finished after it was closed: it was still running.
    if (!ownStatus && nodeStatus === 'done' && (finite(node?.finishedAt) ?? 0) > at) status = 'working'
    // Closed while running and not yet settled by the old plugin: settle it here instead.
    if (ownStatus === 'working') status = 'working'
    return makeDismissal(at, status, typeof node?.waitNote === 'string' ? node.waitNote : null, finite(entry?.activityAt))
  }

  const entries: Dismissals = {}
  for (const [id, value] of Object.entries(dismissed)) {
    if (!NODE_ID.test(id)) continue
    const entry = convert(id, value)
    if (entry) entries[id] = entry
  }
  for (const id of Object.keys(nodes)) {
    if (entries[id] || !NODE_ID.test(id)) continue
    const seen = new Set<string>([id])
    let parent = record(nodes[id])?.parentId
    while (typeof parent === 'string' && !seen.has(parent)) {
      seen.add(parent)
      if (entries[parent]) {
        const entry = convert(id, entries[parent].at)
        if (entry) entries[id] = entry
        break
      }
      parent = record(nodes[parent])?.parentId
    }
  }
  const updatedAt = finite(state.updatedAt) ?? 0
  let since: number | null = null
  for (const node of Object.values(nodes)) {
    const seenAt = finite(record(node)?.firstSeenAt)
    // A task cannot have been seen after the state was last saved.
    if (seenAt !== null && seenAt <= updatedAt) since = Math.min(since ?? seenAt, seenAt)
  }
  return { entries, updatedAt, since }
}

// Merges legacy closings once per legacy state. Repeating it is a no-op; if the user rolled back,
// closed more tasks and upgraded again, only closings made since the previous merge are added.
// `since` is set by the first merge alone.
export function mergeLegacyDismissals(store: DismissalStore, raw: unknown): { store: DismissalStore; changed: boolean } {
  const legacy = readLegacyDismissals(raw)
  if (!legacy) return { store, changed: false }
  const mergedAt = store.legacyMergedAt
  if (mergedAt !== null && legacy.updatedAt <= mergedAt) return { store, changed: false }
  const entries = { ...store.entries }
  for (const [id, entry] of Object.entries(legacy.entries)) {
    if (mergedAt !== null && entry.at <= mergedAt) continue
    if (!entries[id] || entries[id].at < entry.at) entries[id] = entry
  }
  const since = mergedAt === null ? legacy.since : store.since
  return { store: { entries, legacyMergedAt: legacy.updatedAt, since }, changed: true }
}
