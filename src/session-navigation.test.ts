/** 用本机临时 IPC 服务验证真实分帧、业务拒绝和收尾，不连接用户的 Orca。 */
import { assert, test } from 'orca/testing'
import { createServer, type Socket } from 'node:net'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { localRuntimeEndpoint, revealSession, runtimeMetadataPaths } from './session-navigation.ts'

/** 每个场景独占管道与元数据；finally 关闭全部连接，防止失败测试挂住测试进程。 */
async function withRuntime(
  respond: (request: any, socket: Socket) => void,
  run: (path: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'rtb-navigation-'))
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\orca-test-${randomUUID()}` : join(dir, 'runtime.sock')
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.setEncoding('utf8')
    let buffer = ''
    socket.on('data', (chunk) => {
      buffer += chunk
      if (!buffer.includes('\n')) return
      respond(JSON.parse(buffer.trim()), socket)
    })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(endpoint, resolve)
    })
    const path = join(dir, 'orca-runtime.json')
    await writeFile(path, JSON.stringify({ authToken: 'test-only-token', transports: [
      { kind: process.platform === 'win32' ? 'named-pipe' : 'unix', endpoint },
    ] }))
    await run(path)
  } finally {
    for (const socket of sockets) socket.destroy()
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
}

test('session reveal sends only the exact session target and handles fragmented replies and keepalives', async () => {
  const requests: any[] = []
  await withRuntime((request, socket) => {
    requests.push(request)
    const sessionId = request.params.sessionId ?? (requests.length <= 3 ? 'session-first' : 'session-second')
    const result = request.method === 'agentSession.reveal'
      ? { ok: true, sessionId, workspaceId: 'folder:shared' }
      : request.method === 'session.tabs.list'
        ? { tabs: [{ id: `tab-${sessionId}`, sessionId }] }
        : { tabId: request.params.tabId }
    const reply = JSON.stringify({ id: request.id, ok: true, result })
    socket.write('{"_keepalive":true}\n' + reply.slice(0, 12))
    setTimeout(() => socket.end(reply.slice(12) + '\n'), 5)
  }, async (path) => {
    await revealSession('session-first', { metadataPaths: [path] })
    await revealSession('session-second', { metadataPaths: [path] })
  })
  // reveal 不能代替 activate：同项目第二个会话必须再次查询并激活自身标签页。
  assert.deepEqual(requests.map(({ method, params }) => ({ method, params })), ['session-first', 'session-second'].flatMap((sessionId) => [
    { method: 'agentSession.reveal', params: { sessionId } },
    { method: 'session.tabs.list', params: { worktree: 'id:folder:shared' } },
    { method: 'session.tabs.activate', params: { worktree: 'id:folder:shared', tabId: `tab-${sessionId}`, navigation: 'host' } },
  ]))
  assert.ok(requests.every((request) => request.authToken === 'test-only-token'))
  assert.equal(new Set(requests.map((request) => request.id)).size, 6)
})

test('session reveal never treats RPC success with a refusal or wrong session as navigation success', async () => {
  for (const result of [{ ok: false }, { ok: true, sessionId: 'another-session' }]) {
    await withRuntime((request, socket) => {
      socket.end(JSON.stringify({ id: request.id, ok: true, result }) + '\n')
    }, async (path) => {
      await assert.rejects(revealSession('target', { metadataPaths: [path] }), /无法定位/)
    })
  }
})

test('session reveal bounds waits and handles malformed replies and disconnects without retrying', async () => {
  for (const mode of ['timeout', 'disconnect', 'malformed']) {
    let requests = 0
    await withRuntime((_request, socket) => {
      requests += 1
      if (mode === 'disconnect') socket.end()
      if (mode === 'malformed') socket.end('invalid-json\n')
    }, async (path) => {
      await assert.rejects(revealSession('target', { metadataPaths: [path], timeoutMs: 100 }), /超时|断开|响应无效/)
    })
    assert.equal(requests, 1)
  }
})

test('session reveal does not activate another tab when the requested session is absent', async () => {
  const methods: string[] = []
  await withRuntime((request, socket) => {
    methods.push(request.method)
    const result = request.method === 'agentSession.reveal'
      ? { ok: true, sessionId: 'target', workspaceId: 'folder:shared' }
      : { tabs: [{ id: 'other-tab', sessionId: 'other-session' }] }
    socket.end(JSON.stringify({ id: request.id, ok: true, result }) + '\n')
  }, async (path) => {
    await assert.rejects(revealSession('target', { metadataPaths: [path] }), /找不到.*标签页/)
  })
  assert.deepEqual(methods, ['agentSession.reveal', 'session.tabs.list'])
})

test('runtime navigation accepts only local IPC and keeps explicit profiles isolated', async () => {
  assert.deepEqual(runtimeMetadataPaths({ ORCA_USER_DATA_PATH: '/custom' }), [join('/custom', 'orca-runtime.json')])
  assert.throws(() => localRuntimeEndpoint({ authToken: 'test', transports: [
    { kind: 'websocket', endpoint: 'ws://remote.example:6768' },
  ] }), /连接信息无效/)
  assert.throws(() => localRuntimeEndpoint({ authToken: 'test', transports: [
    { kind: 'named-pipe', endpoint: '\\\\remote\\pipe\\orca-test' },
  ] }, 'win32'), /连接信息无效/)
  await assert.rejects(revealSession('bad\nsession'), /会话 ID 无效/)
})
