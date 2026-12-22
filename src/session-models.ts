// Read-only lookup of each Orca session's provider/model from the local
// agent-session-domain.db. Node's built-in node:sqlite is used when available;
// every failure (missing DB/module, busy/locked DB, malformed JSON) is logged
// once and degrades to agent-only information.
import { accessSync, constants } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type SessionModelInfo = {
  provider: string | null
  model: string | null
  /** Real session creation time from record_json.createdAt (epoch ms), when present. */
  createdAt: number | null
}

export type SessionModelReader = {
  get(sessionIds: string[]): Promise<Record<string, SessionModelInfo>>
  close?(): void
}

export type SessionModelReaderOptions = {
  /** Explicit DB path (tests / unusual installs). */
  dbPath?: string | null
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  /** How long a found provider/model is trusted before re-reading the DB. */
  ttlMs?: number
  /** How long an absent record is trusted before re-reading the DB. */
  missingTtlMs?: number
  /** Backoff after a DB open/query failure. */
  retryMs?: number
  now?: () => number
  log?: (message: string) => void
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function cleanTimestamp(value: unknown): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null
    return value < 1e11 ? Math.round(value * 1000) : value
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (!text) return null
    if (/^\d+(?:\.\d+)?$/.test(text)) return cleanTimestamp(Number(text))
    const at = Date.parse(text)
    return Number.isFinite(at) && at > 0 ? at : null
  }
  return null
}

export function normalizeSessionModelInfo(provider: unknown, model: unknown, createdAt?: unknown): SessionModelInfo | null {
  const p = cleanText(provider)
  const m = cleanText(model)
  const c = cleanTimestamp(createdAt)
  if (!p && !m && c === null) return null
  return { provider: p, model: m, createdAt: c }
}

// Parses a raw record_json row (used by tests and as a defensive reference for the
// shape the SQL JSON extraction reads: provider + options.model + createdAt).
export function parseSessionRecordJson(recordJson: unknown): SessionModelInfo | null {
  if (typeof recordJson !== 'string' || recordJson.length === 0) return null
  let record: unknown
  try {
    record = JSON.parse(recordJson)
  } catch {
    return null
  }
  if (!record || typeof record !== 'object') return null
  const value = record as Record<string, unknown>
  const options = value.options && typeof value.options === 'object'
    ? (value.options as Record<string, unknown>)
    : null
  const provider = cleanText(value.provider)
  const model = cleanText(options?.model) ?? cleanText(value.model)
  return normalizeSessionModelInfo(provider, model, value.createdAt)
}

export function resolveSessionDbPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string | null {
  const candidates: string[] = []
  const explicit = cleanText(env.RTB_SESSION_DB_PATH)
  if (explicit) candidates.push(explicit)
  const userData = cleanText(env.ORCA_USER_DATA_PATH)
  if (userData) candidates.push(join(userData, 'agent-session-domain.db'))
  if (platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'Orca', 'agent-session-domain.db'))
    candidates.push(join(home, 'Library', 'Application Support', 'orca', 'agent-session-domain.db'))
  } else if (platform === 'win32') {
    const appData = cleanText(env.APPDATA)
    if (appData) {
      candidates.push(join(appData, 'Orca', 'agent-session-domain.db'))
      candidates.push(join(appData, 'orca', 'agent-session-domain.db'))
    }
  } else {
    candidates.push(join(home, '.config', 'Orca', 'agent-session-domain.db'))
    candidates.push(join(home, '.config', 'orca', 'agent-session-domain.db'))
    candidates.push(join(home, '.local', 'share', 'Orca', 'agent-session-domain.db'))
    candidates.push(join(home, '.local', 'share', 'orca', 'agent-session-domain.db'))
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.R_OK)
      return candidate
    } catch {
      // Try the next location.
    }
  }
  return null
}

type CacheEntry = {
  value: SessionModelInfo | null
  at: number
  expiresAt: number
}

const QUERY = [
  'SELECT',
  '  CASE WHEN json_valid(record_json) THEN json_extract(record_json, \'$.provider\') END AS provider,',
  '  CASE WHEN json_valid(record_json) THEN json_extract(record_json, \'$.options.model\') END AS model,',
  '  CASE WHEN json_valid(record_json) THEN json_extract(record_json, \'$.model\') END AS top_model,',
  '  CASE WHEN json_valid(record_json) THEN json_extract(record_json, \'$.createdAt\') END AS created_at,',
  '  json_valid(record_json) AS valid',
  'FROM agent_session_records WHERE session_id = ?',
].join('\n')

export function createSessionModelReader(options: SessionModelReaderOptions = {}): SessionModelReader {
  const now = options.now ?? (() => Date.now())
  const ttlMs = options.ttlMs ?? 20_000
  const missingTtlMs = options.missingTtlMs ?? 10_000
  const retryMs = options.retryMs ?? 30_000
  const log = options.log ?? ((message: string) => {
    try {
      // eslint-disable-next-line no-console
      console.warn(message)
    } catch {
      // ignore
    }
  })
  const logged = new Set<string>()
  const logOnce = (message: string): void => {
    if (logged.has(message)) return
    logged.add(message)
    try {
      log(message)
    } catch {
      // Logging must never break the board.
    }
  }

  const cache = new Map<string, CacheEntry>()
  let db: any = null
  let statement: any = null
  let dbPathResolved: string | null | undefined
  let loadPromise: Promise<any | null> | null = null
  let retryAt = 0
  let sqliteUnavailable = false

  const resetDb = (): void => {
    try {
      statement?.finalize?.()
    } catch {
      // ignore
    }
    try {
      db?.close?.()
    } catch {
      // ignore
    }
    statement = null
    db = null
  }

  async function loadDb(): Promise<any | null> {
    if (db) return db
    if (sqliteUnavailable) return null
    if (loadPromise) return loadPromise
    loadPromise = (async () => {
      try {
        const module: any = await import('node:sqlite')
        const DatabaseSync = module?.DatabaseSync ?? module?.default?.DatabaseSync
        if (typeof DatabaseSync !== 'function') {
          sqliteUnavailable = true
          logOnce('当前 Node 不提供 node:sqlite，会话模型仅显示 agent')
          return null
        }
        if (dbPathResolved === undefined) {
          dbPathResolved = options.dbPath !== undefined
            ? options.dbPath
            : resolveSessionDbPath(options.env, options.home, options.platform)
        }
        if (!dbPathResolved) {
          logOnce('找不到 Orca 会话数据库 agent-session-domain.db，会话模型仅显示 agent')
          retryAt = now() + retryMs
          dbPathResolved = undefined
          return null
        }
        const opened = new DatabaseSync(dbPathResolved, { readOnly: true })
        try {
          opened.exec('PRAGMA query_only = ON')
          opened.exec('PRAGMA busy_timeout = 500')
        } catch {
          // Read-only enforcement is best effort here; the connection is opened
          // readOnly already and only SELECT statements are prepared below.
        }
        statement = opened.prepare(QUERY)
        db = opened
        retryAt = 0
        return db
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        logOnce(`无法只读打开 Orca 会话数据库，会话模型仅显示 agent：${message}`)
        retryAt = now() + retryMs
        resetDb()
        return null
      } finally {
        loadPromise = null
      }
    })()
    return loadPromise
  }

  async function query(ids: string[]): Promise<Record<string, SessionModelInfo> | null> {
    const database = await loadDb()
    if (!database || !statement) return null
    try {
      const found: Record<string, SessionModelInfo> = {}
      for (const id of ids) {
        const row = statement.get(id)
        if (!row) continue
        if (row.valid === 0) {
          logOnce(`会话记录 JSON 无效，已跳过：${id.slice(0, 8)}…`)
          continue
        }
        const info = normalizeSessionModelInfo(row.provider, row.model ?? row.top_model, row.created_at)
        if (info) found[id] = info
      }
      return found
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      logOnce(`读取 Orca 会话数据库失败，会话模型仅显示 agent：${message}`)
      retryAt = now() + retryMs
      resetDb()
      return null
    }
  }

  return {
    async get(sessionIds: string[]): Promise<Record<string, SessionModelInfo>> {
      const at = now()
      const unique = [...new Set(sessionIds.filter((id) => typeof id === 'string'
        && id.length > 0 && id.length <= 256 && !id.includes('\u0000')))]
      const result: Record<string, SessionModelInfo> = {}
      const due: string[] = []
      for (const id of unique) {
        const entry = cache.get(id)
        if (entry && at < entry.expiresAt) {
          if (entry.value) result[id] = entry.value
          continue
        }
        due.push(id)
      }
      if (due.length === 0) return result
      if (at < retryAt) {
        for (const id of due) {
          const entry = cache.get(id)
          if (entry?.value) result[id] = entry.value
        }
        return result
      }
      const found = await query(due)
      if (!found) {
        for (const id of due) {
          const entry = cache.get(id)
          if (entry?.value) result[id] = entry.value
        }
        return result
      }
      for (const id of due) {
        const value = found[id] ?? null
        cache.set(id, { value, at, expiresAt: at + (value ? ttlMs : missingTtlMs) })
        if (value) result[id] = value
      }
      return result
    },
    close(): void {
      resetDb()
      cache.clear()
    },
  }
}
