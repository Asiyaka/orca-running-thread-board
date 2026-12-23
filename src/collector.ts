// Normalizes the read-only local Orca CLI data into the active view of the board.
// The pure buildObservation() is what tests exercise; createLiveCollector() only adds
// caching, bounded concurrency and defensive reads around it.
import type { OrcaCli } from './orca-cli.ts'
import type { WaitItemTarget } from './protocol.ts'
import {
  createSessionModelReader,
  type SessionModelInfo,
  type SessionModelReader,
} from './session-models.ts'

export type JsonObject = Record<string, any>

export type RawBot = JsonObject
export type RawChat = JsonObject
export type RawAgent = JsonObject
export type RawWorktree = JsonObject
export type RawWorker = JsonObject
export type RawDispatch = JsonObject
export type RawItem = JsonObject

export type NeedsYouItem = {
  /** Lower-cased open item status: `needs_you`, `waiting` or `in_progress`. */
  status: string
  botId: string | null
  botName: string | null
  number: number | null
  title: string | null
  chatId: string
  chatTitle: string | null
  updatedAt: number | null
  /** Normalized `wait.text` for status=waiting items (whitespace collapsed). */
  waitText?: string | null
  /** `wait.at` epoch ms for status=waiting items, when present. */
  waitAt?: number | null
}

export type WaitObservation = {
  checked: boolean
  /** Present when Orca looked and reported a value; null means checked and clear. */
  agentWait?: unknown
}

export type WorkerHint = {
  dispatchId?: string | null
  taskId?: string | null
  runId?: string | null
  taskTitle?: string | null
  creatorSessionId?: string | null
  creatorDispatchId?: string | null
  assigneeSessionId?: string | null
  startedAt?: number | null
  createdAt?: number | null
  worktreeId?: string | null
  terminalId?: string | null
  agentLabel?: string | null
  lineageFetched?: boolean
}

export type ObservedBot = {
  id: string
  name: string
  agent: string | null
  homeChatId: string | null
}

export type ObservedSession = {
  orcaSessionId: string
  name: string
  title: string
  where: string
  /** Real session creation time from the local session DB, when available. */
  createdAt: number | null
  /** Latest observed activity time = max(agent.updatedAt, chat.lastActivityAt). */
  activityAt: number | null
  status: 'working' | 'waiting' | 'waiting_external'
  waitNote: string | null
  /** Open item backing waitNote, when the note names a real positive item number. */
  waitItem?: WaitItemTarget | null
  agent: string | null
  model: string | null
  workspace: string | null
  worktreeId: string | null
  botId: string | null
  botName: string | null
  chatId: string | null
  chatTitle: string | null
  chatHome: boolean
  isDirect: boolean
}

// Lightweight activity/metadata update for an already-tracked hidden/dismissed
// session that is currently done (or absent from agent list). Never creates nodes.
export type ObservedHiddenSession = {
  orcaSessionId: string
  /** Current activity time = max(agent.updatedAt, chat.lastActivityAt) when available. */
  activityAt: number | null
  name: string
  title: string
  where: string
  agent: string | null
  model: string | null
  workspace: string | null
  worktreeId: string | null
  botId: string | null
  botName: string | null
  chatId: string | null
  chatTitle: string | null
  chatHome: boolean
}

export type ObservedWorker = {
  dispatchId: string
  taskId: string | null
  runId: string | null
  name: string
  title: string | null
  agentLabel: string
  status: 'working' | 'waiting' | 'queued'
  waitNote: string | null
  startedAt: number | null
  /** Real task creation time from the dispatch, when available. */
  createdAt: number | null
  worktreeId: string | null
  terminalId: string | null
  creatorSessionId: string | null
  creatorDispatchId: string | null
  assigneeSessionId: string | null
}

export type Observation = {
  bots: ObservedBot[]
  sessions: ObservedSession[]
  /** Metadata for every session id referenced (active sessions plus creator sessions). */
  sessionMeta: Record<string, ObservedSession>
  /** Done/absent activity metadata for already-tracked hidden sessions only (never active). */
  hiddenSessions?: ObservedHiddenSession[]
  /** Real session creation times (epoch ms) keyed by session id, including tracked/backfill ids. */
  sessionCreatedAt?: Record<string, number>
  workers: ObservedWorker[]
  warnings: string[]
}

export type ObservationInput = {
  now: number
  bots: RawBot[]
  chats: Array<{ botName: string; chat: RawChat }>
  agents: RawAgent[]
  worktrees: RawWorktree[]
  workers: RawWorker[]
  dispatches?: Record<string, RawDispatch>
  taskTitles?: Record<string, Record<string, string>>
  waitByDispatch?: Record<string, WaitObservation>
  hints?: Record<string, WorkerHint>
  /** Session provider/model read from the local Orca session records DB. */
  sessionModels?: Record<string, SessionModelInfo>
  /** Open needs_you items across bots; any chat with one is waiting. */
  needsYou?: NeedsYouItem[]
  /** All open bot items (needs_you + waiting + in_progress); waiting/in_progress mark done sessions 等待中. */
  botItems?: NeedsYouItem[]
  /** Already-tracked hidden/dismissed session ids; emit done/absent activity metadata for them only. */
  hiddenSessionIds?: string[]
  extraWarnings?: string[]
}

// All Bot nodes share one indigo/violet type colour; Session and Worker type
// colours live in the panel CSS so all three hierarchy levels stay distinct.
export const BOT_TYPE_COLOR = '#5b4bd0'

export function botAvatarColor(_seed: string): string {
  return BOT_TYPE_COLOR
}

export function botInitial(name: string): string {
  const chars = Array.from(String(name).trim())
  return chars[0] ?? '?'
}

export function asArray<T = any>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

export function str(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function lower(value: unknown): string {
  return typeof value === 'string' ? value.toLowerCase() : ''
}

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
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

export function extractAssigneeSessionId(worker: RawWorker): string | null {
  const incarnation = str(worker?.resource?.endpointIncarnation)
  if (incarnation) {
    const match = /^structured:(.+)$/i.exec(incarnation)
    if (match && match[1]) return match[1]
  }
  const direct = str(worker?.assigneeOrcaSessionId) ?? str(worker?.assigneeSessionId) ?? str(worker?.assignee_orca_session_id)
  return direct
}

const TERMINAL_WORKER_STATES = new Set([
  'succeeded', 'failed', 'stopped', 'cancelled', 'canceled', 'abandoned', 'completed',
  'done', 'exited', 'lost', 'closed', 'aborted',
])
const ACTIVE_WORKER_STATES = new Set([
  'ready', 'queued', 'starting', 'running', 'waiting', 'pending', 'active', 'in_progress', 'blocked',
])
const QUEUED_STATES = new Set(['queued', 'pending', 'scheduled', 'starting', 'waiting_to_start'])

export function workerIsActive(worker: RawWorker): boolean {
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

export function workerIsQueued(worker: RawWorker): boolean {
  const values = [
    lower(worker?.workerState),
    lower(worker?.dispatchStatus),
    lower(worker?.projection?.stage?.worker),
    lower(worker?.projection?.stage?.dispatch),
  ]
  if (values.some((value) => QUEUED_STATES.has(value))) return true
  if (typeof worker?.projection?.queuePosition === 'number') return true
  return false
}

export function extractWaitNote(worker: RawWorker, wait?: WaitObservation): string | null {
  const values = [
    lower(worker?.workerState),
    lower(worker?.dispatchStatus),
    lower(worker?.projection?.stage?.activity),
    lower(worker?.projection?.stage?.detail),
  ]
  if (values.some((value) => value === 'waiting' || value === 'blocked' || value === 'needs_you')) {
    return '等待你处理'
  }
  if (wait?.checked) {
    const agentWait = wait.agentWait
    if (agentWait) {
      let reason: string | null = null
      if (typeof agentWait === 'string') reason = str(agentWait)
      else if (typeof agentWait === 'object') {
        const record = agentWait as JsonObject
        reason = str(record.reason) ?? str(record.message) ?? str(record.prompt) ?? str(record.detail)
      }
      return reason ? `等待你处理：${reason}` : '等待你处理'
    }
    if (agentWait === null) return null
  }
  const attention = worker?.projection?.attention
  if (attention?.requiresAction === true) {
    const categories = asArray<string>(attention.categories).map((item) => lower(item))
    if (categories.some((item) => item === 'input' || item === 'approval' || item === 'guidance')) {
      return '等待你处理'
    }
  }
  return null
}

export function agentModelLabel(agent: unknown, model: unknown): string | null {
  const provider = str(agent)
  const modelName = str(model)
  if (provider && modelName) return `${provider} · ${modelName}`
  if (provider) return provider
  if (modelName) return modelName
  return null
}

export function workerAgentLabel(worker: RawWorker, fallback?: string | null): string {
  const provider = worker?.projection?.provider
  const agent = str(provider?.id) ?? str(worker?.agent) ?? str(worker?.agentType) ?? str(fallback)
  const model = str(provider?.model)
  return agentModelLabel(agent, model) ?? 'agent'
}

function workspaceNameOfAgent(agent: RawAgent | undefined, worktree: RawWorktree | undefined): string {
  return str(agent?.workspace) ?? str(worktree?.displayName) ?? str(worktree?.repo) ?? '工作区'
}

function chatTitleOf(chat: RawChat | null | undefined): string | null {
  return str(chat?.title)
}

function shortText(value: string, max: number): string {
  const chars = Array.from(value)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : value
}

function cleanWaitText(value: unknown): string | null {
  const text = str(value)
  if (!text) return null
  const collapsed = text.replace(/\s+/g, ' ').trim()
  return collapsed.length > 0 ? collapsed : null
}

function parseUpdatedAt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e11 ? Math.round(value * 1000) : value
  }
  return parseDispatchTime(value)
}

// Normalizes open per-bot `orca bot item list --status needs_you,waiting,in_progress` rows.
// Only needs_you, waiting and in_progress trigger board states; planned/closed are ignored.
// Rows without a chat id are skipped.
export function normalizeBotItems(
  bot: { id?: unknown; name?: unknown } | null | undefined,
  rawItems: unknown,
): NeedsYouItem[] {
  const botId = str(bot?.id)
  const botName = str(bot?.name)
  const items: NeedsYouItem[] = []
  const seen = new Set<string>()
  for (const raw of asArray<RawItem>(rawItems)) {
    const status = lower(raw?.status)
    if (status !== 'needs_you' && status !== 'waiting' && status !== 'in_progress') continue
    const chat = raw?.chat && typeof raw.chat === 'object' ? raw.chat as JsonObject : null
    const chatId = str(chat?.id) ?? str(raw?.chatId)
    if (!chatId) continue
    const rawNumber = raw?.number
    const number = typeof rawNumber === 'number' && Number.isFinite(rawNumber)
      ? Math.trunc(rawNumber)
      : (typeof rawNumber === 'string' && /^\d+$/.test(rawNumber.trim()) ? Number(rawNumber.trim()) : null)
    const title = str(raw?.title) ?? str(raw?.question?.gist)
    const chatTitle = str(chat?.title)
    const updatedAt = parseUpdatedAt(raw?.updatedAt) ?? parseUpdatedAt(raw?.wait?.at)
    const wait = raw?.wait && typeof raw.wait === 'object' ? raw.wait as JsonObject : null
    const waitText = status === 'waiting' ? cleanWaitText(wait?.text) : null
    const waitAt = status === 'waiting' ? parseDispatchTime(wait?.at) : null
    const key = `${chatId}|${number ?? title ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    items.push({
      status,
      botId,
      botName,
      number,
      title,
      chatId,
      chatTitle,
      updatedAt,
      waitText,
      waitAt,
    })
  }
  return items
}

// Back-compat helper: needs_you-only view over the generalized normalizer.
export function normalizeNeedsYouItems(
  bot: { id?: unknown; name?: unknown } | null | undefined,
  rawItems: unknown,
): NeedsYouItem[] {
  return normalizeBotItems(bot, rawItems).filter((item) => item.status === 'needs_you')
}

export function formatNeedsYouWaitNote(items: NeedsYouItem[] | null | undefined): string {
  if (!items || items.length === 0) return ''
  const first = items[0]
  let label: string
  if (first.number != null) label = `Item #${first.number}`
  else if (first.chatTitle) label = `「${shortText(first.chatTitle, 18)}」`
  else if (first.title) label = `「${shortText(first.title, 18)}」`
  else label = '待办'
  const head = `等你处理 ${label}`
  return items.length > 1 ? `${head} 等 ${items.length} 项` : head
}

function waitingExternalLeadItem(items: NeedsYouItem[] | null | undefined): NeedsYouItem | null {
  if (!items || items.length === 0) return null
  // Prefer a waiting item that carries wait.text; otherwise use the first
  // item in the caller's deterministic priority order (in_progress when no
  // waiting reason is available).
  return items.find((item) => item.waitText && item.waitText.trim()) ?? items[0] ?? null
}

function waitItemTarget(item: NeedsYouItem | null | undefined, fallbackBotId: string | null): WaitItemTarget | null {
  if (!item) return null
  const botId = item.botId ?? fallbackBotId
  if (!botId) return null
  if (typeof item.number !== 'number' || !Number.isInteger(item.number) || item.number <= 0) return null
  return { botId, number: item.number }
}

export function formatWaitingExternalNote(items: NeedsYouItem[] | null | undefined): string {
  if (!items || items.length === 0) return ''
  const first = waitingExternalLeadItem(items)
  if (!first) return ''
  let label: string
  if (first.number != null) label = `Item #${first.number}`
  else if (first.chatTitle) label = `「${shortText(first.chatTitle, 18)}」`
  else if (first.title) label = `「${shortText(first.title, 18)}」`
  else label = '待办'
  const base = `等待中 ${label}`
  const more = items.length > 1 ? ` 等 ${items.length} 项` : ''
  const text = first.waitText ? first.waitText.trim() : ''
  if (!text) return `${base}${more}`
  const prefix = `${base} · `
  const maxTotal = 78
  const room = maxTotal - Array.from(prefix).length - Array.from(more).length
  if (room <= 4) return `${base}${more}`
  const chars = Array.from(text)
  const detail = chars.length > room ? shortText(text, Math.max(1, room - 1)) : text
  return `${prefix}${detail}${more}`
}

function waitingItemOrder(a: NeedsYouItem, b: NeedsYouItem): number {
  const aAt = a.waitAt ?? a.updatedAt
  const bAt = b.waitAt ?? b.updatedAt
  const aTime = typeof aAt === 'number' && Number.isFinite(aAt) ? aAt : Number.POSITIVE_INFINITY
  const bTime = typeof bAt === 'number' && Number.isFinite(bAt) ? bAt : Number.POSITIVE_INFINITY
  if (aTime !== bTime) return aTime - bTime
  const aNum = a.number ?? Number.MAX_SAFE_INTEGER
  const bNum = b.number ?? Number.MAX_SAFE_INTEGER
  if (aNum !== bNum) return aNum - bNum
  return (a.title ?? '').localeCompare(b.title ?? '') || a.chatId.localeCompare(b.chatId)
}

function orderExternalItems(waitingItems: NeedsYouItem[], inProgressItems: NeedsYouItem[]): NeedsYouItem[] {
  const waiting = [...waitingItems].sort(waitingItemOrder)
  const inProgress = [...inProgressItems].sort(waitingItemOrder)
  if (waiting.some((item) => item.waitText && item.waitText.trim())) return [...waiting, ...inProgress]
  if (inProgress.length > 0) return [...inProgress, ...waiting]
  return waiting
}

function isGroupChatId(chatId: string): boolean {
  return chatId.startsWith('bot-group-member-')
}

export function buildObservation(input: ObservationInput): Observation {
  const warnings = [...(input.extraWarnings ?? [])]
  const hints = input.hints ?? {}
  const waitByDispatch = input.waitByDispatch ?? {}
  const dispatches = input.dispatches ?? {}
  const taskTitles = input.taskTitles ?? {}

  const needsYouByChat = new Map<string, NeedsYouItem[]>()
  const waitingByChat = new Map<string, NeedsYouItem[]>()
  const inProgressByChat = new Map<string, NeedsYouItem[]>()
  for (const item of [...(input.needsYou ?? []), ...(input.botItems ?? [])]) {
    const status = lower(item?.status)
    if (status !== 'needs_you' && status !== 'waiting' && status !== 'in_progress') continue
    const chatId = str(item?.chatId)
    if (!chatId) continue
    const target = status === 'waiting'
      ? waitingByChat
      : (status === 'in_progress' ? inProgressByChat : needsYouByChat)
    const list = target.get(chatId) ?? []
    const duplicate = list.some((existing) => (existing.number ?? existing.title ?? '')
      === (item.number ?? item.title ?? ''))
    if (!duplicate) list.push(item)
    target.set(chatId, list)
  }
  for (const list of waitingByChat.values()) list.sort(waitingItemOrder)
  for (const list of inProgressByChat.values()) list.sort(waitingItemOrder)

  const bots: ObservedBot[] = []
  const botsByName = new Map<string, ObservedBot>()
  const botsById = new Map<string, ObservedBot>()
  const chatsByBot = new Map<string, RawChat[]>()
  for (const item of input.chats) {
    const name = str(item.botName)
    if (!name || !item.chat) continue
    const list = chatsByBot.get(name) ?? []
    list.push(item.chat)
    chatsByBot.set(name, list)
  }
  const chatLookup = new Map<string, { botName: string; chat: RawChat }>()
  for (const [botName, chats] of chatsByBot) {
    for (const chat of chats) {
      const id = str(chat?.id)
      if (id) chatLookup.set(id, { botName, chat })
    }
  }
  for (const raw of input.bots) {
    const id = str(raw?.id)
    const name = str(raw?.name)
    if (!id || !name) continue
    const chats = chatsByBot.get(name) ?? []
    const home = chats.find((chat) => chat?.home === true) ?? null
    const bot: ObservedBot = {
      id,
      name,
      agent: str(raw?.agent),
      homeChatId: str(home?.id),
    }
    bots.push(bot)
    botsByName.set(name, bot)
    botsById.set(id, bot)
  }

  const worktrees = new Map<string, RawWorktree>()
  for (const worktree of input.worktrees) {
    const id = str(worktree?.worktreeId)
    if (id) worktrees.set(id, worktree)
  }
  const agents = new Map<string, RawAgent>()
  for (const agent of input.agents) {
    const id = str(agent?.orcaSessionId)
    if (id) agents.set(id, agent)
  }

  const allAssignees = new Set<string>()
  for (const worker of input.workers) {
    const sid = extractAssigneeSessionId(worker)
    if (sid) allAssignees.add(sid)
  }
  const dispatchFor = (worker: RawWorker): RawDispatch | null => {
    const taskId = str(worker?.taskId)
    const dispatchId = str(worker?.dispatchId)
    if (taskId && dispatches[taskId]) return dispatches[taskId]
    if (dispatchId && dispatches[dispatchId]) return dispatches[dispatchId]
    return null
  }
  const activeRawWorkers = input.workers.filter((worker) => workerIsActive(worker))
  for (const worker of activeRawWorkers) {
    const dispatch = dispatchFor(worker)
    const hint = hints[str(worker?.dispatchId) ?? ''] ?? {}
    const assignee = str(dispatch?.assignee_orca_session_id) ?? str(dispatch?.assigneeOrcaSessionId)
      ?? str(hint.assigneeSessionId) ?? extractAssigneeSessionId(worker)
    if (assignee) allAssignees.add(assignee)
  }

  const describeSession = (sessionId: string, agent?: RawAgent): ObservedSession => {
    const worktree = agent?.worktreeId ? worktrees.get(String(agent.worktreeId)) : undefined
    const needItems = needsYouByChat.get(sessionId) ?? []
    const waitingItems = waitingByChat.get(sessionId) ?? []
    const inProgressItems = inProgressByChat.get(sessionId) ?? []
    const need = needItems[0]
    const waitingItem = waitingItems[0]
    const inProgressItem = inProgressItems[0]
    const itemHint = need ?? waitingItem ?? inProgressItem
    let matched = chatLookup.get(sessionId)
    let chat: RawChat | null = matched?.chat ?? null
    let botName: string | null = matched?.botName ?? null
    if (!botName && worktree?.bot) {
      const wtBot = str(worktree.bot)
      if (wtBot && botsByName.has(wtBot)) botName = wtBot
    }
    // An open item can identify the bot for a chat whose session has no
    // agent/worktree metadata (absent from `agent list`), while known direct
    // workspace worktrees stay direct.
    if (!botName && itemHint?.botName && botsByName.has(itemHint.botName) && (!agent || !worktree)) {
      botName = itemHint.botName
    }
    // An open item whose chat has no bot-chats entry still supplies the chat id/title.
    if (!chat && itemHint) {
      chat = { id: sessionId, title: itemHint.chatTitle ?? itemHint.title ?? null, home: false }
    }
    if (!chat && botName) {
      const agentTitle = str(agent?.title)
      if (agentTitle) {
        const group = (chatsByBot.get(botName) ?? []).find((item) => {
          const id = str(item?.id) ?? ''
          return id.startsWith('bot-group-member-') && str(item?.title) === agentTitle
        })
        if (group) chat = group
      }
    }
    const bot = botName ? botsByName.get(botName) ?? null : null
    if (!bot) botName = null
    const chatTitle = chatTitleOf(chat)
    const title = chatTitle ?? str(agent?.title) ?? str(agent?.workspace) ?? str(worktree?.displayName)
      ?? `会话 ${shortId(sessionId)}`
    const workspace = agent ? workspaceNameOfAgent(agent, worktree) : (str(worktree?.displayName) ?? '工作区')
    let where: string
    if (botName) {
      if (chat?.home === true) where = 'Home Chat'
      else if (chat && (str(chat?.id) ?? '').startsWith('bot-group-member-')) where = `群聊 · ${chatTitle ?? '群聊'}`
      else if (chat) where = 'Bot 会话'
      else where = `workspace · ${workspace}`
    } else {
      where = `workspace · ${workspace}`
    }
    const state = lower(agent?.state)
    const agentWorking = state === 'working'
    const agentWaiting = state === 'blocked' || state === 'waiting'
    const needsYouNote = formatNeedsYouWaitNote(needItems)
    const externalItems = orderExternalItems(waitingItems, inProgressItems)
    const externalNote = formatWaitingExternalNote(externalItems)
    let status: ObservedSession['status'] = 'working'
    let waitNote: string | null = null
    let waitItem: WaitItemTarget | null = null
    if (needsYouNote || agentWaiting) {
      status = 'waiting'
      waitNote = needsYouNote || '等待你处理'
      if (needsYouNote) waitItem = waitItemTarget(need, bot?.id ?? null)
    } else if (!agentWorking && externalNote) {
      // Done/missing agent with no active work: an open waiting/in_progress
      // item keeps it active as 等待中 instead of letting it fall into done.
      status = 'waiting_external'
      waitNote = externalNote
      waitItem = waitItemTarget(waitingExternalLeadItem(externalItems), bot?.id ?? null)
    }
    const modelInfo = input.sessionModels?.[sessionId]
    const agentName = str(agent?.agent) ?? str(modelInfo?.provider)
    const modelName = str(modelInfo?.model)
    const agentActivityAt = parseDispatchTime(agent?.updatedAt)
    const chatActivityAt = parseDispatchTime(chat?.lastActivityAt)
    const activityAt = agentActivityAt != null || chatActivityAt != null
      ? Math.max(agentActivityAt ?? 0, chatActivityAt ?? 0)
      : null
    return {
      orcaSessionId: sessionId,
      name: title,
      title,
      where,
      createdAt: finiteTimestamp(modelInfo?.createdAt),
      activityAt,
      status,
      waitNote,
      waitItem,
      agent: agentName,
      model: modelName,
      workspace,
      worktreeId: str(agent?.worktreeId) ?? str(worktree?.worktreeId),
      botId: bot?.id ?? null,
      botName: bot?.name ?? null,
      chatId: str(chat?.id) ?? (bot ? sessionId : null),
      chatTitle,
      chatHome: chat?.home === true,
      isDirect: !bot,
    }
  }

  const hiddenSessionIds = new Set<string>()
  for (const id of input.hiddenSessionIds ?? []) {
    const value = str(id)
    if (value) hiddenSessionIds.add(value)
  }
  const hiddenSessions: ObservedHiddenSession[] = []
  const emittedHidden = new Set<string>()
  const hiddenMetaOf = (meta: ObservedSession): ObservedHiddenSession => ({
    orcaSessionId: meta.orcaSessionId,
    activityAt: meta.activityAt,
    name: meta.name,
    title: meta.title,
    where: meta.where,
    agent: meta.agent,
    model: meta.model,
    workspace: meta.workspace,
    worktreeId: meta.worktreeId,
    botId: meta.botId,
    botName: meta.botName,
    chatId: meta.chatId,
    chatTitle: meta.chatTitle,
    chatHome: meta.chatHome,
  })

  const sessions: ObservedSession[] = []
  const plainIds = new Set<string>()
  const addedSessionIds = new Set<string>()
  for (const agent of input.agents) {
    const sessionId = str(agent?.orcaSessionId)
    if (!sessionId) continue
    const hasOpenItem = (needsYouByChat.get(sessionId)?.length ?? 0) > 0
      || (waitingByChat.get(sessionId)?.length ?? 0) > 0
      || (inProgressByChat.get(sessionId)?.length ?? 0) > 0
    if (allAssignees.has(sessionId) && !hasOpenItem) continue
    const state = lower(agent?.state)
    const agentActive = state === 'working' || state === 'blocked' || state === 'waiting'
    const hostId = str(agent?.hostId)
    if (!agentActive && !hasOpenItem) {
      // Done/non-active tracked hidden sessions still carry activity metadata so a
      // post-dismissal new turn can revive them even when no poll catches working.
      if (hiddenSessionIds.has(sessionId) && !emittedHidden.has(sessionId)
        && !(hostId && hostId !== 'local')) {
        hiddenSessions.push(hiddenMetaOf(describeSession(sessionId, agent)))
        emittedHidden.add(sessionId)
      }
      continue
    }
    if (hostId && hostId !== 'local') continue
    const meta = describeSession(sessionId, agent)
    sessions.push(meta)
    addedSessionIds.add(sessionId)
    if (!allAssignees.has(sessionId)) plainIds.add(sessionId)
  }
  // An open needs_you/waiting item can reference a chat whose session is absent from
  // `agent list` (or no longer active): surface it under its Bot as a waiting session.
  // in_progress items may be stale non-session chats, so only synthesize one when
  // its chat maps to a known non-group bot chat (real sessions are already included
  // by the primary agent-list pass above).
  const openItemChatIds = new Set<string>([...needsYouByChat.keys(), ...waitingByChat.keys()])
  for (const chatId of inProgressByChat.keys()) {
    if (!chatLookup.has(chatId) || isGroupChatId(chatId)) continue
    openItemChatIds.add(chatId)
  }
  for (const chatId of openItemChatIds) {
    if (addedSessionIds.has(chatId)) continue
    const agent = agents.get(chatId)
    if (agent) {
      const hostId = str(agent?.hostId)
      if (hostId && hostId !== 'local') continue
    }
    const meta = describeSession(chatId, agent)
    sessions.push(meta)
    addedSessionIds.add(chatId)
    if (!allAssignees.has(chatId)) plainIds.add(chatId)
  }

  // Hidden id missing from `agent list`: fall back to its loaded chat (if any) for
  // lastActivityAt so a closed-session new message can still revive it.
  for (const sessionId of hiddenSessionIds) {
    if (emittedHidden.has(sessionId) || addedSessionIds.has(sessionId)) continue
    if (agents.has(sessionId) || !chatLookup.has(sessionId)) continue
    hiddenSessions.push(hiddenMetaOf(describeSession(sessionId, undefined)))
    emittedHidden.add(sessionId)
  }

  const workers: ObservedWorker[] = []
  for (const raw of activeRawWorkers) {
    const dispatchId = str(raw?.dispatchId)
    if (!dispatchId) continue
    const hint = hints[dispatchId] ?? {}
    const dispatch = dispatchFor(raw)
    const taskId = str(raw?.taskId) ?? str(dispatch?.task_id) ?? str(dispatch?.taskId) ?? str(hint.taskId)
    const runId = str(raw?.runId) ?? str(dispatch?.run_id) ?? str(dispatch?.runId) ?? str(hint.runId)
    const creatorSessionId = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
      ?? str(hint.creatorSessionId)
    const creatorDispatchId = str(dispatch?.creator_dispatch_id) ?? str(dispatch?.creatorDispatchId)
      ?? str(hint.creatorDispatchId)
    const assigneeSessionId = str(dispatch?.assignee_orca_session_id) ?? str(dispatch?.assigneeOrcaSessionId)
      ?? str(hint.assigneeSessionId) ?? extractAssigneeSessionId(raw)
    const startedAt = parseDispatchTime(
      dispatch?.dispatched_at ?? dispatch?.dispatchedAt ?? dispatch?.created_at ?? dispatch?.createdAt,
    ) ?? (typeof hint.startedAt === 'number' && Number.isFinite(hint.startedAt) ? hint.startedAt : null)
      ?? parseDispatchTime(raw?.dispatchedAt ?? raw?.startedAt ?? raw?.createdAt)
    const createdAt = parseDispatchTime(dispatch?.created_at ?? dispatch?.createdAt)
      ?? parseDispatchTime(dispatch?.dispatched_at ?? dispatch?.dispatchedAt)
      ?? finiteTimestamp(hint.createdAt)
      ?? finiteTimestamp(hint.startedAt)
      ?? parseDispatchTime(raw?.createdAt ?? raw?.created_at ?? raw?.dispatchedAt ?? raw?.dispatched_at ?? raw?.startedAt)
    const worktreeId = str(raw?.resource?.worktreeId) ?? str(raw?.projection?.workspace?.id) ?? str(hint.worktreeId)
    const terminalId = str(raw?.agentTerminalHandle) ?? str(raw?.resource?.terminalHandle) ?? str(hint.terminalId)
    const wait = waitByDispatch[dispatchId]
    const waitNote = extractWaitNote(raw, wait)
    const status: ObservedWorker['status'] = waitNote
      ? 'waiting'
      : (workerIsQueued(raw) ? 'queued' : 'working')
    const worktree = worktreeId ? worktrees.get(worktreeId) : undefined
    const runTitles = runId ? taskTitles[runId] ?? {} : {}
    const taskTitle = str(runTitles[dispatchId]) ?? str(dispatchId ? runTitles[taskId ?? ''] : null)
      ?? str(hint.taskTitle)
    const fallbackName = str(worktree?.displayName)
      ? `${str(worktree?.displayName)} · ${shortId(dispatchId)}`
      : (taskId ?? dispatchId)
    const name = taskTitle ?? fallbackName
    workers.push({
      dispatchId,
      taskId,
      runId,
      name,
      title: taskTitle,
      agentLabel: workerAgentLabel(raw, hint.agentLabel),
      status,
      waitNote,
      startedAt,
      createdAt,
      worktreeId,
      terminalId,
      creatorSessionId,
      creatorDispatchId,
      assigneeSessionId,
    })
  }

  // A session node is needed for every worker whose parent worker may not be tracked: include
  // metadata for every creator session id even when the session agent is done or is itself an
  // assignee session (the reconcile step only creates it if the worker attaches to it).
  const sessionMeta: Record<string, ObservedSession> = {}
  for (const session of sessions) {
    sessionMeta[session.orcaSessionId] = session
  }
  for (const worker of workers) {
    const sessionId = worker.creatorSessionId
    if (!sessionId || sessionMeta[sessionId]) continue
    const agent = agents.get(sessionId)
    if (plainIds.has(sessionId) && agent) continue
    sessionMeta[sessionId] = describeSession(sessionId, agent)
  }
  for (const worker of workers) {
    if (worker.assigneeSessionId) allAssignees.add(worker.assigneeSessionId)
  }

  const sessionCreatedAt: Record<string, number> = {}
  for (const [id, info] of Object.entries(input.sessionModels ?? {})) {
    const at = finiteTimestamp(info?.createdAt)
    if (at !== null) sessionCreatedAt[id] = at
  }

  return { bots, sessions, sessionMeta, hiddenSessions, sessionCreatedAt, workers, warnings }
}

// ---------------------------------------------------------------------------
// Live collector

type Slot<T> = { value?: T; at: number; error?: string | null }

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export type CollectorResult = { observation: Observation }

export type Collector = {
  collect(hints?: Record<string, WorkerHint>, trackedSessionIds?: string[], hiddenSessionIds?: string[]): Promise<Observation>
}

export type LiveCollectorOptions = {
  cli: OrcaCli
  now?: () => number
  ttlScale?: number
  sessionModelReader?: SessionModelReader
  log?: (message: string) => void
}

const TTL = {
  bots: 60_000,
  worktrees: 15_000,
  agents: 400,
  workers: 350,
  chats: 60_000,
  taskTitles: 120_000,
  wait: 8_000,
  fullChats: 60_000,
  needsYouHot: 15_000,
  needsYouIdle: 120_000,
  needsYouRetry: 20_000,
  dispatchRetry: 30_000,
  waitRetry: 12_000,
  taskTitleRetry: 20_000,
}

export function createLiveCollector(options: LiveCollectorOptions): Collector {
  const { cli } = options
  const now = options.now ?? (() => Date.now())
  const scale = options.ttlScale ?? 1
  const log = options.log ?? ((message: string) => {
    try {
      // eslint-disable-next-line no-console
      console.warn(message)
    } catch {
      // Logging must never break the board.
    }
  })
  const sessionModelReader = options.sessionModelReader
    ?? createSessionModelReader({ now, log })
  let modelErrorLogged = false
  const ttl = (value: number): number => Math.round(value * scale)

  const slots = {
    bots: null as Slot<RawBot[]> | null,
    worktrees: null as Slot<RawWorktree[]> | null,
    agents: null as Slot<RawAgent[]> | null,
    workers: null as Slot<RawWorker[]> | null,
  }
  const chatSlots = new Map<string, Slot<RawChat[]>>()
  const chatFailures = new Map<string, number>()
  const taskTitleSlots = new Map<string, Slot<Record<string, string>>>()
  const taskTitleFailures = new Map<string, number>()
  const dispatchCache = new Map<string, RawDispatch>()
  const dispatchById = new Map<string, RawDispatch>()
  const dispatchFailures = new Map<string, number>()
  const waitSlots = new Map<string, Slot<WaitObservation>>()
  const waitFailures = new Map<string, number>()
  const waitWarned = new Set<string>()
  const itemSlots = new Map<string, Slot<NeedsYouItem[]>>()
  const itemFailures = new Map<string, number>()
  const itemInFlight = new Map<string, Promise<NeedsYouItem[]>>()
  const itemWarned = new Set<string>()
  let lastFullChatFetch = -Infinity

  async function cachedArray<T>(
    name: string,
    slot: Slot<T[]> | null,
    ttlMs: number,
    essential: boolean,
    warnings: string[],
    fetcher: () => Promise<T[]>,
    at: number,
  ): Promise<{ slot: Slot<T[]> | null; value: T[] | undefined }> {
    if (slot && at - slot.at < ttlMs && slot.value !== undefined && !slot.error) {
      return { slot, value: slot.value }
    }
    try {
      const value = await fetcher()
      const next: Slot<T[]> = { value, at, error: null }
      return { slot: next, value }
    } catch (error) {
      const message = errorMessage(error)
      if (slot?.value !== undefined) {
        warnings.push(`${name} 读取失败，使用缓存：${message}`)
        return { slot: { ...slot, error: message }, value: slot.value }
      }
      if (essential) throw error
      warnings.push(`${name} 读取失败：${message}`)
      return { slot, value: undefined }
    }
  }

  async function fetchAllWorkers(at: number, warnings: string[]): Promise<RawWorker[]> {
    const all: RawWorker[] = []
    let cursor: string | undefined
    for (let page = 0; page < 4; page += 1) {
      const params: Record<string, unknown> = {}
      if (cursor) params.cursor = cursor
      const result = await cli.run('workerList', params)
      const record = (result ?? {}) as JsonObject
      all.push(...asArray<RawWorker>(record.workers))
      cursor = str(record.nextCursor) ?? str(record.page?.nextCursor) ?? undefined
      if (!cursor) break
      if (all.length >= 400) break
    }
    return all.slice(0, 400)
  }

  async function ensureChats(botName: string, at: number, warnings: string[]): Promise<RawChat[]> {
    const slot = chatSlots.get(botName) ?? null
    if (slot && at - slot.at < ttl(TTL.chats) && slot.value !== undefined) {
      return slot.value
    }
    const retryAt = chatFailures.get(botName) ?? 0
    if (slot?.value !== undefined && at < retryAt) return slot.value
    try {
      const result = await cli.run('botChats', { name: botName })
      const chats = asArray<RawChat>((result as JsonObject)?.chats ?? result)
      chatSlots.set(botName, { value: chats, at, error: null })
      chatFailures.delete(botName)
      return chats
    } catch (error) {
      const message = errorMessage(error)
      chatFailures.set(botName, at + ttl(TTL.chats))
      if (slot?.value !== undefined) {
        warnings.push(`Bot ${botName} 的会话列表读取失败，使用缓存：${message}`)
        return slot.value
      }
      warnings.push(`Bot ${botName} 的会话列表读取失败：${message}`)
      return []
    }
  }

  async function ensureTaskTitles(runId: string, at: number, warnings: string[]): Promise<Record<string, string>> {
    const slot = taskTitleSlots.get(runId) ?? null
    if (slot && slot.value !== undefined && at - slot.at < ttl(TTL.taskTitles)) return slot.value
    const retryAt = taskTitleFailures.get(runId) ?? 0
    if (slot?.value !== undefined && at < retryAt) return slot.value
    try {
      const result = await cli.run('taskList', { runId })
      const tasks = asArray<JsonObject>((result as JsonObject)?.tasks ?? result)
      const titles: Record<string, string> = {}
      for (const task of tasks) {
        const title = str(task?.title)
        if (!title) continue
        const dispatchId = str(task?.dispatchId)
        const id = str(task?.id)
        if (dispatchId) titles[dispatchId] = title
        if (id) titles[id] = title
      }
      taskTitleSlots.set(runId, { value: titles, at, error: null })
      taskTitleFailures.delete(runId)
      return titles
    } catch (error) {
      const message = errorMessage(error)
      taskTitleFailures.set(runId, at + ttl(TTL.taskTitleRetry))
      if (slot?.value !== undefined) {
        warnings.push(`任务标题读取失败（${runId}），使用缓存：${message}`)
        return slot.value
      }
      warnings.push(`任务标题读取失败（${runId}）：${message}`)
      return {}
    }
  }

  function fetchBotNeedsYou(
    botName: string,
    bot: RawBot,
    at: number,
    warnings: string[],
  ): Promise<NeedsYouItem[]> {
    const running = itemInFlight.get(botName)
    if (running) return running
    const task = (async (): Promise<NeedsYouItem[]> => {
      await Promise.resolve()
      try {
        const raw: RawItem[] = []
        let cursor: string | undefined
        for (let page = 0; page < 5; page += 1) {
          const params: Record<string, unknown> = { name: botName }
          if (cursor) params.cursor = cursor
          const result = await cli.run('botItems', params) as JsonObject
          raw.push(...asArray<RawItem>(result?.items))
          cursor = str(result?.nextCursor) ?? str(result?.page?.nextCursor) ?? undefined
          if (!cursor) break
          if (raw.length >= 500) break
        }
        const items = normalizeBotItems(bot, raw)
        itemSlots.set(botName, { value: items, at, error: null })
        itemFailures.delete(botName)
        itemWarned.delete(botName)
        return items
      } catch (error) {
        const message = errorMessage(error)
        const old = itemSlots.get(botName)
        itemFailures.set(botName, now() + ttl(TTL.needsYouRetry))
        itemSlots.set(botName, { value: old?.value ?? [], at: old?.at ?? 0, error: message })
        if (!itemWarned.has(botName)) {
          itemWarned.add(botName)
          const text = `Needs-you 待办读取失败（${botName}）：${message}`
          warnings.push(text)
          log(text)
        }
        return old?.value ?? []
      } finally {
        itemInFlight.delete(botName)
      }
    })()
    itemInFlight.set(botName, task)
    return task
  }

  return {
    async collect(
      hints: Record<string, WorkerHint> = {},
      trackedSessionIds: string[] = [],
      hiddenSessionIds: string[] = [],
    ): Promise<Observation> {
      const at = now()
      const warnings: string[] = []

      const botsResult = await cachedArray(
        'Bot 列表', slots.bots, ttl(TTL.bots), true, warnings,
        async () => asArray<RawBot>(((await cli.run('botList')) as JsonObject)?.bots),
        at,
      )
      slots.bots = botsResult.slot
      const bots = botsResult.value ?? []

      const worktreesResult = await cachedArray(
        '工作区列表', slots.worktrees, ttl(TTL.worktrees), false, warnings,
        async () => asArray<RawWorktree>(((await cli.run('worktreePs')) as JsonObject)?.worktrees),
        at,
      )
      slots.worktrees = worktreesResult.slot
      const worktrees = worktreesResult.value ?? []

      const agentsResult = await cachedArray(
        'Agent 会话列表', slots.agents, ttl(TTL.agents), true, warnings,
        async () => asArray<RawAgent>(((await cli.run('agentList')) as JsonObject)?.agents),
        at,
      )
      slots.agents = agentsResult.slot
      const agents = agentsResult.value ?? []

      const workersResult = await cachedArray(
        'Worker 列表', slots.workers, ttl(TTL.workers), true, warnings,
        async () => fetchAllWorkers(at, warnings),
        at,
      )
      slots.workers = workersResult.slot
      const workers = workersResult.value ?? []

      const botsByName = new Map<string, RawBot>()
      for (const bot of bots) {
        const name = str(bot?.name)
        if (name) botsByName.set(name, bot)
      }
      const agentsById = new Map<string, RawAgent>()
      for (const agent of agents) {
        const id = str(agent?.orcaSessionId)
        if (id) agentsById.set(id, agent)
      }
      const worktreesById = new Map<string, RawWorktree>()
      for (const worktree of worktrees) {
        const id = str(worktree?.worktreeId)
        if (id) worktreesById.set(id, worktree)
      }

      // Lineage is fetched only when an active worker has no persisted hint or memory cache.
      const activeRawWorkers = workers.filter((worker) => workerIsActive(worker))
      const dispatches: Record<string, RawDispatch> = {}
      const toFetch: string[] = []
      const toFetchSet = new Set<string>()
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const hint = hints[dispatchId] ?? {}
        const taskId = str(worker?.taskId) ?? str(hint.taskId)
        const cached = (taskId ? dispatchCache.get(taskId) : undefined) ?? dispatchById.get(dispatchId)
        if (cached) {
          if (taskId) dispatches[taskId] = cached
          dispatches[dispatchId] = cached
          continue
        }
        if (hint.lineageFetched) continue
        if (!taskId) continue
        const retryAt = dispatchFailures.get(taskId) ?? 0
        if (at < retryAt) continue
        if (!toFetchSet.has(taskId)) {
          toFetchSet.add(taskId)
          toFetch.push(taskId)
        }
      }
      if (toFetch.length > 0) {
        await mapLimit(toFetch, 3, async (taskId) => {
          try {
            const result = await cli.run('dispatchShow', { taskId })
            const record = (result ?? {}) as JsonObject
            const dispatch = (record.dispatch ?? record) as RawDispatch
            if (!dispatch || typeof dispatch !== 'object') return
            dispatchCache.set(taskId, dispatch)
            const id = str(dispatch.id)
            if (id) dispatchById.set(id, dispatch)
            dispatches[taskId] = dispatch
            if (id) dispatches[id] = dispatch
            dispatchFailures.delete(taskId)
          } catch (error) {
            dispatchFailures.set(taskId, at + ttl(TTL.dispatchRetry))
            warnings.push(`Worker 来源信息读取失败（${taskId}）：${errorMessage(error)}`)
          }
        })
      }
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const taskId = str(worker?.taskId) ?? str(hints[dispatchId]?.taskId)
        const cached = (taskId ? dispatchCache.get(taskId) : undefined) ?? dispatchById.get(dispatchId)
        if (cached) {
          if (taskId) dispatches[taskId] = cached
          dispatches[dispatchId] = cached
        }
      }

      // Task titles per run (cached for minutes, one fetch per run).
      const runIds = new Set<string>()
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const dispatch = (worker?.taskId ? dispatchCache.get(String(worker.taskId)) : undefined) ?? dispatchById.get(dispatchId)
        const hint = hints[dispatchId] ?? {}
        const runId = str(worker?.runId) ?? str(dispatch?.run_id) ?? str(dispatch?.runId) ?? str(hint.runId)
        if (runId) runIds.add(runId)
      }
      const taskTitles: Record<string, Record<string, string>> = {}
      await mapLimit([...runIds], 3, async (runId) => {
        taskTitles[runId] = await ensureTaskTitles(runId, at, warnings)
      })

      // Waiting observation: worker-show with a short TTL so the 2s poll stays responsive.
      const waitByDispatch: Record<string, WaitObservation> = {}
      const waitDue: string[] = []
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const slot = waitSlots.get(dispatchId) ?? null
        if (slot?.value && at - slot.at < ttl(TTL.wait)) {
          waitByDispatch[dispatchId] = slot.value
          continue
        }
        const retryAt = waitFailures.get(dispatchId) ?? 0
        if (slot?.value && at < retryAt) {
          waitByDispatch[dispatchId] = slot.value
          continue
        }
        waitDue.push(dispatchId)
      }
      if (waitDue.length > 0) {
        await mapLimit(waitDue, 2, async (dispatchId) => {
          try {
            const result = await cli.run('workerShow', { dispatchId }, { timeoutMs: 3_000 })
            const observation = (result as JsonObject)?.observation
            let obs: WaitObservation = { checked: true }
            if (observation && typeof observation === 'object' && Object.prototype.hasOwnProperty.call(observation, 'agentWait')) {
              obs = { checked: true, agentWait: (observation as JsonObject).agentWait }
            }
            waitSlots.set(dispatchId, { value: obs, at, error: null })
            waitByDispatch[dispatchId] = obs
            waitFailures.delete(dispatchId)
            waitWarned.delete(dispatchId)
          } catch (error) {
            waitFailures.set(dispatchId, at + ttl(TTL.waitRetry))
            const slot = waitSlots.get(dispatchId)
            if (slot?.value) waitByDispatch[dispatchId] = slot.value
            if (!waitWarned.has(dispatchId)) {
              waitWarned.add(dispatchId)
              warnings.push(`Worker 等待状态读取失败（${dispatchId}）：${errorMessage(error)}`)
            }
          }
        })
      }

      // Open bot items per bot: initial sweep across all bots, then hot bots
      // (active agent/work, or with cached needs_you/waiting/in_progress items)
      // every ~15s and idle bots every ~2min. Single-flight per bot and failures
      // keep the last cached items.
      const hotBots = new Set<string>()
      for (const [botName, slot] of itemSlots) {
        if ((slot.value ?? []).some((item) => {
          const status = lower(item.status)
          return status === 'needs_you' || status === 'waiting' || status === 'in_progress'
        })) hotBots.add(botName)
      }
      for (const agent of agents) {
        const state = lower(agent?.state)
        if (state !== 'working' && state !== 'blocked' && state !== 'waiting') continue
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const bot = str(worktree?.bot)
        if (bot && botsByName.has(bot)) hotBots.add(bot)
      }
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const dispatch = (worker?.taskId ? dispatchCache.get(String(worker.taskId)) : undefined)
          ?? dispatchById.get(dispatchId)
        const csid = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
          ?? str(hints[dispatchId]?.creatorSessionId)
        if (!csid) continue
        const agent = agentsById.get(csid)
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const bot = str(worktree?.bot)
        if (bot && botsByName.has(bot)) hotBots.add(bot)
      }
      const botByName = new Map<string, RawBot>()
      for (const bot of bots) {
        const name = str(bot?.name)
        if (name) botByName.set(name, bot)
      }
      const itemDue: string[] = []
      for (const [name] of botByName) {
        const slot = itemSlots.get(name)
        const hot = hotBots.has(name)
        const ttlMs = hot ? ttl(TTL.needsYouHot) : ttl(TTL.needsYouIdle)
        if (slot && at - slot.at < ttlMs) continue
        const retryAt = itemFailures.get(name) ?? 0
        if (at < retryAt) continue
        itemDue.push(name)
      }
      if (itemDue.length > 0) {
        await mapLimit(itemDue, 3, async (name) => {
          const bot = botByName.get(name)
          if (!bot) return
          await fetchBotNeedsYou(name, bot, at, warnings)
        })
      }
      const needsYou: NeedsYouItem[] = []
      const waitingItems: NeedsYouItem[] = []
      const inProgressItems: NeedsYouItem[] = []
      const botsWithItems = new Set<string>()
      for (const [botName, slot] of itemSlots) {
        for (const item of slot.value ?? []) {
          const status = lower(item.status)
          if (status === 'needs_you') needsYou.push(item)
          else if (status === 'waiting') waitingItems.push(item)
          else if (status === 'in_progress') inProgressItems.push(item)
          else continue
          botsWithItems.add(botName)
        }
      }

      // Bot chats: only for bots with active work, needs_you items or a referenced creator session.
      const candidateBots = new Set<string>()
      for (const botName of botsWithItems) candidateBots.add(botName)
      for (const id of hiddenSessionIds) {
        if (typeof id !== 'string' || !id) continue
        const agent = agentsById.get(id)
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const bot = str(worktree?.bot)
        if (bot && botsByName.has(bot)) candidateBots.add(bot)
      }
      for (const agent of agents) {
        const state = lower(agent?.state)
        if (state !== 'working' && state !== 'blocked' && state !== 'waiting') continue
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const bot = str(worktree?.bot)
        if (bot && botsByName.has(bot)) candidateBots.add(bot)
      }
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const dispatch = (worker?.taskId ? dispatchCache.get(String(worker.taskId)) : undefined) ?? dispatchById.get(dispatchId)
        const csid = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
          ?? str(hints[dispatchId]?.creatorSessionId)
        if (!csid) continue
        const agent = agentsById.get(csid)
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const bot = str(worktree?.bot)
        if (bot && botsByName.has(bot)) candidateBots.add(bot)
      }
      await mapLimit([...candidateBots], 3, async (botName) => {
        await ensureChats(botName, at, warnings)
      })

      // Fallback: if an active session's bot cannot be proven from worktrees or loaded chats,
      // load every bot's chats occasionally (throttled) to look it up by chat id.
      const chatLookup = new Map<string, string>()
      for (const [botName, slot] of chatSlots) {
        for (const chat of slot.value ?? []) {
          const id = str(chat?.id)
          if (id) chatLookup.set(id, botName)
        }
      }
      const assignees = new Set<string>()
      for (const worker of workers) {
        const sid = extractAssigneeSessionId(worker)
        if (sid) assignees.add(sid)
      }
      const unresolved = new Set<string>()
      for (const agent of agents) {
        const state = lower(agent?.state)
        if (state !== 'working' && state !== 'blocked' && state !== 'waiting') continue
        const id = str(agent?.orcaSessionId)
        if (!id || assignees.has(id)) continue
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const botFromWorktree = str(worktree?.bot)
        if (chatLookup.has(id)) continue
        if (botFromWorktree && botsByName.has(botFromWorktree)) continue
        unresolved.add(id)
      }
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const dispatch = (worker?.taskId ? dispatchCache.get(String(worker.taskId)) : undefined) ?? dispatchById.get(dispatchId)
        const csid = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
          ?? str(hints[dispatchId]?.creatorSessionId)
        if (!csid || chatLookup.has(csid) || assignees.has(csid)) continue
        const agent = agentsById.get(csid)
        const worktree = worktreesById.get(str(agent?.worktreeId) ?? '')
        const botFromWorktree = str(worktree?.bot)
        if (botFromWorktree && botsByName.has(botFromWorktree)) continue
        unresolved.add(csid)
      }
      if (unresolved.size > 0 && at - lastFullChatFetch >= ttl(TTL.fullChats)) {
        lastFullChatFetch = at
        const allBotNames = bots.map((bot) => str((bot as JsonObject)?.name)).filter((name): name is string => Boolean(name))
        await mapLimit(allBotNames, 3, async (botName) => {
          await ensureChats(botName, at, warnings)
        })
      }

      const chats: Array<{ botName: string; chat: RawChat }> = []
      for (const [botName, slot] of chatSlots) {
        for (const chat of slot.value ?? []) chats.push({ botName, chat })
      }

      // Session agent/model: look up only active sessions and the creator sessions of
      // active workers; the reader caches each id with a TTL, so the DB is not touched
      // on every 2s poll.
      const modelAssignees = new Set<string>()
      for (const worker of workers) {
        const sid = extractAssigneeSessionId(worker)
        if (sid) modelAssignees.add(sid)
      }
      const modelSessionIds = new Set<string>()
      for (const worker of activeRawWorkers) {
        const dispatchId = str(worker?.dispatchId)
        if (!dispatchId) continue
        const dispatch = (worker?.taskId ? dispatchCache.get(String(worker.taskId)) : undefined)
          ?? dispatchById.get(dispatchId)
        const hint = hints[dispatchId] ?? {}
        const assignee = str(dispatch?.assignee_orca_session_id) ?? str(dispatch?.assigneeOrcaSessionId)
          ?? str(hint.assigneeSessionId) ?? extractAssigneeSessionId(worker)
        if (assignee) modelAssignees.add(assignee)
        const creatorSessionId = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
          ?? str(hint.creatorSessionId)
        if (creatorSessionId) modelSessionIds.add(creatorSessionId)
      }
      for (const agent of agents) {
        const id = str(agent?.orcaSessionId)
        if (!id || modelAssignees.has(id)) continue
        const state = lower(agent?.state)
        if (state !== 'working' && state !== 'blocked' && state !== 'waiting') continue
        const hostId = str(agent?.hostId)
        if (hostId && hostId !== 'local') continue
        modelSessionIds.add(id)
      }
      for (const item of [...needsYou, ...waitingItems, ...inProgressItems]) modelSessionIds.add(item.chatId)
      // Hidden tracked sessions need provider/model metadata for done observations.
      for (const id of hiddenSessionIds) {
        if (typeof id === 'string' && id.length > 0 && id.length <= 256 && modelSessionIds.size < 500) {
          modelSessionIds.add(id)
        }
      }
      // Existing tracked sessions (including already-finished ones from persisted
      // state) are bounded and cached by the reader so their real createdAt can be
      // backfilled for ordering without querying the DB on every poll.
      for (const id of trackedSessionIds) {
        if (typeof id === 'string' && id.length > 0 && id.length <= 256 && modelSessionIds.size < 500) {
          modelSessionIds.add(id)
        }
      }
      let sessionModels: Record<string, SessionModelInfo> = {}
      if (modelSessionIds.size > 0) {
        try {
          sessionModels = await sessionModelReader.get([...modelSessionIds])
        } catch (error) {
          if (!modelErrorLogged) {
            modelErrorLogged = true
            log(`读取会话模型失败，仅显示 agent：${errorMessage(error)}`)
          }
        }
      }

      const observation = buildObservation({
        now: at,
        bots,
        chats,
        agents,
        worktrees,
        workers,
        dispatches,
        taskTitles,
        waitByDispatch,
        hints,
        sessionModels,
        botItems: [...needsYou, ...waitingItems, ...inProgressItems],
        hiddenSessionIds,
        extraWarnings: warnings,
      })
      // Dedupe warnings while preserving order.
      observation.warnings = [...new Set(observation.warnings)]
      return observation
    },
  }
}
