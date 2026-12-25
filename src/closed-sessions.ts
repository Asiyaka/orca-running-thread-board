/**
 * 「已关闭」的本机会话数据源。并行存在的两个存储各自负责一部分状态：
 * Orca 记录会话、标签页和后台运行，Codex 按账户记录线程是否归档。
 * 列表和打开前复核均使用短生命周期的只读连接，不读取会话正文。
 */
import { readdirSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { orcaSessionIdPattern } from './session-navigation.ts'
import { resolveSessionDbPath } from './session-models.ts'

export type ClosedSession = {
  id: string
  title: string
  workspaceId: string
  activityAt: number | null
  observedClosedAt: number | null
}

export type ClosedSessionRead = { sessions: ClosedSession[]; unverified: number }
export type ClosedSessionReader = { read(id?: string): Promise<ClosedSessionRead> }

const SELECT_SESSIONS = `
  SELECT r.session_id, r.record_json,
    EXISTS (SELECT 1 FROM agent_session_tabs t WHERE t.session_id = r.session_id) AS has_tab,
    EXISTS (SELECT 1 FROM agent_session_background b WHERE b.session_id = r.session_id) AS in_background
  FROM agent_session_records r
`

type Candidate = Omit<ClosedSession, 'observedClosedAt'> & { accountPath: string; threadId: string }

function nonempty(value: unknown): string | null {
  return typeof value === 'string' ? value.trim() || null : null
}

/** 仅用最近一次 Codex 关联，避免把已切换的会话匹配到先前的线程或其他账户。 */
function parseCandidate(id: string, raw: unknown): Candidate | null {
  if (typeof raw !== 'string' || !orcaSessionIdPattern.test(id)) return null
  const record = JSON.parse(raw)
  const location = record?.location
  const workspaceId = nonempty(location?.workspaceId)
  if (record?.provider !== 'codex' || location?.executionHostId !== 'local' || location?.wslDistro || !workspaceId) {
    return null
  }
  const handle = Array.isArray(record.providerHandleChain) ? record.providerHandleChain.at(-1)?.handle : null
  const accountPath = record.accountHome?.variable === 'CODEX_HOME' ? nonempty(record.accountHome.path) : null
  const threadId = handle?.provider === 'codex' ? nonempty(handle.threadId) : null
  if (!accountPath || !isAbsolute(accountPath) || !threadId) throw new Error('缺少 Codex 线程或账户映射')
  const time = record.updatedAt ?? record.createdAt
  return {
    id, workspaceId, accountPath, threadId,
    title: nonempty(record.conversationName) ?? nonempty(record.providerConversationTitle) ?? '未命名会话',
    activityAt: typeof time === 'number' && Number.isFinite(time) && time > 0 ? time : null,
  }
}

/** 新版 Codex 可能留下旧版本数据库。只查版本号最高的库，避免用旧归档状态回填。 */
function latestStateDb(accountPath: string): string | null {
  const files = readdirSync(accountPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => Number(b.slice(6, -7)) - Number(a.slice(6, -7)))
  return files.length ? join(accountPath, files[0]) : null
}

/**
 * 列表模式会记录本进程观察到的标签页消失时间。首次读取的历史会话仅显示最后活动时间。
 * 指定 id 时只复核该会话，不改变列表观察；任一账户无法核对时，略过其条目并提示。
 */
export function createClosedSessionReader(options: { dbPath?: string; now?: () => number } = {}): ClosedSessionReader {
  let previouslyOpen = new Set<string>()
  let observedClosures = new Map<string, number>()
  return {
    async read(id) {
      const dbPath = options.dbPath ?? resolveSessionDbPath()
      if (!dbPath) throw new Error('找不到 Orca 本机会话数据库')
      const { DatabaseSync } = await import('node:sqlite')
      const openReadOnly = (path: string): DatabaseSync => {
        const db = new DatabaseSync(path, { readOnly: true })
        try {
          db.exec('PRAGMA busy_timeout = 500')
          return db
        } catch (error) {
          db.close()
          throw error
        }
      }
      const orca = openReadOnly(dbPath)
      const accounts = new Map<string, DatabaseSync | null>()
      const openNow = new Set<string>()
      const closuresNow = new Map<string, number>()
      const sessions: ClosedSession[] = []
      let unverified = 0
      try {
        const rows = id === undefined
          ? orca.prepare(SELECT_SESSIONS).all()
          : orca.prepare(`${SELECT_SESSIONS} WHERE r.session_id = ?`).all(id)
        for (const row of rows) {
          const sessionId = String(row.session_id)
          if (row.has_tab === 1) {
            openNow.add(sessionId)
            continue
          }
          // 观察到标签页消失的时间即使先进入后台也先保留，待后台结束后才允许展示。
          const closedAt = observedClosures.get(sessionId)
            ?? (previouslyOpen.has(sessionId) ? (options.now ?? Date.now)() : null)
          if (closedAt !== null) closuresNow.set(sessionId, closedAt)
          if (row.in_background === 1) continue
          try {
            const candidate = parseCandidate(sessionId, row.record_json)
            if (!candidate) continue
            const { accountPath, threadId, ...session } = candidate
            if (!accounts.has(accountPath)) {
              accounts.set(accountPath, null)
              const stateDb = latestStateDb(accountPath)
              if (stateDb) accounts.set(accountPath, openReadOnly(stateDb))
            }
            const thread = accounts.get(accountPath)?.prepare('SELECT archived FROM threads WHERE id = ?').get(threadId)
            if (thread?.archived === 0) sessions.push({ ...session, observedClosedAt: closedAt })
            else if (thread?.archived !== 1) unverified += 1
          } catch {
            // 锁、旧版表结构和损坏记录都不能用来推断未归档；其他账户继续读取。
            unverified += 1
          }
        }
        if (id === undefined) {
          previouslyOpen = openNow
          observedClosures = closuresNow
        }
        return { sessions, unverified }
      } finally {
        for (const db of accounts.values()) db?.close()
        orca.close()
      }
    },
  }
}
