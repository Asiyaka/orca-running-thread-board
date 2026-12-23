// The board's state machine: reconcile observed active work into tracked nodes, derive
// finished roots, build the panel view, and apply dismissals (hide-only, never touches Orca).
import type {
  BoardSnapshot,
  BoardStats,
  BoardViewNode,
  NodeKind,
  NodeStatus,
  WaitItemTarget,
} from './protocol.ts'
import type {
  Observation,
  ObservedSession,
  ObservedWorker,
  WorkerHint,
} from './collector.ts'
import { agentModelLabel, botAvatarColor, botInitial } from './collector.ts'

export const STORAGE_KEY = 'board.state.v1'
export const STATE_VERSION = 1
export const MAX_TOMBSTONE_AGE_MS = 30 * 24 * 60 * 60 * 1000
export const MAX_FINISHED_NODES = 200
export const MAX_STORED_NODES = 500
/** Hard UTF-8 JSON byte budget for the persisted storage value (Orca cap is 262144). */
export const MAX_STORAGE_VALUE_BYTES = 200_000
export const PSEUDO_ROOT_ID = 'pseudo:workspaces'

export type StoredNode = {
  id: string
  kind: NodeKind
  parentId: string | null
  name: string
  status: NodeStatus
  waitNote: string | null
  waitItem?: WaitItemTarget | null
  where: string | null
  agentLabel: string | null
  /** Real task/session creation time used for stable chronological ordering. */
  createdAt: number
  /** Latest observed session activity time (epoch ms), never erased by missing reads. */
  activityAt: number | null
  startedAt: number | null
  finishedAt: number | null
  durationSec: number | null
  firstSeenAt: number
  active: boolean
  botId: string | null
  botName: string | null
  chatId: string | null
  chatHome: boolean
  orcaSessionId: string | null
  worktreeId: string | null
  terminalId: string | null
  dispatchId: string | null
  taskId: string | null
  runId: string | null
  taskTitle: string | null
  creatorSessionId: string | null
  creatorDispatchId: string | null
  assigneeSessionId: string | null
  lineageFetched: boolean
  source: string | null
}

export type DismissedEntry = {
  /** Dismissal time (epoch ms); also used for 30-day tombstone pruning. */
  at: number
  /** Node status captured at dismissal (legacy numeric entries infer from node state). */
  status: NodeStatus | null
  /** Session activity timestamp captured at dismissal (legacy entries default to at). */
  activityAt: number | null
}

export type BoardState = {
  version: number
  nodes: Record<string, StoredNode>
  dismissed: Record<string, DismissedEntry>
  updatedAt: number
}

export type DismissResult = {
  state: BoardState
  changed: boolean
  error?: string
  message?: string
  hidden?: string[]
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

export function createEmptyState(now = 0): BoardState {
  return { version: STATE_VERSION, nodes: {}, dismissed: {}, updatedAt: now }
}

const KINDS = new Set<NodeKind>(['bot', 'pseudo', 'session', 'worker'])
const STATUSES = new Set<NodeStatus>(['working', 'waiting', 'waiting_external', 'queued', 'done'])

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function normalizeWaitItem(value: unknown): WaitItemTarget | null {
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  const botId = nullableString(record.botId)
  const number = record.number
  if (!botId || typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null
  return { botId, number }
}

function normalizeStoredNode(raw: unknown, fallbackNow: number, key?: string): StoredNode | null {
  if (!raw || typeof raw !== 'object') return null
  const value = raw as Record<string, unknown>
  const id = nullableString(value.id) ?? nullableString(key)
  const kind = value.kind as NodeKind
  if (!id || !KINDS.has(kind)) return null
  const hasField = (field: string): boolean => Object.prototype.hasOwnProperty.call(value, field)
  let orcaSessionId = nullableString(value.orcaSessionId)
  if (!hasField('orcaSessionId') && kind === 'session' && id.startsWith('session:')) {
    orcaSessionId = nullableString(id.slice('session:'.length))
  }
  let dispatchId = nullableString(value.dispatchId)
  if (!hasField('dispatchId') && kind === 'worker' && id.startsWith('worker:')) {
    dispatchId = nullableString(id.slice('worker:'.length))
  }
  let botId = nullableString(value.botId)
  if (!hasField('botId') && kind === 'bot' && id.startsWith('bot:')) {
    botId = nullableString(id.slice('bot:'.length))
  }
  const status = STATUSES.has(value.status as NodeStatus) ? (value.status as NodeStatus) : 'done'
  const firstSeenAt = typeof value.firstSeenAt === 'number' && Number.isFinite(value.firstSeenAt)
    ? value.firstSeenAt
    : fallbackNow
  const startedAt = typeof value.startedAt === 'number' && Number.isFinite(value.startedAt) ? value.startedAt : null
  // Old persisted state has no createdAt: migrate to startedAt/firstSeenAt fallback.
  const createdAt = typeof value.createdAt === 'number' && Number.isFinite(value.createdAt) && value.createdAt > 0
    ? value.createdAt
    : (startedAt && startedAt > 0 ? startedAt : firstSeenAt)
  const activityAt = typeof value.activityAt === 'number' && Number.isFinite(value.activityAt) && value.activityAt > 0
    ? value.activityAt
    : null
  return {
    id,
    kind,
    parentId: nullableString(value.parentId),
    name: nullableString(value.name) ?? id,
    status,
    waitNote: nullableString(value.waitNote),
    waitItem: normalizeWaitItem(value.waitItem),
    where: nullableString(value.where),
    agentLabel: nullableString(value.agentLabel),
    createdAt,
    activityAt,
    startedAt,
    finishedAt: typeof value.finishedAt === 'number' && Number.isFinite(value.finishedAt) ? value.finishedAt : null,
    durationSec: typeof value.durationSec === 'number' && Number.isFinite(value.durationSec) ? value.durationSec : null,
    firstSeenAt,
    active: value.active === true,
    botId,
    botName: nullableString(value.botName),
    chatId: nullableString(value.chatId),
    chatHome: value.chatHome === true,
    orcaSessionId,
    worktreeId: nullableString(value.worktreeId),
    terminalId: nullableString(value.terminalId),
    dispatchId,
    taskId: nullableString(value.taskId),
    runId: nullableString(value.runId),
    taskTitle: nullableString(value.taskTitle),
    creatorSessionId: nullableString(value.creatorSessionId),
    creatorDispatchId: nullableString(value.creatorDispatchId),
    assigneeSessionId: nullableString(value.assigneeSessionId),
    lineageFetched: value.lineageFetched === true,
    source: nullableString(value.source),
  }
}

function inferLegacyDismissedStatus(node: StoredNode | undefined, at: number): NodeStatus | null {
  if (!node) return null
  // If a legacy hidden node was working/queued when dismissed and finished
  // later, its status is now done but the finish time is after dismissal: keep
  // the baseline as working so later completion does not count as new activity.
  if (node.status === 'done' && node.finishedAt != null && node.finishedAt > at) return 'working'
  return node.status
}

function serializeNodeForStorage(node: StoredNode, key: string): Record<string, unknown> {
  const out: Record<string, unknown> = {
    kind: node.kind,
    status: node.status,
  }
  if (node.id !== key) out.id = node.id
  if (node.name) out.name = node.name
  if (node.parentId) out.parentId = node.parentId
  if (node.waitNote) out.waitNote = node.waitNote
  if (node.waitItem) out.waitItem = { botId: node.waitItem.botId, number: node.waitItem.number }
  if (node.where) out.where = node.where
  if (node.agentLabel) out.agentLabel = node.agentLabel
  const startedAtUsable = typeof node.startedAt === 'number' && Number.isFinite(node.startedAt) && node.startedAt > 0
  const canOmitCreatedAt = (startedAtUsable && node.createdAt === node.startedAt)
    || (!startedAtUsable && node.createdAt === node.firstSeenAt)
  if (!canOmitCreatedAt) out.createdAt = node.createdAt
  if (node.activityAt != null) out.activityAt = node.activityAt
  if (node.startedAt != null) out.startedAt = node.startedAt
  if (node.finishedAt != null) out.finishedAt = node.finishedAt
  if (node.durationSec != null) out.durationSec = node.durationSec
  out.firstSeenAt = node.firstSeenAt
  if (node.active) out.active = true
  const botIdDerived = node.kind === 'bot' && node.botId && node.id === `bot:${node.botId}`
  if (node.botId && !botIdDerived) out.botId = node.botId
  if (node.botName) out.botName = node.botName
  if (node.chatId) out.chatId = node.chatId
  if (node.chatHome) out.chatHome = true
  const sessionIdDerived = node.kind === 'session' && node.orcaSessionId
    && node.id === `session:${node.orcaSessionId}`
  if (node.orcaSessionId && !sessionIdDerived) out.orcaSessionId = node.orcaSessionId
  if (node.worktreeId) out.worktreeId = node.worktreeId
  if (node.terminalId) out.terminalId = node.terminalId
  const dispatchIdDerived = node.kind === 'worker' && node.dispatchId
    && node.id === `worker:${node.dispatchId}`
  if (node.dispatchId && !dispatchIdDerived) out.dispatchId = node.dispatchId
  if (node.taskId) out.taskId = node.taskId
  if (node.runId) out.runId = node.runId
  if (node.taskTitle) out.taskTitle = node.taskTitle
  if (node.creatorSessionId) out.creatorSessionId = node.creatorSessionId
  if (node.creatorDispatchId) out.creatorDispatchId = node.creatorDispatchId
  if (node.assigneeSessionId) out.assigneeSessionId = node.assigneeSessionId
  if (node.lineageFetched) out.lineageFetched = true
  if (node.source) out.source = node.source
  return out
}

// Compact storage encoding: omits default/null/false fields and id fields that can be
// reconstructed from the map key / node id. loadState accepts both this and the old
// verbose shape (and old legacy numeric dismissed entries).
export function serializeStateForStorage(state: BoardState): Record<string, unknown> {
  const nodes: Record<string, unknown> = {}
  for (const [key, node] of Object.entries(state.nodes)) {
    nodes[key] = serializeNodeForStorage(node, key)
  }
  const dismissed: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(state.dismissed)) {
    const out: Record<string, unknown> = { at: entry.at }
    if (entry.status != null) out.status = entry.status
    if (entry.activityAt != null) out.activityAt = entry.activityAt
    dismissed[key] = out
  }
  return {
    version: STATE_VERSION,
    nodes,
    dismissed,
    updatedAt: state.updatedAt,
  }
}

export function storageValueBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

export function loadState(raw: unknown, now = 0): BoardState {
  if (!raw || typeof raw !== 'object') return createEmptyState(now)
  const record = raw as Record<string, unknown>
  if (record.version !== STATE_VERSION) return createEmptyState(now)
  const nodesRaw = record.nodes
  if (!nodesRaw || typeof nodesRaw !== 'object') return createEmptyState(now)
  const nodes: Record<string, StoredNode> = {}
  for (const [key, value] of Object.entries(nodesRaw as Record<string, unknown>)) {
    const node = normalizeStoredNode(value, now, key)
    if (node) nodes[key] = node
  }
  const dismissed: Record<string, DismissedEntry> = {}
  if (record.dismissed && typeof record.dismissed === 'object') {
    for (const [key, value] of Object.entries(record.dismissed as Record<string, unknown>)) {
      let at: number | null = null
      let status: NodeStatus | null = null
      let activityAt: number | null = null
      let legacy = false
      if (typeof value === 'number' && Number.isFinite(value)) {
        at = value
        legacy = true
      } else if (value && typeof value === 'object') {
        const entry = value as Record<string, unknown>
        if (typeof entry.at === 'number' && Number.isFinite(entry.at)) at = entry.at
        if (STATUSES.has(entry.status as NodeStatus)) status = entry.status as NodeStatus
        if (typeof entry.activityAt === 'number' && Number.isFinite(entry.activityAt) && entry.activityAt > 0) {
          activityAt = entry.activityAt
        }
      }
      if (at === null) continue
      if (status === null) status = inferLegacyDismissedStatus(nodes[key], at)
      if (activityAt === null && legacy) activityAt = at
      dismissed[key] = { at, status, activityAt }
    }
  }
  return {
    version: STATE_VERSION,
    nodes,
    dismissed,
    updatedAt: typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : now,
  }
}

function makeNode(partial: Partial<StoredNode> & { id: string; kind: NodeKind; name: string }): StoredNode {
  const node: StoredNode = {
    parentId: null,
    status: 'working',
    waitNote: null,
    waitItem: null,
    where: null,
    agentLabel: null,
    createdAt: 0,
    activityAt: null,
    startedAt: null,
    finishedAt: null,
    durationSec: null,
    firstSeenAt: 0,
    active: false,
    botId: null,
    botName: null,
    chatId: null,
    chatHome: false,
    orcaSessionId: null,
    worktreeId: null,
    terminalId: null,
    dispatchId: null,
    taskId: null,
    runId: null,
    taskTitle: null,
    creatorSessionId: null,
    creatorDispatchId: null,
    assigneeSessionId: null,
    lineageFetched: false,
    source: null,
    ...partial,
  }
  if (!(typeof node.createdAt === 'number' && Number.isFinite(node.createdAt) && node.createdAt > 0)) {
    node.createdAt = (typeof node.startedAt === 'number' && Number.isFinite(node.startedAt) && node.startedAt > 0)
      ? node.startedAt
      : node.firstSeenAt
  }
  return node
}

function creationTime(node: StoredNode): number {
  if (typeof node.createdAt === 'number' && Number.isFinite(node.createdAt) && node.createdAt > 0) {
    return node.createdAt
  }
  if (typeof node.startedAt === 'number' && Number.isFinite(node.startedAt) && node.startedAt > 0) {
    return node.startedAt
  }
  return Number.isFinite(node.firstSeenAt) ? node.firstSeenAt : 0
}

function compareNodes(a: StoredNode, aKey: number, b: StoredNode, bKey: number): number {
  const keyDiff = aKey - bKey
  if (keyDiff !== 0) return keyDiff
  const seenDiff = a.firstSeenAt - b.firstSeenAt
  if (seenDiff !== 0) return seenDiff
  const idDiff = a.id.localeCompare(b.id)
  if (idDiff !== 0) return idDiff
  return a.name.localeCompare(b.name)
}

function earliestDescendantCreation(
  state: BoardState,
  rootId: string,
  children: Map<string, StoredNode[]>,
): number | null {
  let min: number | null = null
  const seen = new Set<string>()
  const visit = (id: string): void => {
    if (seen.has(id)) return
    seen.add(id)
    for (const child of children.get(id) ?? []) {
      if (child.kind === 'session' || child.kind === 'worker') {
        const at = creationTime(child)
        if (Number.isFinite(at) && at > 0) min = min === null ? at : Math.min(min, at)
      }
      visit(child.id)
    }
  }
  visit(rootId)
  return min
}

function rootOrderKey(state: BoardState, node: StoredNode, children: Map<string, StoredNode[]>): number {
  const own = creationTime(node)
  const descendant = earliestDescendantCreation(state, node.id, children)
  if (descendant !== null && (own <= 0 || descendant < own)) return descendant
  return own
}

function computedDuration(startedAt: number | null, firstSeenAt: number, finishedAt: number): number {
  const start = startedAt ?? firstSeenAt
  return Math.max(0, Math.round((finishedAt - start) / 1000))
}

function childrenOf(state: BoardState): Map<string, StoredNode[]> {
  const map = new Map<string, StoredNode[]>()
  for (const node of Object.values(state.nodes)) {
    if (!node.parentId) continue
    const list = map.get(node.parentId) ?? []
    list.push(node)
    map.set(node.parentId, list)
  }
  return map
}

function addSubtreeIds(state: BoardState, rootId: string, out: string[]): void {
  const children = childrenOf(state)
  const visit = (id: string): void => {
    out.push(id)
    for (const child of children.get(id) ?? []) visit(child.id)
  }
  visit(rootId)
}

function pruneTombstones(state: BoardState, now: number): void {
  for (const [id, entry] of Object.entries(state.dismissed)) {
    const at = entry?.at
    if (typeof at !== 'number' || !Number.isFinite(at) || now - at > MAX_TOMBSTONE_AGE_MS) {
      delete state.dismissed[id]
      // Hidden nodes stay in state.nodes so their state keeps updating while
      // hidden; once the tombstone ages out, drop the hidden node too so it
      // cannot reappear as a stale ghost.
      delete state.nodes[id]
    }
  }
}

function pruneEmptyRoots(state: BoardState): void {
  const parents = new Set<string>()
  for (const node of Object.values(state.nodes)) {
    if (node.parentId) parents.add(node.parentId)
  }
  for (const node of Object.values(state.nodes)) {
    if ((node.kind === 'bot' || node.kind === 'pseudo') && !parents.has(node.id)) {
      delete state.nodes[node.id]
    }
  }
}

function removeOrphans(state: BoardState): void {
  let changed = true
  while (changed) {
    changed = false
    for (const node of Object.values(state.nodes)) {
      if (node.kind === 'bot' || node.kind === 'pseudo') continue
      if (!node.parentId || !state.nodes[node.parentId]) {
        delete state.nodes[node.id]
        changed = true
      }
    }
  }
}

function enforceCaps(state: BoardState): void {
  const nonRoots = (): StoredNode[] => Object.values(state.nodes)
    .filter((node) => node.kind === 'session' || node.kind === 'worker')
  const finishedCount = (): number => nonRoots().filter((node) => node.status === 'done').length
  const children = childrenOf(state)
  const removeSubtree = (id: string): void => {
    const remove = (nodeId: string): void => {
      for (const child of children.get(nodeId) ?? []) remove(child.id)
      delete state.nodes[nodeId]
    }
    remove(id)
  }
  // Finished sessions drop as whole subtrees, oldest first.
  while (finishedCount() > MAX_FINISHED_NODES) {
    const candidates = Object.values(state.nodes)
      .filter((node) => node.kind === 'session' && node.status === 'done')
      .sort((a, b) => (a.finishedAt ?? a.firstSeenAt) - (b.finishedAt ?? b.firstSeenAt))
    if (candidates.length === 0) break
    removeSubtree(candidates[0].id)
  }
  // Done workers under still-active sessions are also capped.
  while (Object.keys(state.nodes).length > MAX_STORED_NODES) {
    const candidates = Object.values(state.nodes)
      .filter((node) => node.kind === 'worker' && node.status === 'done')
      .sort((a, b) => (a.finishedAt ?? a.firstSeenAt) - (b.finishedAt ?? b.firstSeenAt))
    if (candidates.length === 0) break
    removeSubtree(candidates[0].id)
  }
  pruneEmptyRoots(state)
}

export type StorageFitResult = {
  state: BoardState
  value: Record<string, unknown>
  bytes: number
  /** Node ids evicted (oldest finished first) to fit the storage budget. */
  evicted: string[]
  /** Number of stale/orphaned tombstones pruned while fitting. */
  prunedTombstones: number
  /** True when metadata/strings had to be trimmed after all finished data was evicted. */
  trimmed: boolean
}

function storageNodeIsProtected(node: StoredNode): boolean {
  return node.active === true
    || node.status === 'working'
    || node.status === 'waiting'
    || node.status === 'waiting_external'
    || node.status === 'queued'
}

function truncateText(value: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  if (maxChars <= 1) return chars.slice(0, maxChars).join('')
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

function recomputeRootOrderAnchors(state: BoardState): void {
  const children = childrenOf(state)
  for (const root of Object.values(state.nodes)) {
    if (root.kind !== 'bot' && root.kind !== 'pseudo') continue
    const descendantMin = earliestDescendantCreation(state, root.id, children)
    if (descendantMin !== null) root.createdAt = descendantMin
  }
}

function trimNodeStrings(state: BoardState, maxChars: number): void {
  for (const node of Object.values(state.nodes)) {
    if (node.name) node.name = truncateText(node.name, maxChars)
    if (maxChars <= 0) {
      node.where = null
      node.agentLabel = null
      node.waitNote = null
      node.taskTitle = null
      node.source = null
      node.botName = null
    } else {
      const trim = (value: string | null): string | null => value ? truncateText(value, maxChars) : null
      node.where = trim(node.where)
      node.agentLabel = trim(node.agentLabel)
      node.waitNote = trim(node.waitNote)
      node.taskTitle = trim(node.taskTitle)
      node.source = trim(node.source)
      node.botName = trim(node.botName)
    }
  }
}

function stripOptionalNodeMetadata(state: BoardState, minimal: boolean): void {
  for (const node of Object.values(state.nodes)) {
    node.where = null
    node.agentLabel = null
    node.taskTitle = null
    node.source = null
    node.terminalId = null
    node.runId = null
    node.taskId = null
    node.creatorDispatchId = null
    node.assigneeSessionId = null
    node.lineageFetched = false
    if (minimal) {
      node.name = ''
      node.waitNote = null
      node.botName = null
      node.worktreeId = null
      node.chatHome = false
      node.durationSec = null
      node.finishedAt = null
    }
  }
}

// Fits a board state into Orca's storage value budget. Normal state only pays for compact
// serialization; when over budget, deterministically evicts oldest finished subtrees/workers
// first (never live/waiting/queued nodes or their ancestors/dismissals), then prunes stale
// tombstones, and only in pathological cases trims metadata while keeping live nodes.
export function fitStateToStorageBudget(
  inputState: BoardState,
  now: number,
  maxBytes = MAX_STORAGE_VALUE_BYTES,
): StorageFitResult {
  let value = serializeStateForStorage(inputState)
  let bytes = storageValueBytes(value)
  if (bytes <= maxBytes) {
    return { state: inputState, value, bytes, evicted: [], prunedTombstones: 0, trimmed: false }
  }

  const working = clone(inputState)
  const evicted: string[] = []
  let prunedTombstones = 0
  let trimmed = false

  const addSubtree = (id: string, children: Map<string, StoredNode[]>, seen: Set<string>, out: string[]): void => {
    if (seen.has(id) || !working.nodes[id]) return
    seen.add(id)
    out.push(id)
    for (const child of children.get(id) ?? []) addSubtree(child.id, children, seen, out)
  }

  // Stale/orphaned tombstones go first (keep protected hidden nodes/tombstones).
  {
    const children = childrenOf(working)
    const memo = new Map<string, boolean>()
    const subtreeProtected = (id: string): boolean => {
      const cached = memo.get(id)
      if (cached !== undefined) return cached
      const node = working.nodes[id]
      let live = node ? storageNodeIsProtected(node) : false
      if (!live) {
        for (const child of children.get(id) ?? []) {
          if (subtreeProtected(child.id)) {
            live = true
            break
          }
        }
      }
      memo.set(id, live)
      return live
    }
    for (const [id, entry] of Object.entries(working.dismissed)) {
      const node = working.nodes[id]
      const at = entry?.at
      if (!node) {
        if (Object.prototype.hasOwnProperty.call(working.dismissed, id)) {
          delete working.dismissed[id]
          prunedTombstones += 1
        }
        continue
      }
      const stale = typeof at !== 'number' || !Number.isFinite(at) || now - at > MAX_TOMBSTONE_AGE_MS
      if (!stale || subtreeProtected(id)) continue
      const removed: string[] = []
      addSubtree(id, children, new Set(), removed)
      for (const removedId of removed) {
        delete working.nodes[removedId]
        delete working.dismissed[removedId]
      }
      prunedTombstones += 1
    }
    // Drop non-root orphans if any stale cleanup detached them.
    removeOrphans(working)
    pruneEmptyRoots(working)
    if (prunedTombstones > 0) recomputeRootOrderAnchors(working)
    value = serializeStateForStorage(working)
    bytes = storageValueBytes(value)
  }

  if (bytes > maxBytes) {
    const children = childrenOf(working)
    const memo = new Map<string, boolean>()
    const subtreeProtected = (id: string): boolean => {
      const cached = memo.get(id)
      if (cached !== undefined) return cached
      const node = working.nodes[id]
      let live = node ? storageNodeIsProtected(node) : false
      if (!live) {
        for (const child of children.get(id) ?? []) {
          if (subtreeProtected(child.id)) {
            live = true
            break
          }
        }
      }
      memo.set(id, live)
      return live
    }
    const candidates = Object.values(working.nodes)
      .filter((node) => (node.kind === 'session' || node.kind === 'worker')
        && node.status === 'done'
        && !node.active
        && !subtreeProtected(node.id))
      .map((node) => ({
        id: node.id,
        score: node.finishedAt ?? node.firstSeenAt ?? 0,
        createdAt: creationTime(node),
      }))
      .sort((a, b) => a.score - b.score || a.createdAt - b.createdAt || a.id.localeCompare(b.id))

    for (const candidate of candidates) {
      if (bytes <= maxBytes) break
      if (!working.nodes[candidate.id]) continue
      // Evict finished session subtrees / done worker subtrees, oldest first.
      const removed: string[] = []
      addSubtree(candidate.id, children, new Set(), removed)
      for (const removedId of removed) {
        delete working.nodes[removedId]
        delete working.dismissed[removedId]
      }
      evicted.push(...removed)
      const beforePrune = new Set(Object.keys(working.nodes))
      pruneEmptyRoots(working)
      for (const id of beforePrune) {
        if (!working.nodes[id]) evicted.push(id)
      }
      value = serializeStateForStorage(working)
      bytes = storageValueBytes(value)
    }
    if (evicted.length > 0) {
      recomputeRootOrderAnchors(working)
      value = serializeStateForStorage(working)
      bytes = storageValueBytes(value)
    }
  }

  // Pathological fallback: all finished data is gone but still over budget (typically
  // huge display strings on live nodes). Trim metadata while keeping live nodes.
  const applyFallback = (mutate: () => void): void => {
    if (bytes <= maxBytes) return
    mutate()
    trimmed = true
    value = serializeStateForStorage(working)
    bytes = storageValueBytes(value)
  }
  for (const maxChars of [160, 80, 40, 16]) {
    applyFallback(() => trimNodeStrings(working, maxChars))
    if (bytes <= maxBytes) break
  }
  applyFallback(() => trimNodeStrings(working, 0))
  applyFallback(() => stripOptionalNodeMetadata(working, false))
  applyFallback(() => stripOptionalNodeMetadata(working, true))

  // Absolute last resort for pathological inputs with huge ids/counts: drop oldest
  // protected non-root subtrees until the value fits. This never runs for normal states.
  if (bytes > maxBytes) {
    pruneEmptyRoots(working)
    value = serializeStateForStorage(working)
    bytes = storageValueBytes(value)
  }
  if (bytes > maxBytes) {
    const children = childrenOf(working)
    const candidates = Object.values(working.nodes)
      .filter((node) => node.kind === 'session' || node.kind === 'worker')
      .map((node) => ({ id: node.id, score: node.finishedAt ?? node.firstSeenAt ?? 0, createdAt: creationTime(node) }))
      .sort((a, b) => a.score - b.score || a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    for (const candidate of candidates) {
      if (bytes <= maxBytes) break
      if (!working.nodes[candidate.id]) continue
      const removed: string[] = []
      addSubtree(candidate.id, children, new Set(), removed)
      for (const removedId of removed) {
        delete working.nodes[removedId]
        delete working.dismissed[removedId]
      }
      evicted.push(...removed)
      const beforePrune = new Set(Object.keys(working.nodes))
      pruneEmptyRoots(working)
      for (const id of beforePrune) {
        if (!working.nodes[id]) evicted.push(id)
      }
      trimmed = true
      value = serializeStateForStorage(working)
      bytes = storageValueBytes(value)
    }
    if (evicted.length > 0) recomputeRootOrderAnchors(working)
    value = serializeStateForStorage(working)
    bytes = storageValueBytes(value)
  }

  return { state: working, value, bytes, evicted, prunedTombstones, trimmed }
}

function clearDismissPath(state: BoardState, nodeId: string, now: number): void {
  let current: StoredNode | undefined = state.nodes[nodeId]
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (state.dismissed[current.id] !== undefined) delete state.dismissed[current.id]
    current = current.parentId ? state.nodes[current.parentId] : undefined
  }
}

function isWaitingFamily(status: NodeStatus): boolean {
  return status === 'waiting' || status === 'waiting_external'
}

// Transition table for hidden nodes (compared against the previous stored
// state, so repeated identical refreshes never revive a closed node):
// - done -> any active status: revive (new run)
// - waiting / waiting_external / queued -> working: revive (resumed running)
// - waiting family -> waiting family with a changed wait note: revive (new item/reason)
// - session dismissed while non-running (waiting/waiting_external/done) with
//   observed activityAt newer than the dismissal baseline: revive (new message/reply)
// - working -> done, working -> waiting/waiting_external, waiting -> done, queued -> done: stay hidden
function shouldReviveHiddenNode(prev: StoredNode, next: StoredNode): boolean {
  if (prev.status === next.status) {
    if (!isWaitingFamily(prev.status)) return false
    return (prev.waitNote ?? '') !== (next.waitNote ?? '')
  }
  if (prev.status === 'done' && next.status !== 'done') return true
  if (next.status === 'working'
    && (prev.status === 'waiting' || prev.status === 'waiting_external' || prev.status === 'queued')) return true
  if (isWaitingFamily(prev.status) && isWaitingFamily(next.status)) {
    return (prev.waitNote ?? '') !== (next.waitNote ?? '')
  }
  return false
}

function effectiveDismissalEntry(state: BoardState, nodeId: string): DismissedEntry | null {
  let current: StoredNode | undefined = state.nodes[nodeId]
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const entry = state.dismissed[current.id]
    if (entry) return entry
    current = current.parentId ? state.nodes[current.parentId] : undefined
  }
  return state.dismissed[nodeId] ?? null
}

function shouldReviveHiddenSessionByActivity(
  entry: DismissedEntry | null,
  prev: StoredNode,
  next: StoredNode,
): boolean {
  if (!entry || next.kind !== 'session') return false
  const baselineStatus = entry.status ?? prev.status
  if (baselineStatus !== 'waiting' && baselineStatus !== 'waiting_external' && baselineStatus !== 'done') return false
  if (typeof next.activityAt !== 'number' || !Number.isFinite(next.activityAt) || next.activityAt <= 0) return false
  const baselineActivity = (typeof entry.activityAt === 'number' && Number.isFinite(entry.activityAt) && entry.activityAt > 0)
    ? entry.activityAt
    : entry.at
  return next.activityAt > baselineActivity
}

function hasDismissedPath(state: BoardState, nodeId: string): boolean {
  let current: StoredNode | undefined = state.nodes[nodeId]
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (state.dismissed[current.id] !== undefined) return true
    current = current.parentId ? state.nodes[current.parentId] : undefined
  }
  return state.dismissed[nodeId] !== undefined
}

export type ReconcileResult = { state: BoardState; changed: boolean }

export function reconcile(state: BoardState, observation: Observation, now: number): ReconcileResult {
  const before = JSON.stringify({ nodes: state.nodes, dismissed: state.dismissed })
  const next = clone(state)
  next.version = STATE_VERSION

  const botsById = new Map(observation.bots.map((bot) => [bot.id, bot]))

  const ensureBotRoot = (botId: string, botName: string | null, fallbackChatId: string | null = null): StoredNode => {
    const id = `bot:${botId}`
    const meta = botsById.get(botId)
    const existing = next.nodes[id]
    if (existing && existing.kind === 'bot') {
      const name = meta?.name ?? botName ?? existing.name
      const chatId = meta?.homeChatId ?? existing.chatId ?? fallbackChatId ?? null
      if (existing.name !== name) existing.name = name
      if (chatId && existing.chatId !== chatId) existing.chatId = chatId
      if (existing.botId !== botId) existing.botId = botId
      if (existing.botName !== name) existing.botName = name
      return existing
    }
    const name = meta?.name ?? botName ?? `Bot ${botId.slice(0, 8)}`
    const node = makeNode({
      id,
      kind: 'bot',
      name,
      parentId: null,
      botId,
      botName: name,
      chatId: meta?.homeChatId ?? fallbackChatId ?? null,
      firstSeenAt: now,
      status: 'working',
      active: true,
    })
    next.nodes[id] = node
    return node
  }

  const ensurePseudoRoot = (): StoredNode => {
    const existing = next.nodes[PSEUDO_ROOT_ID]
    if (existing && existing.kind === 'pseudo') return existing
    const node = makeNode({
      id: PSEUDO_ROOT_ID,
      kind: 'pseudo',
      name: '直接工作区（非 Bot）',
      parentId: null,
      firstSeenAt: now,
      status: 'working',
      active: true,
    })
    next.nodes[PSEUDO_ROOT_ID] = node
    return node
  }

  const sessionAgentLabel = (
    session: Pick<ObservedSession, 'agent' | 'model'> | undefined,
    previous: string | null,
  ): string | null => {
    if (!session) return previous
    const next = agentModelLabel(session.agent, session.model)
    if (!next) return previous
    const hasModel = Boolean(session.model && session.model.trim())
    if (hasModel) return next
    // A temporarily unavailable DB/model lookup should not erase a model we
    // already persisted for the same session provider.
    if (session.agent && previous && previous.startsWith(`${session.agent} · `)) return previous
    return next
  }

  const updateSessionNode = (session: ObservedSession, node: StoredNode): void => {
    node.name = session.name
    node.where = session.where
    node.status = session.status
    node.waitNote = session.waitNote
    node.waitItem = session.waitItem ?? null
    node.botId = session.botId
    node.botName = session.botName
    node.chatId = session.chatId
    node.chatHome = session.chatHome
    node.orcaSessionId = session.orcaSessionId
    node.worktreeId = session.worktreeId
    node.agentLabel = sessionAgentLabel(session, node.agentLabel)
    if (typeof session.activityAt === 'number' && Number.isFinite(session.activityAt) && session.activityAt > 0) {
      node.activityAt = node.activityAt != null ? Math.max(node.activityAt, session.activityAt) : session.activityAt
    }
    node.source = node.source === 'worker' ? 'worker' : 'agent'
  }

  // 1. Plain active sessions.
  for (const session of observation.sessions) {
    const id = `session:${session.orcaSessionId}`
    const parentId = session.botId
      ? ensureBotRoot(session.botId, session.botName, session.chatId).id
      : ensurePseudoRoot().id
    const existing = next.nodes[id]
    const existingSession = existing && existing.kind === 'session' ? existing : null
    const wasDone = !existingSession || existingSession.status === 'done'
    const node = existingSession ?? makeNode({
      id,
      kind: 'session',
      name: session.name,
      firstSeenAt: now,
      startedAt: now,
      createdAt: session.createdAt ?? now,
      orcaSessionId: session.orcaSessionId,
    })
    node.parentId = parentId
    if (wasDone || node.startedAt == null) node.startedAt = now
    if (session.createdAt != null && Number.isFinite(session.createdAt)) node.createdAt = session.createdAt
    else if (!existingSession) node.createdAt = node.startedAt ?? node.firstSeenAt
    node.firstSeenAt = node.firstSeenAt || now
    node.active = true
    node.finishedAt = null
    node.durationSec = null
    node.source = 'agent'
    updateSessionNode(session, node)
    next.nodes[id] = node
  }

  // 2. Active workers: create/update records first, then resolve their parents.
  const activeWorkers = new Map<string, ObservedWorker>()
  for (const worker of observation.workers) {
    activeWorkers.set(worker.dispatchId, worker)
    const id = `worker:${worker.dispatchId}`
    const existing = next.nodes[id]
    const existingWorker = existing && existing.kind === 'worker' ? existing : null
    const wasDone = !existingWorker || existingWorker.status === 'done'
    const node = existingWorker ?? makeNode({
      id,
      kind: 'worker',
      name: worker.name,
      firstSeenAt: now,
      createdAt: worker.createdAt ?? worker.startedAt ?? now,
      dispatchId: worker.dispatchId,
    })
    if (node.startedAt == null || wasDone) node.startedAt = worker.startedAt ?? (wasDone ? now : node.startedAt)
    if (worker.createdAt != null && Number.isFinite(worker.createdAt)) node.createdAt = worker.createdAt
    else if (!existingWorker) node.createdAt = node.startedAt ?? node.firstSeenAt
    node.firstSeenAt = node.firstSeenAt || now
    node.name = worker.name
    node.status = worker.status
    node.waitNote = worker.waitNote
    node.waitItem = null
    node.agentLabel = worker.agentLabel
    node.worktreeId = worker.worktreeId
    node.terminalId = worker.terminalId
    node.dispatchId = worker.dispatchId
    node.taskId = worker.taskId
    node.runId = worker.runId
    node.taskTitle = worker.title
    node.creatorSessionId = worker.creatorSessionId
    node.creatorDispatchId = worker.creatorDispatchId
    node.assigneeSessionId = worker.assigneeSessionId
    node.lineageFetched = node.lineageFetched || Boolean(worker.creatorSessionId || worker.creatorDispatchId)
    node.active = true
    node.finishedAt = null
    node.durationSec = null
    node.source = 'oracle-worker'
    next.nodes[id] = node
  }

  const workerSessionId = (worker: ObservedWorker): string => worker.creatorSessionId ?? `unknown-${worker.dispatchId}`
  const earliestWorkerCreation = new Map<string, number>()
  for (const worker of observation.workers) {
    const sessionId = workerSessionId(worker)
    const at = worker.createdAt ?? worker.startedAt
    if (typeof at === 'number' && Number.isFinite(at) && at > 0) {
      const previous = earliestWorkerCreation.get(sessionId)
      if (previous === undefined || at < previous) earliestWorkerCreation.set(sessionId, at)
    }
  }

  const ensureSessionForWorker = (worker: ObservedWorker): StoredNode => {
    const sessionId = workerSessionId(worker)
    const id = `session:${sessionId}`
    const existing = next.nodes[id]
    if (existing && existing.kind === 'session') {
      const meta = observation.sessionMeta[sessionId]
      if (meta) {
        // Refresh metadata, but keep worker-derived startedAt / active state for later passes.
        if (meta.botId && meta.botName) {
          const root = ensureBotRoot(meta.botId, meta.botName, meta.chatId)
          if (existing.parentId !== root.id) existing.parentId = root.id
        }
        existing.name = meta.name
        existing.where = meta.where
        existing.botId = meta.botId
        existing.botName = meta.botName
        existing.chatId = meta.chatId
        existing.chatHome = meta.chatHome
        existing.worktreeId = meta.worktreeId
        existing.waitItem = meta.waitItem ?? null
        existing.agentLabel = sessionAgentLabel(meta, existing.agentLabel)
      }
      if (meta?.createdAt != null && Number.isFinite(meta.createdAt)) existing.createdAt = meta.createdAt
      if (meta?.activityAt != null && Number.isFinite(meta.activityAt) && meta.activityAt > 0) {
        existing.activityAt = existing.activityAt != null ? Math.max(existing.activityAt, meta.activityAt) : meta.activityAt
      }
      return existing
    }
    const meta = observation.sessionMeta[sessionId]
    const parentId = meta?.botId
      ? ensureBotRoot(meta.botId, meta.botName, meta.chatId).id
      : ensurePseudoRoot().id
    const startedAt = typeof worker.startedAt === 'number' && Number.isFinite(worker.startedAt)
      ? Math.min(worker.startedAt, now)
      : now
    const createdAt = (meta?.createdAt != null && Number.isFinite(meta.createdAt))
      ? meta.createdAt
      : (earliestWorkerCreation.get(sessionId) ?? startedAt)
    const node = makeNode({
      id,
      kind: 'session',
      name: meta?.name ?? `会话 ${sessionId.slice(0, 8)}`,
      parentId,
      status: 'working',
      waitNote: meta?.waitNote ?? null,
      waitItem: meta?.waitItem ?? null,
      where: meta?.where ?? 'workspace · 工作区',
      botId: meta?.botId ?? null,
      botName: meta?.botName ?? null,
      chatId: meta?.chatId ?? null,
      chatHome: meta?.chatHome ?? false,
      orcaSessionId: sessionId,
      worktreeId: meta?.worktreeId ?? null,
      agentLabel: sessionAgentLabel(meta, null),
      createdAt,
      activityAt: meta?.activityAt ?? null,
      startedAt,
      firstSeenAt: now,
      active: true,
      source: 'worker',
    })
    next.nodes[id] = node
    return node
  }

  for (const worker of observation.workers) {
    const node = next.nodes[`worker:${worker.dispatchId}`]
    if (!node) continue
    let parentId: string | null = null
    if (worker.creatorDispatchId && worker.creatorDispatchId !== worker.dispatchId) {
      const parentWorkerId = `worker:${worker.creatorDispatchId}`
      if (next.nodes[parentWorkerId]) parentId = parentWorkerId
    }
    if (!parentId) {
      const sessionNode = ensureSessionForWorker(worker)
      parentId = sessionNode.id
    }
    node.parentId = parentId
  }

  // 3. Determine which sessions have an active worker descendant.
  const sessionHasActiveWorker = new Set<string>()
  for (const worker of observation.workers) {
    let current = next.nodes[`worker:${worker.dispatchId}`]?.parentId ?? null
    const seen = new Set<string>()
    while (current && !seen.has(current)) {
      seen.add(current)
      const node = next.nodes[current]
      if (!node) break
      if (node.kind === 'session') sessionHasActiveWorker.add(node.id)
      current = node.parentId
    }
  }

  // 4. Workers not observed this pass are finished.
  for (const node of Object.values(next.nodes)) {
    if (node.kind !== 'worker') continue
    const observed = node.dispatchId ? activeWorkers.get(node.dispatchId) : undefined
    if (observed) {
      node.active = true
      node.status = observed.status
      node.waitNote = observed.waitNote
      node.waitItem = null
      node.finishedAt = null
      node.durationSec = null
      continue
    }
    if (node.active || node.status !== 'done') {
      node.active = false
      node.status = 'done'
      node.waitNote = null
      node.waitItem = null
      node.finishedAt = node.finishedAt ?? now
      node.durationSec = node.durationSec ?? computedDuration(node.startedAt, node.firstSeenAt, node.finishedAt)
    }
  }

  // 5. Sessions: active with own agent OR with an active worker descendant.
  const observedSessions = new Map(observation.sessions.map((session) => [`session:${session.orcaSessionId}`, session]))
  for (const node of Object.values(next.nodes)) {
    if (node.kind !== 'session') continue
    const observed = observedSessions.get(node.id)
    const hasWorker = sessionHasActiveWorker.has(node.id)
    if (observed) {
      if (node.status === 'done') node.startedAt = now
      node.active = true
      if (observed.status === 'waiting_external' && hasWorker) {
        // Active worker descendants outrank an external waiting item: never
        // downgrade active work to 等待中.
        node.status = 'working'
        node.waitNote = null
        node.waitItem = null
      } else {
        node.status = observed.status
        node.waitNote = observed.waitNote
        node.waitItem = observed.waitItem ?? null
      }
      node.finishedAt = null
      node.durationSec = null
      continue
    }
    if (hasWorker) {
      const wasDone = node.status === 'done' || node.finishedAt != null
      node.active = true
      node.status = 'working'
      node.waitNote = null
      node.waitItem = null
      if (wasDone) node.startedAt = now
      node.finishedAt = null
      node.durationSec = null
      continue
    }
    if (node.active || node.status !== 'done' || node.finishedAt == null) {
      node.active = false
      node.status = 'done'
      node.waitNote = null
      node.waitItem = null
      node.finishedAt = node.finishedAt ?? now
      node.durationSec = node.durationSec ?? computedDuration(node.startedAt, node.firstSeenAt, node.finishedAt)
    }
  }

  // 5a. Hidden/dismissed done-session metadata: update metadata/activityAt on the
  // existing hidden session node without creating nodes or downgrading active work.
  // This lets the activity-based revival check below see new post-dismissal turns
  // that were only ever observed as done (no poll caught working).
  for (const hidden of observation.hiddenSessions ?? []) {
    const sessionId = hidden.orcaSessionId
    if (!sessionId) continue
    const id = `session:${sessionId}`
    const node = next.nodes[id]
    if (!node || node.kind !== 'session') continue
    if (!isEffectivelyDismissed(state, id)) continue
    if (observedSessions.has(id)) continue
    node.name = hidden.name
    node.where = hidden.where
    if (hidden.botId) node.botId = hidden.botId
    if (hidden.botName) node.botName = hidden.botName
    if (hidden.chatId) node.chatId = hidden.chatId
    if (hidden.chatHome) node.chatHome = true
    if (hidden.worktreeId) node.worktreeId = hidden.worktreeId
    node.orcaSessionId = hidden.orcaSessionId
    node.agentLabel = sessionAgentLabel(hidden, node.agentLabel)
    if (typeof hidden.activityAt === 'number' && Number.isFinite(hidden.activityAt) && hidden.activityAt > 0) {
      node.activityAt = node.activityAt != null ? Math.max(node.activityAt, hidden.activityAt) : hidden.activityAt
    }
    if (!sessionHasActiveWorker.has(id)) {
      node.active = false
      node.status = 'done'
      node.waitNote = null
      node.waitItem = null
    }
  }

  // 5b. Hidden nodes keep updating above; only a genuine new run/activity clears
  // dismissal on the node and its ancestor path.
  const reviveIds: string[] = []
  for (const node of Object.values(next.nodes)) {
    if (node.kind !== 'session' && node.kind !== 'worker') continue
    const prev = state.nodes[node.id]
    if (prev) {
      if (isEffectivelyDismissed(state, node.id)) {
        const entry = effectiveDismissalEntry(state, node.id)
        if (shouldReviveHiddenNode(prev, node)
          || shouldReviveHiddenSessionByActivity(entry, prev, node)) {
          reviveIds.push(node.id)
        }
      }
    } else if (node.status !== 'done' && hasDismissedPath(next, node.id)) {
      // A brand-new active task (new session id / worker dispatch id) inside a
      // dismissed parent subtree is new activity and brings the path back.
      reviveIds.push(node.id)
    }
  }
  for (const id of reviveIds) clearDismissPath(next, id, now)

  // A session dismissed while working should stay hidden through finish/wait,
  // but once it has stopped, later activity newer than that stop point may
  // count as a fresh activity. Move the baseline after transition detection so
  // the finishing/waiting transition itself never revives it.
  for (const node of Object.values(next.nodes)) {
    if (node.kind !== 'session') continue
    const entry = next.dismissed[node.id]
    if (!entry || entry.status !== 'working') continue
    if (node.status === 'working') continue
    const observedActivity = node.activityAt
    const baselineActivity = entry.activityAt
    const activityAt = observedActivity != null
      ? Math.max(observedActivity, baselineActivity ?? 0)
      : baselineActivity
    next.dismissed[node.id] = {
      at: entry.at,
      status: node.status,
      activityAt: activityAt != null && activityAt > 0 ? activityAt : null,
    }
  }

  // Backfill real session createdAt for already-tracked nodes (including old finished
  // sessions from persisted state) whenever the DB read provides it.
  for (const [sessionId, at] of Object.entries(observation.sessionCreatedAt ?? {})) {
    if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) continue
    const node = next.nodes[`session:${sessionId}`]
    if (node && node.kind === 'session') node.createdAt = at
  }

  // 6. Roots are derived from their tracked sessions.
  const rootChildren = childrenOf(next)
  for (const root of Object.values(next.nodes)) {
    if (root.kind !== 'bot' && root.kind !== 'pseudo') continue
    const children = Object.values(next.nodes).filter((node) => node.parentId === root.id && node.kind === 'session')
    if (children.length === 0) {
      delete next.nodes[root.id]
      continue
    }
    // Root creation key = earliest tracked descendant creation time; persist the
    // minimum so dismissing/pruning the oldest task never makes the root jump.
    const descendantMin = earliestDescendantCreation(next, root.id, rootChildren)
    const ownKey = creationTime(root)
    if (descendantMin !== null) root.createdAt = ownKey > 0 ? Math.min(ownKey, descendantMin) : descendantMin
    else if (!(ownKey > 0)) root.createdAt = root.firstSeenAt
    const anyActive = children.some((child) => child.active)
    if (anyActive) {
      root.active = true
      root.status = 'working'
      root.waitNote = null
      root.waitItem = null
      root.startedAt = null
      root.finishedAt = null
      root.durationSec = null
    } else {
      root.active = false
      root.status = 'done'
      root.waitNote = null
      root.waitItem = null
      root.startedAt = null
      const finish = root.finishedAt ?? Math.max(...children.map((child) => child.finishedAt ?? now))
      root.finishedAt = finish
      const starts = children
        .map((child) => child.startedAt ?? child.firstSeenAt)
        .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      const start = starts.length > 0 ? Math.min(...starts) : root.firstSeenAt
      root.durationSec = root.durationSec ?? computedDuration(start, root.firstSeenAt, finish)
    }
  }

  pruneTombstones(next, now)
  removeOrphans(next)
  pruneEmptyRoots(next)
  enforceCaps(next)

  const changed = JSON.stringify({ nodes: next.nodes, dismissed: next.dismissed }) !== before
  next.updatedAt = changed ? now : state.updatedAt
  return { state: next, changed }
}

export function isEffectivelyDismissed(state: BoardState, id: string): boolean {
  let current: StoredNode | undefined = state.nodes[id]
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    if (state.dismissed[current.id] !== undefined) return true
    current = current.parentId ? state.nodes[current.parentId] : undefined
  }
  return state.dismissed[id] !== undefined
}

export function buildSnapshot(state: BoardState, now: number): BoardSnapshot {
  const childrenMap = childrenOf(state)
  const visibleChildren = (id: string): StoredNode[] => (childrenMap.get(id) ?? [])
    .filter((child) => !isEffectivelyDismissed(state, child.id))
    .sort((a, b) => compareNodes(a, creationTime(a), b, creationTime(b)))

  const rootKey = (node: StoredNode): number => rootOrderKey(state, node, childrenMap)

  const toView = (node: StoredNode): BoardViewNode => {
    const kids = visibleChildren(node.id)
    const isRoot = node.kind === 'bot' || node.kind === 'pseudo'
    const isDone = node.status === 'done'
    const showTimer = !isDone && node.status !== 'queued' && !isRoot && typeof node.startedAt === 'number'
    const canView = node.kind !== 'pseudo'
    const canDismiss = node.kind !== 'pseudo'
    const view: BoardViewNode = {
      id: node.id,
      kind: node.kind,
      name: node.name,
      status: node.status,
      waitNote: node.status === 'waiting' || node.status === 'waiting_external' ? node.waitNote : null,
      where: node.kind === 'session' ? node.where : null,
      agent: node.kind === 'session' || node.kind === 'worker' ? node.agentLabel : null,
      createdAt: isRoot ? rootKey(node) : creationTime(node),
      startedAt: showTimer ? node.startedAt : null,
      durationSec: isDone ? node.durationSec : null,
      canView,
      canDismiss,
      children: kids.map(toView),
    }
    if ((node.status === 'waiting' || node.status === 'waiting_external') && node.kind === 'session' && node.waitItem) {
      view.waitItem = node.waitItem
    }
    if (node.kind === 'bot') {
      view.initial = botInitial(node.name)
      view.avatarColor = botAvatarColor(node.botId ?? node.name)
    }
    return view
  }

  const roots = Object.values(state.nodes)
    .filter((node) => (node.kind === 'bot' || node.kind === 'pseudo')
      && !node.parentId
      && !isEffectivelyDismissed(state, node.id)
      && visibleChildren(node.id).length > 0)
    .sort((a, b) => compareNodes(a, rootKey(a), b, rootKey(b)))
    .map(toView)

  const stats: BoardStats = { liveSessions: 0, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 0 }
  const walk = (node: BoardViewNode): void => {
    if (node.kind === 'session' && node.status !== 'done') stats.liveSessions += 1
    if (node.kind === 'worker') {
      if (node.status === 'queued') stats.queuedWorkers += 1
      else if (node.status !== 'done') stats.runningWorkers += 1
    }
    if (node.status === 'waiting') stats.waiting += 1
    else if (node.status === 'waiting_external') stats.waitingExternal += 1
    for (const child of node.children) walk(child)
  }
  for (const root of roots) walk(root)

  return { generatedAt: now, stats, roots }
}

export function dismissNode(state: BoardState, id: string, now: number): DismissResult {
  const node = state.nodes[id]
  if (!node) {
    return { state, changed: false, error: '找不到该节点，可能已被关闭或已结束' }
  }
  if (node.kind === 'pseudo') {
    return { state, changed: false, error: '该节点不支持关闭' }
  }
  const next = clone(state)
  const hidden: string[] = []
  addSubtreeIds(state, id, hidden)
  let removedMin: number | null = null
  for (const hiddenId of hidden) {
    const hiddenNode = state.nodes[hiddenId]
    if (hiddenNode) {
      const at = creationTime(hiddenNode)
      if (Number.isFinite(at) && at > 0) removedMin = removedMin === null ? at : Math.min(removedMin, at)
    }
  }
  // Keep hidden nodes in state.nodes so reconcile continues updating their
  // status/wait note/activityAt while hidden (needed for revival detection).
  // Store per-node baseline status/activity so the whole hidden subtree can
  // revive when any hidden session receives genuinely new activity.
  for (const hiddenId of hidden) {
    const hiddenNode = state.nodes[hiddenId]
    next.dismissed[hiddenId] = {
      at: now,
      status: hiddenNode?.status ?? null,
      activityAt: hiddenNode?.activityAt ?? null,
    }
  }
  // Keep ancestor root creation keys anchored to the dismissed descendants so
  // dismissing the oldest task never reorders the remaining roots/children.
  if (removedMin !== null) {
    let ancestorId = node.parentId
    const seen = new Set<string>()
    while (ancestorId && !seen.has(ancestorId)) {
      seen.add(ancestorId)
      const ancestor = next.nodes[ancestorId]
      if (!ancestor) break
      const own = creationTime(ancestor)
      if (!(own > 0) || removedMin < own) ancestor.createdAt = removedMin
      ancestorId = ancestor.parentId
    }
  }
  pruneTombstones(next, now)
  removeOrphans(next)
  pruneEmptyRoots(next)
  next.updatedAt = now
  return {
    state: next,
    changed: true,
    hidden,
    message: '已从看板隐藏（不影响 Orca 真实任务）',
  }
}

export function workerHints(state: BoardState): Record<string, WorkerHint> {
  const hints: Record<string, WorkerHint> = {}
  for (const node of Object.values(state.nodes)) {
    if (node.kind !== 'worker' || !node.dispatchId) continue
    hints[node.dispatchId] = {
      dispatchId: node.dispatchId,
      taskId: node.taskId,
      runId: node.runId,
      taskTitle: node.taskTitle,
      creatorSessionId: node.creatorSessionId,
      creatorDispatchId: node.creatorDispatchId,
      assigneeSessionId: node.assigneeSessionId,
      startedAt: node.startedAt,
      createdAt: node.createdAt,
      worktreeId: node.worktreeId,
      terminalId: node.terminalId,
      agentLabel: node.agentLabel,
      lineageFetched: node.lineageFetched,
    }
  }
  return hints
}

export function findNodePath(state: BoardState, id: string): StoredNode[] {
  const path: StoredNode[] = []
  let current: StoredNode | undefined = state.nodes[id]
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.unshift(current)
    current = current.parentId ? state.nodes[current.parentId] : undefined
  }
  return path
}
