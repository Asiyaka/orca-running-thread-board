// Headless panel checks with a tiny DOM mock: verify dismissible close buttons
// on every status and waiting_external filter/pill rendering.
import { assert, test } from 'orca/testing'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

function loadPanel() {
  const source = readFileSync(fileURLToPath(new URL('../panel/app.js', import.meta.url)), 'utf8')
  const makeEl = () => ({
    innerHTML: '',
    scrollTop: 0,
    dataset: {},
    classList: { add() {}, remove() {} },
    querySelectorAll() { return [] },
    addEventListener() {},
  })
  const els: Record<string, ReturnType<typeof makeEl>> = {
    head: makeEl(), warn: makeEl(), tree: makeEl(), foot: makeEl(), toast: makeEl(),
  }
  const context: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    window: { addEventListener() {} },
    document: {
      visibilityState: 'hidden',
      getElementById: (id: string) => els[id] ?? null,
      documentElement: { classList: { add() {}, remove() {} } },
      addEventListener() {},
      querySelectorAll() { return [] },
    },
  }
  vm.createContext(context)
  vm.runInContext(source, context, { filename: 'panel/app.js' })
  return { context, els }
}

test('panel renders a close button for every dismissible status and keeps pseudo non-dismissible', () => {
  const { context } = loadPanel()
  const result = vm.runInContext(`(() => {
    const statuses = ['working', 'waiting', 'waiting_external', 'queued', 'done']
    const rendered = {}
    for (const status of statuses) {
      rendered[status] = nodeHtml({
        id: 'session:' + status,
        kind: status === 'queued' ? 'worker' : 'session',
        name: '任务 ' + status,
        status,
        waitNote: status === 'waiting_external' ? '等待中 Item #222' : null,
        canView: true,
        canDismiss: true,
        children: [],
      })
    }
    const pseudo = nodeHtml({
      id: 'pseudo:workspaces', kind: 'pseudo', name: '直接工作区（非 Bot）',
      status: 'working', canView: false, canDismiss: false, children: [],
    })
    const bot = nodeHtml({
      id: 'bot:root', kind: 'bot', name: 'Bot', status: 'working',
      canView: true, canDismiss: true, children: [],
    })
    return { rendered, pseudo, bot, holdPill: pill('waiting_external'), liveHold: isLiveNode({ status: 'waiting_external' }) }
  })()`, context)

  for (const status of ['working', 'waiting', 'waiting_external', 'queued', 'done']) {
    const html = result.rendered[status] as string
    assert.ok(html.includes('data-action="view"'), `view button missing for ${status}`)
    assert.ok(html.includes('data-action="close"'), `close button missing for ${status}`)
    assert.ok(html.includes('>关闭</button>'), `close label missing for ${status}`)
  }
  assert.ok(result.bot.includes('data-action="close"'), 'Bot root close button missing')
  assert.ok(!result.pseudo.includes('data-action="close"'), 'pseudo root must stay non-dismissible')
  assert.ok(!result.pseudo.includes('data-action="view"'), 'pseudo root must stay non-viewable')
  assert.ok(result.liveHold, 'waiting_external must be in the live filter set')
  assert.ok(result.holdPill.includes('等待中') && result.holdPill.includes('pill hold'))
})

test('panel snapshot renders waiting_external note/filter/legend and active close actions', () => {
  const { context, els } = loadPanel()
  const html = vm.runInContext(`(() => {
    applySnapshot({
      generatedAt: 1,
      stats: { liveSessions: 3, runningWorkers: 1, queuedWorkers: 1, waiting: 0, waitingExternal: 1 },
      roots: [{
        id: 'bot:root', kind: 'bot', name: 'Bot', status: 'working', createdAt: 1,
        canView: true, canDismiss: true,
        children: [
          { id: 'session:work', kind: 'session', name: '工作中', status: 'working', createdAt: 2, canView: true, canDismiss: true, children: [] },
          { id: 'session:ext', kind: 'session', name: 'bug处理：DEMO-102', status: 'waiting_external', waitNote: '等待中 Item #222 · 租约占用', createdAt: 3, canView: true, canDismiss: true, children: [
            { id: 'worker:q', kind: 'worker', name: '排队', status: 'queued', createdAt: 4, canView: true, canDismiss: true, children: [] },
          ] },
          { id: 'session:done', kind: 'session', name: '已完成', status: 'done', createdAt: 5, canView: true, canDismiss: true, children: [] },
        ],
      }],
    })
    const filtered = filterRoots([{ id: 'bot:root', status: 'working', children: [
      { id: 'session:ext', status: 'waiting_external', children: [] },
      { id: 'session:done', status: 'done', children: [] },
    ] }])
    return { tree: treeEl.innerHTML, head: headEl.innerHTML, filtered }
  })()`, context)
  const tree = html.tree as string
  assert.ok(tree.includes('data-action="close" data-id="session:work"'), 'active session close missing in DOM')
  assert.ok(tree.includes('data-action="close" data-id="worker:q"'), 'queued worker close missing in DOM')
  assert.ok(tree.includes('data-action="close" data-id="session:ext"'), 'waiting_external close missing in DOM')
  assert.ok(tree.includes('data-action="close" data-id="session:done"'), 'done close missing in DOM')
  assert.ok(tree.includes('data-action="close" data-id="bot:root"'), 'active Bot close missing in DOM')
  assert.ok(tree.includes('wait-note wait-hold'))
  assert.ok(tree.includes('等待中 Item #222'))
  assert.ok(!tree.includes('is-wait'), 'waiting_external must not use amber is-wait row class')
  assert.ok(html.head.includes('1 等待中'))
  assert.ok(html.head.includes('只看运行中、等待中与等你处理'))
  assert.equal(html.filtered.length, 1)
  assert.equal(JSON.stringify(html.filtered[0].children.map((child: any) => child.id)), JSON.stringify(['session:ext']))
  assert.ok(els.tree.innerHTML.includes('close'))
})

test('panel bolds agent/model text, keeps other sub parts plain and colors action buttons', () => {
  const { context } = loadPanel()
  const result = vm.runInContext(`(() => {
    const session = nodeHtml({
      id: 'session:a', kind: 'session', name: '任务', status: 'working',
      agent: 'pi · easyrouter-agent/deepseek-v4.1-flash', where: 'Home Chat',
      canView: true, canDismiss: true, children: [],
    })
    const worker = nodeHtml({
      id: 'worker:a', kind: 'worker', name: '子任务', status: 'working',
      agent: 'pi · gpt-5', canView: true, canDismiss: true, children: [],
    })
    const agentOnly = nodeHtml({
      id: 'session:b', kind: 'session', name: '等待', status: 'waiting',
      agent: 'opencode', where: 'Bot 会话', waitNote: '等你处理 Item #1',
      canView: true, canDismiss: true, children: [],
    })
    const direct = nodeHtml({
      id: 'session:c', kind: 'session', name: '直接', status: 'done',
      agent: 'claude · claude-opus-5-5', where: '工作区',
      canView: true, canDismiss: true, children: [],
    })
    const escaped = nodeHtml({
      id: 'worker:x', kind: 'worker', name: 'x', status: 'working',
      agent: '<img src=x onerror=1>', canView: true, canDismiss: true, children: [],
    })
    return { session, worker, agentOnly, direct, escaped }
  })()`, context)

  assert.ok(result.session.includes('<span class="agent-model">pi · easyrouter-agent/deepseek-v4.1-flash</span>'))
  assert.ok(result.session.includes('</span> · Home Chat'), 'location must stay outside bold agent/model')
  assert.ok(result.session.includes('class="kind-tag tag-session"'), 'kind tag must not be wrapped in agent-model')
  assert.ok(result.worker.includes('<span class="agent-model">pi · gpt-5</span>'))
  assert.ok(result.worker.includes('class="kind-tag tag-worker"'))
  assert.ok(result.agentOnly.includes('<span class="agent-model">opencode</span>'))
  assert.ok(result.agentOnly.includes('wait-note') && result.agentOnly.includes('等你处理 Item #1'))
  assert.ok(result.direct.includes('<span class="agent-model">claude · claude-opus-5-5</span>'))
  assert.ok(result.direct.includes('data-action="view"') && result.direct.includes('data-action="close"'))
  assert.ok(result.session.includes('class="btn btn-view"'))
  assert.ok(result.session.includes('class="btn btn-close"'))
  assert.ok(!result.escaped.includes('<img'), 'agent label must stay escaped')
  assert.ok(result.escaped.includes('&lt;img src=x onerror=1&gt;'))
})

