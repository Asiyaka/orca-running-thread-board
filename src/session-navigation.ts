/**
 * 将“查看”定位到已有的 Orca 结构化会话；由 service.view 调用。
 * 当前宿主 workspace.open 只能切换项目，因此使用与 CLI 相同的本机 IPC。
 * 只恢复、查询和激活已有会话标签页，不发送消息或启动 Agent。
 * 此接口属于 Orca 内部协议，升级不兼容时明确报错，不把打开项目误报为定位成功。
 */
import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Orca 结构化会话 ID 的校验规则，历史列表和定位入口共用。 */
export const orcaSessionIdPattern = /^[A-Za-z0-9_-]{1,200}$/

/** 查找当前配置的本机运行时；显式 profile 不存在时不能误连默认 profile。 */
export function runtimeMetadataPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (env.ORCA_USER_DATA_PATH) return [join(env.ORCA_USER_DATA_PATH, 'orca-runtime.json')]
  const roots = platform === 'win32'
    ? [env.APPDATA || join(home, 'AppData', 'Roaming')]
    : platform === 'darwin'
      ? [join(home, 'Library', 'Application Support')]
      : [env.XDG_CONFIG_HOME || join(home, '.config'), join(home, '.local', 'share')]
  return roots.flatMap((root) => ['Orca', 'orca'].map((name) => join(root, name, 'orca-runtime.json')))
}

/** 仅接受本机命名管道 / Unix socket；绝不将本机认证令牌发往网络端点。 */
export function localRuntimeEndpoint(metadata: any, platform: NodeJS.Platform = process.platform): string {
  const transport = metadata?.transports?.find((value: any) => platform === 'win32'
    ? value?.kind === 'named-pipe' && typeof value.endpoint === 'string'
      && /^\\\\\.\\pipe\\orca-[\w-]+$/.test(value.endpoint)
    : value?.kind === 'unix' && typeof value.endpoint === 'string' && isAbsolute(value.endpoint))
  if (!transport || typeof metadata.authToken !== 'string' || !metadata.authToken) {
    throw new Error('Orca 本机运行时连接信息无效')
  }
  return transport.endpoint
}

/**
 * 通过单次、带超时的 IPC 请求恢复并激活指定会话。调用者必须传 Orca 会话 ID，
 * 不是 provider session ID。每次重新读取元数据，避免 Orca 重启后复用旧管道或令牌。
 */
export async function revealSession(sessionId: string, options: {
  metadataPaths?: string[]
  timeoutMs?: number
  platform?: NodeJS.Platform
} = {}): Promise<void> {
  if (!orcaSessionIdPattern.test(sessionId)) throw new Error('Orca 会话 ID 无效')
  let metadata: any
  for (const path of options.metadataPaths ?? runtimeMetadataPaths()) {
    try {
      metadata = JSON.parse(await readFile(path, 'utf8'))
      break
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw new Error('无法读取 Orca 本机运行时信息')
    }
  }
  const endpoint = localRuntimeEndpoint(metadata, options.platform)
  const request = (method: string, params: Record<string, unknown>) =>
    requestLocal(endpoint, metadata.authToken, method, params, options.timeoutMs ?? 10_000)
  const revealed = await request('agentSession.reveal', { sessionId })
  if (revealed?.ok !== true || revealed.sessionId !== sessionId || typeof revealed.workspaceId !== 'string') {
    throw new Error('无法定位该 Orca 会话，可能已删除或当前版本不支持')
  }
  // reveal 只保证标签页存在。已有标签页仍需显式 activate，否则同项目会停留在旧会话。
  const worktree = `id:${revealed.workspaceId}`
  const listed = await request('session.tabs.list', { worktree })
  const tab = listed?.tabs?.find((value: any) => value.sessionId === sessionId || value.agentSessionId === sessionId)
  if (!tab || typeof tab.id !== 'string') throw new Error('找不到该 Orca 会话的标签页')
  await request('session.tabs.activate', { worktree, tabId: tab.id, navigation: 'host' })
}

/** 单次本机 RPC：认证仅写入管道，失败不重试，所有退出路径释放连接和计时器。 */
function requestLocal(endpoint: string, authToken: string, method: string, params: Record<string, unknown>, timeoutMs: number): Promise<any> {
  const id = randomUUID()
  return new Promise((resolve, reject) => {
    const socket = createConnection(endpoint)
    let buffer = ''
    let bytes = 0
    let settled = false
    // 成功、失败、断连及超时都关闭连接；不自动重试会改变界面的请求。
    const finish = (error?: Error, result?: unknown): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(result)
    }
    const timer = setTimeout(() => finish(new Error('定位 Orca 会话超时')), timeoutMs)
    socket.setEncoding('utf8')
    socket.once('connect', () => socket.write(JSON.stringify({
      id, authToken, method, params,
    }) + '\n'))
    socket.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk)
      if (bytes > 1024 * 1024) return finish(new Error('Orca 会话定位响应过大'))
      buffer += chunk
      // IPC 为逐行 JSON，数据可能分片或合并；保活帧不能当成成功响应。
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let reply: any
        try { reply = JSON.parse(line) } catch { return finish(new Error('Orca 会话定位响应无效')) }
        if (reply?._keepalive === true) continue
        if (reply?.id !== id) return finish(new Error('Orca 会话定位响应不匹配'))
        if (reply.ok !== true || reply.result?.ok === false) {
          return finish(new Error('无法定位该 Orca 会话，可能已删除或当前版本不支持'))
        }
        return finish(undefined, reply.result)
      }
    })
    // 不转发原始异常和响应，避免认证信息进入面板提示或日志。
    socket.once('error', () => finish(new Error('无法连接 Orca 本机运行时')))
    socket.once('close', () => finish(new Error('Orca 在定位会话前断开连接')))
  })
}
