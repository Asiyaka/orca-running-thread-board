// The panel <-> worker contract. Kept in one place so the worker and the panel agree.

export type NodeKind = 'bot' | 'pseudo' | 'session' | 'worker'
export type NodeStatus = 'working' | 'waiting' | 'waiting_external' | 'queued' | 'done'

/** The open Orca item that explains a session's wait note, addressable in the board. */
export type WaitItemTarget = {
  botId: string
  number: number
}

export type BoardViewNode = {
  id: string
  kind: NodeKind
  name: string
  status: NodeStatus
  waitNote?: string | null
  /** Open Orca item shown in waitNote (click to open its session and sidebar item). */
  waitItem?: WaitItemTarget | null
  /** 会话的位置说明，或用于区分同名工作区分组的本地路径。 */
  where?: string | null
  /** Session/Worker agent label: `<provider> · <model>`, `<provider>` or `<model>` */
  agent?: string | null
  /** Real task/session creation time (epoch ms) used for chronological ordering. */
  createdAt?: number | null
  /** Epoch milliseconds; only for ticking live nodes (workers/queued are omitted when unset). */
  startedAt?: number | null
  /** Whole seconds; present on finished nodes. */
  durationSec?: number | null
  initial?: string | null
  avatarColor?: string | null
  canView: boolean
  canDismiss: boolean
  children: BoardViewNode[]
}

export type BoardStats = {
  liveSessions: number
  runningWorkers: number
  queuedWorkers: number
  waiting: number
  waitingExternal: number
}

export type BoardSnapshot = {
  generatedAt: number
  stats: BoardStats
  roots: BoardViewNode[]
}

export type BoardGetResponse = {
  ok: boolean
  snapshot: BoardSnapshot
  error?: string
  warnings?: string[]
}

export type BoardViewResponse = {
  ok: boolean
  message?: string
  error?: string
  id?: string
  kind?: NodeKind
}

export type BoardOpenItemResponse = BoardViewResponse

/** 与运行树分开传输。本机读取失败时，面板清除旧列表以免展示已归档的条目。 */
export type ClosedSessionsResponse = {
  ok: boolean
  groups: Array<{
    id: string
    name: string
    path: string | null
    /** Git 项目用稳定 ID 合并多个工作区；独立目录和未知项目没有这一层。 */
    project?: { id: string; name: string } | null
    sessions: Array<{
      id: string
      title: string
      activityAt: number | null
      observedClosedAt: number | null
    }>
  }>
  unverified?: number
  error?: string
}

export type BoardDismissResponse = {
  ok: boolean
  message?: string
  error?: string
  snapshot?: BoardSnapshot
  warnings?: string[]
}

declare module 'orca' {
  interface PluginRequests {
    'board.get': { input?: Record<string, never> | undefined; output: BoardGetResponse }
    'board.view': { input: { id: string }; output: BoardViewResponse }
    'board.openItem': { input: { id: string }; output: BoardOpenItemResponse }
    'board.dismiss': { input: { id: string }; output: BoardDismissResponse }
    'board.closed.list': { input?: Record<string, never>; output: ClosedSessionsResponse }
    'board.closed.open': { input: { id: string }; output: BoardViewResponse }
  }
}
