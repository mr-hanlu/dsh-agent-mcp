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
    assert.equal(labels.length, 4)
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
