// The board service: loads/saves persisted state, refreshes from the collector with a short
// single-flight cache, and answers board.get / board.view / board.dismiss.
import {
  buildSnapshot,
  createEmptyState,
  dismissNode,
  fitStateToStorageBudget,
  isEffectivelyDismissed,
  loadState,
  MAX_STORAGE_VALUE_BYTES,
  reconcile,
  serializeStateForStorage,
  storageValueBytes,
  STORAGE_KEY,
  workerHints,
  type BoardState,
} from './board.ts'
import type { Collector } from './collector.ts'
import { createLiveCollector } from './collector.ts'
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
  const collector = options.collector ?? createLiveCollector({ cli, now, log })
  const opener: BoardOpener = options.opener ?? cli

  let state: BoardState = createEmptyState(0)
  let loaded = false
  let loadPromise: Promise<void> | null = null
  let lastGoodSnapshot: BoardSnapshot | null = null
  let lastWarnings: string[] = []
  let lastCollectAt = -Infinity
  let lastError: string | null = null
  let inFlight: Promise<BoardGetResponse> | null = null
  let saveChain: Promise<void> = Promise.resolve()
  let lastSaveError: string | null = null
  let needsSave = false
  let evictionWarned = false
  let trimWarned = false
  let disposed = false

  async function ensureLoaded(): Promise<void> {
    if (loaded) return
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        const raw = await options.orca.storage.get(STORAGE_KEY)
        state = loadState(raw, now())
        if (raw != null) {
          const compact = serializeStateForStorage(state)
          const compactText = JSON.stringify(compact)
          // Legacy/verbose/oversized state gets one canonical compact save on the next
          // successful refresh even when reconcile has no changes to report.
          if (storageValueBytes(raw) > MAX_STORAGE_VALUE_BYTES || JSON.stringify(raw) !== compactText) needsSave = true
        }
      } catch (error) {
        log(`读取看板状态失败，已从空状态开始：${errorText(error)}`)
        state = createEmptyState(now())
      }
      loaded = true
    })()
    try {
      await loadPromise
    } finally {
      loadPromise = null
    }
  }

  function saveState(): Promise<void> {
    const fitted = fitStateToStorageBudget(state, now())
    if (fitted.evicted.length > 0 && !evictionWarned) {
      evictionWarned = true
      log(`看板状态超过存储预算，已清理 ${fitted.evicted.length} 个旧已完成节点（保留活跃/等待/排队节点）`)
    }
    if (fitted.trimmed && !trimWarned) {
      trimWarned = true
      log('看板状态超过存储预算且已完成节点已清理，仍超限：已精简元数据后保存（保留活跃节点）')
    }
    if (fitted.state !== state) state = fitted.state
    const snapshot = fitted.value
    const payloadText = JSON.stringify(snapshot)
    needsSave = true
    saveChain = saveChain.then(async () => {
      try {
        await options.orca.storage.set(STORAGE_KEY, snapshot)
        lastSaveError = null
        if (JSON.stringify(serializeStateForStorage(state)) === payloadText) needsSave = false
      } catch (error) {
        const message = errorText(error)
        needsSave = true
        if (lastSaveError !== message) log(`保存看板状态失败（继续保留在内存中）：${message}`)
        lastSaveError = message
      }
    })
    return saveChain
  }

  async function runRefresh(): Promise<BoardGetResponse> {
    try {
      await ensureLoaded()
      const trackedSessionIds = [...new Set(Object.values(state.nodes)
        .filter((node) => node.kind === 'session' && node.orcaSessionId)
        .map((node) => node.orcaSessionId as string))].slice(0, 500)
      const hiddenSessionIds = [...new Set(Object.values(state.nodes)
        .filter((node) => node.kind === 'session' && node.orcaSessionId
          && isEffectivelyDismissed(state, node.id))
        .map((node) => node.orcaSessionId as string))].slice(0, 500)
      const observation = await collector.collect(workerHints(state), trackedSessionIds, hiddenSessionIds)
      const at = now()
      const result = reconcile(state, observation, at)
      state = result.state
      if (result.changed) needsSave = true
      if (needsSave) await saveState()
      lastError = null
      lastWarnings = observation.warnings ?? []
      const snapshot = buildSnapshot(state, at)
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
      const snapshot = lastGoodSnapshot ?? buildSnapshot(state, at)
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

  async function view(input: unknown): Promise<BoardViewResponse> {
    const id = validId(input)
    if (!id) return { ok: false, error: '无效的节点 ID' }
    await ensureLoaded()
    const node = state.nodes[id]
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
      if (node.worktreeId) {
        try {
          await openWorkspace(node.worktreeId)
          return { ok: true, id, kind: 'session', message }
        } catch (error) {
          return { ok: false, error: `打开会话失败：${errorText(error)}` }
        }
      }
      return { ok: false, error: '该会话没有可打开的目标（缺少 chat / 工作区信息）' }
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
      const parent = state.nodes[parentId]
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
        if (parent.worktreeId) {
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
    await ensureLoaded()
    const node = state.nodes[id]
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
    await ensureLoaded()
    const at = now()
    const result = dismissNode(state, id, at)
    if (result.error) return { ok: false, error: result.error }
    state = result.state
    needsSave = true
    await saveState()
    const snapshot = buildSnapshot(state, at)
    lastGoodSnapshot = snapshot
    return {
      ok: true,
      message: result.message,
      snapshot,
      ...(lastSaveError ? { warnings: [`状态保存失败，已在内存中隐藏：${lastSaveError}`] } : {}),
    }
  }

  return {
    get,
    view,
    openItem,
    dismiss,
    dispose() {
      disposed = true
    },
  }
}
