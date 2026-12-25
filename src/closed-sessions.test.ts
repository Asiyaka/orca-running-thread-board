// 用两套 SQLite fixture 验证普通关闭与 Codex 归档是独立状态，真实账户库不参与测试。
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createClosedSessionReader } from './closed-sessions.ts'

test('只读识别关闭的本机 Codex 会话，并拒绝使用旧版数据库的归档状态', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rtb-closed-'))
  const orcaPath = join(dir, 'agent-session-domain.db')
  const orca = new DatabaseSync(orcaPath)
  const oldState = new DatabaseSync(join(dir, 'state_5.sqlite'))
  const state = new DatabaseSync(join(dir, 'state_10.sqlite'))
  let at = 1798169000000
  try {
    orca.exec(`
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
      CREATE TABLE agent_session_tabs (session_id TEXT);
      CREATE TABLE agent_session_background (session_id TEXT);
    `)
    for (const db of [oldState, state]) db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, archived INTEGER)')
    const insertRecord = orca.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
    const insertThread = state.prepare('INSERT INTO threads VALUES (?, ?)')
    for (const id of ['sample', 'archived', 'historical', 'background', 'unknown', 'remote']) {
      insertRecord.run(id, JSON.stringify({
        provider: 'codex',
        conversationName: id,
        updatedAt: at - 60_000,
        location: { executionHostId: id === 'remote' ? 'other-host' : 'local', workspaceId: 'folder:workspace' },
        accountHome: { variable: 'CODEX_HOME', path: dir },
        // Orca 可以换过线程。同一会话只认可最近一次关联。
        providerHandleChain: [{ handle: { provider: 'codex', threadId: 'stale' } },
          { handle: { provider: 'codex', threadId: `thread-${id}` } }],
      }))
      if (id !== 'unknown') insertThread.run(`thread-${id}`, id === 'archived' ? 1 : 0)
    }
    oldState.exec("INSERT INTO threads VALUES ('thread-archived', 0)")
    orca.exec("INSERT INTO agent_session_tabs VALUES ('sample'); INSERT INTO agent_session_background VALUES ('background')")
    const reader = createClosedSessionReader({ dbPath: orcaPath, now: () => at })
    const first = await reader.read()
    assert.deepEqual(first.sessions.map((session) => [session.id, session.observedClosedAt]), [['historical', null]])
    assert.equal(first.unverified, 1)

    at += 5_000
    orca.exec("DELETE FROM agent_session_tabs WHERE session_id = 'sample'")
    const closed = (await reader.read()).sessions.find((session) => session.id === 'sample')
    assert.equal(closed?.observedClosedAt, at)
    assert.equal((await reader.read('sample')).sessions[0]?.id, 'sample')

    state.exec("UPDATE threads SET archived = 1 WHERE id = 'thread-sample'")
    assert.equal((await reader.read('sample')).sessions.length, 0)
    assert.deepEqual((await reader.read()).sessions.map((session) => session.id), ['historical'])
  } finally {
    orca.close()
    oldState.close()
    state.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
