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
  const state = { status: 'ready', value: { port: 47821, roots: [], limit: 4 }, writable: true }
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
  const section = entries.get('settings.section').options
  assert.equal(section.id, pkg.name)
  assert.equal(entries.get('settings.section.icon').options.id, pkg.name)
  assert.equal(entries.get('plugins.bundle.config').options.key, pkg.name)
  for (const locale of ['zh', 'en']) {
    assert.equal(JSON.parse(read('locale/' + locale + '.json')).meta.title, section.label())
  }
  const render = key => renderToStaticMarkup(React.createElement(entries.get(key).component))
  assert.match(render('settings.section'), /插件 → 已安装 → DSH Agent MCP/)
  assert.match(render('plugins.bundle.config'), /设置 → DSH Agent MCP/)
  for (const key of ['settings.section', 'plugins.bundle.config']) {
    assert.match(render(key), /子智能体最大并行数/)
    assert.match(render(key), /跟随 DSH 默认模型/)
    assert.match(render(key), /主 Agent 每次派发时指定工作目录/)
  }
  state.value = { ...state.value, roots: ['/demo'], port: 51234 }
  for (const key of ['settings.section', 'plugins.bundle.config']) {
    assert.match(render(key), /127\.0\.0\.1:51234\/mcp/)
    assert.match(render(key), /<details open=/)
  }
  assert.equal(gets, 1)
  cleanup.forEach(dispose => dispose())
  assert.equal(entries.size, 0)
})
