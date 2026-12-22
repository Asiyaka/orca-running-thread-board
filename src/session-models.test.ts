// Local session provider/model lookup tests against a temporary SQLite DB.
import { assert, test } from 'orca/testing'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  createSessionModelReader,
  normalizeSessionModelInfo,
  parseSessionRecordJson,
  resolveSessionDbPath,
} from './session-models.ts'

test('parseSessionRecordJson extracts provider, options.model and createdAt defensively', () => {
  assert.deepEqual(
    parseSessionRecordJson(JSON.stringify({
      provider: 'pi',
      options: { model: 'easyrouter-agent/deepseek-v4.1-flash', effort: 'high' },
      createdAt: 1797865380276,
    })),
    { provider: 'pi', model: 'easyrouter-agent/deepseek-v4.1-flash', createdAt: 1797865380276 },
  )
  assert.deepEqual(
    parseSessionRecordJson(JSON.stringify({ provider: 'opencode' })),
    { provider: 'opencode', model: null, createdAt: null },
  )
  assert.deepEqual(
    parseSessionRecordJson(JSON.stringify({ model: 'top-level-model' })),
    { provider: null, model: 'top-level-model', createdAt: null },
  )
  // A record with only createdAt still carries the real creation time for sorting.
  assert.deepEqual(
    parseSessionRecordJson(JSON.stringify({ createdAt: 1797865380276 })),
    { provider: null, model: null, createdAt: 1797865380276 },
  )
  assert.deepEqual(
    parseSessionRecordJson(JSON.stringify({ createdAt: 1797865380 })),
    { provider: null, model: null, createdAt: 1797865380000 },
  )
  assert.equal(parseSessionRecordJson(JSON.stringify({ createdAt: 'bad' })), null)
  assert.equal(parseSessionRecordJson('not json'), null)
  assert.equal(parseSessionRecordJson('{}'), null)
  assert.equal(parseSessionRecordJson(null), null)
  assert.equal(normalizeSessionModelInfo('  ', ''), null)
  assert.deepEqual(normalizeSessionModelInfo(' pi ', ' m '), { provider: 'pi', model: 'm', createdAt: null })
  assert.deepEqual(
    normalizeSessionModelInfo(' pi ', ' m ', 1797865380276),
    { provider: 'pi', model: 'm', createdAt: 1797865380276 },
  )
})

test('session model reader caches, refreshes after TTL, and survives malformed rows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rtb-session-models-'))
  const dbPath = join(dir, 'agent-session-domain.db')
  const cleanup = (): void => { rmSync(dir, { recursive: true, force: true }) }
  try {
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    const insert = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
    insert.run('s-pi', JSON.stringify({ provider: 'pi', options: { model: 'model-a', effort: 'high' }, updatedAt: 1, createdAt: 1797865380276 }))
    insert.run('s-opencode', JSON.stringify({ provider: 'opencode', options: { effort: 'x' }, updatedAt: 2 }))
    insert.run('s-only-time', JSON.stringify({ createdAt: 1797865000000 }))
    insert.run('s-bad', '{malformed')
    db.close()

    let clock = 0
    const logs: string[] = []
    const reader = createSessionModelReader({
      dbPath,
      ttlMs: 1000,
      missingTtlMs: 500,
      retryMs: 100,
      now: () => clock,
      log: (message) => logs.push(message),
    })

    const first = await reader.get(['s-pi', 's-opencode', 's-only-time', 's-bad', 's-missing', 's-pi'])
    assert.deepEqual(first['s-pi'], { provider: 'pi', model: 'model-a', createdAt: 1797865380276 })
    assert.deepEqual(first['s-opencode'], { provider: 'opencode', model: null, createdAt: null })
    assert.deepEqual(first['s-only-time'], { provider: null, model: null, createdAt: 1797865000000 })
    assert.equal(first['s-bad'], undefined)
    assert.equal(first['s-missing'], undefined)
    assert.ok(logs.some((line) => line.includes('JSON 无效')))

    // Update the temp DB (not Orca's DB); within TTL the cached value is used.
    const writer = new DatabaseSync(dbPath)
    writer.prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
      .run(JSON.stringify({ provider: 'pi', options: { model: 'model-b' }, createdAt: 1797865390000 }), 's-pi')
    writer.prepare('UPDATE agent_session_records SET record_json = ? WHERE session_id = ?')
      .run(JSON.stringify({ provider: 'opencode', createdAt: 'bad' }), 's-opencode')
    writer.close()

    clock += 900
    const cached = await reader.get(['s-pi', 's-opencode'])
    assert.deepEqual(cached['s-pi'], { provider: 'pi', model: 'model-a', createdAt: 1797865380276 })
    assert.deepEqual(cached['s-opencode'], { provider: 'opencode', model: null, createdAt: null })

    // Past TTL the reader refreshes and sees model/time changes (/model mid-session).
    clock += 200
    const refreshed = await reader.get(['s-pi', 's-opencode'])
    assert.deepEqual(refreshed['s-pi'], { provider: 'pi', model: 'model-b', createdAt: 1797865390000 })
    // Malformed createdAt degrades to null without losing provider/model or crashing.
    assert.deepEqual(refreshed['s-opencode'], { provider: 'opencode', model: null, createdAt: null })

    // Malformed row warning is logged once even when the missing cache expires and queries again.
    clock += 600
    const again = await reader.get(['s-bad', 's-opencode'])
    assert.equal(again['s-opencode']?.provider, 'opencode')
    assert.equal(logs.filter((line) => line.includes('JSON 无效')).length, 1)

    reader.close?.()
  } finally {
    cleanup()
  }
})

test('missing session DB is logged once and degrades to an empty model map', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rtb-session-models-missing-'))
  try {
    const logs: string[] = []
    const reader = createSessionModelReader({
      dbPath: join(dir, 'does-not-exist.db'),
      retryMs: 10_000,
      now: () => 5000,
      log: (message) => logs.push(message),
    })
    const first = await reader.get(['sess-1'])
    assert.deepEqual(first, {})
    const second = await reader.get(['sess-1'])
    assert.deepEqual(second, {})
    assert.equal(logs.length, 1)
    assert.ok(logs[0].includes('无法只读打开 Orca 会话数据库'))
    reader.close?.()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveSessionDbPath prefers ORCA_USER_DATA_PATH and checks the file exists', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rtb-session-path-'))
  try {
    const dbPath = join(dir, 'agent-session-domain.db')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT NOT NULL)')
    db.close()
    assert.equal(
      resolveSessionDbPath({ ORCA_USER_DATA_PATH: dir }, '/nonexistent-home', 'linux'),
      dbPath,
    )
    assert.equal(resolveSessionDbPath({ ORCA_USER_DATA_PATH: join(dir, 'missing') }, '/nonexistent-home', 'linux'), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
