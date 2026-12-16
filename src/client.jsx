function Icon({ size = 32 }) {
  return <img width={size} height={size} alt="" src={'data:image/svg+xml,' + encodeURIComponent(icon)} />
}

function useSnapshot(source) {
  const subscribe = React.useCallback(fn => source.subscribe(fn), [source])
  const read = () => source.getSnapshot()
  return React.useSyncExternalStore(subscribe, read, read)
}

function Settings({ form, locale, bundle, remote, connection }) {
  const snapshot = useSnapshot(form)
  const zh = useSnapshot(locale).active.startsWith('zh')
  const t = (cn, en) => zh ? cn : en
  return <section className={bundle ? 'dsh-agent-mcp dam-bundle' : 'dsh-agent-mcp'} aria-label={title}>
    <style>{css}</style>
    {!bundle && <header><Icon size={26} /><h2>{title}</h2></header>}
    {snapshot.status === 'ready'
      ? <Editor {...{ form, snapshot, t, remote, connection }} />
      : <p role="status">{snapshot.status === 'loading'
        ? t('正在读取插件配置…', 'Loading plugin settings…')
        : t('DSH 暂未提供配置表单。请确认插件已更新至 0.2.0 或更高版本，然后重新打开设置。', 'DSH has not provided a settings form. Check for plugin version 0.2.0 or later, then reopen Settings.')}</p>}
  </section>
}

function ModelPicker({ remote, values, update, t }) {
  const modelLabel = React.useId()
  const [catalog, setCatalog] = React.useState(null)
  const [retry, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let live = true
    setCatalog(null)
    async function load() {
      try {
        const response = await remote.models.catalog()
        if (live) setCatalog(response.ok ? response.value : false)
      } catch {
        if (live) setCatalog(false)
      }
    }
    load()
    const off = remote.$on('llm/adapters-updated', refresh)
    return () => { live = false; off() }
  }, [remote, retry])
  const options = (catalog?.groups ?? []).flatMap(group => group.models.map(model => ({
    key: JSON.stringify([group.id, model.id]), label: model.name + ' · ' + group.name
  })))
  const selected = values.defaultModel ? JSON.stringify([values.defaultProvider, values.defaultModel]) : ''
  return <>
    <div className="dam-row">
      <span id={modelLabel}>{t('默认模型', 'Default model')}
        <small>{t('新任务未指定模型时使用。', 'Applies to new tasks only.')}</small>
      </span>
      <select aria-labelledby={modelLabel} value={selected} onChange={event => {
        const [defaultProvider, defaultModel] = JSON.parse(event.target.value || '["",""]')
        update({ defaultProvider, defaultModel })
      }}>
        <option value="">{t('跟随 DSH 默认模型', 'Use DSH default')}</option>
        {selected && !options.some(item => item.key === selected) &&
          <option value={selected}>{values.defaultModel} · {values.defaultProvider}</option>}
        {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
    </div>
    {catalog === null ? <small>{t('正在读取模型目录…', 'Loading models…')}</small>
      : (!catalog || catalog.failures?.length || !options.length || (selected && !options.some(o => o.key === selected))) ?
        <small>{t('部分模型不可用，请检查 DSH 模型设置。', 'Some models are unavailable. Check DSH settings.')}
          <button type="button" onClick={refresh}>{t('重试', 'Retry')}</button>
        </small> : null}
  </>
}

const clientNames = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'OpenCode', antigravity: 'Antigravity' }

function ClientAccess({ connection, t, writable }) {
  const [items, setItems] = React.useState([])
  const [busy, setBusy] = React.useState(false)
  const [confirm, setConfirm] = React.useState('')
  const [message, setMessage] = React.useState('')
  const states = {
    missing: t('未配置', 'Not set'), ready: t('已配置', 'Configured'),
    conflict: t('需检查', 'Check'), unknown: t('未知', 'Unknown')
  }
  async function run(action, client = '') {
    if (busy) return
    setBusy(true)
    setMessage('')
    setConfirm('')
    try {
      if (!connection?.isLoopback) throw new Error()
      const result = await connection.rpc.call('/api', 'dshAgentClients/execute',
        { args: { action, client } }, AbortSignal.timeout(15000))
      if (!result.ok) throw new Error()
      if (result.value.error) return setMessage(result.value.error)
      setItems(result.value.clients)
      if (client) setMessage(clientNames[client] + t(' 配置已更改，请重启该客户端。', ' settings changed. Restart the client.'))
    } catch {
      setMessage(t('无法读取本机接入状态。请在本机 DSH 重载插件后刷新，或使用 CLI。', 'Local management unavailable. Reload the plugin in local DSH and refresh, or use the CLI.'))
    } finally { setBusy(false) }
  }
  return <details className="dam-clients" onToggle={e => { if (e.currentTarget.open) run('status') }}>
    <summary>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zM12 18v3" />
      </svg>
      {t('客户端接入', 'Client integrations')}
      <small>{items.length ? t('已配置 ', 'Configured ') + items.filter(item => item.mcp === 'ready' && item.skill === 'ready').length + ' / ' + items.length : 'MCP + Skill'}</small>
    </summary>
    <div className="dam-intro">
      <small>{t('接入会写入用户级 MCP 配置，并安装 dsh-delegate 技能。', 'Connect registers a user-level MCP server and installs the dsh-delegate skill.')}</small>
      <button type="button" disabled={busy} onClick={() => run('status')}>{t('刷新', 'Refresh')}</button>
    </div>
    {items.map(({ id, mcp, skill, stale, error }) => {
      const connected = mcp === 'ready' && skill === 'ready'
      const conflict = mcp === 'conflict' || skill === 'conflict'
      const disabled = busy || !writable
      return <div className="dam-row" key={id}>
        <span>{clientNames[id]}
          <small className="dam-state" data-ready={connected}>MCP {states[mcp]} · Skill {states[skill]}{stale && t(' · 可更新', ' · Update available')}</small>
          {conflict && <small>{error || t('配置已被修改或由其他工具管理，未覆盖。', 'Modified or externally managed. No changes made.')}</small>}
        </span>
        {!conflict && <div className="dam-actions">
          {confirm === id ? <>
            <button type="button" onClick={() => setConfirm('')}>{t('取消', 'Cancel')}</button>
            <button type="button" disabled={disabled} onClick={() => run('uninstall', id)}>{t('确认移除两项', 'Remove both')}</button>
          </> : connected ? <>
            {stale && <button type="button" disabled={disabled} onClick={() => run('update', id)}>{t('更新', 'Update')}</button>}
            <button type="button" disabled={disabled} onClick={() => setConfirm(id)}>{t('移除', 'Remove')}</button>
          </> : <button type="button" disabled={disabled} onClick={() => run('setup', id)}>{t('接入', 'Connect')}</button>}
        </div>}
      </div>
    })}
    {(busy || message) && <small role="status">{busy ? t('处理中…', 'Working…') : message}</small>}
  </details>
}

function Editor({ form, snapshot, t, remote, connection }) {
  const overrideLabel = React.useId()
  const limitLabel = React.useId()
  const portLabel = React.useId()
  const [expanded, setExpanded] = React.useState(false)
  const [draft, setDraft] = React.useState(null)
  const [status, setStatus] = React.useState('')
  const current = snapshot.value
  const values = draft ?? { defaultModel: '', defaultProvider: '', allowOverride: true, ...current, revision: snapshot.revision }
  const locked = !snapshot.writable || status === 'saving'
  const conflict = draft && draft.revision !== snapshot.revision
  const update = patch => {
    setDraft({ ...values, ...patch })
    setStatus('')
  }
  const field = name => ({
    value: values[name],
    onChange: e => update({ [name]: e.target.value })
  })
  const reset = () => { setDraft(null); setStatus('') }
  async function save(e) {
    e.preventDefault()
    if (!draft || locked || conflict) return
    const { defaultProvider, defaultModel, allowOverride } = values
    const next = { port: Number(values.port), limit: Number(values.limit), defaultProvider, defaultModel, allowOverride }
    const ops = Object.entries(next).filter(([key, value]) =>
      JSON.stringify(value) !== JSON.stringify(current[key])
    ).map(([key, value]) => ({ op: 'set', path: [key], value }))
    if (!ops.length) return reset()
    setStatus('saving')
    try {
      if (!await form.mutate(ops, draft.revision)) return setStatus('failed')
      setDraft(null)
      setStatus('saved')
    } catch {
      setStatus('failed')
    }
  }
  return <>
    <ClientAccess connection={connection} t={t} writable={snapshot.writable} />
    <form onSubmit={save}>
      <h3>{t('委派设置', 'Delegation settings')}</h3>
      <fieldset disabled={locked}>
        <div className="dam-group">
          <ModelPicker {...{ remote, values, update, t }} />
          <div className="dam-row">
            <span id={overrideLabel}>{t('允许主 Agent 指定模型', 'Allow model overrides')}
              <small>{t('仅对当次任务生效。', 'Allow a different model for an individual task.')}</small>
            </span>
            <input aria-labelledby={overrideLabel} type="checkbox" role="switch" checked={values.allowOverride} onChange={e => update({ allowOverride: e.target.checked })} />
          </div>
          <div className="dam-row">
            <span id={limitLabel}>{t('最大并行任务数', 'Parallel task limit')}
              <small>{t('1–32，等待审批或回复时也占用名额。', 'Choose 1–32. Tasks awaiting approval or input count toward the limit.')}</small>
            </span>
            <input aria-labelledby={limitLabel} type="number" min="1" max="32" required {...field('limit')} />
          </div>
          <details open={expanded} onToggle={e => setExpanded(e.currentTarget.open)}>
            <summary>
              {t('高级设置', 'Advanced settings')}
              <small>{t('本机端口', 'Local port')} · {current.port}</small>
            </summary>
            <div className="dam-row">
              <span id={portLabel}>{t('本机端口', 'Local port')}
                <small><code>http://127.0.0.1:{current.port}/mcp</code></small>
              </span>
              <input aria-labelledby={portLabel} type="number" min="1024" max="65535" required {...field('port')} onInvalid={() => setExpanded(true)} />
            </div>
            {Number(values.port) !== current.port && <small>{t('保存后重启代理。指定了端口时请更新参数，HTTP 直连请更新地址和令牌。', 'Restart the proxy after saving. Update any explicit port, or the URL and token for direct HTTP.')}</small>}
          </details>
        </div>
      </fieldset>
      {(draft || status || !snapshot.writable) && <footer>
        {draft && <button type="button" disabled={locked} onClick={reset}>{conflict ? t('载入最新配置', 'Reload settings') : t('取消', 'Cancel')}</button>}
        <span role="status">{!snapshot.writable ? t('当前配置只读', 'Read only')
          : conflict && status !== 'saving' ? t('配置已变更，请载入最新配置。', 'Settings changed. Reload to continue.')
          : ({
            saving: t('保存中…', 'Saving…'), saved: t('已保存', 'Saved'),
            failed: t('保存失败，请检查插件状态并重试。', 'Save failed. Check plugin status and retry.')
          })[status]}</span>
        {draft && <button type="submit" disabled={locked || conflict}>{t('保存设置', 'Save settings')}</button>}
      </footer>}
    </form>
  </>
}

function apply(ctx) {
  const form = ctx.configForms.get(id)
  const register = (name, options, component) => ctx.effect(() =>
    ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component)), name)
  register('settings.section', { id, order: 37, label: () => title },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} connection={ctx.connection} />)
  register('settings.section.icon', { id, order: 37 }, Icon)
  register('plugins.bundle.config', { key: id },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} connection={ctx.connection} bundle />)
}
