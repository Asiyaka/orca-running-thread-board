// Read-only local Orca CLI access plus the two narrow "show this in Orca" actions.
// No shell is ever used: every argument is validated and passed as an argv array.
import { spawn } from 'node:child_process'
import { accessSync, constants, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'

const TAIL = ['--environment', 'local', '--json'] as const
const MAX_OUTPUT = 16 * 1024 * 1024

export class OrcaCliError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrcaCliError'
    this.code = code
  }
}

export type ReadCommand =
  | 'botList'
  | 'botChats'
  | 'botItems'
  | 'agentList'
  | 'worktreePs'
  | 'workerList'
  | 'dispatchShow'
  | 'taskList'
  | 'workerShow'

export type OpenBotChatParams = { chatId: string; botName: string; focus?: boolean }
export type ActivateWorktreeParams = { worktreeId: string }
export type OpenBotItemParams = { botId: string; itemNumber: number }

function executable(path: string): string | null {
  try {
    accessSync(path, constants.X_OK)
    return realpathSync(path)
  } catch {
    return null
  }
}

// Resolve the local Orca CLI. RTB_ORCA_BIN is an explicit escape hatch (tests / unusual installs).
export function findOrcaCli(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.RTB_ORCA_BIN
  if (override && isAbsolute(override)) {
    const found = executable(override)
    if (found) return found
  }
  const dirs = (env.PATH ?? '').split(delimiter).filter((dir) => isAbsolute(dir))
  const candidates = [
    ...dirs.map((dir) => join(dir, 'orca-ide')),
    ...dirs.map((dir) => join(dir, 'orca')).filter((path) => path !== '/usr/bin/orca'),
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    '/Applications/Orca.app/Contents/Resources/bin/orca-ide',
    '/opt/Orca/resources/bin/orca-ide',
    '/opt/Orca/resources/bin/orca',
    join(env.HOME || homedir(), '.local/bin/orca'),
    join(env.HOME || homedir(), '.local/bin/orca-ide'),
  ]
  for (const candidate of candidates) {
    const found = executable(candidate)
    if (found) return found
  }
  return null
}

export function resolveOrcaCli(env: NodeJS.ProcessEnv = process.env): string {
  const found = findOrcaCli(env)
  if (!found) throw new OrcaCliError('cli_not_found', '找不到本机 Orca CLI（orca / orca-ide）')
  return found
}

// Session-scoped ORCA_* variables make commands answer for a calling bot or run instead of the
// local user profile. Keep only ORCA_USER_DATA_PATH, which names where the local profile lives.
export function cleanEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (key.startsWith('ORCA_') && key !== 'ORCA_USER_DATA_PATH') continue
    out[key] = value
  }
  return out
}

export function isSafeBotName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 120
    && !value.startsWith('-')
    && !/[\u0000-\u001f\u007f]/.test(value)
}

const TOKEN = /^[A-Za-z0-9_=+/.:-]{1,2000}$/

export function isSafeToken(value: unknown): value is string {
  return typeof value === 'string' && !value.startsWith('-') && TOKEN.test(value)
}

export function isSafeChatId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > 240 || value.startsWith('-')) return false
  if (!/^[A-Za-z0-9_.:-]+$/.test(value)) return false
  // Plain UUIDs and ids carrying a chat: prefix are both accepted by the CLI.
  return /^[0-9a-fA-F-]{36}$/.test(value)
    || /^(?:chat:)?(?:orca_session_id:)?[A-Za-z0-9_.:-]{1,200}$/.test(value)
}

export function isSafeWorktreeId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.length === 0 || value.length > 1000 || value.startsWith('-')) return false
  return !/[\u0000-\u001f\u007f]/.test(value)
}

function safeCursor(cursor: unknown): string[] {
  if (cursor === undefined || cursor === null) return []
  if (!isSafeToken(cursor)) throw new OrcaCliError('invalid_params', 'unsafe cursor')
  return ['--cursor', cursor]
}

const READS: { [K in ReadCommand]: (params: Record<string, unknown>) => string[] } = {
  botList: () => ['bot', 'list'],
  botChats: (params) => {
    if (!isSafeBotName(params.name)) throw new OrcaCliError('invalid_params', 'unsafe bot name')
    return ['bot', 'chats', '--bot', params.name, '--all']
  },
  botItems: (params) => {
    if (!isSafeBotName(params.name)) throw new OrcaCliError('invalid_params', 'unsafe bot name')
    return ['bot', 'item', 'list', '--bot', params.name, '--status', 'needs_you,waiting,in_progress', '--limit', '100', ...safeCursor(params.cursor)]
  },
  agentList: () => ['agent', 'list'],
  worktreePs: () => ['worktree', 'ps', '--limit', '1000'],
  workerList: (params) => [
    'orchestration', 'worker-list', '--limit', '100', '--full',
    ...(params.terminalState === 'active' ? ['--terminal-state', 'active'] : []),
    ...safeCursor(params.cursor),
  ],
  dispatchShow: (params) => {
    if (!isSafeToken(params.taskId)) throw new OrcaCliError('invalid_params', 'unsafe task id')
    return ['orchestration', 'dispatch-show', '--task', params.taskId, '--full']
  },
  taskList: (params) => {
    if (!isSafeToken(params.runId)) throw new OrcaCliError('invalid_params', 'unsafe run id')
    return ['orchestration', 'task-list', '--run', params.runId, '--brief']
  },
  workerShow: (params) => {
    if (!isSafeToken(params.dispatchId)) throw new OrcaCliError('invalid_params', 'unsafe dispatch id')
    return ['orchestration', 'worker-show', '--dispatch', params.dispatchId, '--full']
  },
}

export function buildReadArgv(command: ReadCommand, params: Record<string, unknown> = {}): string[] {
  if (!Object.hasOwn(READS, command)) throw new OrcaCliError('invalid_params', `unknown read command: ${command}`)
  return [...READS[command](params), ...TAIL]
}

export function buildOpenBotChatArgv(params: OpenBotChatParams): string[] {
  if (!isSafeChatId(params.chatId)) throw new OrcaCliError('invalid_params', 'unsafe chat id')
  if (!isSafeBotName(params.botName)) throw new OrcaCliError('invalid_params', 'unsafe bot name')
  const argv = ['bot', 'chats', 'open', params.chatId, '--bot', params.botName]
  if (params.focus !== false) argv.push('--focus')
  return [...argv, ...TAIL]
}

export function buildActivateWorktreeArgv(params: ActivateWorktreeParams): string[] {
  if (!isSafeWorktreeId(params.worktreeId)) throw new OrcaCliError('invalid_params', 'unsafe worktree id')
  return ['worktree', 'activate', '--worktree', `id:${params.worktreeId}`, ...TAIL]
}

// Orca's registered deep link for opening one bot item in the right sidebar.
// Shape mirrors Orca's bot deep-link parser: orca://bot/<botId>?botItem=<number>.
export function buildBotItemDeepLink(params: OpenBotItemParams): string {
  if (typeof params.botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(params.botId)) {
    throw new OrcaCliError('invalid_params', 'unsafe bot id')
  }
  const number = params.itemNumber
  if (typeof number !== 'number' || !Number.isInteger(number) || number < 1 || number > 9_999_999_999) {
    throw new OrcaCliError('invalid_params', 'invalid item number')
  }
  return `orca://bot/${params.botId}?botItem=${number}`
}

export type LaunchUrlOptions = {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  platform?: NodeJS.Platform
  spawnFn?: (command: string, args: string[], options: any) => any
}

// Hand a validated orca:// deep link to the OS protocol handler without any shell interpolation.
export function launchDeepLink(url: string, options: LaunchUrlOptions = {}): Promise<void> {
  if (typeof url !== 'string' || !/^orca:\/\/bot\/[A-Za-z0-9_-]{1,128}\?botItem=[1-9]\d{0,9}$/.test(url)) {
    return Promise.reject(new OrcaCliError('invalid_params', 'unsafe deep link'))
  }
  const platform = options.platform ?? process.platform
  const spawnFn = options.spawnFn ?? spawn
  const command = platform === 'darwin' ? '/usr/bin/open' : (platform === 'win32' ? 'cmd' : 'xdg-open')
  const args = platform === 'win32' ? ['/d', '/s', '/c', `start "" "${url}"`] : [url]
  const timeoutMs = options.timeoutMs ?? 10_000
  return new Promise((resolve, reject) => {
    let settled = false
    let stderr = ''
    const child = spawnFn(command, args, {
      env: cleanEnv(options.env ?? process.env),
      shell: false,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    })
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      finish(() => reject(new OrcaCliError('timeout', `打开 Orca 深链超过 ${timeoutMs}ms 未响应`)))
    }, timeoutMs)
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 512) stderr += chunk.toString('utf8')
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish(() => reject(new OrcaCliError('spawn_failed', `无法打开 Orca 深链：${error.code ?? error.message}`)))
    })
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish(() => {
        if (code === 0) resolve()
        else reject(new OrcaCliError('open_failed', stderr.trim().slice(0, 200) || `打开 Orca 深链失败（exit ${code ?? signal ?? '?'}）`))
      })
    })
  })
}

function unwrapEnvelope(value: unknown): unknown {
  if (!value || typeof value !== 'object') {
    throw new OrcaCliError('bad_output', 'Orca CLI output was not a JSON object')
  }
  const reply = value as { ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } }
  if (reply.ok === true) return reply.result
  const code = String(reply.error?.code ?? 'error').slice(0, 80)
  const message = String(reply.error?.message ?? code).slice(0, 300)
  throw new OrcaCliError(code, message)
}

export type ExecJsonOptions = { env?: NodeJS.ProcessEnv; timeoutMs?: number }

export function execJson(bin: string, argv: string[], options: ExecJsonOptions = {}): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const env = cleanEnv(options.env ?? process.env)
  return new Promise((resolve, reject) => {
    let settled = false
    const child = spawn(bin, argv, {
      env,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outSize = 0
    let errSize = 0
    let failure: OrcaCliError | null = null

    const kill = () => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* already gone */ }
      }
    }
    const fail = (error: OrcaCliError) => {
      if (failure) return
      failure = error
      kill()
    }
    const timer = setTimeout(() => fail(new OrcaCliError('timeout', `Orca CLI 超过 ${timeoutMs}ms 未响应`)), timeoutMs)
    child.stdout.on('data', (chunk: Buffer) => {
      outSize += chunk.length
      if (outSize > MAX_OUTPUT) fail(new OrcaCliError('too_large', 'Orca CLI 输出过大'))
      else stdout.push(chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      if (errSize < 8192) {
        errSize += chunk.length
        stderr.push(chunk)
      }
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      fail(new OrcaCliError('spawn_failed', `无法启动 Orca CLI：${error.code ?? error.message}`))
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (failure) {
        reject(failure)
        return
      }
      const text = Buffer.concat(stdout).toString('utf8').trim()
      if (!text) {
        const err = Buffer.concat(stderr).toString('utf8').trim().slice(0, 200)
        reject(new OrcaCliError('empty_output', err || `Orca CLI 没有输出（exit ${code ?? signal ?? '?'}）`))
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        reject(new OrcaCliError('bad_output', 'Orca CLI 输出不是 JSON'))
        return
      }
      try {
        resolve(unwrapEnvelope(parsed))
      } catch (error) {
        reject(error)
      }
    })
  })
}

export type OrcaCli = {
  run(command: ReadCommand, params?: Record<string, unknown>, options?: { timeoutMs?: number }): Promise<unknown>
  openBotChat(params: OpenBotChatParams): Promise<unknown>
  activateWorktree(params: ActivateWorktreeParams): Promise<unknown>
  openBotItem(params: OpenBotItemParams): Promise<unknown>
}

export type CreateOrcaCliOptions = {
  bin?: string | null
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  openTimeoutMs?: number
  exec?: (bin: string, argv: string[], options: ExecJsonOptions) => Promise<unknown>
  launchUrl?: (url: string, options?: { timeoutMs?: number }) => Promise<void>
  resolve?: () => string
}

export function createOrcaCliClient(options: CreateOrcaCliOptions = {}): OrcaCli {
  const env = options.env ?? process.env
  const exec = options.exec ?? execJson
  const launch = options.launchUrl ?? ((url: string, launchOptions: { timeoutMs?: number } = {}) =>
    launchDeepLink(url, { env, timeoutMs: launchOptions.timeoutMs }))
  const timeoutMs = options.timeoutMs ?? 15_000
  const openTimeoutMs = options.openTimeoutMs ?? 15_000
  let cachedBin: string | null = options.bin ?? null
  const bin = (): string => {
    if (cachedBin) return cachedBin
    if (options.resolve) cachedBin = options.resolve()
    else if (options.bin !== undefined && options.bin !== null) cachedBin = options.bin
    else cachedBin = resolveOrcaCli(env)
    return cachedBin
  }
  return {
    async run(command, params = {}, runOptions = {}) {
      const argv = buildReadArgv(command, params)
      return exec(bin(), argv, { env, timeoutMs: runOptions.timeoutMs ?? timeoutMs })
    },
    async openBotChat(params) {
      const argv = buildOpenBotChatArgv(params)
      return exec(bin(), argv, { env, timeoutMs: openTimeoutMs })
    },
    async activateWorktree(params) {
      const argv = buildActivateWorktreeArgv(params)
      return exec(bin(), argv, { env, timeoutMs: openTimeoutMs })
    },
    async openBotItem(params) {
      const url = buildBotItemDeepLink(params)
      await launch(url, { timeoutMs: openTimeoutMs })
      return { opened: true }
    },
  }
}
