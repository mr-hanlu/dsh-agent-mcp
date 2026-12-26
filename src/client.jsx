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
  const effortLabel = React.useId()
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
    key: JSON.stringify([group.id, model.id]), label: model.name + ' · ' + group.name, model
  })))
  const selected = values.defaultModel ? JSON.stringify([values.defaultProvider, values.defaultModel]) : ''
  const selectedModel = options.find(item => item.key === selected)
  const efforts = selectedModel?.model.reasoning?.efforts
  const choices = Array.isArray(efforts) ? efforts.filter(item => item && typeof item.id === 'string') : []
  const effort = values.defaultReasoningEffort || ''
  const effortMissing = effort !== '' && !choices.some(item => item.id === effort)
  const retired = effortMissing && Boolean(selectedModel)
  return <>
    <div className="dam-row">
      <span id={modelLabel}>{t('默认模型', 'Default model')}
        <small>{t('新任务未指定模型时使用。', 'Applies to new tasks only.')}</small>
      </span>
      <select aria-labelledby={modelLabel} value={selected} onChange={event => {
        const [defaultProvider, defaultModel] = JSON.parse(event.target.value || '["",""]')
        update({ defaultProvider, defaultModel, defaultReasoningEffort: '' })
      }}>
        <option value="">{t('跟随 DSH 默认模型', 'Use DSH default')}</option>
        {selected && !options.some(item => item.key === selected) &&
          <option value={selected}>{values.defaultModel} · {values.defaultProvider}</option>}
        {options.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
      </select>
    </div>
    <div className="dam-row">
      <span id={effortLabel}>{t('思考等级', 'Reasoning effort')}
        <small>{t('仅用于插件默认模型；未设置时使用模型默认。', 'Used only with the plugin default model; otherwise the model default applies.')}</small>
      </span>
      <select aria-labelledby={effortLabel} value={effort}
        disabled={!values.defaultModel || (!choices.length && !retired)}
        onChange={event => update({ defaultReasoningEffort: event.target.value })}>
        <option value="">{t('模型默认', 'Model default')}</option>
        {effortMissing && <option value={effort} disabled={retired}>
          {retired ? effort + t('（已失效）', ' (no longer available)') : effort}
        </option>}
        {choices.map(item => <option key={item.id} value={item.id}>{item.name ?? item.id}</option>)}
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
    disabled: t('已禁用', 'Disabled'), invalid: t('配置异常', 'Invalid'),
    conflict: t('配置冲突', 'Conflict'), unknown: t('未知', 'Unknown')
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
      <small>{items.length ? t('已配置 ', 'Configured ') + items.filter(item => (item.mcp === 'ready' || item.mcp === 'disabled') && item.skill === 'ready').length + ' / ' + items.length : 'MCP + Skill'}</small>
    </summary>
    <div className="dam-intro">
      <small>{t('接入会配置用户级 MCP、安装 dsh-delegate 技能并添加自动委派引导。解除接入会移除托管内容。', 'Connect sets up user-level MCP, the dsh-delegate skill and delegation guidance. Disconnect removes managed entries.')}</small>
      <button type="button" disabled={busy} onClick={() => run('status')}>{t('刷新', 'Refresh')}</button>
    </div>
    {items.map(({ id, mcp, skill, guidance, removable, stale, error }) => {
      const off = mcp === 'disabled'
      const connected = (mcp === 'ready' || off) && skill === 'ready'
      const conflict = mcp === 'conflict' || skill === 'conflict'
      const disabled = busy || !writable
      const confirming = confirm === id && conflict
      return <div className="dam-row" key={id}>
        <span>{clientNames[id]}
          <small className="dam-state" data-ready={connected && !off} data-warning={off || conflict || mcp === 'invalid'}>
            MCP {states[mcp]} · Skill {states[skill]}
            {connected && guidance && <> · {t('引导', 'Guidance')} {guidance === 'mcp' ? 'MCP' : states[guidance]}</>}
            {connected && stale && t(' · 可更新', ' · Update available')}
          </small>
          {error && <small>{error}</small>}
          {confirming && <small>{t('将备份并重置 dsh_agent 和 dsh-delegate，保留其他服务。', 'Back up and reset only dsh_agent and dsh-delegate?')}</small>}
        </span>
        <div className="dam-actions">
          {mcp === 'invalid' ? <button type="button" disabled={busy} onClick={() => run('status')}>{t('重新检查', 'Retry')}</button>
          : confirming ? <>
            <button type="button" onClick={() => setConfirm('')}>{t('取消', 'Cancel')}</button>
            <button type="button" disabled={disabled} onClick={() => run('repair', id)}>{t('确认修复', 'Confirm repair')}</button>
          </> : conflict ? <>
            <button type="button" disabled={disabled} onClick={() => setConfirm(id)}>{mcp === 'conflict' ? t('强制修复', 'Force repair') : t('修复', 'Repair')}</button>
            {removable && <button type="button" disabled={disabled} onClick={() => run('uninstall', id)}>{t('解除接入', 'Disconnect')}</button>}
          </> : connected ? <>
            {stale && <button type="button" disabled={disabled} onClick={() => run('update', id)}>{t('更新', 'Update')}</button>}
            <button type="button" disabled={disabled} onClick={() => run(off ? 'enable' : 'disable', id)}>{off ? t('启用', 'Enable') : t('禁用', 'Disable')}</button>
            <button type="button" disabled={disabled} onClick={() => run('uninstall', id)}>{t('解除接入', 'Disconnect')}</button>
          </> : <button type="button" disabled={disabled} onClick={() => run('setup', id)}>{t('接入', 'Connect')}</button>}
        </div>
      </div>
    })}
    {(busy || message) && <small role="status">{busy ? t('处理中…', 'Working…') : message}</small>}
  </details>
}

function StrategyPicker({ value, update, locked, t }) {
  const { SegmentedControl } = require('@deepseek-ai/dsh-client-ui-primitives/client')
  const id = React.useId()
  const label = t('委派策略', 'Delegation strategy')
  const options = [
    { value: 'proactive', label: t('积极', 'Proactive'), title: t('优先将可独立完成的工作交给 DSH，减少主模型用量。', 'Prefer DSH for independent work to reduce primary model usage.') },
    { value: 'balanced', label: t('均衡', 'Balanced'), title: t('综合任务难度、工作量和交接成本决定是否委派。', 'Weigh complexity, workload and handoff costs before delegating.') },
    { value: 'manual', label: t('手动', 'Manual'), title: t('仅在你明确要求时委派给 DSH。', 'Delegate to DSH only when you explicitly request it.') }
  ]
  const selected = options.find(option => option.value === value) ?? options[1]
  const change = delegationStrategy => update({ delegationStrategy })
  const tabId = id + '-' + selected.value
  return <div className="dam-row dam-strategy">
    <div>{label}
      <small {...(SegmentedControl ? { role: 'tabpanel', id: tabId + '-panel', 'aria-labelledby': tabId } : {})}>
        {selected.title}
      </small>
      <small>{t('保存后在新对话中生效。对话中说“切换到手动委派”只影响当前对话。', 'New chats use this default. Say “Switch to manual delegation” to change only the current chat.')}</small>
    </div>
    {SegmentedControl
      ? <SegmentedControl id={id} label={label} options={options} value={selected.value} disabled={locked} onChange={change} />
      : <select aria-label={label} value={selected.value} disabled={locked} onChange={e => change(e.target.value)}>
          {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>}
  </div>
}

function Editor({ form, snapshot, t, remote, connection }) {
  const overrideLabel = React.useId()
  const limitLabel = React.useId()
  const portLabel = React.useId()
  const [expanded, setExpanded] = React.useState(false)
  const [draft, setDraft] = React.useState(null)
  const [status, setStatus] = React.useState('')
  const current = { delegationStrategy: 'balanced', ...snapshot.value }
  const values = draft ?? {
    defaultModel: '', defaultProvider: '', defaultReasoningEffort: '', allowOverride: true, ...current, revision: snapshot.revision
  }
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
    const { defaultProvider, defaultModel, defaultReasoningEffort, allowOverride } = values
    const next = { delegationStrategy: values.delegationStrategy, port: Number(values.port), limit: Number(values.limit), defaultProvider, defaultModel, defaultReasoningEffort, allowOverride }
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
          <StrategyPicker value={values.delegationStrategy} update={update} locked={locked} t={t} />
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

const damStatuses = {
  running: ['执行中', 'Running'],
  'agent-question': ['等待主 Agent 回复', 'Waiting for main agent'],
  approval: ['等待你审批', 'Needs your approval'],
  'plan-review': ['等待你审阅方案', 'Review plan'],
  unread: ['未读', 'Unread'],
  accepted: ['已接收', 'Received'],
  completed: ['本轮已结束', 'Turn ended'],
  done: ['已完成', 'Done'],
  partial: ['部分完成', 'Partially done'],
  blocked: ['受阻', 'Blocked'],
  aborted: ['已中止', 'Aborted'],
  failed: ['执行失败', 'Failed'],
  unknown: ['状态未知', 'Unknown status'],
  unconfirmed: ['待确认', 'Unconfirmed'],
  timeout: ['等待超时', 'Timed out'],
  'input-required': ['等待你回复', 'Needs your input'],
  'cancel-requested': ['已请求取消', 'Cancellation requested'],
  missing: ['会话不存在', 'Session missing'],
  ambiguous: ['无法确认', 'Ambiguous'],
  closed: ['已关闭', 'Closed'],
  canceled: ['已取消', 'Canceled'],
  cancelled: ['已取消', 'Canceled'],
  interrupted: ['已中断', 'Interrupted'],
  error: ['出错', 'Error'],
  'max-tokens': ['达到输出上限', 'Output limit reached']
}

function damStatus(status, t) {
  const pair = damStatuses[status]
  return Array.isArray(pair) ? t(pair[0], pair[1]) : t('状态未知', 'Unknown status')
}

function damTime(value, zh) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value ?? '')
  try {
    return date.toLocaleString(zh ? 'zh-CN' : 'en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit'
    })
  } catch { return date.toISOString() }
}

function damBoardGroups(rows, search) {
  const needle = search.trim().toLowerCase()
  const groups = new Map()
  for (const row of rows) {
    if (needle && ![row.title, row.cwd, row.project].some(value =>
      typeof value === 'string' && value.toLowerCase().includes(needle))) continue
    const project = row.project || row.cwd || '—'
    const existing = groups.get(project)
    if (existing) existing.push(row)
    else groups.set(project, [row])
  }
  return groups
}

function DamIcon({ path, size = 15 }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={path} />
  </svg>
}

function resultStatus(row) {
  return row.status === 'completed' && row.reportedOutcome ? row.reportedOutcome : row.status
}

function BoardStatus({ row, t, className = 'dam-status' }) {
  const status = resultStatus(row)
  return <span className={className} data-status={status}
    title={status !== row.status ? t('DSH 自报结果，尚需独立验收', 'Reported by DSH, subject to review') : damStatus(status, t)}>
    {damStatus(status, t)}
  </span>
}

async function readBoard(connection, sessionId) {
  if (!connection?.isLoopback) throw new Error('Loopback only')
  const result = await connection.rpc.call('/api', 'dshAgentClients/execute',
    { args: { action: 'board', client: sessionId || '' } }, AbortSignal.timeout(15000))
  if (!result.ok) throw new Error('Board request failed')
  if (result.value?.error) throw new Error(result.value.error)
  if (!Array.isArray(result.value?.rows)) throw new Error('Invalid board response')
  return result.value.rows
}

function useBoard(connection, sessionId) {
  const [state, setState] = React.useState({ phase: 'loading', rows: [], busy: false, error: false })
  const [version, refresh] = React.useReducer(n => n + 1, 0)
  React.useEffect(() => {
    let live = true
    setState(current => ({
      ...current, error: false, busy: true,
      phase: current.phase === 'ready' ? 'ready' : 'loading'
    }))
    readBoard(connection, sessionId).then(
      rows => { if (live) setState({ phase: 'ready', rows, busy: false, error: false }) },
      () => {
        if (live) setState(current => ({
          ...current, busy: false, error: true,
          phase: current.rows.length ? 'ready' : 'error'
        }))
      }
    )
    return () => { live = false }
  }, [connection, sessionId, version])
  return [state, refresh]
}

const noStatus = { getSnapshot: () => null, subscribe: () => () => {} }

function rankedRows(rows, statuses) {
  // The history is already newest first. Stable sort preserves recency within a priority.
  return rows.map(row => {
    const live = statuses?.get?.(row.sessionId)
    const kind = live?.pendingInteraction?.kind
    const status = kind === 'approval' || kind === 'plan-review' ? kind
      : row.awaitingAgent && (!kind || kind === 'question') ? 'agent-question'
      : kind ? 'input-required' : live?.running ? 'running'
      : live?.completionFailed ? 'error' : row.status
    const group = ['approval', 'plan-review', 'input-required'].includes(status) ? 'mine'
      : ['accepted', 'running', 'agent-question', 'cancel-requested'].includes(status) ? 'running'
      : ['completed', 'aborted', 'canceled', 'cancelled', 'interrupted'].includes(status) ? 'completed'
      : ['error', 'failed', 'missing', 'max-tokens'].includes(status) ? 'error' : 'uncertain'
    const priority = group === 'mine' ? 0 : ['running', 'agent-question'].includes(status) ? 1
      : live?.completionUnread ? 2 : 3
    return { ...row, status, group, priority, unread: Boolean(live?.completionUnread) }
  }).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || a.priority - b.priority)
}

function sidebarRows(ranked, selectedId, all) {
  return all ? ranked : ranked.filter((row, index) => index < 6 || row.pinned || row.group === 'mine' || row.sessionId === selectedId)
}

// Match DSH's workspace membership, never the session title or cwd. Only a
// complete snapshot can safely transfer presentation to the delegation list.
function sidebarPlacement(rows, workspace, sessions) {
  if (workspace?.phase !== 'ready' || workspace.state === 'loading' ||
    sessions?.phase !== 'ready' || !Array.isArray(workspace.items)) return { rows, hidden: [] }
  const native = new Set()
  const archived = new Set(workspace.archivedSessionIds)
  const pinned = new Set(workspace.pinnedSessionIds)
  for (const item of workspace.items) {
    for (const id of item.sessionIds) native.add(id)
  }
  const hidden = []
  const delegated = rows.map(row => {
    const id = row.sessionId
    const summary = sessions.byId[id]
    if (!native.has(id) && summary && !summary.blank && row.status !== 'missing') hidden.push(id)
    return { ...row, title: summary?.title || row.title, pinned: pinned.has(id), archived: archived.has(id) }
  })
  return { rows: delegated, hidden }
}

function filterDelegations(rows, filter, archive) {
  return rows.filter(row => (filter === 'all' || row.group === filter) &&
    (archive === 'archive-all' || Boolean(row.archived) === (archive === 'archive-only')))
}

function nativeRowStyles(ids) {
  // Search results have no session row key and remain available for native actions.
  return ids.map(id =>
    '[data-slot="sidebar.workspaces"] [data-sidebar-list-area] [role="treeitem"][data-row-key="session:' +
    CSS.escape(id) + '"]{display:none!important}'
  ).join('')
}

function sidebarTime(at, now, zh, relativeTime) {
  const { unit, n } = relativeTime(at, now)
  if (unit === 'now') return zh ? '刚刚' : 'now'
  const units = zh ? { minutes: '分钟', hours: '小时', days: '天', months: '个月', years: '年' }
    : { minutes: 'min', hours: 'h', days: 'd', months: 'mo', years: 'y' }
  return n + units[unit]
}

const archiveIcon = 'M3 4h18v5H3zM5 9v9a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9M9 14l2 2 4-4'

function ArchiveShortcut({ menus, target, archived, t }) {
  const { IconArchiveOutlineRegular, IconUnarchiveOutlineRegular } =
    require('@deepseek-ai/dsh-client-ui-primitives/client')
  const Icon = archived ? IconUnarchiveOutlineRegular : IconArchiveOutlineRegular
  const label = archived ? t('取消归档', 'Unarchive') : t('归档会话', 'Archive session')
  const [busy, setBusy] = React.useState(false)
  async function toggle(event) {
    event.stopPropagation()
    if (busy) return
    setBusy(true)
    let menu
    try {
      // Use DSH's own permission checks, active-session confirmation and undo.
      menu = menus.resolve(target)
      await menu.ready
      const action = menu.source.getSnapshot().find(item => item.id === 'session.archive/archive')
      const expected = archived ? 'workspace.unarchive' : 'workspace.archive'
      if (action && !action.disabled && action.icon?.key === expected) menu.select(action.id)
      else menus.notify(t('当前无法执行此操作，请查看会话菜单', 'Action unavailable. Check the session menu.'))
    } catch {
      menus.notify(t('会话操作失败，请重试', 'Session action failed. Try again.'))
    } finally {
      menu?.dispose()
      setBusy(false)
    }
  }
  return <button type="button" className="dam-side-archive" disabled={busy}
    title={label} aria-label={label + ' ' + target.value.displayTitle} onClick={toggle}>
    {Icon ? <Icon size={14} /> : <DamIcon size={14} path={archiveIcon} />}
  </button>
}

function SidebarSession({ row, summary, current, now, zh, t, relativeTime, tools, onOpen }) {
  const opener = React.useId()
  const menu = tools.useContextMenu?.()
  const { HoverCard } = require('@deepseek-ai/dsh-client-ui-primitives/client')
  const label = damStatus(resultStatus(row), t) + (row.unread ? t(' · 未读', ' · Unread') : '')
  const updated = summary?.updatedAt
  const at = typeof updated === 'number' ? updated : Date.parse(updated || row.createdAt)
  // Wait for the workspace snapshot to confirm the session is not archived.
  const canOpen = row.archived === false && row.status !== 'missing'
  const target = !summary || summary.blank || row.status === 'missing' ? undefined : {
    kind: 'session', value: { sessionId: row.sessionId, displayTitle: summary.title || row.title }
  }
  const hint = row.archived ? t('已归档，取消归档后可查看', 'Unarchive to view this conversation') : label
  const anchor = <div className="dam-side-entry" title={HoverCard ? undefined : row.title + ' · ' + hint}
    {...menu?.getTriggerProps(target, undefined, opener)}>
    <button type="button" className="dam-side-row" data-archived={row.archived}
      aria-description={row.archived ? hint : undefined}
      aria-current={(canOpen && current) || undefined} disabled={!canOpen} onClick={canOpen ? onOpen : undefined}>
      <span className="dam-side-slot"><i data-status={resultStatus(row)} data-unread={row.unread} role="img" aria-label={label} /></span>
      <span>{row.title}</span>
      {row.pinned && <DamIcon size={12} path="M15 3l6 6-3 1-4 4-1 4-7-7 4-1 4-4ZM9 15l-6 6" />}
      {row.group === 'mine' || row.status === 'agent-question'
        ? <small data-action={row.group}>{row.group === 'mine' ? t('待我处理', 'Your input') : t('等主 Agent', 'Agent')}</small>
        : Number.isFinite(at) && <time title={HoverCard ? undefined : damTime(at, zh)}>{sidebarTime(at, now, zh, relativeTime)}</time>}
    </button>
    {target && tools.renderFactorySlot && <span className="dam-side-actions">
      {tools.renderFactorySlot('contextMenu.button', {
        target, label: t('会话操作', 'Session actions') + ' ' + row.title, size: 'row', opener
      })}
      {tools.menus?.resolve && row.archived != null &&
        <ArchiveShortcut menus={tools.menus} target={target} archived={row.archived} t={t} />}
    </span>}
  </div>
  if (!HoverCard) return anchor
  const elapsed = Number.isFinite(at) ? sidebarTime(at, now, zh, relativeTime) : ''
  const showStatus = row.archived || !['completed', 'closed', 'done'].includes(resultStatus(row))
  return <HoverCard anchor={anchor} openDelayMs={800} grouped copyText={row.title}
    copyLabel={t('复制', 'Copy')} copiedLabel={t('已复制', 'Copied')}
    content={<div className="dam-hover">
      <div>{row.title}</div>
      <div>{row.displayPath || row.cwd}</div>
      {elapsed && <div>{elapsed === '刚刚' || elapsed === 'now' ? elapsed : elapsed + t('前', ' ago')}</div>}
      {row.client && <div>{t('来源', 'Source')} · {row.client}</div>}
      {showStatus && <div>{hint}</div>}
    </div>} />
}

// board() already groups runs by session. Native totals include all turns, including manual input.
function usageOverview(rows, byId) {
  const projects = new Map()
  const sources = new Map()
  let runs = 0, tokens = 0, missing = 0
  for (const row of rows) {
    runs += row.runCount
    const name = row.project
    const project = projects.get(name) ?? { name, tokens: 0, sessions: 0, missing: 0 }
    project.sessions++
    projects.set(name, project)
    const client = row.client || ''
    sources.set(client, (sources.get(client) ?? 0) + 1)
    const usage = byId[row.sessionId]?.projectionValues?.tokenUsage
    const values = usage && [usage.uncachedInputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens]
    if (!values || !values.every(n => Number.isSafeInteger(n) && n >= 0)) {
      missing++
      project.missing++
      continue
    }
    const total = values.reduce((sum, n) => sum + n, 0)
    tokens += total
    project.tokens += total
  }
  return {
    sessions: rows.length, runs, tokens, missing,
    projects: [...projects.values()].sort((a, b) => b.tokens - a.tokens || a.missing - b.missing),
    sources: Array.from(sources, ([name, sessions]) => ({ name, sessions })).sort((a, b) => b.sessions - a.sessions)
  }
}

function UsageDialog({ state, sessions, t, close, refresh }) {
  const ref = React.useRef(null)
  React.useEffect(() => {
    const dialog = ref.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return <dialog ref={ref} className="dam-usage" aria-label={t('委派用量', 'Delegation usage')}
    onCancel={close} onClick={event => { if (event.target === ref.current) close() }}>
    <div className="dam-usage-body">
      <header><h2>{t('委派用量', 'Delegation usage')}</h2>
        <button type="button" aria-label={t('关闭', 'Close')} onClick={close}>
          <DamIcon size={18} path="M6 6l12 12M18 6L6 18" />
        </button>
      </header>
      {state.error ? <button type="button" onClick={refresh}>{t('读取失败，点击重试', 'Load failed. Retry')}</button>
        : state.phase !== 'ready' || sessions.phase !== 'ready' ? <p>{t('正在读取…', 'Loading…')}</p>
        : !state.rows.length ? <p>{t('暂无委派', 'No delegations yet')}</p>
        : <UsageSummary rows={state.rows} byId={sessions.byId} t={t} />}
    </div>
  </dialog>
}

function UsageSummary({ rows, byId, t }) {
  const data = React.useMemo(() => usageOverview(rows, byId), [rows, byId])
  const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 })
  const tokenCount = item => item.missing === item.sessions ? '—' :
    <span title={item.tokens.toLocaleString()}>{compact.format(item.tokens)}{item.missing > 0 && '*'}</span>
  const bar = (n, total) => <div className="dam-meter" aria-hidden="true">
    <i style={{ width: total ? (100 * n / total) + '%' : '0%' }} />
  </div>
  return <>
    <dl>
      <div><dt>{t('累计 Token', 'Total tokens')}</dt><dd>{tokenCount(data)}</dd></div>
      <div><dt>{t('委派会话', 'Sessions')}</dt><dd>{data.sessions}</dd></div>
      <div><dt>{t('委派轮次', 'Runs')}</dt><dd>{data.runs}</dd></div>
    </dl>
    <p>{t('含归档会话。Token 包含会话中的人工对话。', 'Includes archived sessions and tokens from manual messages.')}</p>
    {data.missing > 0 && <p role="status">{t(
      '* ' + data.missing + ' 个会话缺少用量，Token 仅统计已知部分。',
      '* Usage unavailable for ' + data.missing + ' sessions. Only known tokens are included.')}</p>}
    <h3>{t('项目用量', 'Usage by project')}<small>Token</small></h3>
    {data.projects.map(item => <div className="dam-usage-row" key={item.name}>
      <div><b title={item.name}>{item.name.split(/[\\/]/).filter(Boolean).pop() || item.name}</b>
        <small>{item.sessions} {t('个会话', 'sessions')}</small></div>
      <strong>{tokenCount(item)}</strong>
      {item.sessions > item.missing && bar(item.tokens, data.tokens)}
    </div>)}
    <h3>{t('最近委派来源', 'Latest source per session')}<small>{t('会话数', 'Sessions')}</small></h3>
    {data.sources.map(item => <div className="dam-usage-row" key={item.name}>
      <b>{item.name || t('未知', 'Unknown')}</b><strong>{item.sessions}</strong>
      {bar(item.sessions, data.sessions)}
    </div>)}
  </>
}

function DelegationToolbar({ t, expanded, setExpanded, search, setSearch, filter, setFilter,
  archive, setArchive, showNative, setShowNative, busy, refresh, openUsage }) {
  const { Menu, IconSearchOutlineRegular, IconSlidersTwoOutlineRegular, IconCloseFillRegular } =
    require('@deepseek-ai/dsh-client-ui-primitives/client')
  const [options, setOptions] = React.useState(false)
  const input = React.useRef(null)
  const trigger = React.useRef(null)
  const searching = search !== null
  React.useEffect(() => {
    if (!searching) return
    const field = input.current
    field.focus()
    const dismiss = event => {
      if (!field.value.trim() && !field.parentElement?.contains(event.target)) setSearch(null)
    }
    field.ownerDocument.addEventListener('pointerdown', dismiss)
    return () => field.ownerDocument.removeEventListener('pointerdown', dismiss)
  }, [searching, setSearch])
  const closeSearch = () => {
    setSearch(null)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  const label = t('搜索委派', 'Search delegations')
  if (searching) return <div className="dam-side-head">
    <div className="dam-side-search" onClick={() => input.current?.focus()}>
      <IconSearchOutlineRegular size={11} />
      <input ref={input} type="text" aria-label={label} placeholder={t('搜索标题或路径', 'Search title or path')}
        value={search} onChange={event => setSearch(event.target.value)}
        onKeyDown={event => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.stopPropagation()
          closeSearch()
        }} />
      <button type="button" aria-label={t('关闭搜索', 'Close search')} onClick={closeSearch}>
        <IconCloseFillRegular size={16} />
      </button>
    </div>
  </div>

  const items = [
    { type: 'label', id: 'status', text: t('筛选委派', 'Filter delegations') },
    { id: 'all', label: t('全部委派', 'All delegations'), icon: <DamIcon path="M3 5h18M3 12h18M3 19h18" /> },
    { id: 'running', label: t('执行中', 'Running'), icon: <DamIcon path="M12 3a9 9 0 1 0 9 9M12 7v5l3 2" /> },
    { id: 'mine', label: t('待我处理', 'Needs my input'), icon: <DamIcon path="M4 4h16v13H9l-5 4zM12 8v3m0 3h.01" /> },
    { id: 'completed', label: t('已结束', 'Ended'), icon: <DamIcon path="M4 12l5 5L20 6" /> },
    { id: 'uncertain', label: t('待确认', 'Unconfirmed'), icon: <DamIcon path="M12 3a9 9 0 1 0 9 9 9 9 0 0 0-9-9M9 9a3 3 0 1 1 3 3v1m0 3h.01" /> },
    { id: 'error', label: t('异常', 'Issues'), icon: <DamIcon path="M12 3L2 20h20zM12 9v4m0 3h.01" /> },
    { type: 'separator', id: 'line' },
    { type: 'label', id: 'archive', text: t('筛选会话', 'Filter sessions') },
    { id: 'archive-hide', label: t('隐藏已归档', 'Hide archived'),
      icon: <DamIcon path="M2 2l20 20M8 4h13v5h-8M19 9v6M5 9v9a2 2 0 0 0 2 2h9M3 5v4h4" /> },
    { id: 'archive-all', label: t('全部对话（显示已归档）', 'All conversations (include archived)'),
      icon: <DamIcon path="M4 16a9 9 0 1 1 4 4l-5 1M8 10h8M8 14h5" /> },
    { id: 'archive-only', label: t('仅显示已归档', 'Only archived'), icon: <DamIcon path={archiveIcon} /> },
    { type: 'separator', id: 'archive-end' },
    { id: 'native', label: t('同时在未分组中显示', 'Also show in Ungrouped'),
      icon: <DamIcon path="M3 6h7l2 2h9v11H3z" /> }
  ]
  return <div className="dam-side-head">
    <button type="button" className="dam-side-toggle" aria-expanded={expanded} onClick={() => {
      if (!expanded) refresh()
      setExpanded(!expanded)
    }}>
      <DamIcon size={16} path="M12 3v4M5 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2ZM9 12v2m6-2v2" />
      {t('委派', 'Delegations')}
    </button>
    <button ref={trigger} type="button" aria-label={label} onClick={() => {
      setExpanded(true)
      setSearch('')
    }}><IconSearchOutlineRegular size={14} /></button>
    <button type="button" aria-label={t('委派用量', 'Delegation usage')} title={t('委派用量', 'Delegation usage')}
      aria-haspopup="dialog" onClick={openUsage}>
      <DamIcon size={16} path="M4 20h16M6 16v-5m6 5V4m6 12V8" />
    </button>
    <Menu open={options} onClose={() => setOptions(false)} items={items}
      selectedIds={showNative ? [filter, archive, 'native'] : [filter, archive]}
      onSelect={key => {
        if (key === 'native') setShowNative(!showNative)
        else {
          if (key.startsWith('archive-')) setArchive(key)
          else setFilter(key)
          setExpanded(true)
        }
        setOptions(false)
      }} align="end" dense portal listClassName="dam-side-filter-menu"
      anchor={<button type="button" aria-label={t('委派视图选项', 'Delegation view options')}
        aria-haspopup="menu" aria-expanded={options} data-active={filter !== 'all' || archive !== 'archive-hide' || showNative}
        onClick={() => setOptions(!options)}><IconSlidersTwoOutlineRegular size={16} /></button>} />
    <button type="button" disabled={busy} onClick={refresh} aria-label={t('刷新委派', 'Refresh delegations')}>
      <DamIcon path="M20 11a8 8 0 1 0-2 6M20 4v7h-7" />
    </button>
  </div>
}

const viewKey = 'dsh-agent-mcp.sidebar.v1'

function readView() {
  let saved
  try { saved = JSON.parse(window.localStorage.getItem(viewKey)) } catch {}
  return {
    expanded: saved?.expanded !== false, all: saved?.all === true, showNative: saved?.showNative === true,
    filter: ['running', 'mine', 'completed', 'uncertain', 'error'].includes(saved?.filter) ? saved.filter : 'all',
    archive: ['archive-all', 'archive-only'].includes(saved?.archive) ? saved.archive : 'archive-hide',
    closed: new Set(Array.isArray(saved?.closed) ? saved.closed.filter(key => typeof key === 'string') : [])
  }
}

function saveView({ expanded, all, showNative, filter, archive, closed }) {
  try {
    window.localStorage.setItem(viewKey, JSON.stringify({ expanded, all, showNative, filter, archive, closed: [...closed] }))
  } catch { /* View preferences are optional. */ }
}

function SidebarList({ ctx, tools }) {
  const { IconFolderOpenRegular, IconFolderCloseRegular, relativeTime, HoverCardGroup = React.Fragment } =
    require('@deepseek-ai/dsh-client-ui-primitives/client')
  const zh = useSnapshot(ctx.locale).active.startsWith('zh')
  const t = (cn, en) => zh ? cn : en
  const selection = useSnapshot(ctx.uiWorkspace.selection ?? noStatus)
  const panel = useSnapshot(ctx.layout.panelInfo ?? noStatus)
  const selectedId = panel?.activePanelId == null ? selection?.sessionId : null
  const statuses = useSnapshot(ctx.uiSession?.sessionStatus ?? noStatus)
  const [state, refresh] = useBoard(ctx.connection)
  const [usageOpen, setUsageOpen] = React.useState(false)
  const [view] = React.useState(readView)
  const [expanded, setExpanded] = React.useState(view.expanded)
  const [all, setAll] = React.useState(view.all)
  const [closed, setClosed] = React.useState(view.closed)
  const [search, setSearch] = React.useState(null)
  const [searchClosed, setSearchClosed] = React.useState(new Set())
  const searching = Boolean(search?.trim())
  React.useEffect(() => setSearchClosed(new Set()), [search])
  const [failed, setFailed] = React.useState(false)
  const [showNative, setShowNative] = React.useState(view.showNative)
  const [filter, setFilter] = React.useState(view.filter)
  const [archive, setArchive] = React.useState(view.archive)
  React.useEffect(() => {
    saveView({ expanded, all, showNative, filter, archive, closed })
  }, [expanded, all, showNative, filter, archive, closed])
  const workspace = useSnapshot(ctx.workspaces.list)
  const sessions = useSnapshot(ctx.sessions.list)
  const placement = React.useMemo(() => sidebarPlacement(state.rows, workspace, sessions),
    [state.rows, workspace, sessions])
  const hideRules = React.useMemo(() => nativeRowStyles(placement.hidden), [placement])
  const filtered = React.useMemo(() => filterDelegations(rankedRows(placement.rows, statuses), filter, archive),
    [placement, statuses, filter, archive])
  const rows = sidebarRows(filtered, selectedId, all || search || filter !== 'all')
  const groups = damBoardGroups(rows, search || '')
  const runningCounts = new Map()
  for (const row of filtered) {
    if (!statuses?.get(row.sessionId)?.running) continue
    const key = row.project || row.cwd || '—'
    runningCounts.set(key, (runningCounts.get(key) || 0) + 1)
  }
  const now = Date.now()
  const pending = placement.rows.some(row => row.awaitingAgent || statuses?.get(row.sessionId)?.pendingInteraction)
  React.useEffect(() => {
    if ((!expanded && !usageOpen) || state.busy || state.phase === 'loading') return
    const update = () => { if (!document.hidden) refresh() }
    const timer = setInterval(update, state.error ? 60000 : pending ? 3000 : 15000)
    document.addEventListener('visibilitychange', update)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', update)
    }
  }, [expanded, usageOpen, state.busy, state.phase, state.error, refresh, pending])
  function toggle(project) {
    const change = searching ? setSearchClosed : setClosed
    change(previous => {
      const next = new Set(previous)
      if (next.has(project)) next.delete(project)
      else next.add(project)
      return next
    })
  }
  return <section className="dam-side" aria-label={t('委派', 'Delegations')}>
    <style>{css}</style>
    {!showNative && !state.error && <style>{hideRules}</style>}
    <DelegationToolbar t={t} expanded={expanded} setExpanded={setExpanded} search={search} setSearch={setSearch}
      filter={filter} setFilter={setFilter} archive={archive} setArchive={setArchive}
      showNative={showNative} setShowNative={setShowNative}
      busy={state.busy} refresh={refresh} openUsage={() => { setUsageOpen(true); refresh() }} />
    {usageOpen && require('react-dom').createPortal(
      <UsageDialog state={state} sessions={sessions} refresh={refresh} t={t} close={() => setUsageOpen(false)} />,
      document.body)}
    {expanded && <HoverCardGroup>
      {(failed || state.error) && <button type="button" onClick={() => { setFailed(false); refresh() }}>
        {t('无法打开或读取委派，点击刷新', 'Could not load. Refresh')}
      </button>}
      {!state.error && groups.size === 0 && <small className="dam-side-empty">
        {state.phase === 'loading' ? t('正在读取…', 'Loading…') : placement.rows.length
          ? t('没有匹配的委派', 'No matching delegations') : t('暂无委派', 'No delegations yet')}
      </small>}
      {Array.from(groups, ([project, items]) => {
        const open = !(searching ? searchClosed : closed).has(project)
        const Folder = open ? IconFolderOpenRegular : IconFolderCloseRegular
        const running = runningCounts.get(project) || 0
        return <div key={project}>
          <button type="button" className="dam-side-project" title={project}
            aria-expanded={open} onClick={() => toggle(project)}>
            <span className="dam-side-slot"><Folder size={16} />
              <DamIcon size={14} path={open ? 'M5 9l7 7 7-7' : 'M9 5l7 7-7 7'} /></span>
            <span>{project.split(/[\\/]/).filter(Boolean).pop() || project}</span>
            {!open && running > 0 && <small title={t('运行中', 'Running')}>{running}</small>}
          </button>
          {open && items.map(row => <SidebarSession key={row.sessionId} row={row}
            summary={sessions.byId[row.sessionId]} current={selectedId === row.sessionId}
            now={now} zh={zh} t={t} relativeTime={relativeTime} tools={tools}
            onOpen={() => {
              try {
                ctx.uiWorkspace.openSession(row.sessionId)
                setSearch(null)
                if (closed.has(project)) {
                  const next = new Set(closed)
                  next.delete(project)
                  setClosed(next)
                }
                setFailed(false)
              } catch { setFailed(true) }
            }} />)}
        </div>
      })}
      {!search && filter === 'all' && (all || rows.length < filtered.length) &&
        <button type="button" className="dam-side-more" onClick={() => setAll(!all)}>
          {all ? t('收起', 'Show fewer') : t('展开全部', 'Show all')}</button>}
    </HoverCardGroup>}
  </section>
}

class SidebarBoundary extends React.Component {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  componentDidCatch(error) { console.error('DSH Agent MCP sidebar', error) }
  render() {
    return this.state.failed
      ? <button type="button" onClick={() => this.setState({ failed: false })}>
        {this.props.ctx.locale.getSnapshot().active.startsWith('zh') ? '重试加载委派' : 'Retry delegations'}
      </button> : this.props.children
  }
}

// DSH exposes a single workspace slot. Mount a sibling in its flex column,
// leaving the workspace tree and its event handlers under DSH's control.
function SidebarMount({ ctx, tools }) {
  const anchor = React.useRef(null)
  const [target, setTarget] = React.useState(null)
  React.useLayoutEffect(() => {
    const sidebar = anchor.current.closest('[data-slot="sidebar"]')
    if (!sidebar) return
    const locate = () => setTarget(sidebar.querySelector('[data-slot="sidebar.workspaces"]')?.parentElement ?? null)
    locate()
    const Observer = sidebar.ownerDocument.defaultView?.MutationObserver
    if (!Observer) return
    const observer = new Observer(records => {
      if (records.some(record => [...record.addedNodes, ...record.removedNodes].some(node =>
        node.nodeType === 1 && (node.matches('[data-slot="sidebar.workspaces"]') ||
          node.querySelector('[data-slot="sidebar.workspaces"]'))))) locate()
    })
    observer.observe(sidebar, { childList: true, subtree: true })
    return () => observer.disconnect()
  }, [])
  return <>
    <span ref={anchor} hidden />
    {target ? require('react-dom').createPortal(<SidebarList ctx={ctx} tools={tools} />, target)
      : null}
  </>
}

function DelegationSection({ sessionId, connection, locale }) {
  const zh = useSnapshot(locale).active.startsWith('zh')
  const t = (cn, en) => zh ? cn : en
  const [state, refresh] = useBoard(connection, sessionId)
  const row = state.rows[0]
  if (!row || row.sessionId !== sessionId) return null
  return <DelegationDetails row={row} zh={zh} t={t} state={state} refresh={refresh} />
}

function DelegationDetails({ row, zh, t, state, refresh }) {
  const multiple = row.runCount > 1
  const refreshLabel = state.error ? t('刷新失败，重试', 'Refresh failed, retry') : t('刷新记录', 'Refresh runs')
  return <div className="dsh-agent-mcp dam-session">
    <style>{css}</style>
    <div className="dam-session-head">
      <span>{t('委派任务', 'Delegated task')}</span>
      <button className="dam-refresh" type="button" disabled={state.busy} onClick={refresh}
        title={refreshLabel} aria-label={refreshLabel}>
        <DamIcon size={14} path="M20 11a8 8 0 1 0-2 6M20 4v7h-7" />
      </button>
    </div>
    <div className="dam-session-head">
      <strong className="dam-session-title">{row.title}</strong>
      {!multiple && <BoardStatus row={row} t={t} />}
    </div>
    <dl className="dam-session-meta">
      {!multiple && row.client && <div><dt>{t('来源', 'Source')}</dt><dd>{row.client}</dd></div>}
      <div><dt>{multiple ? t('最近模型', 'Latest model') : t('模型', 'Model')}</dt><dd title={row.model?.provider}>{row.model?.model || '—'}</dd></div>
      {multiple && <div><dt>{t('轮次', 'Rounds')}</dt><dd>{row.runCount}</dd></div>}
    </dl>
    {multiple && <div className="dam-runs">
      {row.runs?.map((run, i) => <div key={run.taskId}>
        <span>{zh ? `第 ${i + 1} 轮` : `Run ${i + 1}`}</span>
        {run.client && <span>{run.client}</span>}
        <time dateTime={run.createdAt}>{damTime(run.createdAt, zh)}</time>
        <BoardStatus row={run} t={t} />
      </div>)}
    </div>}
    {state.error && <small role="alert">{refreshLabel}</small>}
  </div>
}

function apply(ctx) {
  const form = ctx.configForms.get(id)
  const zh = () => ctx.locale.getSnapshot().active.startsWith('zh')
  const register = (name, options, component) => ctx.effect(() =>
    ctx.slots.inject(name, () => ctx.slots.register({ name, ...options }, component)), name)
  register('settings.section', { id, order: 37, label: () => title },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} connection={ctx.connection} />)
  register('settings.section.icon', { id, order: 37 }, Icon)
  register('plugins.bundle.config', { key: id },
    () => <Settings form={form} locale={ctx.locale} remote={ctx.remote} connection={ctx.connection} bundle />)
  register('sidebar.footer.action', { id, order: 35 }, ({ wide, renderFactorySlot, useContextMenu }) =>
    wide && ctx.connection?.isLoopback
      ? <SidebarBoundary ctx={ctx}><SidebarMount ctx={ctx} tools={{ renderFactorySlot, useContextMenu, menus: ctx.contextMenus }} /></SidebarBoundary> : null)
  register('conversation.session.panel.section', {
    id, order: 30, label: () => zh() ? '委派' : 'Delegation'
  }, ({ sessionId }) => sessionId ? <DelegationSection key={sessionId} sessionId={sessionId} connection={ctx.connection} locale={ctx.locale} /> : null)
}
