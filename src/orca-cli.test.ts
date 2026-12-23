// CLI wrapper safety and envelope parsing tests.
import { assert, test } from 'orca/testing'
import {
  buildActivateWorktreeArgv,
  buildBotItemDeepLink,
  buildOpenBotChatArgv,
  buildReadArgv,
  cleanEnv,
  createOrcaCliClient,
  execJson,
  launchDeepLink,
} from './orca-cli.ts'

test('read commands always pin local environment and validate unsafe arguments', () => {
  assert.deepEqual(buildReadArgv('botList'), ['bot', 'list', '--environment', 'local', '--json'])
  assert.deepEqual(
    buildReadArgv('botChats', { name: '开发工程师' }),
    ['bot', 'chats', '--bot', '开发工程师', '--all', '--environment', 'local', '--json'],
  )
  assert.ok(buildReadArgv('workerList', { cursor: 'abc_=+.-' }).includes('--cursor'))
  assert.deepEqual(
    buildReadArgv('dispatchShow', { taskId: 'task_abc' }),
    ['orchestration', 'dispatch-show', '--task', 'task_abc', '--full', '--environment', 'local', '--json'],
  )
  assert.deepEqual(
    buildReadArgv('botItems', { name: 'SDLC·交付', cursor: '1797921316262:218' }),
    ['bot', 'item', 'list', '--bot', 'SDLC·交付', '--status', 'needs_you,waiting,in_progress', '--limit', '100',
      '--cursor', '1797921316262:218', '--environment', 'local', '--json'],
  )
  assert.throws(() => buildReadArgv('botItems', { name: '-bad' }), /unsafe bot name/)
  assert.throws(() => buildReadArgv('botChats', { name: '--evil' }), /unsafe bot name/)
  assert.throws(() => buildReadArgv('botChats', { name: 'bad\nname' }), /unsafe bot name/)
  assert.throws(() => buildReadArgv('dispatchShow', { taskId: 'task bad' }), /unsafe task id/)
  assert.throws(() => buildReadArgv('workerList', { cursor: 'bad cursor' }), /unsafe cursor/)
})

test('open actions are dedicated, validated argv builders with no shell', () => {
  assert.deepEqual(
    buildOpenBotChatArgv({ chatId: 'chat-task-dev', botName: '开发工程师', focus: true }),
    ['bot', 'chats', 'open', 'chat-task-dev', '--bot', '开发工程师', '--focus', '--environment', 'local', '--json'],
  )
  assert.ok(!buildOpenBotChatArgv({ chatId: 'chat-task-dev', botName: '开发工程师', focus: false }).includes('--focus'))
  assert.throws(() => buildOpenBotChatArgv({ chatId: 'bad;rm -rf /', botName: '开发工程师' }), /unsafe chat id/)
  assert.throws(() => buildOpenBotChatArgv({ chatId: 'chat-task-dev', botName: '-evil' }), /unsafe bot name/)
  assert.deepEqual(
    buildActivateWorktreeArgv({ worktreeId: 'folder:direct' }),
    ['worktree', 'activate', '--worktree', 'id:folder:direct', '--environment', 'local', '--json'],
  )
  assert.equal(
    buildActivateWorktreeArgv({ worktreeId: 'uuid::/Users/me/work tree' })[3],
    'id:uuid::/Users/me/work tree',
  )
  assert.throws(() => buildActivateWorktreeArgv({ worktreeId: '-bad' }), /unsafe worktree id/)
  assert.throws(() => buildActivateWorktreeArgv({ worktreeId: 'bad\nline' }), /unsafe worktree id/)
})

test('bot item deep links use the validated orca://bot/<id>?botItem=<n> shape', async () => {
  const botId = 'e57cd39f-5707-4975-9963-e2bfe97b1cbc'
  assert.equal(buildBotItemDeepLink({ botId, itemNumber: 199 }), `orca://bot/${botId}?botItem=199`)
  assert.throws(() => buildBotItemDeepLink({ botId: 'bad id', itemNumber: 199 }), /unsafe bot id/)
  assert.throws(() => buildBotItemDeepLink({ botId: 'bot-dev', itemNumber: 0 }), /invalid item number/)
  assert.throws(() => buildBotItemDeepLink({ botId: 'bot-dev', itemNumber: 1.5 }), /invalid item number/)

  const launched: string[] = []
  const cli = createOrcaCliClient({
    bin: '/fake/orca',
    launchUrl: async (url) => { launched.push(url) },
  })
  await cli.openBotItem({ botId, itemNumber: 199 })
  assert.deepEqual(launched, [`orca://bot/${botId}?botItem=199`])

  let command = ''
  let args: string[] = []
  await launchDeepLink('orca://bot/bot-dev?botItem=199', {
    platform: 'darwin',
    timeoutMs: 1_000,
    spawnFn: (cmd, argv) => {
      command = cmd
      args = argv
      return {
        stderr: { on() {} },
        on(event: string, fn: (...value: any[]) => void) {
          if (event === 'close') queueMicrotask(() => fn(0, null))
        },
        kill() {},
      }
    },
  })
  assert.equal(command, '/usr/bin/open')
  assert.deepEqual(args, ['orca://bot/bot-dev?botItem=199'])
})

test('launchDeepLink rejects unsafe orca links and reports spawn failures', async () => {
  await assert.rejects(launchDeepLink('orca://bot/x?botItem=1;rm -rf /'), /unsafe deep link/)
  await assert.rejects(
    launchDeepLink('orca://bot/bot-dev?botItem=199', {
      platform: 'darwin',
      timeoutMs: 1_000,
      spawnFn: () => ({
        stderr: { on() {} },
        on(event: string, fn: (...value: any[]) => void) {
          if (event === 'error') queueMicrotask(() => fn(Object.assign(new Error('missing'), { code: 'ENOENT' })))
        },
        kill() {},
      }),
    }),
    (error: any) => error?.code === 'spawn_failed',
  )
})

test('cleanEnv drops session-scoped ORCA_* variables but keeps user data path', () => {
  const env = cleanEnv({
    HOME: '/Users/me',
    PATH: '/usr/bin',
    ORCA_SESSION_ID: 'session-scoped',
    ORCA_PAIRING_CODE: 'secret',
    ORCA_DISPATCH_ID: 'ctx',
    ORCA_USER_DATA_PATH: '/Users/me/.orca',
    OTHER: 'kept',
  })
  assert.equal(env.HOME, '/Users/me')
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.OTHER, 'kept')
  assert.equal(env.ORCA_USER_DATA_PATH, '/Users/me/.orca')
  assert.equal(env.ORCA_SESSION_ID, undefined)
  assert.equal(env.ORCA_PAIRING_CODE, undefined)
  assert.equal(env.ORCA_DISPATCH_ID, undefined)
})

test('execJson unwraps the {ok,result,error} envelope and enforces timeout', async () => {
  const ok = await execJson(process.execPath, [
    '-e', 'process.stdout.write(JSON.stringify({ok:true,result:{bots:[1,2]}}))',
  ])
  assert.deepEqual(ok, { bots: [1, 2] })

  await assert.rejects(
    execJson(process.execPath, [
      '-e', 'process.stdout.write(JSON.stringify({ok:false,error:{code:"bad_thing",message:"nope"}}))',
    ]),
    (error: any) => error?.code === 'bad_thing' && String(error?.message).includes('nope'),
  )

  await assert.rejects(
    execJson(process.execPath, ['-e', 'process.stdout.write("not json")']),
    (error: any) => error?.code === 'bad_output',
  )

  await assert.rejects(
    execJson(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("{}"), 5000)'], { timeoutMs: 80 }),
    (error: any) => error?.code === 'timeout',
  )
})
