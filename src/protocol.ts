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
  /** Session location: Home Chat / 群聊 · … / workspace · … */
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
  }
}
