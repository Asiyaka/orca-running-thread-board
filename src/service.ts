// 看板服务：维护运行树、看板隐藏记录和已关闭会话列表。
// 定位请求会切换 Orca 的会话、工作区或终端；列表查询只读，隐藏只改变看板。
import {
  buildBoard,
  buildSnapshot,
  createBoardMemory,
  dismissNode,
  reviewDismissals,
  type Board,
} from './board.ts'
import {
  DISMISSALS_KEY,
  isWithinRetention,
  LEGACY_STATE_KEY,
  mergeLegacyDismissals,
  parseDismissals,
  serializeDismissals,
  type DismissalStore,
} from './dismissals.ts'
import type { Collector } from './collector.ts'
import { createLiveCollector } from './collector.ts'
import { WORKER_CACHE_KEY } from './worker-history.ts'
import { createClosedSessionReader, type ClosedSessionReader } from './closed-sessions.ts'
import { orcaSessionIdPattern, revealSession } from './session-navigation.ts'
import {
  createOrcaCliClient,
  isSafeWorktreeId,
  OrcaCliError,
  type ActivateWorktreeParams,
  type OpenBotChatParams,
  type OpenBotItemParams,
  type OrcaCli,
} from './orca-cli.ts'
import type {
  BoardDismissResponse,
  BoardGetResponse,
  BoardOpenItemResponse,
  BoardSnapshot,
  BoardViewResponse,
  ClosedSessionsResponse,
} from './protocol.ts'

export type OrcaHostLike = {
  storage: {
    get(key: string): Promise<any>
    set(key: string, value: any): Promise<any>
  }
  log?(message: string): void
  host?: {
    has(method: string): boolean
    call(method: any, ...args: any[]): Promise<any>
  }
}

export type BoardOpener = {
  openBotChat(params: OpenBotChatParams): Promise<unknown>
  activateWorktree(params: ActivateWorktreeParams): Promise<unknown>
  openBotItem(params: OpenBotItemParams): Promise<unknown>
}

export type BoardServiceOptions = {
  orca: OrcaHostLike
  collector?: Collector
  opener?: BoardOpener
  /** 精确定位已有的直接工作区会话；测试注入替身以免操作真实 Orca。 */
  sessionRevealer?: (sessionId: string) => Promise<void>
  /** 注入会话读取器，便于在测试中隔离本机 Orca/Codex 数据。 */
  closedSessions?: ClosedSessionReader
  cli?: OrcaCli
  now?: () => number
  ttlMs?: number
  log?: (message: string) => void
}

export type BoardService = {
  get(): Promise<BoardGetResponse>
  view(input: unknown): Promise<BoardViewResponse>
  openItem(input: unknown): Promise<BoardOpenItemResponse>
  dismiss(input: unknown): Promise<BoardDismissResponse>
  listClosed(): Promise<ClosedSessionsResponse>
  openClosed(input: unknown): Promise<BoardViewResponse>
  dispose(): void
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function short(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text
}

function validId(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const id = (input as { id?: unknown }).id
  if (typeof id !== 'string') return null
  const trimmed = id.trim()
  if (!trimmed || trimmed.length > 200) return null
  return trimmed
}

export function createBoardService(options: BoardServiceOptions): BoardService {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? 800
  const cli = options.cli ?? createOrcaCliClient()
  const log = (message: string): void => {
    const text = `[运行线程看板] ${message}`
    try {
      if (options.log) options.log(text)
      else options.orca.log?.(text)
    } catch {
      // Logging must never break the board.
    }
  }
  const collector = options.collector ?? createLiveCollector({
    cli,
    now,
    log,
    workerCache: {
      load: () => options.orca.storage.get(WORKER_CACHE_KEY),
      save: (value) => options.orca.storage.set(WORKER_CACHE_KEY, value),
    },
  })
  const opener: BoardOpener = options.opener ?? cli
  const closedSessions = options.closedSessions ?? createClosedSessionReader({ now })
  type ClosedWorkspaceLabel = Pick<ClosedSessionsResponse['groups'][number], 'name' | 'path' | 'project'>
  let worktreeLabels = new Map<string, ClosedWorkspaceLabel>()
  let worktreeLabelsUntil = -Infinity
  let closedListPending: Promise<ClosedSessionsResponse> | null = null
  const openingClosed = new Set<string>()

  // Tasks come from Orca on every refresh; only `closed` is ours to keep.
  const memory = createBoardMemory()
  let board: Board = { nodes: {}, complete: false }
  let closed: DismissalStore = { entries: {}, legacyMergedAt: null, since: null }
  let loaded = false
  let loadPromise: Promise<void> | null = null
  let loadError: string | null = null
  let lastGoodSnapshot: BoardSnapshot | null = null
  let lastWarnings: string[] = []
  let lastCollectAt = -Infinity
  let lastError: string | null = null
  let inFlight: Promise<BoardGetResponse> | null = null
  let saveChain: Promise<void> = Promise.resolve()
  let lastSaveError: string | null = null
  let needsSave = false
  let disposed = false

  // Until the records are read, nothing may be saved over them: a failed read is retried on the
  // next refresh, and closings made meanwhile are kept in memory and merged in.
  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        const [raw, legacy] = await Promise.all([
          options.orca.storage.get(DISMISSALS_KEY),
          options.orca.storage.get(LEGACY_STATE_KEY),
        ])
        const stored = parseDismissals(raw) ?? { entries: {}, legacyMergedAt: null, since: null }
        if (raw != null && !parseDismissals(raw)) log('关闭记录无法识别，已忽略并从旧版状态重新迁移')
        const merged = mergeLegacyDismissals(stored, legacy)
        const early = closed.entries
        closed = { ...merged.store, entries: { ...merged.store.entries, ...early } }
        if (merged.changed || Object.keys(early).length > 0) needsSave = true
        loaded = true
        loadError = null
      } catch (error) {
        const message = errorText(error)
        if (loadError !== message) log(`读取关闭记录失败，下次刷新重试：${message}`)
        loadError = message
      }
    })()
    try {
      await loadPromise
    } finally {
      loadPromise = null
    }
  }

  function saveClosed(): Promise<void> {
    if (!loaded) return Promise.resolve()
    const saving = closed
    const value = serializeDismissals(saving)
    needsSave = true
    saveChain = saveChain.then(async () => {
      try {
        await options.orca.storage.set(DISMISSALS_KEY, value)
        lastSaveError = null
        if (closed === saving) needsSave = false
      } catch (error) {
        const message = errorText(error)
        if (lastSaveError !== message) log(`保存关闭记录失败（继续保留在内存中）：${message}`)
        lastSaveError = message
      }
    })
    return saveChain
  }

  function storageWarnings(): string[] {
    return [
      ...(loadError ? [`关闭记录读取失败，已关闭的任务可能暂时出现：${loadError}`] : []),
      ...(lastSaveError ? [`关闭记录保存失败，仅在内存中生效：${lastSaveError}`] : []),
    ]
  }

  async function runRefresh(): Promise<BoardGetResponse> {
    try {
      await ensureLoaded()
      const observation = await collector.collect(closed.since)
      const at = now()
      board = buildBoard(observation, at, memory, closed.since)
      const review = reviewDismissals(board, closed.entries, at)
      if (review.changed) {
        closed = { ...closed, entries: review.dismissals }
        needsSave = true
      }
      // Retention has caught up with it: from here on the 7 days alone decide.
      if (closed.since !== null && !isWithinRetention(closed.since, at)) {
        closed = { ...closed, since: null }
        needsSave = true
      }
      if (needsSave) await saveClosed()
      lastError = null
      lastWarnings = [...(observation.warnings ?? []), ...storageWarnings()]
      const snapshot = buildSnapshot(board, closed.entries, at)
      lastGoodSnapshot = snapshot
      lastCollectAt = at
      return {
        ok: true,
        snapshot,
        ...(lastWarnings.length > 0 ? { warnings: lastWarnings } : {}),
      }
    } catch (error) {
      const message = errorText(error)
      const at = now()
      if (lastError !== message) log(`刷新看板数据失败：${message}`)
      lastError = message
      lastCollectAt = at
      const snapshot = lastGoodSnapshot ?? buildSnapshot(board, closed.entries, at)
      const warnings = [`刷新失败，显示上次数据：${message}`]
      lastWarnings = warnings
      return { ok: false, error: message, snapshot, warnings }
    }
  }

  async function get(): Promise<BoardGetResponse> {
    if (disposed) throw new Error('service disposed')
    await ensureLoaded()
    if (inFlight) return inFlight
    const at = now()
    if (!lastError && lastGoodSnapshot && at - lastCollectAt < ttlMs) {
      return {
        ok: true,
        snapshot: lastGoodSnapshot,
        ...(lastWarnings.length > 0 ? { warnings: lastWarnings } : {}),
      }
    }
    const task = runRefresh()
    inFlight = task
    try {
      return await task
    } finally {
      if (inFlight === task) inFlight = null
    }
  }

  // The board only lives in memory; after a restart the first action has to build it.
  async function ensureBoard(): Promise<void> {
    if (!lastGoodSnapshot) await get()
  }

  async function openWorkspace(worktreeId: string): Promise<void> {
    if (!isSafeWorktreeId(worktreeId)) {
      throw new OrcaCliError('invalid_params', '工作区 ID 无效')
    }
    let hostError: string | null = null
    const host = options.orca.host
    if (host?.has('workspace.open')) {
      try {
        const result = await host.call('workspace.open', { workspaceId: worktreeId })
        if (result?.opened !== false) return
      } catch (error) {
        hostError = errorText(error)
      }
    }
    try {
      await opener.activateWorktree({ worktreeId })
    } catch (error) {
      const cliError = errorText(error)
      throw new OrcaCliError(
        error instanceof OrcaCliError ? error.code : 'open_failed',
        hostError ? `${cliError}（工作区 API：${hostError}）` : cliError,
      )
    }
  }

  /** 工作区名称只用于显示。缓存 CLI 元数据，无法读取时继续按持久工作区 ID 分组。 */
  async function closedWorkspaceLabels() {
    if (now() >= worktreeLabelsUntil) {
      worktreeLabelsUntil = now() + 60_000
      try {
        const result = await cli.run('worktreePs') as { worktrees?: Array<Record<string, unknown>> }
        const labels = new Map<string, ClosedWorkspaceLabel>()
        for (const row of result?.worktrees ?? []) {
          if (!row || typeof row.worktreeId !== 'string') continue
          const repo = typeof row.repo === 'string' ? row.repo : ''
          const displayName = typeof row.displayName === 'string' ? row.displayName : ''
          const name = displayName || repo
          const repoId = typeof row.repoId === 'string' ? row.repoId : ''
          // 同名项目可能是不同仓库。目录工作区即使有 repoId，也继续作为独立分组。
          const project = repoId && repo && row.workspaceKind !== 'folder' ? { id: repoId, name: repo } : null
          if (name) labels.set(row.worktreeId, { name, project, path: typeof row.path === 'string' ? row.path : null })
        }
        worktreeLabels = labels
      } catch {
        worktreeLabelsUntil = now() + 10_000
      }
    }
    return worktreeLabels
  }

  /** 同时打开多个面板时合用一次读取。归档状态每次重新查，工作区名称另行缓存。 */
  function listClosed(): Promise<ClosedSessionsResponse> {
    if (closedListPending) return closedListPending
    closedListPending = (async () => {
      try {
        const { sessions, unverified } = await closedSessions.read()
        const labels = sessions.length ? await closedWorkspaceLabels() : worktreeLabels
        const groups = new Map<string, ClosedSessionsResponse['groups'][number]>()
        sessions.sort((a, b) => (b.observedClosedAt ?? b.activityAt ?? 0) - (a.observedClosedAt ?? a.activityAt ?? 0)
          || a.id.localeCompare(b.id))
        for (const { workspaceId, ...session } of sessions) {
          let group = groups.get(workspaceId)
          if (!group) {
            const known = labels.get(workspaceId)
            const delimiter = workspaceId.indexOf('::')
            const path = delimiter >= 0 ? workspaceId.slice(delimiter + 2) : null
            const name = path?.split(/[\\/]/).filter(Boolean).at(-1) ?? workspaceId
            group = {
              id: workspaceId, name: known?.name ?? name, path: known?.path ?? path,
              project: known?.project ?? null, sessions: [],
            }
            groups.set(workspaceId, group)
          }
          group.sessions.push(session)
        }
        return { ok: true, groups: [...groups.values()], unverified }
      } catch {
        return { ok: false, groups: [], error: '无法读取本机已关闭会话，请刷新重试' }
      }
    })().finally(() => { closedListPending = null })
    return closedListPending
  }

  /** 只定位重新核实仍未归档的原会话，避免旧列表把后来归档的条目重新打开。 */
  async function openClosed(input: unknown): Promise<BoardViewResponse> {
    const id = validId(input)
    if (!id || !orcaSessionIdPattern.test(id)) return { ok: false, error: '无效的会话 ID' }
    if (openingClosed.has(id)) return { ok: false, error: '正在打开该会话' }
    openingClosed.add(id)
    try {
      const { sessions } = await closedSessions.read(id)
      const session = sessions.find((item) => item.id === id)
      if (!session) return { ok: false, error: '会话已打开、已归档或状态无法核实，请刷新列表' }
      await openWorkspace(session.workspaceId)
      const latest = await closedSessions.read(id)
      if (!latest.sessions.some((item) => item.id === id && item.workspaceId === session.workspaceId)) {
        return { ok: false, error: '会话状态刚刚变化，请刷新列表' }
      }
      await (options.sessionRevealer ?? revealSession)(id)
      return { ok: true, id, kind: 'session', message: `已在 Orca 中打开：会话 · ${short(session.title, 22)}` }
    } catch (error) {
      return { ok: false, error: `打开会话失败：${errorText(error)}` }
    } finally {
      openingClosed.delete(id)
    }
  }

  async function openTerminal(terminalId: string): Promise<boolean> {
    const host = options.orca.host
    if (!host?.has('terminal.focus')) return false
    try {
      const result = await host.call('terminal.focus', { terminalId })
      return result?.focused === true
    } catch {
      return false
    }
  }

  /** 按节点类型定位真实对象；会话必须携带会话 ID，单独打开项目不能代表已定位。 */
  async function view(input: unknown): Promise<BoardViewResponse> {
    const id = validId(input)
    if (!id) return { ok: false, error: '无效的节点 ID' }
    await ensureBoard()
    const node = board.nodes[id]
    if (!node) return { ok: false, error: '找不到该节点，可能已被关闭或已结束' }
    if (node.kind === 'pseudo') return { ok: false, error: '直接工作区节点不支持查看' }

    if (node.kind === 'bot') {
      if (!node.chatId || !node.botName) {
        return { ok: false, error: '找不到该 Bot 的 Home Chat，可能已被删除' }
      }
      try {
        await opener.openBotChat({ chatId: node.chatId, botName: node.botName, focus: true })
        return { ok: true, id, kind: 'bot', message: `已在 Orca 中打开：Bot · ${node.name}` }
      } catch (error) {
        return { ok: false, error: `打开 Bot 失败：${errorText(error)}` }
      }
    }

    if (node.kind === 'session') {
      const message = `已在 Orca 中打开：会话 · ${short(node.name, 22)}`
      if (node.chatId && node.botName) {
        try {
          await opener.openBotChat({ chatId: node.chatId, botName: node.botName, focus: true })
          return { ok: true, id, kind: 'session', message }
        } catch (error) {
          if (!node.worktreeId) return { ok: false, error: `打开会话失败：${errorText(error)}` }
          try {
            await openWorkspace(node.worktreeId)
            return { ok: true, id, kind: 'session', message }
          } catch (fallbackError) {
            return { ok: false, error: `打开会话失败：${errorText(error)}；工作区也失败：${errorText(fallbackError)}` }
          }
        }
      }
      // 直接会话的 ID 保存在节点主键中，chatId 只用于 Bot；同项目多个会话不能
      // 回退 workspace.open，否则仍停留在原标签页，却向用户报告“已打开会话”。
      try {
        // reveal 激活所属项目内的标签页；跨项目时需先显示项目，再精确选中会话。
        if (node.worktreeId) await openWorkspace(node.worktreeId)
        await (options.sessionRevealer ?? revealSession)(node.id.slice('session:'.length))
        return { ok: true, id, kind: 'session', message }
      } catch (error) {
        return { ok: false, error: `打开会话失败：${errorText(error)}` }
      }
    }

    // Worker: prefer its own terminal, then its workspace, then its parent session's target.
    const message = `已在 Orca 中打开：Worker 工作区 · ${short(node.name, 20)}`
    if (node.terminalId && await openTerminal(node.terminalId)) {
      return { ok: true, id, kind: 'worker', message: `已在 Orca 中打开：Worker 终端 · ${short(node.name, 20)}` }
    }
    let lastFailure: string | null = null
    if (node.worktreeId) {
      try {
        await openWorkspace(node.worktreeId)
        return { ok: true, id, kind: 'worker', message }
      } catch (error) {
        lastFailure = errorText(error)
      }
    }
    // Fall back to the parent session (chat or workspace) if the worker has no workspace target.
    let parentId = node.parentId
    const seen = new Set<string>()
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId)
      const parent = board.nodes[parentId]
      if (!parent) break
      if (parent.kind === 'session') {
        if (parent.chatId && parent.botName) {
          try {
            await opener.openBotChat({ chatId: parent.chatId, botName: parent.botName, focus: true })
            return { ok: true, id, kind: 'worker', message: `已在 Orca 中打开：会话 · ${short(parent.name, 22)}` }
          } catch (error) {
            lastFailure = lastFailure ?? errorText(error)
          }
        }
        if (!parent.botName) {
          // Worker 没有可打开的自身目标时，也要精确定位父会话而非项目当前会话。
          try {
            if (parent.worktreeId) await openWorkspace(parent.worktreeId)
            await (options.sessionRevealer ?? revealSession)(parent.id.slice('session:'.length))
            return { ok: true, id, kind: 'worker', message: `已在 Orca 中打开：会话 · ${short(parent.name, 22)}` }
          } catch (error) {
            lastFailure = lastFailure ?? errorText(error)
          }
        } else if (parent.worktreeId) {
          try {
            await openWorkspace(parent.worktreeId)
            return { ok: true, id, kind: 'worker', message: `已在 Orca 中打开：会话工作区 · ${short(parent.name, 22)}` }
          } catch (error) {
            lastFailure = lastFailure ?? errorText(error)
          }
        }
        break
      }
      parentId = parent.parentId
    }
    return { ok: false, error: lastFailure ? `打开 Worker 失败：${lastFailure}` : '该 Worker 没有可打开的工作区或会话' }
  }

  async function openItem(input: unknown): Promise<BoardOpenItemResponse> {
    const id = validId(input)
    if (!id) return { ok: false, error: '无效的节点 ID' }
    await ensureBoard()
    const node = board.nodes[id]
    if (!node) return { ok: false, error: '找不到该节点，可能已被关闭或已结束' }
    const target = node.waitItem
    if (!target) return { ok: false, error: '该节点没有可跳转的 Item' }

    const failures: string[] = []
    let sessionOpened = false
    if (node.chatId && node.botName) {
      try {
        await opener.openBotChat({ chatId: node.chatId, botName: node.botName, focus: true })
        sessionOpened = true
      } catch (error) {
        failures.push(`打开对应会话失败：${errorText(error)}`)
      }
    } else if (node.worktreeId) {
      try {
        await openWorkspace(node.worktreeId)
        sessionOpened = true
      } catch (error) {
        failures.push(`打开对应会话失败：${errorText(error)}`)
      }
    } else {
      failures.push('该会话没有可打开的目标（缺少 chat / 工作区信息）')
    }

    let itemOpened = false
    try {
      await opener.openBotItem({ botId: target.botId, itemNumber: target.number })
      itemOpened = true
    } catch (error) {
      failures.push(`打开 Item #${target.number} 失败：${errorText(error)}`)
    }

    if (!sessionOpened || !itemOpened) {
      return { ok: false, id, kind: node.kind, error: failures.join('；') || '打开 Item 失败' }
    }
    return {
      ok: true,
      id,
      kind: node.kind,
      message: `已在 Orca 中打开：对应会话与 Item #${target.number}`,
    }
  }

  async function dismiss(input: unknown): Promise<BoardDismissResponse> {
    const id = validId(input)
    if (!id) return { ok: false, error: '无效的节点 ID' }
    await ensureBoard()
    const at = now()
    const result = dismissNode(board, closed.entries, id, at)
    if (result.error) return { ok: false, error: result.error }
    closed = { ...closed, entries: result.dismissals }
    needsSave = true
    await saveClosed()
    const snapshot = buildSnapshot(board, closed.entries, at)
    lastGoodSnapshot = snapshot
    return {
      ok: true,
      message: result.message,
      snapshot,
      ...(storageWarnings().length > 0 ? { warnings: storageWarnings() } : {}),
    }
  }

  return {
    get,
    view,
    openItem,
    dismiss,
    listClosed,
    openClosed,
    dispose() {
      disposed = true
    },
  }
}
