/**
 * AI 施工队 · AI crew — browser half.
 *
 * A "施工队" entry beside the composer's model seat. The panel edits the crew
 * through the settings transport (`ctx.configForms`), with model choices read
 * from the same catalog the model picker uses (`ctx.modelDirectories`).
 *
 * Core policy: token-heavy work that does not need much judgement defaults to a
 * worker; judgement-heavy work stays on the main model.
 */
window.__ModuleLoader__.load({
  id: 'dsh-ai-crew',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ENTRY_ID = 'ai-crew'

    /** id, Chinese, English, rough tokens per task, default target. */
    const DUTIES = [
      { id: 'design', zh: '设计', en: 'Design', tokens: '2–6k', def: 'main' },
      { id: 'debug', zh: '调试', en: 'Debug', tokens: '3–10k', def: 'main' },
      { id: 'plan', zh: '规划', en: 'Plan', tokens: '2–5k', def: 'main' },
      { id: 'write-code', zh: '写代码', en: 'Write code', tokens: '5–20k', def: 'worker' },
      { id: 'code-crud', zh: '模板编码', en: 'CRUD coding', tokens: '5–20k', def: 'worker' },
      { id: 'bulk-edit', zh: '批量修改', en: 'Bulk edit', tokens: '2–8k', def: 'worker' },
      { id: 'run-command', zh: '跑命令', en: 'Run commands', tokens: '1–3k', def: 'worker' },
      { id: 'read-log', zh: '读日志', en: 'Read logs', tokens: '3–15k', def: 'worker' },
      { id: 'data-wrangle', zh: '整理数据', en: 'Data wrangling', tokens: '2–8k', def: 'worker' },
      { id: 'web-scrape', zh: '抓网页', en: 'Web scraping', tokens: '2–6k', def: 'worker' },
      { id: 'docs', zh: '写文档', en: 'Write docs', tokens: '3–10k', def: 'worker' },
    ]
    const THREAD_OPTIONS = [1, 2, 3, 4, 6, 8]

    const MAIN_COMPACTION_OPTIONS = [
      { id: 'standard', label: '标准压缩', tip: '按比例 90% 且保留防爆窗余量（窗口 - 输出 - 8K/12K），所有模型通用' },
      { id: 'aggressive', label: '积极压缩', tip: '按 65% 真实窗口提前压缩，所有模型通用' },
      { id: 'economy', label: '省钱稳态', tip: '按 50% 真实窗口压缩（>500K 超大窗口封顶 250K），所有模型通用' },
    ]

    const SUMMARIZER_OPTIONS = [
      { id: 'flash', label: '官方 Flash', tip: '由云端 1M deepseek-flash 生成摘要（3–5 秒、约 1–2 分钱，能救超窗旧会话，8K 防爆窗余量）' },
      { id: 'self', label: '当前模型自压', tip: '由当前会话自己的模型生成摘要（纯本地 ¥0，自动加大防爆窗余量至 12K；但无法救已超窗的旧会话）' },
    ]

    function isLocalRoute(route) {
      return /(?:^|[/:_-])(basalt|lm-studio|ollama|local|localhost|127\.0\.0\.1|strata)(?:[/:_-]|$)/i.test(String(route || ''))
    }

    function defaultThreadsFor(route) {
      return isLocalRoute(route) ? 1 : 3
    }

    function parseThreads(raw, route) {
      const n = Number(raw)
      if (!Number.isFinite(n) || n < 1) return defaultThreadsFor(route)
      return Math.max(1, Math.min(16, Math.floor(n)))
    }

    function defaultMainCompactionFor() {
      return 'standard'
    }

    function parseMainCompaction(raw) {
      const s = String(raw || '').trim().toLowerCase()
      return MAIN_COMPACTION_OPTIONS.some((o) => o.id === s) ? s : defaultMainCompactionFor()
    }

    function parseJson(raw) {
      if (raw && typeof raw === 'object') return raw
      if (typeof raw !== 'string' || raw.trim() === '') return {}
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : {}
      } catch {
        return {}
      }
    }

    function parseJsonArray(raw) {
      if (Array.isArray(raw)) return raw
      if (typeof raw !== 'string' || raw.trim() === '') return []
      try {
        const parsed = JSON.parse(raw)
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    }

    function normPath(p) {
      return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function baseName(p) {
      const clean = String(p || '').trim().replace(/[\\/]+$/, '')
      const parts = clean.split(/[\\/]/)
      return parts[parts.length - 1] || clean
    }

    function modelOptions(groups) {
      const out = []
      for (const group of groups || []) {
        for (const model of group.models || []) out.push({ route: `${group.id}/${model.id}`, label: `${model.name || model.id} · ${group.name || group.id}` })
      }
      return out
    }

    /** route -> catalog model, for its reasoning efforts. */
    function modelByRoute(groups) {
      const map = {}
      for (const group of groups || []) {
        for (const model of group.models || []) map[`${group.id}/${model.id}`] = model
      }
      return map
    }

    // The native <option> popup follows color-scheme; style options explicitly so
    // the list stays readable on dark panels.
    const OPTION = { background: '#2b3648', color: '#f9fafb' }

    const S = {
      box: {
        position: 'absolute', bottom: 'calc(100% + 8px)', right: 0, width: 380, maxHeight: 460,
        overflow: 'auto', background: 'var(--dsh-color-bg-elevated, #1f2937)', color: 'var(--dsh-color-text, #e5e7eb)',
        border: '1px solid rgba(255,255,255,0.12)', borderRadius: 10, padding: 12, fontSize: 12,
        lineHeight: 1.5, boxShadow: '0 8px 24px rgba(0,0,0,0.35)', zIndex: 40,
      },
      dim: { opacity: 0.7 },
      warn: {
        display: 'flex', alignItems: 'center', gap: 6, marginTop: 6, padding: '4px 6px',
        borderRadius: 6, background: 'rgba(245,158,11,0.15)',
        border: '1px solid rgba(245,158,11,0.4)', color: '#fcd34d', fontSize: 11,
      },
      row: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '2px 0' },
      section: { marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(255,255,255,0.08)' },
      select: {
        background: 'rgba(255,255,255,0.16)', color: '#ffffff', colorScheme: 'dark',
        border: '1px solid rgba(255,255,255,0.45)', borderRadius: 6, padding: '2px 4px',
        boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.25)',
        fontSize: 12, maxWidth: 190,
      },
      small: {
        background: 'transparent', color: 'inherit', border: '1px solid rgba(255,255,255,0.16)',
        borderRadius: 6, cursor: 'pointer', fontSize: 12, padding: '1px 6px',
      },
      input: {
        flex: 1, minWidth: 0, background: 'rgba(255,255,255,0.10)', color: '#fff',
        border: '1px solid rgba(255,255,255,0.28)', borderRadius: 6,
        padding: '2px 6px', fontSize: 11,
      },
      chip: {
        padding: '1px 6px', fontSize: 10, borderRadius: 999,
        border: '1px solid rgba(255,255,255,0.25)', background: 'transparent',
        color: 'inherit', cursor: 'pointer',
      },
      chipOn: {
        background: 'rgba(59,130,246,0.35)',
        borderColor: 'rgba(96,165,250,0.8)',
      },
      button: {
        display: 'inline-flex', alignItems: 'center', height: 24, padding: '0 8px',
        border: '1px solid rgba(255,255,255,0.16)', borderRadius: 6, background: 'transparent',
        color: 'inherit', cursor: 'pointer', fontSize: 12,
      },
    }

    function Option(value, label, key) {
      return h('option', { value, key: key ?? value, style: OPTION }, label)
    }

    function CrewPanel(props) {
      const { form, sessionId, modelDirectories, onClose } = props
      const [snapshot, setSnapshot] = React.useState(form.getSnapshot())
      const [groups, setGroups] = React.useState([])
      const [sessionRoute, setSessionRoute] = React.useState('')
      const [addingWs, setAddingWs] = React.useState(false)
      const [customWsPath, setCustomWsPath] = React.useState('')

      React.useEffect(() => form.subscribe(() => setSnapshot(form.getSnapshot())), [form])

      React.useEffect(() => {
        let sub
        try {
          const directory = modelDirectories.directoryFor(sessionId)
          const store = directory.store
          const read = () => {
            const snap = store.getSnapshot()
            setGroups(snap.groups || [])
            const cur = snap.current
            setSessionRoute(cur ? `${cur.provider}/${cur.model}` : '')
          }
          read()
          sub = store.subscribe(read)
          directory.load().catch(() => {})
        } catch { /* catalog unavailable */ }
        return () => { if (sub) sub() }
      }, [sessionId, modelDirectories])

      const value = snapshot.value || {}
      const soloMain = value.soloMain === true
      const localBoost = value.localBoost !== false
      const excludedWorkspaces = parseJsonArray(value.excludedWorkspaces)
        .map((x) => (typeof x === 'string' ? x : x?.path))
        .filter(Boolean)
      const excludedSet = new Set(excludedWorkspaces.map(normPath))
      const knownWorkspacesRaw = parseJsonArray(value.knownWorkspaces)
        .map((x) => (typeof x === 'string' ? { title: baseName(x), path: x } : { title: x?.title || baseName(x?.path), path: x?.path || '' }))
        .filter((x) => x.path)
      const workspaceItems = []
      const seenWs = new Set()
      for (const item of knownWorkspacesRaw) {
        const key = normPath(item.path)
        if (!key || seenWs.has(key)) continue
        seenWs.add(key)
        workspaceItems.push(item)
      }
      for (const p of excludedWorkspaces) {
        const key = normPath(p)
        if (!key || seenWs.has(key)) continue
        seenWs.add(key)
        workspaceItems.push({ title: baseName(p), path: p })
      }
      const workers = parseJson(value.workers)
      const workerIds = Object.keys(workers)
      const duties = parseJson(value.duties)
      const efforts = parseJson(value.efforts)
      const threads = parseJson(value.threads)
      const compactions = parseJson(value.compactions)
      const summarizer = value.summarizer === 'self' ? 'self' : 'flash'
      const skills = { ...parseJson(value.scopes), ...parseJson(value.skills) }
      const caps = parseJson(value.caps)
      const names = parseJson(value.names)
      const employeeLabel = (id) => names[id] ?? `员工${workerIds.indexOf(id) + 1}`
      const defaultWorker = String(value.defaultWorker ?? '')
      const options = modelOptions(groups)
      const byRoute = modelByRoute(groups)
      const routes = options.map((o) => o.route)
      const currentMain = String(value.main || '')
      const followOuterMain = value.followOuterMain !== false

      const setField = (field, next) => { void form.set(field, next) }
      const setWorkers = (next) => setField('workers', JSON.stringify(next))
      const setDuties = (next) => setField('duties', JSON.stringify(next))
      const setEfforts = (next) => setField('efforts', JSON.stringify(next))
      const setThreads = (next) => setField('threads', JSON.stringify(next))
      const setCompactions = (next) => setField('compactions', JSON.stringify(next))
      const setSkills = (next) => setField('skills', JSON.stringify(next))
      const setCaps = (next) => setField('caps', JSON.stringify(next))
      const toggleExcludedWorkspace = (wsPath) => {
        const targetKey = normPath(wsPath)
        const next = excludedSet.has(targetKey)
          ? excludedWorkspaces.filter((p) => normPath(p) !== targetKey)
          : [...excludedWorkspaces, wsPath]
        setField('excludedWorkspaces', JSON.stringify(next))
      }
      const addCustomExcludedWorkspace = () => {
        const clean = customWsPath.trim()
        if (!clean) return
        const key = normPath(clean)
        if (!seenWs.has(key)) {
          setField('knownWorkspaces', JSON.stringify([...knownWorkspacesRaw, { title: baseName(clean), path: clean }]))
        }
        if (!excludedSet.has(key)) {
          setField('excludedWorkspaces', JSON.stringify([...excludedWorkspaces, clean]))
        }
        setCustomWsPath('')
        setAddingWs(false)
      }
      const fallbackId = Object.keys(workers).includes(defaultWorker)
        ? defaultWorker
        : (Object.keys(workers)[0] ?? '')

      /** Reasoning-effort select for one route; disabled when the model has none. */
      const effortSelect = (route, current, onChange, key) => {
        const model = byRoute[route]
        const list = (model && model.reasoning && model.reasoning.efforts) || []
        if (list.length === 0) {
          return h('select', {
            key, disabled: true, style: { ...S.select, maxWidth: 96, opacity: 0.5 },
          }, Option('', '无档位', '__effort_none'))
        }
        const shown = list.some((e) => e.id === current) ? current : ''
        return h('select', {
          key, style: { ...S.select, maxWidth: 96 }, value: shown,
          onChange: (e) => onChange(e.target.value),
        },
          Option('', '默认', '__effort_default'),
          ...list.map((e) => Option(e.id, e.name || e.id)),
        )
      }

      /** Pick a sensible default reasoning effort for a newly added / switched worker model. */
      const defaultEffortFor = (route) => {
        const model = byRoute[route]
        const list = (model && model.reasoning && model.reasoning.efforts) || []
        if (list.length === 0) return ''
        if (list.some((e) => e.id === 'medium')) return 'medium'
        if (list.some((e) => e.id === 'low')) return 'low'
        return ''
      }

      const addWorker = () => {
        const ids = Object.keys(workers)
        let n = 1
        while (ids.includes(`w${n}`)) n += 1
        const route = routes[0]
        if (!route) return
        const id = `w${n}`
        setWorkers({ ...workers, [id]: route })
        setThreads({ ...threads, [id]: defaultThreadsFor(route) })
        const defEff = defaultEffortFor(route)
        if (defEff) setEfforts({ ...efforts, [id]: defEff })
        if (!workerIds.includes(defaultWorker)) setField('defaultWorker', id)
      }

      const body = snapshot.status !== 'ready'
        ? h('div', { style: S.dim }, `配置加载中… (${snapshot.status})`)
        : h('div', null,
          h('div', {
            style: {
              marginBottom: 8, padding: '8px 8px', borderRadius: 8,
              background: localBoost ? 'rgba(16,185,129,0.14)' : 'rgba(255,255,255,0.04)',
              border: localBoost ? '1px solid rgba(52,211,153,0.42)' : '1px solid rgba(255,255,255,0.14)',
            },
          },
            h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: snapshot.writable ? 'pointer' : 'default' } },
              h('input', {
                type: 'checkbox',
                checked: localBoost,
                disabled: !snapshot.writable,
                onChange: (e) => setField('localBoost', e.target.checked),
                style: { marginTop: 3 },
              }),
              h('span', null,
                h('b', null, '极速出码（默认开）'),
                h('div', { style: { ...S.dim, marginTop: 2 } }, localBoost
                  ? '已开启：未排除的工作区自动只留核心编码工具（未来新装无关插件/MCP 也自动隔离，前缀暴降 ~85%）；对所有员工生效：零仪式整包出码、不重复构建、一包一新工防上下文压缩卡顿。'
                  : '已关闭：恢复全部插件与 MCP 工具及原始逐卡验收规则。'),
              ),
            ),
            localBoost
              ? h('div', { style: { marginTop: 6, paddingTop: 6, borderTop: '1px solid rgba(255,255,255,0.08)' } },
                h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 } },
                  h('span', { style: { ...S.dim, fontSize: 11 } }, '排除的工作区（勾选 = 保留全部插件/MCP）'),
                  snapshot.writable
                    ? h('button', {
                      type: 'button', style: { ...S.small, fontSize: 10, padding: '0 5px' },
                      onClick: () => setAddingWs((v) => !v),
                      title: '手动添加其他工作区目录',
                    }, addingWs ? '收起' : '+ 路径')
                    : null,
                ),
                workspaceItems.length === 0
                  ? h('div', { style: { ...S.dim, fontSize: 11 } }, '（未同步工作区列表，运行 node apply.mjs 或点右上角「+ 路径」添加；鱼娘后台已自动保护）')
                  : h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4 } },
                    ...workspaceItems.map((ws) => {
                      const on = excludedSet.has(normPath(ws.path))
                      return h('button', {
                        type: 'button',
                        key: normPath(ws.path),
                        disabled: !snapshot.writable,
                        title: `${ws.title}\n${ws.path}\n${on ? '已排除：保留全部插件与 MCP' : '未排除：自动精简为极速编码模式'}`,
                        style: on ? { ...S.chip, ...S.chipOn } : S.chip,
                        onClick: () => toggleExcludedWorkspace(ws.path),
                      }, (on ? '✓ ' : '') + ws.title)
                    }),
                  ),
                addingWs
                  ? h('div', { style: { display: 'flex', gap: 4, marginTop: 5 } },
                    h('input', {
                      type: 'text', placeholder: '输入工作区完整路径，如 D:\\AI\\AIworkplace',
                      style: S.input, value: customWsPath,
                      onChange: (e) => setCustomWsPath(e.target.value),
                      onKeyDown: (e) => { if (e.key === 'Enter') addCustomExcludedWorkspace() },
                    }),
                    h('button', { type: 'button', style: S.small, onClick: addCustomExcludedWorkspace }, '加入'),
                  )
                  : null,
              )
              : null,
          ),

          h('div', {
            style: {
              marginBottom: 8, padding: '8px 8px', borderRadius: 8,
              background: soloMain ? 'rgba(59,130,246,0.18)' : 'rgba(255,255,255,0.04)',
              border: '1px solid rgba(255,255,255,0.14)',
            },
          },
            h('label', { style: { display: 'flex', alignItems: 'flex-start', gap: 8, cursor: snapshot.writable ? 'pointer' : 'default' } },
              h('input', {
                type: 'checkbox',
                checked: soloMain,
                disabled: !snapshot.writable,
                onChange: (e) => setField('soloMain', e.target.checked),
                style: { marginTop: 3 },
              }),
              h('span', null,
                h('b', null, '单主代理（可选，默认关）'),
                h('div', { style: { ...S.dim, marginTop: 2 } }, soloMain
                  ? '已打开：主模型自己读、改、跑、验，做完就停，不自动拆施工杂工（靠拢 Claude）。工人名单和擅长勾选会保留。关掉即恢复施工队自动派工。请新开一个会话后再做项目。'
                  : '关闭中：按施工队规则自动派工。打开后主模型自己干活，不自动拆杂工。'),
              ),
            ),
          ),

          h('div', { style: S.row },
            h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
              h('b', null, '主模型 · Main'),
              h('label', {
                style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: snapshot.writable ? 'pointer' : 'default', opacity: 0.9 },
                title: '开启后自动跟随外部对话栏所选模型，无需在面板重复选一次；取消勾选可固定面板主模型',
              },
                h('input', {
                  type: 'checkbox',
                  checked: followOuterMain,
                  disabled: !snapshot.writable,
                  onChange: (e) => {
                    const on = e.target.checked
                    setField('followOuterMain', on)
                    if (on && sessionRoute && sessionRoute !== currentMain) {
                      setField('main', sessionRoute)
                    }
                  },
                }),
                '跟随外面',
              ),
            ),
            followOuterMain
              ? h('span', {
                style: { ...S.dim, fontSize: 11, maxWidth: 230, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: `当前自动跟随对话栏模型：${sessionRoute || currentMain || '—'}`,
              }, (options.find((o) => o.route === (sessionRoute || currentMain))?.label) || sessionRoute || currentMain || '—')
              : h('span', { style: { display: 'flex', gap: 6, alignItems: 'center' } },
                h('select', {
                  style: S.select, value: routes.includes(currentMain) ? currentMain : '',
                  onChange: (e) => {
                    const nextMain = e.target.value
                    setField('main', nextMain)
                    setEfforts({ ...efforts, main: defaultEffortFor(nextMain) })
                    setCompactions({ main: defaultMainCompactionFor(nextMain) })
                  },
                },
                  routes.includes(currentMain) ? null : Option('', currentMain || '—', '__current'),
                  ...options.map((o) => Option(o.route, o.label)),
                ),
                effortSelect(currentMain, efforts.main, (v) => setEfforts({ ...efforts, main: v }), '__main_effort'),
              ),
          ),
          followOuterMain
            ? h('div', { style: { ...S.dim, fontSize: 11, paddingBottom: 4 } }, '已自动跟随对话栏模型，只需在外面选一次')
            : null,
          h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, padding: '2px 0 4px' } },
            h('span', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
              h('span', { style: { ...S.dim, fontSize: 11 } }, '压缩'),
              h('select', {
                style: { ...S.select, maxWidth: 96, fontSize: 11 },
                value: parseMainCompaction(compactions.main, currentMain),
                title: MAIN_COMPACTION_OPTIONS.map((o) => `${o.label}：${o.tip}`).join('\n'),
                onChange: (e) => setCompactions({ main: e.target.value }),
              },
                ...MAIN_COMPACTION_OPTIONS.map((o) => Option(o.id, o.label, `__cm_main_${o.id}`)),
              ),
            ),
            h('span', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
              h('span', { style: { ...S.dim, fontSize: 11 } }, '摘要'),
              h('select', {
                style: { ...S.select, maxWidth: 108, fontSize: 11 },
                value: summarizer,
                title: SUMMARIZER_OPTIONS.map((o) => `${o.label}：${o.tip}`).join('\n'),
                onChange: (e) => setField('summarizer', e.target.value),
              },
                ...SUMMARIZER_OPTIONS.map((o) => Option(o.id, o.label, `__sum_${o.id}`)),
              ),
            ),
          ),

          !followOuterMain && sessionRoute !== '' && currentMain !== '' && sessionRoute !== currentMain
            ? h('div', { style: S.warn },
              h('span', null, `⚠ 会话模型 ${sessionRoute} ≠ 面板 main ${currentMain}`),
              h('button', {
                type: 'button', style: S.small,
                onClick: () => setField('main', sessionRoute),
              }, '同步'),
            )
            : null,

          h('div', { style: S.section },
            h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
              h('b', null, '员工 · Employees'),
              h('button', { type: 'button', style: S.small, onClick: addWorker }, '+ 添加'),
            ),
            Object.keys(workers).length === 0
              ? h('div', { style: S.dim }, '（无，全部走主模型；可添加全栈员工）')
              : Object.entries(workers).map(([id, route]) => h('div', { key: id, style: { padding: '4px 0', borderTop: '1px solid rgba(255,255,255,0.05)' } },
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                  h('span', { style: { minWidth: 64 } }, employeeLabel(id), h('span', { style: { ...S.dim, marginLeft: 4, fontSize: 10 } }, id)),
                  h('select', {
                    style: S.select, value: routes.includes(String(route)) ? String(route) : '',
                    onChange: (e) => {
                      const nextRoute = e.target.value
                      setWorkers({ ...workers, [id]: nextRoute })
                      setEfforts({ ...efforts, [id]: defaultEffortFor(nextRoute) })
                      setThreads({ ...threads, [id]: defaultThreadsFor(nextRoute) })
                    },
                  },
                    routes.includes(String(route)) ? null : Option('', String(route), '__current'),
                    ...options.map((o) => Option(o.route, o.label)),
                  ),
                  effortSelect(String(route), efforts[id], (v) => setEfforts({ ...efforts, [id]: v }), `__effort_${id}`),
                  h('button', {
                    type: 'button', style: S.small,
                    onClick: () => {
                      const next = { ...workers }
                      delete next[id]
                      const nextDuties = { ...duties }
                      for (const [duty, target] of Object.entries(nextDuties)) if (target === id) nextDuties[duty] = 'main'
                      const nextSkills = { ...skills }
                      delete nextSkills[id]
                      const nextCaps = { ...caps }
                      delete nextCaps[id]
                      const nextThreads = { ...threads }
                      delete nextThreads[id]
                      setWorkers(next)
                      setDuties(nextDuties)
                      setSkills(nextSkills)
                      setCaps(nextCaps)
                      setThreads(nextThreads)
                      setEfforts({ ...efforts, [id]: '' })
                      if (defaultWorker === id) setField('defaultWorker', Object.keys(next)[0] ?? 'main')
                    },
                  }, '×'),
                ),
                h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 } },
                  h('span', { style: { ...S.dim, fontSize: 11 } }, '并发'),
                  h('select', {
                    style: { ...S.select, maxWidth: 84, fontSize: 11 },
                    value: String(parseThreads(threads[id], route)),
                    title: '该员工允许同时运行的最大子智能体数量（本地模型建议 1 线程，云端模型可设多线程）',
                    onChange: (e) => setThreads({ ...threads, [id]: Number(e.target.value) }),
                  },
                    ...(THREAD_OPTIONS.includes(parseThreads(threads[id], route))
                      ? THREAD_OPTIONS
                      : [...THREAD_OPTIONS, parseThreads(threads[id], route)].sort((a, b) => a - b)
                    ).map((n) => Option(String(n), `${n} 线程`, `__th_${id}_${n}`)),
                  ),
                  h('span', { style: { ...S.dim, fontSize: 11 } }, '擅长'),
                  h('input', {
                    type: 'text', placeholder: '如：前端 / 后端接口 / 跑命令 / 文档',
                    style: S.input, value: skills[id] ?? '',
                    onChange: (e) => setSkills({ ...skills, [id]: e.target.value }),
                  }),
                ),
                h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 } },
                  ...DUTIES.map((duty) => {
                    const on = (caps[id] || []).includes(duty.id)
                    return h('button', {
                      type: 'button', key: duty.id,
                      style: on ? { ...S.chip, ...S.chipOn } : S.chip,
                      onClick: () => {
                        const list = caps[id] || []
                        const nextList = on ? list.filter((x) => x !== duty.id) : [...list, duty.id]
                        setCaps({ ...caps, [id]: nextList })
                      },
                    }, (on ? '✓ ' : '') + duty.zh)
                  }),
                ),
              )),
          ),

          h('div', { style: { ...S.dim, marginTop: 8, fontSize: 11 } }, snapshot.writable ? '更改即时保存，压缩模式对新会话自动生效；改线程上限或同步工作区列表时可跑 node apply.mjs。' : '当前只读。'),
        )

      return h('div', { style: S.box },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 } },
          h('b', null, 'AI 施工队 · AI crew'),
          h('button', { type: 'button', onClick: onClose, style: { background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 14 } }, '×'),
        ),
        body,
      )
    }

    function CrewEntry(props) {
      const { ctx, sessionId } = props
      const [open, setOpen] = React.useState(false)
      const forms = ctx.get('configForms')
      const modelDirectories = ctx.get('modelDirectories')
      const [ready, setReady] = React.useState(false)
      const lastSyncRef = React.useRef('')

      React.useEffect(() => {
        if (!forms) return undefined
        const form = forms.get(ENTRY_ID)
        let dirStore
        let storeSub
        if (modelDirectories) {
          try {
            const directory = modelDirectories.directoryFor(sessionId)
            dirStore = directory.store
            directory.load().catch(() => {})
          } catch { /* catalog unavailable */ }
        }

        const checkAndSync = () => {
          const snap = form.getSnapshot && form.getSnapshot()
          setReady(!!snap && snap.status === 'ready')
          if (!snap || snap.status !== 'ready' || !snap.writable) return
          const val = snap.value || {}
          if (val.followOuterMain === false) {
            lastSyncRef.current = ''
            return
          }
          const cur = dirStore && dirStore.getSnapshot ? dirStore.getSnapshot().current : null
          if (!cur || !cur.provider || !cur.model) return
          const outerRoute = `${cur.provider}/${cur.model}`
          const outerEffort = typeof cur.reasoningEffort === 'string' ? cur.reasoningEffort : undefined
          const sig = `${outerRoute}::${outerEffort ?? ''}`
          if (lastSyncRef.current === sig) return
          lastSyncRef.current = sig
          if (outerRoute !== String(val.main || '')) {
            void form.set('main', outerRoute)
          }
          if (outerEffort !== undefined) {
            const curEfforts = parseJson(val.efforts)
            if (outerEffort !== String(curEfforts.main || '')) {
              void form.set('efforts', JSON.stringify({ ...curEfforts, main: outerEffort }))
            }
          }
        }

        checkAndSync()
        const formSub = form.subscribe(checkAndSync)
        if (dirStore) storeSub = dirStore.subscribe(checkAndSync)
        return () => {
          if (formSub) formSub()
          if (storeSub) storeSub()
        }
      }, [forms, modelDirectories, sessionId])

      const formSnap = forms && forms.get(ENTRY_ID)?.getSnapshot?.().value
      const soloOn = !!(formSnap && formSnap.soloMain)
      const boostOn = !formSnap || formSnap.localBoost !== false
      const label = soloOn ? '施工队 · 单主' : (boostOn ? '施工队 · 提速' : '施工队')
      const title = soloOn
        ? 'AI 施工队 · 单主代理已打开'
        : (boostOn ? 'AI 施工队 · 本地提速优化已开启' : 'AI 施工队 · AI crew')
      const button = h('button', {
        type: 'button', style: S.button, onClick: () => setOpen((v) => !v),
        title,
      }, label)

      if (!open) return button
      const form = forms ? forms.get(ENTRY_ID) : undefined
      return h('span', { style: { position: 'relative', display: 'inline-flex' } },
        button,
        form && modelDirectories
          ? h(CrewPanel, { form, sessionId, modelDirectories, onClose: () => setOpen(false) })
          : h('div', { style: { ...S.box, width: 280 } }, '配置服务不可用（configForms / modelDirectories）', h('div', { style: S.dim }, `entry: ${ENTRY_ID} ready=${ready ? 'yes' : 'no'}`)),
      )
    }

    return {
      inject: ['slots', 'configForms', 'modelDirectories'],
      apply(ctx) {
        ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
          name: 'conversation.input.right',
          id: 'ai-crew-entry',
          order: 20,
          inject: (sessionId) => ({ sessionId }),
        }, (props) => h(CrewEntry, { ...props, ctx })))
      },
    }
  },
})
