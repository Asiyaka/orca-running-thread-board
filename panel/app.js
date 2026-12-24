// 运行线程看板 panel: polls the plugin worker via window.orca.plugin.request.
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
}

const headEl = document.getElementById('head')
const warnEl = document.getElementById('warn')
const treeEl = document.getElementById('tree')
const footEl = document.getElementById('foot')
const toastEl = document.getElementById('toast')

let toastTimer = null
let pollTimer = null
let getInFlight = null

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
    if (isLiveNode(node) || kids.length > 0) return { ...node, children: kids }
    return null
  }
  return (roots || []).map(visit).filter(Boolean)
}

function displayedRoots() {
  const roots = state.snapshot.roots || []
  return state.filterActive ? filterRoots(roots) : roots
}

function count(node) {
  const out = { liveSessions: 0, runningWorkers: 0, queuedWorkers: 0, waiting: 0, waitingExternal: 0 }
  walk(node, (n) => {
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
    // Workspace groups summarize their own subtree so users can scan folders quickly.
    if (node.id !== 'pseudo:workspaces') {
      const parts = []
      if (ps.liveSessions > 0) parts.push(`${ps.liveSessions} 个会话`)
      if (ps.runningWorkers > 0) parts.push(`${ps.runningWorkers} Worker 运行`)
      if (ps.waiting > 0) parts.push(`${ps.waiting} 等你处理`)
      if (ps.waitingExternal > 0) parts.push(`${ps.waitingExternal} 等待中`)
      return parts.join(' · ') || '全部任务已完成'
    }
    return ps.liveSessions > 0 ? `${ps.liveSessions} 个会话在跑 · 普通 workspace 会话` : '全部会话已完成'
  }
  return ''
}

function nodeHtml(node) {
  const kids = node.children || []
  const hasKids = kids.length > 0
  const collapsed = state.collapsed.has(node.id)
  const done = node.status === 'done'
  const isRunning = node.status === 'working'
  const isWait = node.status === 'waiting' || node.status === 'blocked'
  const isHold = node.status === 'waiting_external'
  const flashing = state.flash && state.flash.id === node.id && Date.now() < state.flash.until

  const chev = hasKids
    ? `<button class="chev" type="button" data-toggle="${esc(node.id)}" aria-label="${collapsed ? '展开' : '折叠'}">${SVG.chev}</button>`
    : '<span class="chev-space"></span>'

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

  const rowCls = `row${done ? ' is-done' : ''}${isRunning ? ' is-run' : ''}${isWait ? ' is-wait' : ''}${isHold ? ' is-hold' : ''}${flashing ? ' flash' : ''}`
  const nodeCls = `node kind-${esc(node.kind)}${collapsed ? ' is-collapsed' : ''}${done ? ' is-done-node' : ''}`
  const aria = hasKids ? ` role="treeitem" aria-expanded="${collapsed ? 'false' : 'true'}"` : ' role="treeitem"'
  const kidsHtml = hasKids
    ? `<div class="children" role="group">${kids.map(nodeHtml).join('')}</div>`
    : ''

  return `<div class="${nodeCls}" data-id="${esc(node.id)}"${aria}>` +
    `<div class="${rowCls}" data-row="${esc(node.id)}">` +
      chev + icon(node) +
      `<div class="label"><div class="name" title="${esc(node.name)}">${esc(node.name)}</div><div class="sub">${subHtml(node)}</div></div>` +
      `<div class="meta"><div class="meta-top">${pill(node.status)}${timeHtml}</div>${actions}</div>` +
    '</div>' + kidsHtml + '</div>'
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
  const snap = state.snapshot
  headEl.innerHTML = headHtml(totalStats(snap.roots), displayedRoots())
}

function renderWarn() {
  warnEl.innerHTML = warnHtml()
}

function renderTree() {
  const scrollTop = treeEl.scrollTop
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
  await refreshBoard()
  schedulePoll(2000)
}

function startPollingNow() {
  if (document.visibilityState !== 'visible') {
    stopTimer()
    return
  }
  stopTimer()
  void pollOnce()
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

function toggleCollapse(id) {
  if (state.collapsed.has(id)) state.collapsed.delete(id)
  else state.collapsed.add(id)
  renderAll()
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
      toggleCollapse(target.dataset.toggle)
      return
    }
    const action = target.dataset.action
    const id = target.dataset.id
    if (!id) return
    if (action === 'view') void handleView(id)
    else if (action === 'open-item') void handleOpenItem(id)
    else if (action === 'close') void handleClose(id)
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
