// 运行线程看板面板：通过 Orca 插件桥读取当前视图；仅打开操作会切换真实标签页。
const SVG = {
  chat: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"><path d="M3 3.75h10A1.25 1.25 0 0 1 14.25 5v5A1.25 1.25 0 0 1 13 11.25h-5.6L4.25 13.5v-2.25H3A1.25 1.25 0 0 1 1.75 10V5A1.25 1.25 0 0 1 3 3.75Z"/></svg>',
  term: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="12" height="10" rx="2"/><path d="m5.2 6.6 2 1.4-2 1.4M8.6 9.4h2.2"/></svg>',
  folder: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round"><path d="M2.2 4.5A1.5 1.5 0 0 1 3.7 3h2.6l1.4 1.5h4.6a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 12.3 13H3.7a1.5 1.5 0 0 1-1.5-1.5v-7Z"/></svg>',
  chev: '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m3 4.5 3 3 3-3"/></svg>',
  activity: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M1.5 8.5h2.8l1.5-4.2 2.5 7.4 1.6-3.2h4.6"/></svg>',
  collapse: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 6.2 8 3l3.5 3.2M4.5 9.8 8 13l3.5-3.2"/></svg>',
  expand: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 3 8 6.2 11.5 3M4.5 13 8 9.8 11.5 13"/></svg>',
  shield: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2 3.2 3.8v3.7c0 2.8 2 4.9 4.8 6.5 2.8-1.6 4.8-3.7 4.8-6.5V3.8L8 2Z"/><path d="m6 7.9 1.5 1.4L10 6.5"/></svg>',
  empty: '<svg viewBox="0 0 40 40" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="20" cy="20" r="13"/><path d="M13 20h4l2.2-5 3.2 10 2.2-5H27"/></svg>',
  warn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2 14 13H2L8 2.2Z"/><path d="M8 6.2v3.2M8 11.3h.01"/></svg>',
  filter: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round"><path d="M2.3 3.2h11.4L9.5 8.1v4.2l-3 1.4V8.1L2.3 3.2Z"/></svg>',
}

const emptySnapshot = () => ({
  generatedAt: Date.now(),
  stats: { liveSessions: 0, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 0 },
  roots: [],
})

const state = {
  snapshot: emptySnapshot(),
  snapshotKey: '',
  warnings: [],
  collapsed: new Set(['pseudo:workspaces']),
  collapsedBeforeFilter: null,
  filterActive: false,
  flash: null,
  loaded: false,
  view: 'running',
  closed: null,
  // 两个视图独立保留折叠状态，刷新会话列表时按工作区 ID 复用。
  closedCollapsed: new Set(),
  openingClosed: new Set(),
}

const headEl = document.getElementById('head')
const warnEl = document.getElementById('warn')
const treeEl = document.getElementById('tree')
const footEl = document.getElementById('foot')
const toastEl = document.getElementById('toast')

let toastTimer = null
let pollTimer = null
let getInFlight = null
let closedGetInFlight = null
let headMarkup = ''

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  })
}

function initialOf(node) {
  if (node.initial) return node.initial
  const chars = Array.from(String(node.name || '?'))
  return chars[0] || '?'
}

function fmtElapsed(ms) {
  const total = Math.max(0, Math.floor(Number(ms) / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const p = (n) => (n < 10 ? `0${n}` : `${n}`)
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`
}

function fmtDur(sec) {
  const value = Math.max(0, Math.round(Number(sec) || 0))
  if (value >= 3600) return `${Math.floor(value / 3600)}h ${Math.round((value % 3600) / 60)}m`
  if (value >= 60) {
    const m = Math.floor(value / 60)
    const s = value % 60
    return s ? `${m}m ${s}s` : `${m}m`
  }
  return `${value}s`
}

function short(s, n) {
  const text = String(s == null ? '' : s)
  const chars = Array.from(text)
  return chars.length > n ? `${chars.slice(0, n).join('')}…` : text
}

function walk(node, fn) {
  fn(node)
  for (const child of node.children || []) walk(child, fn)
}

function findPath(id, list, trail) {
  const roots = list || state.snapshot.roots || []
  const pathSoFar = trail || []
  for (const node of roots) {
    const path = pathSoFar.concat([node])
    if (node.id === id) return path
    if (node.children && node.children.length) {
      const found = findPath(id, node.children, path)
      if (found) return found
    }
  }
  return null
}

function findNode(id) {
  const path = findPath(id)
  return path ? path[path.length - 1] : null
}

function isLiveNode(node) {
  return node.status === 'working' || node.status === 'waiting' || node.status === 'blocked'
    || node.status === 'waiting_external'
}

// Filter ON: keep only live nodes, but retain any ancestor of a visible node so
// the underlying hierarchy stays intact; branches with no live nodes are pruned.
function filterRoots(roots) {
  const visit = (node) => {
    const kids = (node.children || []).map(visit).filter(Boolean)
    if (kids.length > 0 || (node.kind !== 'pseudo' && isLiveNode(node))) return { ...node, children: kids }
    return null
  }
  return (roots || []).map(visit).filter(Boolean)
}

function displayedRoots() {
  const roots = state.snapshot.roots || []
  return state.filterActive ? filterRoots(roots) : roots
}

/** 遍历可见任务树。状态分组按会话和 Worker 各自的状态计数，容器不计入。 */
function count(node) {
  const out = { liveSessions: 0, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 0, working: 0 }
  walk(node, (n) => {
    if (n.kind !== 'session' && n.kind !== 'worker') return
    if (n.status === 'working') out.working += 1
    if (n.kind === 'session' && n.status !== 'done') out.liveSessions += 1
    if (n.kind === 'worker') {
      if (n.status === 'queued') out.queuedWorkers += 1
      else if (n.status !== 'done') out.runningWorkers += 1
    }
    if (n.status === 'waiting' || n.status === 'blocked') out.waiting += 1
    else if (n.status === 'waiting_external') out.waitingExternal += 1
  })
  return out
}

function totalStats(roots) {
  const out = { liveSessions: 0, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 0 }
  for (const root of roots || []) {
    const c = count(root)
    out.liveSessions += c.liveSessions
    out.runningWorkers += c.runningWorkers
    out.queuedWorkers += c.queuedWorkers
    out.waiting += c.waiting
    out.waitingExternal += c.waitingExternal
  }
  return out
}

function anyExpanded(roots) {
  let found = false
  for (const root of roots || []) {
    walk(root, (n) => {
      if (n.children && n.children.length && !state.collapsed.has(n.id)) found = true
    })
  }
  return found
}

function pill(status) {
  if (status === 'working') return '<span class="pill run"><i></i>运行中</span>'
  if (status === 'waiting_external') return '<span class="pill hold"><i></i>等待中</span>'
  if (status === 'waiting' || status === 'blocked') return '<span class="pill wait"><i></i>等你处理</span>'
  if (status === 'queued') return '<span class="pill queue"><i></i>排队中</span>'
  if (status === 'done') return '<span class="pill done"><i></i>已完成</span>'
  return `<span class="pill"><i></i>${esc(status)}</span>`
}

function icon(node) {
  if (node.kind === 'bot') {
    return `<span class="ico avatar">${esc(initialOf(node))}</span>`
  }
  if (node.kind === 'pseudo') return `<span class="ico ico-pseudo">${SVG.folder}</span>`
  if (node.kind === 'session') {
    return `<span class="ico ico-session${node.status === 'done' ? ' is-muted' : ''}">${SVG.chat}</span>`
  }
  return `<span class="ico ico-worker${node.status === 'done' ? ' is-muted' : ''}">${SVG.term}</span>`
}

function kindTag(kind, word) {
  return `<span class="kind-tag tag-${kind}">${word}</span>`
}

function waitNoteInnerHtml(node) {
  const text = typeof node.waitNote === 'string' ? node.waitNote : ''
  if (!text) return ''
  const number = node.waitItem && node.waitItem.number
  if (number == null) return esc(text)
  const label = `Item #${number}`
  const escapedText = esc(text)
  const escapedLabel = esc(label)
  const index = escapedText.indexOf(escapedLabel)
  if (index < 0) return escapedText
  const button = `<button class="wait-item-link" type="button" data-action="open-item" data-id="${esc(node.id)}" title="跳转到对应会话并在 Orca 右侧栏打开 ${esc(label)}">${escapedLabel}</button>`
  return escapedText.slice(0, index) + button + escapedText.slice(index + escapedLabel.length)
}

function subHtml(node) {
  if (node.kind === 'bot') {
    const s = count(node)
    return `${kindTag('bot', 'Bot')} · ${s.liveSessions > 0 ? `${s.liveSessions} 个会话在跑` : '全部会话已完成'}`
  }
  if (node.kind === 'session') {
    const agentLabel = typeof node.agent === 'string' ? node.agent.trim() : ''
    const where = typeof node.where === 'string' ? node.where.trim() : ''
    const genericWhere = !where || where === 'Bot 会话' || where === '工作区' || where === 'workspace · 工作区'
    const extra = []
    if (agentLabel) {
      extra.push(agentLabel)
      if (where && !genericWhere) extra.push(where)
    } else if (where) {
      extra.push(where)
    }
    let html = kindTag('session', '会话')
    if (agentLabel) {
      const parts = [`<span class="agent-model">${esc(agentLabel)}</span>`]
      if (where && !genericWhere) parts.push(esc(where))
      html += ` · ${parts.join(' · ')}`
    } else if (extra.length) {
      html += ` · ${extra.map((part) => esc(part)).join(' · ')}`
    }
    if (node.waitNote) {
      const noteClass = node.status === 'waiting_external' ? 'wait-note wait-hold' : 'wait-note'
      html += ` · <span class="${noteClass}" title="${esc(node.waitNote)}">${waitNoteInnerHtml(node)}</span>`
    }
    return html
  }
  if (node.kind === 'worker') {
    let text = kindTag('worker', 'Worker')
    if (node.agent) text += ` · <span class="agent-model">${esc(node.agent)}</span>`
    if (node.waitNote) text += ` · <span class="wait-note" title="${esc(node.waitNote)}">${esc(node.waitNote)}</span>`
    return text
  }
  if (node.kind === 'pseudo') {
    const ps = count(node)
    const summary = `运行中 ${ps.working} · 等待中 ${ps.waitingExternal} · 等你处理 ${ps.waiting}`
    const path = node.where ? `<div class="workspace-path" title="${esc(node.where)}">${esc(node.where)}</div>` : ''
    return `<div class="workspace-summary">${summary}</div>${path}`
  }
  return ''
}

/** 两个视图共用树的缩进、图标和两行布局；各自生成详情和操作。 */
function treeNodeHtml(node, { collapsed = false, rowClass = '', nodeClass = '', detail, meta = '', children = '' }) {
  const id = esc(node.id)
  const name = esc(node.name)
  const expanded = collapsed ? 'false' : 'true'
  const toggle = children
    ? `<button class="chev" type="button" data-toggle="${id}" aria-expanded="${expanded}" aria-label="${collapsed ? '展开' : '折叠'} ${name}">${SVG.chev}</button>`
    : '<span class="chev-space"></span>'
  const aria = children ? ` aria-expanded="${expanded}"` : ''
  return `<div class="node kind-${esc(node.kind)}${collapsed ? ' is-collapsed' : ''}${nodeClass}" data-id="${id}" role="treeitem"${aria}>` +
    `<div class="row${rowClass}" data-row="${id}">` +
      toggle + icon(node) +
      `<div class="label"><div class="name" title="${name}">${name}</div><div class="sub">${detail}</div></div>` +
      meta +
    '</div>' + (children ? `<div class="children" role="group">${children}</div>` : '') + '</div>'
}

/** 为运行树行生成任务状态和操作，再交给共用的树布局。 */
function nodeHtml(node) {
  const done = node.status === 'done'
  const isRunning = node.status === 'working'
  const isWait = node.status === 'waiting' || node.status === 'blocked'
  const isHold = node.status === 'waiting_external'
  const flashing = state.flash && state.flash.id === node.id && Date.now() < state.flash.until

  let timeHtml = ''
  if (done) {
    if (node.durationSec != null) timeHtml = `<span class="time">耗时 ${fmtDur(node.durationSec)}</span>`
  } else if (node.startedAt && node.status !== 'queued') {
    const started = Number(node.startedAt)
    timeHtml = `<span class="time" data-start="${started}">${fmtElapsed(Date.now() - started)}</span>`
  }

  let actions = ''
  if (node.kind !== 'pseudo' && node.canView !== false) {
    const viewBtn = `<button class="btn btn-view" type="button" data-action="view" data-id="${esc(node.id)}">查看</button>`
    const closeBtn = node.canDismiss
      ? `<button class="btn btn-close" type="button" data-action="close" data-id="${esc(node.id)}">关闭</button>`
      : ''
    actions = `<div class="actions">${viewBtn}${closeBtn}</div>`
  }

  return treeNodeHtml(node, {
    collapsed: state.collapsed.has(node.id),
    rowClass: `${done ? ' is-done' : ''}${isRunning ? ' is-run' : ''}${isWait ? ' is-wait' : ''}${isHold ? ' is-hold' : ''}${flashing ? ' flash' : ''}`,
    nodeClass: done ? ' is-done-node' : '',
    detail: subHtml(node),
    meta: node.kind === 'pseudo' ? '' : `<div class="meta"><div class="meta-top">${pill(node.status)}${timeHtml}</div>${actions}</div>`,
    children: (node.children || []).map(nodeHtml).join(''),
  })
}

function headHtml(stats, roots) {
  const loaded = state.loaded
  let countTxt = loaded ? `${stats.liveSessions} 会话 · ${stats.runningWorkers} Worker 在跑` : '正在读取…'
  if (loaded && stats.queuedWorkers > 0) countTxt += ` · ${stats.queuedWorkers} 排队`
  if (loaded && stats.waitingExternal > 0) countTxt += ` · ${stats.waitingExternal} 等待中`
  const waitChip = loaded && stats.waiting > 0 ? `<span class="p-wait-chip">${stats.waiting} 个等你处理</span>` : ''
  const expanded = loaded ? anyExpanded(roots) : false
  const title = expanded ? '全部折叠' : '全部展开'
  const collapseBtn = loaded
    ? `<button class="p-iconbtn" type="button" data-stub="collapseAll" title="${title}" aria-label="${title}">${expanded ? SVG.collapse : SVG.expand}</button>`
    : ''
  const filterTitle = state.filterActive ? '显示全部任务' : '只看运行中、等待中与等你处理'
  const filterBtn = loaded
    ? `<button class="p-iconbtn${state.filterActive ? ' is-active' : ''}" type="button" data-stub="filter" title="${filterTitle}" aria-label="${filterTitle}" aria-pressed="${state.filterActive ? 'true' : 'false'}">${SVG.filter}</button>`
    : ''
  return '<div class="p-head">' +
    '<div class="p-title-row">' +
      `<span class="p-activity">${SVG.activity}</span>` +
      '<span class="p-title">运行线程</span>' +
      `<span class="p-count" title="${esc(countTxt)}">${esc(countTxt)}</span>` +
      '<span class="p-spacer"></span>' + waitChip + filterBtn + collapseBtn +
    '</div>' +
    '<div class="p-legend">' +
      '<span class="lg"><i class="d-run"></i>运行中</span>' +
      '<span class="lg"><i class="d-hold"></i>等待中</span>' +
      '<span class="lg"><i class="d-wait"></i>等你处理</span>' +
      '<span class="lg"><i class="d-queue"></i>排队中</span>' +
      '<span class="lg"><i class="d-done"></i>已完成（保留 7 天或直到关闭）</span>' +
    '</div>' +
  '</div>'
}

function warnHtml() {
  if (!state.warnings.length) return ''
  const text = state.warnings.join(' · ')
  return `<div class="p-warn" role="status"><span class="p-warn-icon">${SVG.warn}</span>` +
    `<span class="p-warn-text" title="${esc(text)}">${esc(text)}</span></div>`
}

function footHtml() {
  return `<div class="p-foot">${SVG.shield}<span>只读 · 关闭只隐藏看板节点，不影响 Orca 真实任务</span></div>`
}

function emptyHtml() {
  return `<div class="empty">${SVG.empty}` +
    '<div class="empty-title">当前没有在运行的线程</div>' +
    '<div class="empty-sub">新的 Bot 会话或 Worker 启动后会自动出现在这里。</div>' +
    '</div>'
}

function emptyFilteredHtml() {
  return `<div class="empty filtered">${SVG.filter}` +
    '<div class="empty-title">没有运行中、等待中或等你处理的任务</div>' +
    '<div class="empty-sub">关掉过滤可查看其他节点</div>' +
    '</div>'
}

function renderHead() {
  const showingClosed = state.view === 'closed'
  const closedCount = showingClosed && state.closed?.ok
    ? state.closed.groups.reduce((total, group) => total + group.sessions.length, 0) : null
  const navigation = '<nav class="p-views" aria-label="看板视图">' +
    `<button type="button" class="btn" data-action="show-running" aria-pressed="${!showingClosed}">运行看板</button>` +
    `<button type="button" class="btn" data-action="show-closed" aria-pressed="${showingClosed}">已关闭</button>` +
    (closedCount === null ? '' : `<span class="p-count closed-count">${closedCount} 条会话</span>`) +
    (showingClosed ? '<button type="button" class="btn btn-view closed-refresh" data-action="refresh-closed">刷新</button>' : '') +
    '</nav>'
  const snap = state.snapshot
  const html = navigation + (showingClosed ? '' : headHtml(totalStats(snap.roots), displayedRoots()))
  if (headMarkup !== html) {
    headMarkup = html
    headEl.innerHTML = html
  }
}

function renderWarn() {
  if (state.view === 'running') {
    warnEl.innerHTML = warnHtml()
    return
  }
  const unavailable = state.closed?.unverified
  const warning = state.closed?.error || (unavailable ? `${unavailable} 条会话的归档状态无法核实` : '')
  warnEl.innerHTML = warning ? `<div class="p-warn" role="status">${esc(warning)}</div>` : ''
}

/** 工作区按稳定 ID 折叠。只有检测到关闭的会话才用关闭时间替代最后活动时间。 */
function closedWorkspaceHtml(group) {
  const id = `closed:workspace:${group.id}`
  const path = group.path ? `<div class="workspace-path" title="${esc(group.path)}">${esc(group.path)}</div>` : ''
  const children = group.sessions.map((session) => {
    const value = session.observedClosedAt ?? session.activityAt
    const label = session.observedClosedAt ? '检测到关闭' : '历史会话 · 最后活动'
    const time = Number.isFinite(value) ? new Date(value).toLocaleString() : ''
    const detail = time ? `${label} ${time}` : '历史会话'
    const pending = state.openingClosed.has(session.id)
    const button = `<button class="btn btn-view" type="button" data-action="open-closed" ` +
      `data-id="${esc(session.id)}"${pending ? ' disabled' : ''}>${pending ? '打开中…' : '打开'}</button>`
    return treeNodeHtml({ id: session.id, name: session.title, kind: 'session' }, {
      rowClass: ' is-closed',
      detail: esc(detail),
      meta: `<div class="meta"><div class="actions">${button}</div></div>`,
    })
  }).join('')
  return treeNodeHtml({ id, name: group.name, kind: 'pseudo' }, {
    collapsed: state.closedCollapsed.has(id),
    detail: `<div class="workspace-summary">${group.sessions.length} 条会话</div>${path}`,
    children,
  })
}

/** 延续运行树的项目层级：单个同名工作区直接显示，多个工作区挂在项目下。 */
function closedTreeHtml() {
  if (!state.closed || !state.closed.groups.length) {
    const label = !state.closed ? '正在读取已关闭会话…'
      : state.closed.ok ? '暂无已关闭的本机 Codex 会话' : '已关闭会话暂不可用'
    return `<div class="empty">${SVG.empty}<div class="empty-title">${label}</div></div>`
  }
  const projects = new Map()
  for (const group of state.closed.groups) {
    if (!group.project) continue
    const workspaces = projects.get(group.project.id) ?? []
    workspaces.push(group)
    projects.set(group.project.id, workspaces)
  }
  return state.closed.groups.map((group) => {
    const project = group.project
    const workspaces = project && projects.get(project.id)
    if (!workspaces || (workspaces.length === 1 && project.name === group.name)) return closedWorkspaceHtml(group)
    // 以项目最新工作区的位置为准，保留后台返回的最近活动排序。
    if (workspaces[0] !== group) return ''
    const id = `closed:project:${project.id}`
    const sessions = workspaces.reduce((total, workspace) => total + workspace.sessions.length, 0)
    return treeNodeHtml({ id, name: project.name, kind: 'pseudo' }, {
      collapsed: state.closedCollapsed.has(id),
      detail: `${workspaces.length} 个工作区 · ${sessions} 条会话`,
      children: workspaces.map(closedWorkspaceHtml).join(''),
    })
  }).join('')
}

function renderTree() {
  const scrollTop = treeEl.scrollTop
  if (state.view === 'closed') {
    treeEl.innerHTML = closedTreeHtml()
    treeEl.scrollTop = scrollTop
    return
  }
  if (!state.loaded) {
    treeEl.innerHTML = `<div class="empty loading">${SVG.empty}` +
      '<div class="empty-title">正在读取本机 Orca 任务…</div>' +
      '</div>'
    return
  }
  const allRoots = state.snapshot.roots || []
  const roots = displayedRoots()
  if (allRoots.length === 0) treeEl.innerHTML = emptyHtml()
  else if (state.filterActive && roots.length === 0) treeEl.innerHTML = emptyFilteredHtml()
  else treeEl.innerHTML = roots.length ? roots.map(nodeHtml).join('') : emptyHtml()
  treeEl.scrollTop = scrollTop
}

function renderAll() {
  treeEl.setAttribute('aria-label', state.view === 'closed' ? '已关闭会话' : '运行线程树')
  footEl.hidden = state.view === 'closed'
  renderHead()
  renderWarn()
  renderTree()
}

function updateTicking() {
  if (document.visibilityState !== 'visible') return
  const els = treeEl.querySelectorAll('.time[data-start]')
  for (const el of els) {
    const started = Number(el.dataset.start)
    if (Number.isFinite(started)) el.textContent = fmtElapsed(Date.now() - started)
  }
}

function showToast(message) {
  if (!toastEl) return
  toastEl.textContent = String(message == null ? '' : message)
  toastEl.classList.add('show')
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { toastEl.classList.remove('show') }, 2600)
}

function fallbackOpenMessage(node) {
  if (!node) return '已在 Orca 中打开'
  if (node.kind === 'bot') return `已在 Orca 中打开：Bot · ${node.name}`
  if (node.kind === 'session') return `已在 Orca 中打开：会话 · ${short(node.name, 22)}`
  return `已在 Orca 中打开：Worker 工作区 · ${short(node.name, 20)}`
}

function expandAncestors(id) {
  const path = findPath(id)
  if (!path) return false
  for (let i = 0; i < path.length - 1; i += 1) {
    const node = path[i]
    if (node.children && node.children.length) state.collapsed.delete(node.id)
  }
  return true
}

function flashRow(id) {
  state.flash = { id, until: Date.now() + 950 }
  renderAll()
  const targetId = id
  setTimeout(() => {
    if (state.flash && state.flash.id === targetId && Date.now() >= state.flash.until) {
      state.flash = null
      const rows = treeEl.querySelectorAll('.row')
      for (const row of rows) {
        if (row.dataset.row === targetId) row.classList.remove('flash')
      }
    }
  }, 1000)
}

function applySnapshot(snapshot) {
  const key = JSON.stringify({ stats: snapshot.stats, roots: snapshot.roots })
  const changed = key !== state.snapshotKey
  const first = !state.loaded
  state.snapshot = snapshot
  state.snapshotKey = key
  state.loaded = true
  if (changed || first) renderAll()
}

function errText(error) {
  if (error && typeof error === 'object' && error.message) return String(error.message)
  return String(error)
}

async function request(name, input) {
  const api = window.orca && window.orca.plugin
  if (!api || typeof api.request !== 'function') throw new Error('Orca 面板桥不可用')
  return api.request(name, input || {}, { timeoutMs: name === 'board.get' ? 15_000 : 20_000 })
}

function applyGetResponse(answer) {
  if (!answer || typeof answer !== 'object' || !answer.snapshot || !Array.isArray(answer.snapshot.roots)) {
    state.warnings = ['看板返回了无效数据']
    renderWarn()
    if (!state.loaded) {
      state.loaded = true
      renderAll()
    }
    return
  }
  let warnings = Array.isArray(answer.warnings)
    ? answer.warnings.filter((item) => typeof item === 'string' && item.length > 0)
    : []
  if (answer.ok === false) {
    if (answer.error) warnings = [`数据刷新失败：${answer.error}`, ...warnings]
    if (state.loaded) warnings = [...warnings, '当前显示的是上一次成功的数据']
  }
  applySnapshot(answer.snapshot)
  const changed = JSON.stringify(warnings) !== JSON.stringify(state.warnings)
  state.warnings = warnings
  if (changed) renderWarn()
}

function applyGetFailure(error) {
  state.loaded = true
  state.warnings = [`无法连接看板后台：${errText(error)}`]
  renderWarn()
  if (!state.snapshotKey) renderAll()
}

function refreshBoard() {
  if (!getInFlight) {
    getInFlight = (async () => {
      try {
        const answer = await request('board.get', {})
        applyGetResponse(answer)
      } catch (error) {
        applyGetFailure(error)
      } finally {
        getInFlight = null
      }
    })()
  }
  return getInFlight
}

function stopTimer() {
  if (pollTimer) {
    clearTimeout(pollTimer)
    pollTimer = null
  }
}

function schedulePoll(delay) {
  stopTimer()
  if (document.visibilityState !== 'visible') return
  pollTimer = setTimeout(() => {
    pollTimer = null
    void pollOnce()
  }, delay)
}

async function pollOnce() {
  if (document.visibilityState !== 'visible') return
  if (state.view === 'closed') await refreshClosed()
  else await refreshBoard()
  schedulePoll(state.view === 'closed' ? 5000 : 2000)
}

function startPollingNow() {
  if (document.visibilityState !== 'visible') {
    stopTimer()
    return
  }
  stopTimer()
  void pollOnce()
}

/** 只在已关闭视图发起独立轮询。失败就替换旧快照，不能继续显示归档状态过期的条目。 */
function refreshClosed() {
  if (!closedGetInFlight) {
    closedGetInFlight = (async () => {
      let next
      try {
        const answer = await request('board.closed.list', {})
        if (!answer || !Array.isArray(answer.groups)) throw new Error('返回了无效的会话列表')
        next = answer
      } catch (error) {
        next = { ok: false, groups: [], error: `无法读取已关闭会话：${errText(error)}` }
      }
      const changed = JSON.stringify(state.closed) !== JSON.stringify(next)
      state.closed = next
      if (changed && state.view === 'closed') {
        renderHead()
        renderWarn()
        renderTree()
      }
    })().finally(() => { closedGetInFlight = null })
  }
  return closedGetInFlight
}

/** 开过原会话才移出列表；失败时保留并允许重试。 */
async function handleOpenClosed(id) {
  if (state.openingClosed.has(id)) return
  state.openingClosed.add(id)
  renderTree()
  try {
    const result = await request('board.closed.open', { id })
    if (!result?.ok || result.id !== id) {
      showToast(result?.error || '未能定位原会话')
      return
    }
    showToast(result.message || '已在 Orca 中打开原会话')
    // 先等可能早于打开动作发起的读取完成，再移除成功打开的行，避免旧响应把行加回来。
    await closedGetInFlight
    if (state.closed?.ok) {
      state.closed.groups = state.closed.groups
        .map((group) => ({ ...group, sessions: group.sessions.filter((session) => session.id !== id) }))
        .filter((group) => group.sessions.length)
    }
    if (state.view === 'closed') void refreshClosed()
  } catch (error) {
    showToast(`打开会话失败：${errText(error)}`)
  } finally {
    state.openingClosed.delete(id)
    if (state.view === 'closed') {
      renderHead()
      renderTree()
    }
  }
}

async function handleView(id) {
  const node = findNode(id)
  if (!node) {
    showToast('找不到该节点，可能已被关闭或已结束')
    return
  }
  try {
    const result = await request('board.view', { id })
    if (result && result.ok) {
      expandAncestors(id)
      flashRow(id)
      showToast(result.message || fallbackOpenMessage(node))
      void refreshBoard()
    } else {
      showToast((result && result.error) || '打开失败')
    }
  } catch (error) {
    showToast(`打开失败：${errText(error)}`)
  }
}

async function handleOpenItem(id) {
  const node = findNode(id)
  if (!node) {
    showToast('找不到该节点，可能已被关闭或已结束')
    return
  }
  try {
    const result = await request('board.openItem', { id })
    if (result && result.ok) {
      expandAncestors(id)
      flashRow(id)
      showToast(result.message || '已在 Orca 中打开对应会话与 Item')
      void refreshBoard()
    } else {
      showToast((result && result.error) || '打开 Item 失败')
    }
  } catch (error) {
    showToast(`打开 Item 失败：${errText(error)}`)
  }
}

async function handleClose(id) {
  try {
    const result = await request('board.dismiss', { id })
    if (result && result.ok) {
      if (result.snapshot && Array.isArray(result.snapshot.roots)) applySnapshot(result.snapshot)
      if (Array.isArray(result.warnings) && result.warnings.length) {
        state.warnings = result.warnings.filter((item) => typeof item === 'string')
        renderWarn()
      }
      showToast(result.message || '已从看板隐藏（不影响 Orca 真实任务）')
      void refreshBoard()
    } else {
      showToast((result && result.error) || '无法关闭该节点')
    }
  } catch (error) {
    showToast(`关闭失败：${errText(error)}`)
  }
}

/** 重绘替换了原按钮。恢复键盘焦点，便于连续展开或折叠同一组。 */
function toggleCollapse(id, restoreFocus = false) {
  const collapsed = state.view === 'closed' ? state.closedCollapsed : state.collapsed
  if (collapsed.has(id)) collapsed.delete(id)
  else collapsed.add(id)
  renderAll()
  if (restoreFocus) {
    const buttons = Array.from(treeEl.querySelectorAll('[data-toggle]'))
    buttons.find((button) => button.dataset.toggle === id)?.focus({ preventScroll: true })
  }
}

function toggleAll() {
  const roots = displayedRoots()
  const expanded = anyExpanded(roots)
  if (expanded) {
    const ids = new Set()
    for (const root of roots) {
      walk(root, (node) => {
        if (node.children && node.children.length) ids.add(node.id)
      })
    }
    state.collapsed = ids
  } else {
    state.collapsed = new Set()
  }
  renderAll()
}

function toggleFilter() {
  if (!state.loaded) return
  if (!state.filterActive) {
    state.collapsedBeforeFilter = new Set(state.collapsed)
    state.filterActive = true
    state.collapsed = new Set()
  } else {
    state.filterActive = false
    state.collapsed = new Set(state.collapsedBeforeFilter || ['pseudo:workspaces'])
    state.collapsedBeforeFilter = null
  }
  renderAll()
}

function bindEvents() {
  document.addEventListener('click', (event) => {
    const target = event.target && event.target.closest
      ? event.target.closest('[data-toggle],[data-action],[data-stub]')
      : null
    if (!target) return
    if (target.dataset.stub === 'filter') {
      toggleFilter()
      return
    }
    if (target.dataset.stub === 'collapseAll') {
      toggleAll()
      return
    }
    if (target.dataset.toggle) {
      toggleCollapse(target.dataset.toggle, document.activeElement === target)
      return
    }
    const action = target.dataset.action
    if (action === 'show-running' || action === 'show-closed') {
      const view = action === 'show-closed' ? 'closed' : 'running'
      if (state.view !== view) {
        state.view = view
        // 每次进入都重新确认归档状态，不复用离开期间可能已过期的列表。
        if (view === 'closed') state.closed = null
        renderAll()
        startPollingNow()
      }
      return
    }
    if (action === 'refresh-closed') {
      void refreshClosed()
      return
    }
    const id = target.dataset.id
    if (!id) return
    if (action === 'view') void handleView(id)
    else if (action === 'open-item') void handleOpenItem(id)
    else if (action === 'close') void handleClose(id)
    else if (action === 'open-closed') void handleOpenClosed(id)
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') startPollingNow()
    else stopTimer()
  })
  window.addEventListener('pagehide', stopTimer)

  try {
    if (window.orca && typeof window.orca.on === 'function') {
      window.orca.on('theme', (theme) => {
        const scheme = theme && theme.colorScheme
        if (scheme === 'light') document.documentElement.classList.add('light')
        else if (scheme === 'dark') document.documentElement.classList.remove('light')
      })
    }
  } catch {
    // Theme events are optional; CSS falls back to the html.light class.
  }
}

function boot() {
  if (!treeEl || !headEl || !warnEl || !footEl || !toastEl) return
  footEl.innerHTML = footHtml()
  bindEvents()
  renderAll()
  setInterval(updateTicking, 1000)
  startPollingNow()
}

boot()
