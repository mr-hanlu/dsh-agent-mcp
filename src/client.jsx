function Icon({ size = 32 }) {
  return <img width={size} height={size} alt="" src={'data:image/svg+xml,' + encodeURIComponent(icon)} />
}

function useSnapshot(source) {
  const subscribe = React.useCallback(fn => source.subscribe(fn), [source])
  const read = () => source.getSnapshot()
  return React.useSyncExternalStore(subscribe, read, read)
}

function Settings({ form, locale, bundle, remote }) {
  const snapshot = useSnapshot(form)
  const zh = useSnapshot(locale).active.startsWith('zh')
  const t = (cn, en) => zh ? cn : en
  return <section className="dsh-agent-mcp" aria-label={title}>
    <style>{css}</style>
    <header>
      <Icon />
      <div><h2>{title}</h2><small>{id}</small></div>
    </header>
    <p>{bundle
      ? t('也可在「设置 → DSH Agent MCP」编辑，两个入口共用同一份配置。', 'Also available under Settings → DSH Agent MCP. Both views share these settings.')
      : t('对应「插件 → 已安装 → DSH Agent MCP」。在插件页可启用、停用或更新。', 'Manage this plugin under Plugins → Installed → DSH Agent MCP.')}</p>
    {snapshot.status === 'ready'
      ? <Editor {...{ form, snapshot, t, remote }} />
      : <p role="status">{snapshot.status === 'loading'
        ? t('正在读取插件配置…', 'Loading plugin settings…')
        : t('DSH 暂未提供配置表单。请确认插件已更新至 0.2.0 或更高版本，然后重新打开设置。', 'DSH has not provided a settings form. Check for plugin version 0.2.0 or later, then reopen Settings.')}</p>}
  </section>
}

function ModelPicker({ remote, values, update, t }) {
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
    <label className="dam-row">
      <span>{t('子智能体默认模型', 'Default model')}
        <small>{t('未指定模型时使用，仅影响新委派。', 'Used for new delegations without a model override.')}</small>
      </span>
      <select value={selected} onChange={event => {
        const [defaultProvider, defaultModel] = JSON.parse(event.target.value || '["",""]')
        update({ defaultProvider, defaultModel })
      }}>
        <option value="">{t('跟随 DSH 默认模型', 'Use DSH default')}</option>
        {selected && !options.some(item => item.key === selected) &&
          <option value={selected}>{values.defaultModel} · {values.defaultProvider}</option>}
        {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
    </label>
    {catalog === null ? <small>{t('正在读取模型目录…', 'Loading models…')}</small>
      : (!catalog || catalog.failures?.length || !options.length || (selected && !options.some(o => o.key === selected))) ?
        <small>{t('部分模型不可用，请检查 DSH 模型设置。', 'Some models are unavailable. Check DSH settings.')}
          <button type="button" onClick={refresh}>{t('重试', 'Retry')}</button>
        </small> : null}
  </>
}

function Editor({ form, snapshot, t, remote }) {
  const [draft, setDraft] = React.useState(null)
  const [status, setStatus] = React.useState('')
  const current = snapshot.value
  const values = draft ?? { defaultModel: '', defaultProvider: '', allowOverride: true, ...current, roots: (current.roots ?? []).join('\n'), revision: snapshot.revision }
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
    const roots = [...new Set(values.roots.split('\n').map(s => s.trim()).filter(Boolean))]
    if (roots.some(path => !/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(path))) {
      setStatus('path')
      return
    }
    const { defaultProvider, defaultModel, allowOverride } = values
    const next = { roots, port: Number(values.port), limit: Number(values.limit), defaultProvider, defaultModel, allowOverride }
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
  return <form onSubmit={save}>
    <fieldset disabled={locked}>
      <h3>{t('运行限制', 'Run limits')}</h3>
      <label className="dam-row">
        <span>{t('子智能体最大并行数', 'Maximum parallel agents')}
          <small>{t('等待审批或回答时仍占用名额，任务结束后自动释放。', 'Pending input counts. Finished tasks release their slots automatically.')}</small>
        </span>
        <input type="number" min="1" max="32" required {...field('limit')} />
      </label>
      <h3>{t('模型选择', 'Model selection')}</h3>
      <ModelPicker {...{ remote, values, update, t }} />
      <label className="dam-row">
        <span>{t('允许主 Agent 指定模型', 'Allow model overrides')}
          <small>{t('开启后，可按你的要求为单次任务指定其他模型。', 'Allow a different model for a specific task on request.')}</small>
        </span>
        <input type="checkbox" role="switch" checked={values.allowOverride} onChange={e => update({ allowOverride: e.target.checked })} />
      </label>
      <h3>{t('工作目录', 'Working directory')}</h3>
      <small>{t('主 Agent 每次派发时指定工作目录。文件访问权限由 DSH 控制。', 'The caller supplies a working directory per task. DSH controls file access.')}</small>
      <details open={Boolean(current.roots?.length)}>
        <summary>{t('限制起始目录（可选）', 'Restrict starting folders (optional)')}</summary>
        <label><small>{t('每行一个绝对路径，包含子目录。留空允许任意有效目录。', 'One absolute path per line, including subfolders. Leave empty to allow any valid folder.')}</small>
          <textarea rows={2} placeholder="/Users/me/projects/demo" {...field('roots')} />
        </label>
      </details>
      <h3>{t('MCP 连接', 'MCP connection')}</h3>
      <label className="dam-row">{t('本机端口', 'Local port')}<input type="number" min="1024" max="65535" required {...field('port')} /></label>
    </fieldset>
    <div className="dam-address">{t('配置的 MCP 地址', 'Configured MCP URL')} <code>http://127.0.0.1:{current.port}/mcp</code></div>
    {Number(values.port) !== current.port && <small>{t('更改端口后需同步更新客户端地址和令牌。', 'After changing the port, update the client URL and token.')}</small>}
    <footer>
      <button type="submit" disabled={locked || !draft || conflict}>{t('保存设置', 'Save settings')}</button>
      {draft && <button type="button" disabled={locked} onClick={reset}>{conflict ? t('载入最新配置', 'Reload settings') : t('取消', 'Cancel')}</button>}
      <span role="status">{!snapshot.writable ? t('当前配置只读', 'Read only')
        : conflict && status !== 'saving' ? t('配置已变更，请载入最新配置。', 'Settings changed. Reload to continue.')
        : ({
          saving: t('保存中…', 'Saving…'), saved: t('已保存', 'Saved'),
          failed: t('保存失败，请检查插件状态并重试。', 'Save failed. Check plugin status and retry.'),
          path: t('请填写绝对路径。', 'Use absolute paths.')
        })[status]}</span>
    </footer>
  </form>
}

function apply(ctx) {
  const form = ctx.configForms.get(id)
  const register = (name, options, component) => ctx.effect(() =>
    ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component)), name)
  register('settings.section', { id, order: 37, label: () => title },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} />)
  register('settings.section.icon', { id, order: 37 }, Icon)
  register('plugins.bundle.config', { key: id },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} bundle />)
}
