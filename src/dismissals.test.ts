// Closing records: storage encoding and migration from the legacy whole-board state.
import { assert, test } from 'orca/testing'
import {
  makeDismissal,
  mergeLegacyDismissals,
  noteDigest,
  parseDismissals,
  readLegacyDismissals,
  serializeDismissals,
  type DismissalStore,
} from './dismissals.ts'
import { legacyState } from './fixtures.ts'

const AT = Date.parse('2026-12-20T08:00:00Z')
const empty: DismissalStore = { entries: {}, legacyMergedAt: null }

test('records keep only what reviving needs', () => {
  assert.deepEqual(makeDismissal(AT, 'done', '不会保存', AT - 1), { at: AT, status: 'done' })
  assert.deepEqual(makeDismissal(AT, 'working', null, AT + 5), { at: AT, status: 'working', activityAt: AT + 5 })
  assert.deepEqual(makeDismissal(AT, 'waiting', '等待原因'), { at: AT, status: 'waiting', note: noteDigest('等待原因') })
  assert.notEqual(noteDigest('等待中 Item #222 · A'), noteDigest('等待中 Item #222 · B'))
})

test('storage encoding round-trips every record shape', () => {
  const store: DismissalStore = {
    legacyMergedAt: AT,
    entries: {
      'bot:bot-dev': { at: AT, status: 'working' },
      'session:a': { at: AT, status: 'done' },
      'session:b': { at: AT, status: 'done', activityAt: AT + 9 },
      'session:c': { at: AT, status: 'waiting_external', note: noteDigest('等待中 Item #1') },
      'session:d': { at: AT, status: 'waiting', activityAt: AT + 9, note: noteDigest('等你处理') },
      'worker:e': { at: AT, status: 'queued' },
    },
  }
  const saved = serializeDismissals(store)
  assert.equal((saved.closed as any).session.a, AT)
  assert.deepEqual(parseDismissals(JSON.parse(JSON.stringify(saved))), store)
})

test('unknown or damaged values are rejected as a whole or entry by entry', () => {
  for (const raw of [null, undefined, 'x', [], {}, { version: 2, closed: {} }, { version: 1, closed: [] }]) {
    assert.equal(parseDismissals(raw), null)
  }
  assert.deepEqual(parseDismissals({
    version: 1, closed: { session: { ok: AT, text: 'x', status: [AT, '?'], negative: -1 }, pseudo: { workspaces: AT }, worker: null },
  }), { entries: { 'session:ok': { at: AT, status: 'done' } }, legacyMergedAt: null })
})

test('legacy records migrate with the state the task was last seen in', () => {
  const legacy = readLegacyDismissals(legacyState({
    'bot:b': { kind: 'bot', status: 'working' },
    'session:done': { kind: 'session', status: 'done', parentId: 'bot:b' },
    'session:waiting': { kind: 'session', status: 'waiting_external', waitNote: '等待中 Item #222', parentId: 'bot:b' },
    'session:resolved': { kind: 'session', status: 'done', parentId: 'bot:b' },
    'session:running': { kind: 'session', status: 'working', parentId: 'bot:b' },
    'session:finished-later': { kind: 'session', status: 'done', finishedAt: AT + 10, parentId: 'bot:b' },
    'session:open': { kind: 'session', status: 'working', parentId: 'bot:other' },
    'worker:nested': { kind: 'worker', status: 'done', parentId: 'session:open-parent' },
    'session:open-parent': { kind: 'session', status: 'done', parentId: 'bot:closed' },
    'bot:closed': { kind: 'bot', status: 'done' },
  }, {
    'session:done': { at: AT, status: 'done', activityAt: AT - 100 },
    'session:waiting': { at: AT, status: 'waiting_external' },
    'session:resolved': { at: AT, status: 'waiting' },
    'session:running': { at: AT, status: 'working', activityAt: AT + 7 },
    // 0.1.0 stored bare timestamps; this one was still running when it was closed.
    'session:finished-later': AT,
    'session:gone': { at: AT, status: 'done' },
    'bot:closed': { at: AT },
    'session:junk': { at: 'soon' },
  }, AT + 50))
  assert.deepEqual(legacy, {
    updatedAt: AT + 50,
    entries: {
      'session:done': { at: AT, status: 'done' },
      'session:waiting': { at: AT, status: 'waiting_external', note: noteDigest('等待中 Item #222') },
      'session:resolved': { at: AT, status: 'done' },
      'session:running': { at: AT, status: 'working', activityAt: AT + 7 },
      'session:finished-later': { at: AT, status: 'working' },
      'session:gone': { at: AT, status: 'done' },
      'bot:closed': { at: AT, status: 'done' },
      // Hidden only through their closed Bot before; the new board cannot infer that later.
      'session:open-parent': { at: AT, status: 'done' },
      'worker:nested': { at: AT, status: 'done' },
    },
  })
})

test('merging legacy records is idempotent and picks up closings made after a rollback', () => {
  const first = mergeLegacyDismissals(empty, legacyState({}, { 'session:a': { at: AT }, 'session:b': { at: AT } }, AT + 10))
  assert.equal(first.changed, true)
  assert.deepEqual(Object.keys(first.store.entries), ['session:a', 'session:b'])

  // `a` was revived since. Neither a repeat nor a rolled-back plugin's later save re-closes it.
  const store = { ...first.store, entries: { 'session:b': first.store.entries['session:b'] } }
  const same = legacyState({}, { 'session:a': { at: AT }, 'session:b': { at: AT } }, AT + 10)
  assert.equal(mergeLegacyDismissals(store, same).changed, false)
  const afterRollback = mergeLegacyDismissals(store, legacyState({}, {
    'session:a': { at: AT }, 'session:b': { at: AT + 20 }, 'session:c': { at: AT + 20 },
  }, AT + 30))
  assert.deepEqual(afterRollback.store, {
    legacyMergedAt: AT + 30,
    entries: { 'session:b': { at: AT + 20, status: 'done' }, 'session:c': { at: AT + 20, status: 'done' } },
  })
  for (const raw of [null, 'x', { version: 9, dismissed: {} }]) assert.equal(mergeLegacyDismissals(empty, raw).changed, false)
})
