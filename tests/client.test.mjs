import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const read = file => readFileSync(file, 'utf8')
const pkg = JSON.parse(read('package.json'))

test('plugin detail and Settings use the installed package identity and one DSH form', () => {
  let plugin
  const entries = new Map()
  const cleanup = []
  const load = ({ id, factory }) => {
    assert.equal(id, pkg.name)
    plugin = factory(name => {
      assert.equal(name, 'react')
      return React
    })
  }
  runInNewContext(read(pkg.exports['./client']), { window: { __ModuleLoader__: { load } } })
  const state = { status: 'ready', value: { port: 47821, limit: 4 }, writable: true }
  let gets = 0
  plugin.apply({
    configForms: { get(id) {
      assert.equal(id, pkg.name)
      gets++
      return { getSnapshot: () => state }
    } },
    locale: { getSnapshot: () => ({ active: 'zh' }) },
    effect: setup => cleanup.push(setup()),
    slots: {
      inject: (_, setup) => setup(),
      register(options, component) {
        entries.set(options.name, { options, component })
        return () => entries.delete(options.name)
      }
    }
  })
  assert.ok(plugin.inject.includes('layout'))
  assert.ok(plugin.inject.includes('sessions'))
  assert.ok(plugin.inject.includes('workspaces'))
  assert.ok(plugin.inject.includes('uiSession'))
  assert.ok(plugin.inject.includes('uiSession.sessionStatus'))
  assert.equal(entries.get('sidebar.footer.action').options.id, pkg.name)
  assert.equal(entries.has('dsh-agent-mcp.conversation'), false)
  assert.ok(plugin.inject.includes('uiWorkspace'))
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-workspace'))
  assert.equal(entries.has('sidebar.panellist'), false)
  assert.equal(entries.get('sidebar.footer.action').component({ wide: false }), null)
  assert.equal(entries.has('main'), false)
  assert.equal(entries.get('conversation.session.panel.section').options.id, pkg.name)
  const section = entries.get('settings.section').options
  assert.equal(section.id, pkg.name)
  assert.equal(entries.get('settings.section.icon').options.id, pkg.name)
  assert.equal(entries.get('plugins.bundle.config').options.key, pkg.name)
  for (const locale of ['zh', 'en']) {
    assert.equal(JSON.parse(read('locale/' + locale + '.json')).meta.title, section.label())
  }
  const render = key => renderToStaticMarkup(React.createElement(entries.get(key).component))
  assert.match(render('settings.section'), /<h2>DSH Agent MCP<\/h2>/)
  assert.doesNotMatch(render('plugins.bundle.config'), /<header>/)
  for (const key of ['settings.section', 'plugins.bundle.config']) {
    const html = render(key)
    assert.doesNotMatch(html, /<label\b/)
    const labels = [...html.matchAll(/<(?:input|select)\b[^>]*aria-labelledby="([^"]+)"/g)]
    assert.equal(labels.length, 5)
    assert.match(html, /思考等级/)
    assert.match(html, /<select[^>]*disabled[^>]*>[^<]*<option[^>]*>模型默认/)
    for (const [, id] of labels) assert.ok(html.includes('<span id="' + id + '">'))
    assert.match(html, /最大并行任务数/)
    assert.match(html, /客户端接入.*MCP \+ Skill/s)
    assert.match(render(key), /跟随 DSH 默认模型/)
    assert.doesNotMatch(render(key), /工作目录|限制起始目录|textarea/)
    assert.match(html, /<details><summary>高级设置.*本机端口/s)
    assert.match(html, /客户端接入.*委派设置.*高级设置/s)
    assert.doesNotMatch(html, /<button type="submit"/)
  }
  assert.match(render('plugins.bundle.config'), /class="dsh-agent-mcp dam-bundle"/)
  // The Host detail section is a flex column. An auto-sized inline
  // container with auto margins collapses here, even on wide screens.
  const rootStyle = read('src/client.css').match(/\.dsh-agent-mcp\s*\{([^}]+)\}/)[1]
  assert.match(rootStyle, /(?:^|;)\s*width:\s*100%/)
  assert.match(rootStyle, /align-self:\s*stretch/)
  state.value = { ...state.value, roots: ['/demo'], port: 51234 }
  for (const key of ['settings.section', 'plugins.bundle.config']) {
    assert.match(render(key), /127\.0\.0\.1:51234\/mcp/)
    assert.doesNotMatch(render(key), /限制起始目录|textarea|\/demo/)
  }
  assert.equal(gets, 1)
  cleanup.forEach(dispose => dispose())
  assert.equal(entries.size, 0)
})

test('model picker uses catalog efforts, resets on switch and lets users clear retired efforts', () => {
  // Inject a loaded catalog without mounting a desktop renderer.
  let catalog
  let picker
  const load = ({ factory }) => {
    picker = factory(() => ({
      ...React, useId: () => 'id', useEffect() {}, useReducer: () => [0],
      useState: initial => [initial === null ? catalog : initial]
    }))
  }
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return ModelPicker; return { inject:')
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const values = { defaultProvider: 'p', defaultModel: 'm', defaultReasoningEffort: 'adaptive' }
  const render = () => {
    const tree = picker({ values, update: patch => Object.assign(values, patch), t: zh => zh })
    const selects = []
    function visit(node) {
      if (node?.type === 'select') selects.push(node.props)
      React.Children.forEach(node?.props?.children, visit)
    }
    visit(tree)
    return selects
  }
  const model = { id: 'm', name: 'Model', reasoning: { efforts: [{ id: 'adaptive', name: 'Adaptive' }] } }
  catalog = { groups: [{ id: 'p', models: [model, { id: 'n', name: 'Next' }] }] }
  const [models, effort] = render()
  assert.equal(effort.value, 'adaptive')
  assert.ok(!effort.disabled)
  assert.ok(React.Children.toArray(effort.children).some(x => x.props.children === 'Adaptive'))
  models.onChange({ target: { value: '["p","n"]' } })
  assert.equal(values.defaultReasoningEffort, '')
  assert.ok(render()[1].disabled)
  values.defaultReasoningEffort = 'retired'
  const stale = render()[1]
  assert.ok(!stale.disabled)
  stale.onChange({ target: { value: '' } })
  assert.equal(values.defaultReasoningEffort, '')
})

test('sidebar prioritizes live work, keeps selection and preserves the full project history', () => {
  let rankedRows, sidebarRows, damBoardGroups
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return { rankedRows, sidebarRows, damBoardGroups }; return { inject:')
  const load = ({ factory }) => { ({ rankedRows, sidebarRows, damBoardGroups } = factory(() => React)) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const rows = Array.from({ length: 10 }, (_, i) => ({
    sessionId: String(i), project: i % 2 ? '/one/app' : '/two/app', title: 'task ' + i, status: 'accepted'
  }))
  const statuses = new Map([
    ['6', { completionUnread: true }],
    ['7', { running: true }],
    ['8', { running: true, pendingInteraction: { kind: 'input' } }]
  ])
  const recent = sidebarRows(rankedRows(rows, statuses), '9', false)
  assert.deepEqual(recent.map(r => r.sessionId), ['8', '7', '6', '0', '1', '2', '9'])
  assert.deepEqual(recent.slice(0, 4).map(r => r.status), ['input-required', 'running', 'unread', 'accepted'])
  const states = rankedRows([
    { sessionId: 'a', awaitingAgent: true },
    { sessionId: 'b', awaitingAgent: true },
    { sessionId: 'c', status: 'error' },
    { sessionId: 'd', pinned: true, status: 'completed' }
  ], new Map([
    ['a', { pendingInteraction: { kind: 'question' } }],
    ['b', { pendingInteraction: { kind: 'approval' } }]
  ]))
  assert.deepEqual(states.map(r => r.sessionId), ['d', 'b', 'a', 'c'])
  assert.deepEqual(states.map(r => r.group), ['completed', 'mine', 'running', 'error'])
  assert.equal(states[2].status, 'agent-question')
  assert.equal(rows[8].status, 'accepted')
  assert.equal(sidebarRows(rows, null, false).length, 6)
  assert.equal(sidebarRows(rows, null, true).length, 10)
  assert.equal(damBoardGroups(recent, '').size, 2)
  assert.equal(damBoardGroups(rows, '/one/').get('/one/app').length, 5)
  assert.equal(damBoardGroups(rows, 'TASK 9').get('/one/app')[0].sessionId, '9')
})

test('only indexed ungrouped sessions transfer to the delegation list, without changing DSH records', () => {
  let placement
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return sidebarPlacement; return { inject:')
  const load = ({ factory }) => { placement = factory(() => React) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const workspace = { phase: 'ready', items: [{ sessionIds: ['moved'] }],
    pinnedSessionIds: ['pinned'], archivedSessionIds: ['archived'] }
  const sessions = { phase: 'ready', byId: Object.fromEntries(
    ['moved', 'pinned', 'archived', 'chat', 'ordinary'].map(id => [id, { id, title: 'same title' }])) }
  const rows = ['moved', 'pinned', 'archived', 'chat', 'missing'].map(sessionId => ({
    sessionId, title: 'same title', cwd: '/same', status: sessionId === 'missing' ? 'missing' : 'completed'
  }))
  const before = JSON.stringify({ rows, workspace, sessions })
  const result = placement(rows, workspace, sessions)
  assert.deepEqual([...result.hidden], ['pinned', 'archived', 'chat'])
  assert.deepEqual(result.rows.map(r => r.sessionId), ['pinned', 'archived', 'chat', 'missing'])
  assert.equal(result.rows[0].pinned, true)
  assert.equal(result.rows[1].archived, true)
  assert.equal(JSON.stringify({ rows, workspace, sessions }), before)
  assert.equal(placement(rows, { ...workspace, state: 'loading' }, sessions).hidden.length, 0)
  assert.equal(placement(rows, workspace, { phase: 'loading' }).hidden.length, 0)
  workspace.items[0].sessionIds.push('chat')
  assert.equal(placement(rows, workspace, sessions).hidden.length, 2)
  workspace.items[0].sessionIds = []
  assert.deepEqual([...placement(rows, workspace, sessions).hidden], ['moved', 'pinned', 'archived', 'chat'])
})

test('delegation toolbar uses the native one-level menu and inline search', () => {
  let Toolbar
  let open = false
  const changes = {}
  const hooks = { ...React, useRef: () => ({}), useEffect() {},
    useState: () => [open, value => { open = value }] }
  const primitives = { Menu: 'menu', IconSearchOutlineRegular: 'svg',
    IconSlidersTwoOutlineRegular: 'svg', IconCloseFillRegular: 'svg' }
  const load = ({ factory }) => { Toolbar = factory(name => name === 'react' ? hooks : primitives) }
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return DelegationToolbar; return { inject:')
  runInNewContext(code, { window: { __ModuleLoader__: { load } }, requestAnimationFrame: cb => cb() })
  const render = search => Toolbar({ archive: changes.archive ?? 'archive-all',
    setArchive: v => { changes.archive = v }, t: cn => cn, filter: 'mine', showNative: true, search,
    setFilter: v => { changes.filter = v }, setShowNative: v => { changes.native = v },
    setExpanded: v => { changes.expanded = v }, setSearch: v => { changes.search = v } })
  const menu = () => render(null).props.children.find(c => c.type === 'menu').props
  menu().anchor.props.onClick()
  assert.equal(menu().open, true)
  assert.equal(menu().portal, true)
  assert.deepEqual([...menu().selectedIds], ['mine', 'archive-all', 'native'])
  assert.deepEqual([...menu().items].filter(i => !i.type).map(i => i.id),
    ['all', 'running', 'mine', 'completed', 'error', 'archive-hide', 'archive-all', 'archive-only', 'native'])
  menu().onSelect('archive-only')
  assert.deepEqual([...menu().selectedIds], ['mine', 'archive-only', 'native'])
  assert.equal(changes.filter, undefined)
  menu().onSelect('completed')
  assert.equal(open, false)
  assert.equal(changes.filter, 'completed')
  menu().onSelect('native')
  assert.equal(changes.native, false)
  assert.equal(changes.filter, 'completed')
  render(null).props.children[1].props.onClick()
  assert.equal(changes.search, '')
  const input = render('demo').props.children.props.children[1]
  input.props.onKeyDown({ key: 'Escape', nativeEvent: {}, stopPropagation() {} })
  assert.equal(changes.search, null)
})

test('the entire sidebar renders on first mount before delegation history loads', () => {
  let Sidebar
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return SidebarList; return { inject:')
  const primitives = { Menu: ({ anchor }) => anchor, IconSearchOutlineRegular: 'svg',
    IconSlidersTwoOutlineRegular: 'svg' }
  const load = ({ factory }) => { Sidebar = factory(name => name === 'react' ? React : primitives) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const store = value => ({ getSnapshot: () => value, subscribe: () => () => {} })
  const ctx = { locale: store({ active: 'zh' }), uiWorkspace: { selection: store({}) },
    layout: { panelInfo: store({ activePanelId: null }) },
    workspaces: { list: store({ phase: 'loading' }) }, sessions: { list: store({ phase: 'loading' }) } }
  const html = renderToStaticMarkup(React.createElement(Sidebar, { ctx, tools: {} }))
  assert.match(html, /aria-label="搜索委派"/)
  assert.match(html, /aria-label="委派视图选项"/)
  assert.match(html, /正在读取/)
})

test('archive choices combine with delegation status and search', () => {
  let filter, groups
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return [filterDelegations, damBoardGroups]; return { inject:')
  const load = ({ factory }) => { [filter, groups] = factory(() => React) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const rows = [
    { title: 'demo', project: '/app', archived: false, group: 'completed' },
    { title: 'demo', project: '/app', archived: true, group: 'completed' },
    { title: 'failed', project: '/app', archived: true, group: 'error' }
  ]
  assert.deepEqual(filter(rows, 'all', 'archive-all'), rows)
  assert.deepEqual(filter(rows, 'all', 'archive-hide'), [rows[0]])
  assert.deepEqual(filter(rows, 'completed', 'archive-only'), [rows[1]])
  assert.deepEqual([...groups(filter(rows, 'all', 'archive-only'), 'demo').get('/app')], [rows[1]])
})

test('archived delegations keep native actions but cannot open until unarchived', () => {
  let Session
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return SidebarSession; return { inject:')
  const load = ({ factory }) => { Session = factory(() => ({ ...React, useId: () => 'row' })) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const onOpen = () => {}
  const tools = {
    useContextMenu: () => ({ getTriggerProps: target => ({ 'data-session': target.value.sessionId }) }),
    renderFactorySlot: (slot, { target }) => slot + ':' + target.value.sessionId
  }
  const render = archived => Session({
    row: { sessionId: 's', title: 'Demo', status: 'completed', archived },
    summary: { title: 'Demo' }, current: true, tools, onOpen, t: cn => cn
  }).props
  const archived = render(true)
  assert.equal(archived['data-session'], 's')
  assert.equal(archived.children[1].props.children[0], 'contextMenu.button:s')
  assert.match(archived.title, /取消归档/)
  const button = archived.children[0].props
  assert.match(button['aria-description'], /已归档/)
  assert.doesNotMatch(renderToStaticMarkup(archived.children[0]), /<svg/)
  assert.equal(button.disabled, true)
  assert.equal(button.onClick, undefined)
  assert.equal(button['aria-current'], undefined)
  assert.equal(render(undefined).children[0].props.disabled, true)
  const restored = render(false).children[0].props
  assert.equal(restored.disabled, false)
  assert.equal(restored.onClick, onOpen)
})

test('archive shortcut invokes the native action only for the intended direction', async () => {
  let Shortcut
  const code = read(pkg.exports['./client']).replace('return { inject:', 'return ArchiveShortcut; return { inject:')
  const load = ({ factory }) => { Shortcut = factory(() => ({ ...React, useState: () => [false, () => {}] })) }
  runInNewContext(code, { window: { __ModuleLoader__: { load } } })
  const target = { kind: 'session', value: { sessionId: 's', displayTitle: 'Demo' } }
  const id = 'session.archive/archive'
  let action, disposed = 0, stopped = 0, notices = 0
  const selected = []
  const menus = {
    resolve(value) {
      assert.equal(value, target)
      return { ready: Promise.resolve(), source: { getSnapshot: () => [action] },
        select: key => selected.push(key), dispose: () => disposed++ }
    },
    notify: () => notices++
  }
  const click = archived => Shortcut({ menus, target, archived, t: cn => cn }).props
    .onClick({ stopPropagation: () => stopped++ })
  action = { id, icon: { key: 'workspace.archive' } }
  await click(false)
  await click(true)
  action = { id, icon: { key: 'workspace.unarchive' } }
  await click(true)
  action.disabled = true
  await click(true)
  assert.deepEqual(selected, [id, id])
  assert.equal(notices, 2)
  assert.equal(disposed, 4)
  assert.equal(stopped, 4)
})
