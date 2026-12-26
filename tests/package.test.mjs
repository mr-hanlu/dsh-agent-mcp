import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { name, version } from '../build/connection.js'

const read = file => readFileSync(file, 'utf8')

test('runtime, package and lockfile agree on the plugin version', () => {
  const pkg = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  assert.equal(name, pkg.name)
  assert.equal(version, pkg.version)
  assert.equal(lock.version, version)
  assert.equal(lock.packages[''].version, version)
  assert.deepEqual(lock.packages[''].engines, pkg.engines)
})

test('npm package includes local documentation assets and excludes README backups', t => {
  const cache = mkdtempSync(join(tmpdir(), 'dsh-pack-'))
  t.after(() => rmSync(cache, { recursive: true, force: true }))
  const args = ['pack', '--dry-run', '--ignore-scripts', '--offline', '--json', '--cache', cache]
  const npm = process.env.npm_execpath
  const output = npm ? execFileSync(process.execPath, [npm, ...args]) : execFileSync('npm', args)
  const [archive] = JSON.parse(output.toString())
  const files = new Set(archive.files.map(file => file.path))
  for (const file of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'GUIDE.md', 'INSTALL.md',
    'LICENSE', 'build/index.js', 'build/client.js', 'build/cli.js', 'build/guidance.js', 'skills/dsh-delegate/SKILL.md']) {
    assert.ok(files.has(file), file)
  }
  for (const file of files) {
    assert.ok(!file.startsWith('readme-backup-'), file)
    if (!file.endsWith('.md')) continue
    for (const match of read(file).matchAll(/\]\(([^)]+)\)|(?:href|src)="([^"]+)"/g)) {
      const link = (match[1] ?? match[2]).split('#')[0]
      if (!link || /^https?:\/\//.test(link)) continue
      assert.ok(files.has(posix.join(posix.dirname(file), link)), file + ' links to missing ' + link)
    }
  }
})
