// Normalizes the read-only local Orca CLI data into sessions and Workers, finished ones included.
// The pure buildObservation() is what tests exercise; createLiveCollector() only adds
// caching, bounded concurrency and defensive reads around it.
import { historyCutoff, isWithinRetention } from './dismissals.ts'
import type { OrcaCli } from './orca-cli.ts'
import {
  asArray, errorMessage, finiteTimestamp, lower, mapLimit, parseDispatchTime, sessionOfIncarnation, str,
  workerIsActive,
  type JsonObject,
} from './orca-values.ts'
import type { WaitItemTarget } from './protocol.ts'
import {
  createSessionModelReader,
  type SessionModelInfo,
  type SessionModelReader,
} from './session-models.ts'
import {
  createWorkerHistoryReader,
  type WorkerCacheStore,
  type WorkerHistory,
} from './worker-history.ts'

export { parseDispatchTime, workerIsActive } from './orca-values.ts'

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
  /** Latest activity time = max(agent.updatedAt, chat.lastActivityAt). */
  activityAt: number | null
  /** When the live state shown here began, as reported by Orca; null for finished sessions. */
  startedAt: number | null
  status: 'working' | 'waiting' | 'waiting_external' | 'done'
  waitNote: string | null
  /** Open item backing waitNote, when the note names a real positive item number. */
  waitItem?: WaitItemTarget | null
  agent: string | null
  model: string | null
  workspace: string | null
  /** Orca 仓库信息，用于把同一项目的不同工作区归到一起。目录工作区不需要这一层。 */
  project?: { id: string; name: string } | null
  /** `worktree ps` 返回的实际目录，旧版或暂时缺少工作区记录时为空。 */
  workspacePath?: string | null
  worktreeId: string | null
  botId: string | null
  botName: string | null
  chatId: string | null
  chatTitle: string | null
  chatHome: boolean
  isDirect: boolean
}

export type ObservedWorker = {
  dispatchId: string
  taskId: string | null
  runId: string | null
  name: string
  title: string | null
  agentLabel: string
  status: 'working' | 'waiting' | 'queued' | 'done'
  waitNote: string | null
  startedAt: number | null
  finishedAt: number | null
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
  /** Live sessions plus finished ones inside the retention window. */
  sessions: ObservedSession[]
  /** Metadata for every session id referenced (listed sessions plus Worker creators). */
  sessionMeta: Record<string, ObservedSession>
  /** Live Workers plus finished ones with known lineage. */
  workers: ObservedWorker[]
  warnings: string[]
  /** False when part of the history could not be read this time. */
  complete: boolean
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
  /** Session provider/model read from the local Orca session records DB. */
  sessionModels?: Record<string, SessionModelInfo>
  /** Open needs_you items across bots; any chat with one is waiting. */
  needsYou?: NeedsYouItem[]
  /** All open bot items (needs_you + waiting + in_progress); waiting/in_progress mark done sessions 等待中. */
  botItems?: NeedsYouItem[]
  extraWarnings?: string[]
  /** Defaults to true; the live collector clears it when a history read is partial. */
  complete?: boolean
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

function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id
}

export function extractAssigneeSessionId(worker: RawWorker): string | null {
  return sessionOfIncarnation(worker?.resource?.endpointIncarnation)
    ?? str(worker?.assigneeOrcaSessionId) ?? str(worker?.assigneeSessionId) ?? str(worker?.assignee_orca_session_id)
}

const QUEUED_STATES = new Set(['queued', 'pending', 'scheduled', 'starting', 'waiting_to_start'])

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
  // `worktree ps` repeats each open agent and adds when its current state began.
  const stateStarts = new Map<string, { state: string; at: number }>()
  for (const worktree of input.worktrees) {
    for (const row of asArray<JsonObject>(worktree?.agents)) {
      const id = str(row?.orcaSessionId)
      const at = parseDispatchTime(row?.stateStartedAt)
      if (id && at !== null) stateStarts.set(id, { state: lower(row?.state), at })
    }
  }

  const allAssignees = new Set<string>()
  for (const worker of input.workers) {
    const sid = extractAssigneeSessionId(worker)
    if (sid) allAssignees.add(sid)
  }
  // Prefer the record of this very dispatch: a retried task has several.
  const dispatchFor = (worker: RawWorker): RawDispatch | null => {
    const taskId = str(worker?.taskId)
    const dispatchId = str(worker?.dispatchId)
    if (dispatchId && dispatches[dispatchId]) return dispatches[dispatchId]
    if (taskId && dispatches[taskId]) return dispatches[taskId]
    return null
  }
  const assigneeOf = (worker: RawWorker): string | null => {
    const dispatch = dispatchFor(worker)
    return str(dispatch?.assignee_orca_session_id) ?? str(dispatch?.assigneeOrcaSessionId)
      ?? extractAssigneeSessionId(worker)
  }
  for (const worker of input.workers) {
    const assignee = assigneeOf(worker)
    if (assignee) allAssignees.add(assignee)
  }

  const describeSession = (sessionId: string, agent?: RawAgent): ObservedSession => {
    const worktreeId = str(agent?.worktreeId)
    const worktree = worktreeId ? worktrees.get(worktreeId) : undefined
    const repoName = str(worktree?.repo) ?? str(agent?.repo)
    // 工作区列表暂不可用时，Git 工作区 ID 的 `repoId::path` 前缀仍可区分同名项目。
    const repoId = str(worktree?.repoId) ?? str(agent?.repoId)
      ?? (worktreeId?.includes('::') ? worktreeId.split('::', 1)[0] : null)
    const project = repoId && repoName && worktree?.workspaceKind !== 'folder'
      ? { id: repoId, name: repoName }
      : null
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
    let status: ObservedSession['status'] = agentWorking ? 'working' : 'done'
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
    // The two lists are cached separately; only trust a start time for the same state.
    const stateStart = stateStarts.get(sessionId)
    const liveStartedAt = stateStart && stateStart.state === state ? stateStart.at : null
    const startedAt = status === 'done' ? null : liveStartedAt ?? (agentWorking ? null : activityAt)
    return {
      orcaSessionId: sessionId,
      name: title,
      title,
      where,
      createdAt: finiteTimestamp(modelInfo?.createdAt),
      activityAt,
      startedAt,
      status,
      waitNote,
      waitItem,
      agent: agentName,
      model: modelName,
      workspace,
      project,
      workspacePath: str(worktree?.path),
      worktreeId: str(agent?.worktreeId) ?? str(worktree?.worktreeId),
      botId: bot?.id ?? null,
      botName: bot?.name ?? null,
      chatId: str(chat?.id) ?? (bot ? sessionId : null),
      chatTitle,
      chatHome: chat?.home === true,
      isDirect: !bot,
    }
  }

  const sessions: ObservedSession[] = []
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
    if (hostId && hostId !== 'local') continue
    const meta = describeSession(sessionId, agent)
    if (!agentActive && !hasOpenItem && !isWithinRetention(meta.activityAt, input.now)) continue
    sessions.push(meta)
    addedSessionIds.add(sessionId)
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
    sessions.push(describeSession(chatId, agent))
    addedSessionIds.add(chatId)
  }

  // `agent list` drops chats that are asleep or closed; `bot chats` still has them. Group chats are
  // not sessions, and a chat nobody ever used is not a task.
  for (const [chatId, { chat }] of chatLookup) {
    if (addedSessionIds.has(chatId) || agents.has(chatId) || allAssignees.has(chatId)) continue
    if (isGroupChatId(chatId) || (!str(chat.lastAsked) && !str(chat.lastSaid))) continue
    if (!isWithinRetention(parseDispatchTime(chat.lastActivityAt), input.now)) continue
    sessions.push(describeSession(chatId, undefined))
    addedSessionIds.add(chatId)
  }

  const workers: ObservedWorker[] = []
  for (const raw of input.workers) {
    const dispatchId = str(raw?.dispatchId)
    if (!dispatchId) continue
    const active = workerIsActive(raw)
    const dispatch = dispatchFor(raw)
    // Without its lineage a finished Worker has neither a parent nor a date to show it by.
    if (!active && !dispatch) continue
    const taskId = str(raw?.taskId) ?? str(dispatch?.task_id) ?? str(dispatch?.taskId)
    const runId = str(raw?.runId) ?? str(dispatch?.run_id) ?? str(dispatch?.runId)
    const creatorSessionId = str(dispatch?.creator_orca_session_id) ?? str(dispatch?.creatorSessionId)
    const creatorDispatchId = str(dispatch?.creator_dispatch_id) ?? str(dispatch?.creatorDispatchId)
    const assigneeSessionId = assigneeOf(raw)
    const startedAt = parseDispatchTime(
      dispatch?.dispatched_at ?? dispatch?.dispatchedAt ?? dispatch?.created_at ?? dispatch?.createdAt,
    ) ?? parseDispatchTime(raw?.dispatchedAt ?? raw?.startedAt ?? raw?.createdAt)
    const createdAt = parseDispatchTime(dispatch?.created_at ?? dispatch?.createdAt)
      ?? parseDispatchTime(dispatch?.dispatched_at ?? dispatch?.dispatchedAt)
      ?? parseDispatchTime(raw?.createdAt ?? raw?.created_at ?? raw?.dispatchedAt ?? raw?.dispatched_at ?? raw?.startedAt)
    const worktreeId = str(raw?.resource?.worktreeId) ?? str(raw?.projection?.workspace?.id)
    const terminalId = str(raw?.agentTerminalHandle) ?? str(raw?.resource?.terminalHandle)
    // Released Workers no longer name their agent; their session or its record still does.
    const assigneeRecord = assigneeSessionId ? input.sessionModels?.[assigneeSessionId] : undefined
    const assigneeAgent = agentModelLabel(
      (assigneeSessionId ? agents.get(assigneeSessionId)?.agent : null) ?? assigneeRecord?.provider,
      assigneeRecord?.model,
    )
    const assigneeActivityAt = assigneeSessionId
      ? parseDispatchTime(agents.get(assigneeSessionId)?.updatedAt)
      : null
    const finishedAt = active ? null : parseDispatchTime(dispatch?.completed_at ?? dispatch?.completedAt)
      ?? assigneeActivityAt ?? startedAt
    const waitNote = active ? extractWaitNote(raw, waitByDispatch[dispatchId]) : null
    let status: ObservedWorker['status'] = 'done'
    if (active) status = waitNote ? 'waiting' : (workerIsQueued(raw) ? 'queued' : 'working')
    const worktree = worktreeId ? worktrees.get(worktreeId) : undefined
    const runTitles = runId ? taskTitles[runId] ?? {} : {}
    const taskTitle = str(runTitles[dispatchId]) ?? str(dispatchId ? runTitles[taskId ?? ''] : null)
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
      agentLabel: workerAgentLabel(raw, assigneeAgent),
      status,
      waitNote,
      startedAt,
      finishedAt,
      createdAt,
      worktreeId,
      terminalId,
      creatorSessionId,
      creatorDispatchId,
      assigneeSessionId,
    })
  }

  // Creators are described even when they are finished, aged out or themselves a Worker's session,
  // because their Workers need a session to hang from.
  const sessionMeta: Record<string, ObservedSession> = {}
  for (const session of sessions) sessionMeta[session.orcaSessionId] = session
  for (const { creatorSessionId } of workers) {
    if (creatorSessionId) sessionMeta[creatorSessionId] ??= describeSession(creatorSessionId, agents.get(creatorSessionId))
  }

  return { bots, sessions, sessionMeta, workers, warnings, complete: input.complete !== false }
}

// ---------------------------------------------------------------------------
// Live collector

type Slot<T> = { value?: T; at: number; error?: string | null }

export type Collector = {
  /** `since` spares reading the history of Workers the board will not show; it hides nothing. */
  collect(since?: number | null): Promise<Observation>
}

export type LiveCollectorOptions = {
  cli: OrcaCli
  now?: () => number
  ttlScale?: number
  sessionModelReader?: SessionModelReader
  /** Where resolved Worker lineage may be kept across restarts. */
  workerCache?: WorkerCacheStore
  log?: (message: string) => void
}

const TTL = {
  bots: 60_000,
  worktrees: 15_000,
  agents: 400,
  workers: 350,
  chats: 60_000,
  chatsIdle: 300_000,
  taskTitles: 120_000,
  taskTitlesIdle: 3_600_000,
  wait: 8_000,
  needsYouHot: 15_000,
  needsYouIdle: 120_000,
  needsYouRetry: 20_000,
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
  }
  const chatSlots = new Map<string, Slot<RawChat[]>>()
  const chatFailures = new Map<string, number>()
  const taskTitleSlots = new Map<string, Slot<Record<string, string>>>()
  const taskTitleFailures = new Map<string, number>()
  const waitSlots = new Map<string, Slot<WaitObservation>>()
  const waitFailures = new Map<string, number>()
  const waitWarned = new Set<string>()
  const itemSlots = new Map<string, Slot<NeedsYouItem[]>>()
  const itemFailures = new Map<string, number>()
  const itemInFlight = new Map<string, Promise<NeedsYouItem[]>>()
  const itemWarned = new Set<string>()
  const workerReader = createWorkerHistoryReader({ cli, now, ttl, log, cache: options.workerCache })
  let workersAt = -Infinity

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

  async function ensureChats(botName: string, ttlMs: number, at: number, warnings: string[]): Promise<RawChat[]> {
    const slot = chatSlots.get(botName) ?? null
    if (slot && at - slot.at < ttlMs && slot.value !== undefined) {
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

  async function ensureTaskTitles(
    runId: string,
    ttlMs: number,
    at: number,
    warnings: string[],
  ): Promise<Record<string, string>> {
    const slot = taskTitleSlots.get(runId) ?? null
    if (slot && slot.value !== undefined && at - slot.at < ttlMs) return slot.value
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

  // An item list that never loaded or last failed may be hiding an open item.
  function botItemsFailed(bots: RawBot[]): boolean {
    return bots.some((bot) => {
      const name = str(bot?.name)
      return name !== null && (!itemSlots.has(name) || Boolean(itemSlots.get(name)?.error))
    })
  }

  return {
    async collect(since: number | null = null): Promise<Observation> {
      const at = now()
      const cutoff = historyCutoff(at, since)
      const warnings: string[] = []

      const [botsResult, worktreesResult, agentsResult] = await Promise.all([
        cachedArray(
          'Bot 列表', slots.bots, ttl(TTL.bots), true, warnings,
          async () => asArray<RawBot>(((await cli.run('botList')) as JsonObject)?.bots),
          at,
        ),
        cachedArray(
          '工作区列表', slots.worktrees, ttl(TTL.worktrees), false, warnings,
          async () => asArray<RawWorktree>(((await cli.run('worktreePs')) as JsonObject)?.worktrees),
          at,
        ),
        cachedArray(
          'Agent 会话列表', slots.agents, ttl(TTL.agents), true, warnings,
          async () => asArray<RawAgent>(((await cli.run('agentList')) as JsonObject)?.agents),
          at,
        ),
        at - workersAt >= ttl(TTL.workers)
          ? workerReader.refreshRows(at, cutoff, warnings).then(() => { workersAt = at })
          : undefined,
      ])
      slots.bots = botsResult.slot
      slots.worktrees = worktreesResult.slot
      slots.agents = agentsResult.slot
      const bots = botsResult.value ?? []
      const worktrees = worktreesResult.value ?? []
      const agents = agentsResult.value ?? []

      const botsByName = new Map<string, RawBot>()
      for (const bot of bots) {
        const name = str(bot?.name)
        if (name) botsByName.set(name, bot)
      }
      const agentsById = new Map<string, RawAgent>()
      const recentSessions = new Set<string>()
      for (const agent of agents) {
        const id = str(agent?.orcaSessionId)
        if (!id) continue
        agentsById.set(id, agent)
        if ((parseDispatchTime(agent?.updatedAt) ?? 0) >= cutoff) recentSessions.add(id)
      }
      const worktreesById = new Map<string, RawWorktree>()
      for (const worktree of worktrees) {
        const id = str(worktree?.worktreeId)
        if (id) worktreesById.set(id, worktree)
      }

      const history: WorkerHistory = await workerReader.resolve(at, cutoff, recentSessions, warnings)
      const workers = history.rows
      const activeRawWorkers = workers.filter((worker) => workerIsActive(worker))
      const dispatches: Record<string, RawDispatch> = {}
      for (const [id, item] of history.lineage) {
        dispatches[id] = {
          creator_orca_session_id: item.creatorSessionId,
          creator_dispatch_id: item.creatorDispatchId,
          assignee_orca_session_id: item.assigneeSessionId,
          created_at: item.createdAt,
          dispatched_at: item.startedAt,
          completed_at: item.finishedAt,
        }
      }
      const dispatchOf = (worker: RawWorker): RawDispatch | undefined => dispatches[str(worker?.dispatchId) ?? '']
      const recentWorkers = workers.filter((worker) => {
        const dispatch = dispatchOf(worker)
        return workerIsActive(worker)
          || (dispatch?.completed_at ?? dispatch?.dispatched_at ?? 0) >= cutoff
      })

      // Task titles, one read per run. Runs without live Workers are only read again when a
      // dispatched task is missing from them.
      const runTasks = new Map<string, { live: boolean; tasks: string[] }>()
      for (const worker of recentWorkers) {
        const runId = str(worker?.runId)
        if (!runId) continue
        const run = runTasks.get(runId) ?? { live: false, tasks: [] }
        run.live ||= workerIsActive(worker)
        const taskId = str(worker?.taskId)
        if (taskId) run.tasks.push(taskId)
        runTasks.set(runId, run)
      }
      const taskTitles: Record<string, Record<string, string>> = {}
      await mapLimit([...runTasks], 6, async ([runId, run]) => {
        const titles = taskTitleSlots.get(runId)?.value
        const settled = !run.live && titles !== undefined && run.tasks.every((id) => titles[id])
        taskTitles[runId] = await ensureTaskTitles(
          runId, ttl(settled ? TTL.taskTitlesIdle : TTL.taskTitles), at, warnings,
        )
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
        const csid = str(dispatchOf(worker)?.creator_orca_session_id)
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
        await mapLimit(itemDue, 4, async (name) => {
          const bot = botByName.get(name)
          if (!bot) return
          await fetchBotNeedsYou(name, bot, at, warnings)
        })
      }
      const needsYou: NeedsYouItem[] = []
      const waitingItems: NeedsYouItem[] = []
      const inProgressItems: NeedsYouItem[] = []
      for (const slot of itemSlots.values()) {
        for (const item of slot.value ?? []) {
          const status = lower(item.status)
          if (status === 'needs_you') needsYou.push(item)
          else if (status === 'waiting') waitingItems.push(item)
          else if (status === 'in_progress') inProgressItems.push(item)
        }
      }

      // Every bot's chats: they name sessions and are the only record of sleeping or closed ones.
      await mapLimit([...botByName.keys()], 4, async (botName) => {
        await ensureChats(botName, ttl(hotBots.has(botName) ? TTL.chats : TTL.chatsIdle), at, warnings)
      })

      const chats: Array<{ botName: string; chat: RawChat }> = []
      for (const [botName, slot] of chatSlots) {
        for (const chat of slot.value ?? []) chats.push({ botName, chat })
      }

      const input: ObservationInput = {
        now: at,
        bots,
        chats,
        agents,
        worktrees,
        workers,
        dispatches,
        taskTitles,
        waitByDispatch,
        botItems: [...needsYou, ...waitingItems, ...inProgressItems],
        extraWarnings: warnings,
        complete: history.complete
          && !botItemsFailed(bots)
          && bots.every((bot) => chatSlots.has(str(bot?.name) ?? '')),
      }
      let observation = buildObservation(input)

      // Agent, model and creation time come from the session records DB. Which sessions matter is
      // only known once the observation exists, so it is described again with them filled in.
      const modelSessionIds = new Set(Object.keys(observation.sessionMeta))
      for (const worker of recentWorkers) {
        const assignee = str(dispatchOf(worker)?.assignee_orca_session_id) ?? extractAssigneeSessionId(worker)
        if (assignee && !worker?.projection?.provider?.id) modelSessionIds.add(assignee)
      }
      if (modelSessionIds.size > 0) {
        try {
          const sessionModels = await sessionModelReader.get([...modelSessionIds])
          observation = buildObservation({ ...input, sessionModels })
        } catch (error) {
          if (!modelErrorLogged) {
            modelErrorLogged = true
            log(`读取会话模型失败，仅显示 agent：${errorMessage(error)}`)
          }
        }
      }
      // Dedupe warnings while preserving order.
      observation.warnings = [...new Set(observation.warnings)]
      return observation
    },
  }
}
