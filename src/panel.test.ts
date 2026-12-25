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
    setAttribute() {},
    addEventListener() {},
  })
  const els: Record<string, ReturnType<typeof makeEl>> = {
    head: makeEl(), warn: makeEl(), tree: makeEl(), foot: makeEl(), toast: makeEl(),
  }
  const listeners: Record<string, Array<(event: any) => void>> = {}
  const requests: Array<{ name: string; input: any }> = []
  const context: any = {
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    window: {
      addEventListener() {},
      orca: {
        plugin: {
          request: async (name: string, input: any) => {
            requests.push({ name, input })
            return { ok: true, message: `已打开 ${input?.id ?? ''}` }
          },
        },
      },
    },
    document: {
      visibilityState: 'hidden',
      getElementById: (id: string) => els[id] ?? null,
      documentElement: { classList: { add() {}, remove() {} } },
      addEventListener(type: string, fn: (event: any) => void) {
        (listeners[type] ||= []).push(fn)
      },
      querySelectorAll() { return [] },
    },
  }
  vm.createContext(context)
  vm.runInContext(source, context, { filename: 'panel/app.js' })
  return { context, els, listeners, requests }
}

test('工作区只计入真实会话及各层 Worker，并转义路径', () => {
  const { context } = loadPanel()
  const summary = vm.runInContext(`
    const group = {
      kind: 'pseudo', status: 'working', where: '/qa/<case>&', children: [
        { kind: 'session', status: 'working', children: [
          { kind: 'worker', status: 'working', children: [{ kind: 'worker', status: 'waiting' }] },
          { kind: 'worker', status: 'queued' },
        ] },
        { kind: 'session', status: 'waiting_external' },
        { kind: 'session', status: 'done' },
      ],
    }
    subHtml(group)
  `, context)
  assert.ok(summary.includes('运行中 2 · 等待中 1 · 等你处理 1'))
  assert.ok(summary.includes('title="/qa/&lt;case&gt;&amp;"'))
})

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
  assert.ok((result.rendered.working as string).includes(' is-run'), 'working rows must deepen the type tint with is-run')
  for (const status of ['waiting', 'waiting_external', 'queued', 'done']) {
    assert.ok(!(result.rendered[status] as string).includes('is-run'), `${status} rows must not use the running tint`)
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

test('panel links the concrete Item #N in wait notes and opens its session + sidebar item on click', async () => {
  const { context, listeners, requests } = loadPanel()
  const html = vm.runInContext(`(() => ({
    held: nodeHtml({
      id: 'session:item', kind: 'session', name: 'SDLC v3 流程复盘与优化建议', status: 'waiting_external',
      waitNote: '等待中 Item #199 · Batch A–E 已全部装 live',
      waitItem: { botId: 'bot-dev', number: 199 },
      canView: true, canDismiss: true, children: [],
    }),
    plain: nodeHtml({
      id: 'session:plain', kind: 'session', name: '普通等待', status: 'waiting',
      waitNote: '等你处理 Item #300', canView: true, canDismiss: true, children: [],
    }),
  }))()`, context)
  assert.ok(html.held.includes('class="wait-item-link"'), 'Item #N must render as a clickable link')
  assert.ok(html.held.includes('data-action="open-item" data-id="session:item"'), 'item link must target the node')
  assert.ok(html.held.includes('>Item #199</button>'), 'concrete Item #N must be linked')
  assert.ok(!html.held.includes('data-view='), 'row itself must not be a click target')
  assert.ok(!html.plain.includes('data-action="open-item"'), 'notes without item metadata stay plain text')

  vm.runInContext(`applySnapshot({
    generatedAt: 1,
    stats: { liveSessions: 1, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 1 },
    roots: [{
      id: 'session:item', kind: 'session', name: 'SDLC v3 流程复盘与优化建议', status: 'waiting_external',
      waitNote: '等待中 Item #199 · Batch A–E 已全部装 live',
      waitItem: { botId: 'bot-dev', number: 199 }, createdAt: 1,
      canView: true, canDismiss: true, children: [],
    }],
  })`, context)

  const click = listeners.click?.[0]
  assert.ok(click, 'click listener missing')
  const fakeLink = { dataset: { action: 'open-item', id: 'session:item' } }
  click({ target: { closest: (selector: string) => selector.includes('[data-action]') ? fakeLink : null } })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.ok(requests.some((r) => r.name === 'board.openItem' && r.input.id === 'session:item'), 'item click must call board.openItem')
  assert.ok(!requests.some((r) => r.name === 'board.view'), 'item click must not call board.view')
})

test('已关闭工作区沿用树布局，刷新时保留折叠且会话只有打开操作', () => {
  const { context, els, listeners } = loadPanel()
  vm.runInContext(`
    const closedFixture = {
      ok: true,
      groups: [{ id: 'folder:qa', name: 'QA <回归>', path: '/qa', sessions: [{
        id: 'original-session', title: '历史 <会话>', activityAt: 1798169353000, observedClosedAt: null,
      }] }],
    }
    state.view = 'closed'
    state.closed = closedFixture
    renderAll()
  `, context)
  assert.ok(els.head.innerHTML.includes('1 条会话'))
  assert.ok(els.tree.innerHTML.includes('QA &lt;回归&gt;'))
  assert.ok(els.tree.innerHTML.includes('class="children" role="group"'))
  assert.ok(els.tree.innerHTML.includes('ico-session'))
  assert.ok(els.tree.innerHTML.includes('最后活动'))
  assert.ok(els.tree.innerHTML.includes('data-action="open-closed" data-id="original-session"'))
  assert.ok(!els.tree.innerHTML.includes('data-action="close"'))
  assert.ok(!els.tree.innerHTML.includes('meta-top'))

  const toggle = { dataset: { toggle: 'closed:workspace:folder:qa' } }
  const click = () => listeners.click[0]({ target: { closest: () => toggle } })
  click()
  assert.ok(els.tree.innerHTML.includes('kind-pseudo is-collapsed'))
  assert.ok(els.tree.innerHTML.includes('aria-expanded="false"'))
  // 刷新响应会替换对象引用，折叠必须跟随工作区 ID 而不是对象。
  vm.runInContext('state.closed = JSON.parse(JSON.stringify(closedFixture)); renderAll()', context)
  assert.ok(els.tree.innerHTML.includes('kind-pseudo is-collapsed'))
  assert.equal(vm.runInContext('state.collapsed.has("closed:workspace:folder:qa")', context), false)
  click()
  assert.ok(!els.tree.innerHTML.includes('kind-pseudo is-collapsed'))
})

test('已关闭会话按项目 ID 合并工作区，项目和工作区可独立折叠', () => {
  const { context, els } = loadPanel()
  vm.runInContext(`
    const workspace = (id, name, project) => ({
      id, name, project, sessions: [{ id: 'session-' + id, title: '会话 ' + id }],
    })
    const project = { id: 'repo-a', name: '同名项目' }
    state.view = 'closed'
    state.closed = { ok: true, groups: [
      workspace('a-test', 'test', project),
      workspace('b-main', 'main', { id: 'repo-b', name: '同名项目' }),
      workspace('a-main', 'main', project),
      workspace('solo', '独立', { id: 'repo-solo', name: '独立' }),
    ] }
    toggleCollapse('closed:project:repo-a')
    toggleCollapse('closed:workspace:a-test')
    toggleCollapse('closed:project:repo-a')
  `, context)
  const html = els.tree.innerHTML
  assert.ok(html.includes('2 个工作区 · 2 条会话'))
  assert.ok(html.indexOf('data-row="closed:workspace:a-main"') < html.indexOf('data-row="closed:project:repo-b"'))
  assert.ok(html.includes('kind-pseudo is-collapsed" data-id="closed:workspace:a-test"'))
  assert.ok(!html.includes('kind-pseudo is-collapsed" data-id="closed:project:repo-a"'))
  assert.ok(!html.includes('closed:project:repo-solo'))
  assert.ok(html.includes('data-action="open-closed" data-id="session-a-main"'))
})

