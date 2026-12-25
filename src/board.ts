// The board: rebuilt from one Orca observation on every refresh, then filtered through the user's
// closing records. Nothing here depends on what earlier refreshes happened to see, except the
// optional in-process BoardMemory that only refines displayed durations and ordering fallbacks.
import type {
  BoardSnapshot,
  BoardStats,
  BoardViewNode,
  NodeKind,
  NodeStatus,
  WaitItemTarget,
} from './protocol.ts'
import type { Observation, ObservedSession, ObservedWorker } from './collector.ts'
import { agentModelLabel, botAvatarColor, botInitial } from './collector.ts'
import {
  dismissalBaseline,
  historyCutoff,
  isWaitingFamily,
  makeDismissal,
  noteDigest,
  RETENTION_MS,
  type Dismissal,
  type Dismissals,
} from './dismissals.ts'

export const PSEUDO_ROOT_ID = 'pseudo:workspaces'

/** 优先使用 Orca 的工作区 ID，避免显示名称变化时丢失折叠状态。 */
function directWorkspaceKey(session: ObservedSession | undefined): string {
  if (session?.worktreeId) return `id:${session.worktreeId}`
  if (session?.workspacePath) return `path:${session.workspacePath}`
  return `name:${session?.workspace?.trim() || '工作区'}`
}

export type BoardNode = {
  id: string
  kind: NodeKind
  parentId: string | null
  name: string
  status: NodeStatus
  waitNote: string | null
  waitItem: WaitItemTarget | null
  where: string | null
  agentLabel: string | null
  /** Real task/session creation time used for stable chronological ordering. */
  createdAt: number
  /** Latest activity (epoch ms): session activity, or a worker's finish/dispatch time. */
  activityAt: number | null
  startedAt: number | null
  /** Real start of the turn a session's own agent is running right now, when Orca reports it. */
  turnStartedAt: number | null
  finishedAt: number | null
  durationSec: number | null
  botId: string | null
  botName: string | null
  chatId: string | null
  worktreeId: string | null
  terminalId: string | null
}

export type Board = {
  nodes: Record<string, BoardNode>
  /** False when some history could not be read; closing records are not cleaned up then. */
  complete: boolean
}

type SessionMemory = { createdAt: number; startedAt: number | null; finishedAt: number | null }

/** Per-process refinement only: losing it never adds, removes, hides or revives a task. */
export type BoardMemory = { sessions: Map<string, SessionMemory> }

export function createBoardMemory(): BoardMemory {
  return { sessions: new Map() }
}

export type DismissResult = {
  dismissals: Dismissals
  error?: string
  message?: string
  hidden?: string[]
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

function makeNode(partial: Partial<BoardNode> & { id: string; kind: NodeKind; name: string }): BoardNode {
  return {
    parentId: null,
    status: 'done',
    waitNote: null,
    waitItem: null,
    where: null,
    agentLabel: null,
    createdAt: 0,
    activityAt: null,
    startedAt: null,
    turnStartedAt: null,
    finishedAt: null,
    durationSec: null,
    botId: null,
    botName: null,
    chatId: null,
    worktreeId: null,
    terminalId: null,
    ...partial,
  }
}

function compareNodes(a: BoardNode, b: BoardNode): number {
  return a.createdAt - b.createdAt || a.id.localeCompare(b.id)
}

function childrenOf(board: Board): Map<string, BoardNode[]> {
  const map = new Map<string, BoardNode[]>()
  for (const node of Object.values(board.nodes)) {
    if (!node.parentId) continue
    const list = map.get(node.parentId)
    if (list) list.push(node)
    else map.set(node.parentId, [node])
  }
  return map
}

/** The node followed by its ancestors, nearest first. */
function pathUp(nodes: Record<string, BoardNode>, id: string): BoardNode[] {
  const path: BoardNode[] = []
  const seen = new Set<string>()
  let current: BoardNode | undefined = nodes[id]
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    path.push(current)
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return path
}

function subtreeOf(children: Map<string, BoardNode[]>, rootId: string): string[] {
  const out = new Set<string>()
  const visit = (id: string): void => {
    if (out.has(id)) return
    out.add(id)
    for (const child of children.get(id) ?? []) visit(child.id)
  }
  visit(rootId)
  return [...out]
}

function seconds(from: number, to: number): number {
  return Math.max(0, Math.round((to - from) / 1000))
}

export function buildBoard(
  observation: Observation,
  now: number,
  memory: BoardMemory = createBoardMemory(),
  since: number | null = null,
): Board {
  const nodes: Record<string, BoardNode> = {}
  const botsById = new Map(observation.bots.map((bot) => [bot.id, bot]))

  // Keep one direct workspace compact. When several exist, add a collapsible level
  // so identical session titles can be scanned by folder.
  const directGroups = new Map<string, ObservedSession>()
  const seenDirectSessions = new Set<string>()
  for (const session of observation.sessions) {
    if (session.botId || seenDirectSessions.has(session.orcaSessionId)) continue
    seenDirectSessions.add(session.orcaSessionId)
    directGroups.set(directWorkspaceKey(session), session)
  }
  const groupedDirectWorkspaces = directGroups.size > 1
  const workspaceNameCounts = new Map<string, number>()
  const projectWorkspaceCounts = new Map<string, number>()
  for (const session of directGroups.values()) {
    const name = session.workspace?.trim() || '工作区'
    workspaceNameCounts.set(name, (workspaceNameCounts.get(name) ?? 0) + 1)
    if (session.project) {
      const { id } = session.project
      projectWorkspaceCounts.set(id, (projectWorkspaceCounts.get(id) ?? 0) + 1)
    }
  }

  const ensureRoot = (session: ObservedSession | undefined): string => {
    if (!session?.botId) {
      nodes[PSEUDO_ROOT_ID] ??= makeNode({ id: PSEUDO_ROOT_ID, kind: 'pseudo', name: '直接工作区（非 Bot）' })
      const key = directWorkspaceKey(session)
      const workspace = directGroups.get(key) ?? session
      const name = workspace?.workspace?.trim() || '工作区'
      const project = workspace?.project
      let parentId = PSEUDO_ROOT_ID
      // 只有一个且与项目同名的工作区沿用原来的紧凑布局，避免连续两行显示同一个名称。
      if (project && (project.name !== name || (projectWorkspaceCounts.get(project.id) ?? 0) > 1)) {
        parentId = `pseudo:project:${encodeURIComponent(project.id)}`
        nodes[parentId] ??= makeNode({ id: parentId, kind: 'pseudo', parentId: PSEUDO_ROOT_ID, name: project.name })
      }
      if (groupedDirectWorkspaces || parentId !== PSEUDO_ROOT_ID) {
        const id = `pseudo:workspace:${encodeURIComponent(key)}`
        if (!nodes[id]) {
          // 同名时优先展示实际路径，工作区资料缺失时用 ID 保留区分线索。
          const where = (workspaceNameCounts.get(name) ?? 0) > 1
            ? workspace?.workspacePath ?? workspace?.worktreeId ?? null
            : null
          nodes[id] = makeNode({
            id, kind: 'pseudo', parentId, name, where,
          })
        }
        return id
      }
      return PSEUDO_ROOT_ID
    }
    const id = `bot:${session.botId}`
    if (!nodes[id]) {
      const meta = botsById.get(session.botId)
      const name = meta?.name ?? session.botName ?? `Bot ${session.botId.slice(0, 8)}`
      nodes[id] = makeNode({
        id, kind: 'bot', name, botId: session.botId, botName: name, chatId: meta?.homeChatId ?? session.chatId,
      })
    }
    return id
  }

  const addSession = (sessionId: string, session: ObservedSession | undefined): BoardNode => {
    const id = `session:${sessionId}`
    return nodes[id] ??= makeNode({
      id,
      kind: 'session',
      parentId: ensureRoot(session),
      name: session?.name ?? `会话 ${sessionId.slice(0, 8)}`,
      status: session?.status ?? 'done',
      waitNote: session?.waitNote ?? null,
      waitItem: session?.waitItem ?? null,
      where: session?.where ?? 'workspace · 工作区',
      agentLabel: session ? agentModelLabel(session.agent, session.model) : null,
      createdAt: positive(session?.createdAt) ?? 0,
      activityAt: positive(session?.activityAt),
      startedAt: positive(session?.startedAt),
      turnStartedAt: session?.status === 'working' ? positive(session.startedAt) : null,
      botId: session?.botId ?? null,
      botName: session?.botName ?? null,
      chatId: session?.chatId ?? null,
      worktreeId: session?.worktreeId ?? null,
    })
  }

  for (const session of observation.sessions) addSession(session.orcaSessionId, session)

  // Workers first, then their parents, so a parent worker listed later is still found.
  for (const worker of observation.workers) {
    const startedAt = positive(worker.startedAt)
    const finishedAt = worker.status === 'done' ? positive(worker.finishedAt) : null
    nodes[`worker:${worker.dispatchId}`] = makeNode({
      id: `worker:${worker.dispatchId}`,
      kind: 'worker',
      name: worker.name,
      status: worker.status,
      waitNote: worker.waitNote,
      agentLabel: worker.agentLabel,
      createdAt: positive(worker.createdAt) ?? startedAt ?? now,
      activityAt: finishedAt ?? startedAt ?? positive(worker.createdAt),
      startedAt,
      finishedAt,
      durationSec: startedAt !== null && finishedAt !== null ? seconds(startedAt, finishedAt) : null,
      worktreeId: worker.worktreeId,
      terminalId: worker.terminalId,
    })
  }
  const creatorOf = (worker: ObservedWorker): string => worker.creatorSessionId ?? `unknown-${worker.dispatchId}`
  for (const worker of observation.workers) {
    const node = nodes[`worker:${worker.dispatchId}`]
    const parentWorker = worker.creatorDispatchId && worker.creatorDispatchId !== worker.dispatchId
      ? nodes[`worker:${worker.creatorDispatchId}`]
      : undefined
    const creator = creatorOf(worker)
    node.parentId = parentWorker?.id ?? addSession(creator, observation.sessionMeta[creator]).id
  }

  // Active descendants keep a session running; they outrank an external waiting item.
  const earliestChild = new Map<string, number>()
  const earliestActiveStart = new Map<string, number>()
  const lower = (map: Map<string, number>, id: string, at: number): void => {
    map.set(id, Math.min(map.get(id) ?? at, at))
  }
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'worker') continue
    for (const ancestor of pathUp(nodes, node.id).slice(1)) {
      if (ancestor.kind !== 'session') continue
      lower(earliestChild, ancestor.id, node.createdAt)
      if (node.status !== 'done') lower(earliestActiveStart, ancestor.id, node.startedAt ?? node.createdAt)
    }
  }
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'session') continue
    if (earliestActiveStart.has(node.id) && (node.status === 'done' || node.status === 'waiting_external')) {
      node.status = 'working'
      node.waitNote = null
      node.waitItem = null
      node.startedAt = null
    }
    const known = memory.sessions.get(node.id)
    if (!node.createdAt) {
      node.createdAt = earliestChild.get(node.id) ?? known?.createdAt ?? node.activityAt ?? node.startedAt ?? now
    }
    if (node.status !== 'done') {
      const continuing = known && known.finishedAt === null ? known.startedAt : null
      node.startedAt ??= continuing ?? earliestActiveStart.get(node.id) ?? now
      memory.sessions.set(node.id, { createdAt: node.createdAt, startedAt: node.startedAt, finishedAt: null })
      continue
    }
    // Orca does not report when a finished turn began, so a finished session only has a
    // duration when this process saw it run.
    const startedAt = known?.startedAt ?? null
    let finishedAt = known?.finishedAt ?? null
    if (startedAt !== null && finishedAt === null) {
      finishedAt = node.activityAt !== null && node.activityAt >= startedAt ? node.activityAt : now
    }
    node.startedAt = startedAt
    node.finishedAt = finishedAt ?? node.activityAt
    node.durationSec = startedAt !== null && finishedAt !== null ? seconds(startedAt, finishedAt) : null
    memory.sessions.set(node.id, { createdAt: node.createdAt, startedAt, finishedAt })
  }

  // Keep live tasks and recently active finished ones, plus the ancestors they hang from.
  const cutoff = historyCutoff(now, since)
  const keep = new Set<string>()
  for (const node of Object.values(nodes)) {
    if (node.kind !== 'session' && node.kind !== 'worker') continue
    if (node.status === 'done' && (node.activityAt ?? 0) < cutoff) continue
    for (const ancestor of pathUp(nodes, node.id)) keep.add(ancestor.id)
  }
  const board: Board = { nodes: {}, complete: observation.complete }
  for (const id of keep) board.nodes[id] = nodes[id]
  for (const id of memory.sessions.keys()) if (!keep.has(id)) memory.sessions.delete(id)

  // Roots are derived from their sessions, closed ones included so closing never reorders them.
  const children = childrenOf(board)
  for (const root of Object.values(board.nodes)) {
    if (root.kind !== 'bot' && root.kind !== 'pseudo') continue
    // 只从真实任务推导容器状态和时间，避免未计算的分组影响根节点排序。
    const descendants = subtreeOf(children, root.id).slice(1).map((id) => board.nodes[id])
      .filter((node) => node.kind === 'session' || node.kind === 'worker')
    root.createdAt = Math.min(...descendants.map((node) => node.createdAt))
    if (descendants.some((node) => node.status !== 'done')) {
      root.status = 'working'
      continue
    }
    const starts = descendants.map((node) => node.startedAt).filter((at) => at !== null)
    const finishes = descendants.map((node) => node.finishedAt).filter((at) => at !== null)
    if (finishes.length > 0) root.finishedAt = Math.max(...finishes)
    if (starts.length > 0 && root.finishedAt !== null) root.durationSec = seconds(Math.min(...starts), root.finishedAt)
  }
  return board
}

// ---------------------------------------------------------------------------
// Closing records

type Verdict = 'hidden' | 'revive' | Dismissal

// A coordinator that is woken by a worker which was already running when the user closed it is
// still winding down, not starting something new.
function resumesClosedWork(board: Board, children: Map<string, BoardNode[]>, id: string, closedAt: number): boolean {
  return subtreeOf(children, id).slice(1).some((childId) => {
    const child = board.nodes[childId]
    return child.kind === 'worker' && child.createdAt <= closedAt
      && (child.status !== 'done' || (child.finishedAt ?? 0) > closedAt)
  })
}

// Compares a closed task with the state it was closed in. The run the user closed may finish or
// stop to wait: that moves the record along (a new Dismissal) and stays hidden. Anything newer
// than the closed run brings the task back.
function judge(board: Board, children: Map<string, BoardNode[]>, node: BoardNode, entry: Dismissal): Verdict {
  const closedWaiting = isWaitingFamily(entry.status)
  const settled = (): Dismissal => makeDismissal(
    entry.at, node.status, node.waitNote, Math.max(node.activityAt ?? 0, entry.activityAt ?? 0),
  )
  const newActivity = node.kind === 'session' && (node.activityAt ?? 0) > dismissalBaseline(entry)

  if (node.status === 'working') {
    if (entry.status !== 'working') return 'revive'
    const newTurn = node.kind === 'session' && (node.turnStartedAt ?? 0) > entry.at
    return newTurn && !resumesClosedWork(board, children, node.id, entry.at) ? 'revive' : 'hidden'
  }
  if (node.status === 'queued') return entry.status === 'done' ? 'revive' : 'hidden'
  if (isWaitingFamily(node.status)) {
    if (entry.status === 'done') return 'revive'
    if (!closedWaiting) return settled()
    return newActivity || entry.note !== noteDigest(node.waitNote) ? 'revive' : 'hidden'
  }
  if (entry.status === 'done') return newActivity ? 'revive' : 'hidden'
  return closedWaiting && newActivity ? 'revive' : settled()
}

// Applies the closing records to a fresh board: brings tasks with new activity back (clearing the
// path up to the root), and drops records that can no longer hide anything.
export function reviewDismissals(
  board: Board,
  dismissals: Dismissals,
  now: number,
): { dismissals: Dismissals; changed: boolean } {
  const children = childrenOf(board)
  const next = { ...dismissals }
  const revived: string[] = []
  const covered: Array<{ node: BoardNode; closedAt: number; by: string }> = []
  let changed = false
  for (const node of Object.values(board.nodes)) {
    if (node.kind !== 'session' && node.kind !== 'worker') continue
    const own = dismissals[node.id]
    if (own) {
      const verdict = judge(board, children, node, own)
      if (verdict === 'revive') revived.push(node.id)
      // With an incomplete read a closed waiting task may only look finished; do not settle it.
      else if (verdict !== 'hidden' && (board.complete || !isWaitingFamily(own.status))) {
        next[node.id] = verdict
        changed = true
      }
      continue
    }
    // Closing records the whole subtree, so a task without its own record under a closed ancestor
    // appeared later. Finished ones still have to prove it by time: older history may simply not
    // have been known to the board when the ancestor was closed.
    const closedAncestor = pathUp(board.nodes, node.id).slice(1).find((ancestor) => dismissals[ancestor.id])
    if (!closedAncestor) continue
    const at = node.kind === 'worker' ? node.createdAt : node.activityAt ?? 0
    const closedAt = dismissals[closedAncestor.id].at
    if (node.status !== 'done' || at > closedAt) revived.push(node.id)
    else covered.push({ node, closedAt, by: closedAncestor.id })
  }
  const shown = new Set<string>()
  for (const id of revived) {
    for (const node of pathUp(board.nodes, id)) {
      shown.add(node.id)
      if (!next[node.id]) continue
      delete next[node.id]
      changed = true
    }
  }
  // Tasks that were hidden only through an ancestor that just came back stay closed themselves.
  for (const { node, closedAt, by } of covered) {
    if (next[by] || shown.has(node.id)) continue
    next[node.id] = makeDismissal(closedAt, node.status, node.waitNote)
  }
  // A closed task's own activity is no newer than its baseline, so once the baseline leaves the
  // retention window the task has aged out too, unless it is still live and thus on the board.
  if (board.complete) {
    for (const [id, entry] of Object.entries(next)) {
      if (board.nodes[id] || now - dismissalBaseline(entry) <= RETENTION_MS) continue
      delete next[id]
      changed = true
    }
  }
  return { dismissals: changed ? next : dismissals, changed }
}

export function dismissNode(board: Board, dismissals: Dismissals, id: string, now: number): DismissResult {
  const node = board.nodes[id]
  if (!node) return { dismissals, error: '找不到该节点，可能已被关闭或已结束' }
  if (node.kind === 'pseudo') return { dismissals, error: '该节点不支持关闭' }
  const hidden = subtreeOf(childrenOf(board), id)
  const next = { ...dismissals }
  for (const hiddenId of hidden) {
    const target = board.nodes[hiddenId]
    next[hiddenId] = makeDismissal(now, target.status, target.waitNote, target.activityAt)
  }
  return { dismissals: next, hidden, message: '已从看板隐藏（不影响 Orca 真实任务）' }
}

export function buildSnapshot(board: Board, dismissals: Dismissals, now: number): BoardSnapshot {
  const childrenMap = childrenOf(board)
  const visibleChildren = (id: string): BoardNode[] => (childrenMap.get(id) ?? [])
    .filter((child) => !dismissals[child.id])
    .sort(compareNodes)

  const toView = (node: BoardNode): BoardViewNode => {
    const isRoot = node.kind === 'bot' || node.kind === 'pseudo'
    const isDone = node.status === 'done'
    const showTimer = !isDone && node.status !== 'queued' && !isRoot
    const view: BoardViewNode = {
      id: node.id,
      kind: node.kind,
      name: node.name,
      status: node.status,
      waitNote: isWaitingFamily(node.status) ? node.waitNote : null,
      where: node.where,
      agent: isRoot ? null : node.agentLabel,
      createdAt: node.createdAt,
      startedAt: showTimer ? node.startedAt : null,
      durationSec: isDone ? node.durationSec : null,
      canView: node.kind !== 'pseudo',
      canDismiss: node.kind !== 'pseudo',
      // 最后一个会话被关闭后，空的工作区分组随之从快照移除。
      children: visibleChildren(node.id).map(toView)
        .filter((child) => child.kind !== 'pseudo' || child.children.length > 0),
    }
    if (isWaitingFamily(node.status) && node.kind === 'session' && node.waitItem) view.waitItem = node.waitItem
    if (node.kind === 'bot') {
      view.initial = botInitial(node.name)
      view.avatarColor = botAvatarColor(node.botId ?? node.name)
    }
    return view
  }

  const roots = Object.values(board.nodes)
    .filter((node) => (node.kind === 'bot' || node.kind === 'pseudo')
      && !node.parentId
      && !dismissals[node.id])
    .sort(compareNodes)
    .map(toView)
    .filter((node) => node.children.length > 0)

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
