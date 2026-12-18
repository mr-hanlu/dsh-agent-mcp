import ts from 'typescript'
import { readFile, writeFile } from 'node:fs/promises'

const read = file => readFile(file, 'utf8')
const { name } = JSON.parse(await read('package.json'))
const { meta } = JSON.parse(await read('locale/en.json'))
const { outputText, diagnostics } = ts.transpileModule(await read('src/client.jsx'), {
  fileName: 'client.jsx', reportDiagnostics: true,
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React }
})
if (diagnostics.length) throw Error(diagnostics.map(d => d.messageText).join('\n'))
const constants = JSON.stringify({ id: name, title: meta.title, icon: await read('icon.svg'), css: await read('src/client.css') })
await writeFile('build/client.js', `window.__ModuleLoader__.load({id:${JSON.stringify(name)},factory(require){
const {id,title,icon,css} = ${constants}
const React = require('react')
${outputText}
return { inject: ['slots', 'contextMenus', 'connection', 'configForms', 'locale', 'layout', 'sessions', 'workspaces', 'uiSession', 'uiSession.sessionStatus', 'uiWorkspace', 'remote', 'remote.models'], apply }
}})`)
