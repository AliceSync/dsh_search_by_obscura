/**
 * Browser half of `dsh-obscura-search`.
 *
 * Registers the bundle and row configuration panels in Plugins.
 * The panel talks to the Host half through its same-origin /api/obscura-search
 * JSON routes; nothing is persisted from the browser directly. It only uses
 * `react` from the module table and host theme tokens for styling.
 */
window.__ModuleLoader__.load({
  id: 'dsh-obscura-search',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'obscuraSearch'
    // 使用页面相对地址，兼容直接打开和网关的 /dsh/ 子路径。
    const API = './api/obscura-search'
    const ROW_KEY = 'dsh-obscura-search#obscura-search'

    const en = {
      title: 'Obscura search',
      intro: 'Multi-engine web search. Direct requests first; verification pages fall back to Obscura.',
      providerTitle: 'Search provider',
      providerPinned: 'Active provider',
      providerAuto: 'Auto (single provider)',
      providerUnavailable: 'Provider switching needs the Harness settings service.',
      providerRefused: 'The provider switch was refused. Check that the profile configuration is writable.',
      useMine: 'Use Obscura search',
      restoreOfficial: 'Restore DeepSeek search',
      providerHint: 'Pins the Harness web service to this provider; the web_search tool then runs through it.',
      obscuraTitle: 'Obscura engine',
      obscuraFound: 'Found',
      obscuraMissing: 'Not found',
      obscuraPathLabel: 'Binary path (optional)',
      obscuraPathHint: 'Leave empty to detect OBSCURA_PATH, then PATH and ~/.local/bin/obscura.',
      recheck: 'Re-check',
      proxyTitle: 'Network and limits',
      proxy: 'HTTP / SOCKS proxy',
      hostProxyHint: 'Leave blank to use the host proxy and bypass list. A plugin proxy overrides both, including for Obscura.',
      proxyHint: 'Empty = direct connection. Example: http://127.0.0.1:7890 or socks5h://127.0.0.1:1080.',
      maxResults: 'Results per search',
      perEngineLimit: 'Results fetched per engine',
      concurrency: 'Parallel engines',
      timeoutMs: 'Direct request timeout (ms)',
      userAgent: 'Custom User-Agent',
      userAgentHint: 'Empty = built-in desktop Chrome UA.',
      enginesTitle: 'Search engines',
      enginesHint: 'Search is off by default. Each saved engine receives the query. Clear all selections and save to turn search off.',
      mode: 'Strategy',
      modeAuto: 'API first, then Obscura',
      modeApi: 'API only',
      modeObscura: 'Obscura only',
      stealth: 'Obscura stealth mode',
      stealthHint: 'Recommended. Anti-fingerprinting plus tracker blocking.',
      obscuraTimeout: 'Obscura page timeout (s)',
      deadlineMs: 'Total time budget (ms)',
      deadlineHint: 'The search returns partial results when this budget is reached; keep it below the tool timeout (30 s).',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved. The plugin reloads with the new configuration.',
      saveFailed: 'Save failed',
      testTitle: 'Test search',
      testHint: 'Save your engine selection first. This runs a real search and shows per-engine diagnostics.',
      testPlaceholder: 'Query, e.g. deepseek harness',
      runTest: 'Run test',
      testing: 'Searching…',
      sources: 'Sources',
      diagnostics: 'Diagnostics',
      deadlineNote: 'Some engines did not finish within the time budget; results above are partial.',
      engine: 'Engine',
      path: 'Path',
      count: 'Count',
      elapsed: 'Elapsed',
      noResults: 'No results',
      error: 'Error',
      loading: 'Loading configuration…',
      reload: 'Reload',
      unwritable: 'This profile does not accept configuration writes.',
      enabled: 'enabled',
      direct: 'direct',
      obscura: 'obscura',
    }

    const zh = {
      title: 'Obscura 搜索',
      intro: '多引擎搜索。优先直连；遇到人机验证时回退 Obscura。',
      providerTitle: '搜索提供者',
      providerPinned: '当前生效',
      providerAuto: '自动（仅注册了一个时）',
      providerUnavailable: '切换提供者需要 Harness 的 settings 服务。',
      providerRefused: '提供者切换被拒绝，请检查 profile 配置是否可写。',
      useMine: '使用 Obscura 搜索',
      restoreOfficial: '恢复 DeepSeek 搜索',
      providerHint: '把 Harness 的 web 服务固定到本提供者；之后 web_search 工具会走这里。',
      obscuraTitle: 'Obscura 引擎',
      obscuraFound: '已找到',
      obscuraMissing: '未找到',
      obscuraPathLabel: '二进制路径（可选）',
      obscuraPathHint: '留空时依次检测 OBSCURA_PATH、PATH、~/.local/bin/obscura。',
      recheck: '重新检测',
      proxyTitle: '网络与限额',
      proxy: 'HTTP / SOCKS 代理',
      hostProxyHint: '留空遵循宿主的代理和直连列表。填写后，本插件及 Obscura 均使用指定代理，忽略宿主的直连列表。',
      proxyHint: '留空表示直连。示例：http://127.0.0.1:7890 或 socks5h://127.0.0.1:1080。',
      maxResults: '每次搜索返回条数',
      perEngineLimit: '每个引擎抓取条数',
      concurrency: '并发引擎数',
      timeoutMs: '直连超时（毫秒）',
      userAgent: '自定义 User-Agent',
      userAgentHint: '留空使用内置桌面 Chrome UA。',
      enginesTitle: '启用的搜索引擎',
      enginesHint: '默认关闭搜索。勾选并保存后，每个选中的引擎都会收到搜索词。取消全部勾选并保存即可关闭搜索。',
      mode: '抓取策略',
      modeAuto: 'API 优先，失败回退 Obscura',
      modeApi: '仅 API（直连）',
      modeObscura: '仅 Obscura',
      stealth: 'Obscura 隐身模式',
      stealthHint: '推荐开启：反指纹 + 跟踪器拦截。',
      obscuraTimeout: 'Obscura 单页超时（秒）',
      deadlineMs: '总时长预算（毫秒）',
      deadlineHint: '到达预算时返回已获得的部分结果；建议小于工具超时 30 秒。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存，插件正在按新配置重载。',
      saveFailed: '保存失败',
      testTitle: '测试搜索',
      testHint: '请先选择并保存引擎。测试会发起真实搜索，并展示每个引擎的诊断结果。',
      testPlaceholder: '输入查询，例如 deepseek harness',
      runTest: '运行测试',
      testing: '搜索中…',
      sources: '结果来源',
      diagnostics: '诊断',
      deadlineNote: '部分引擎未在时间预算内完成，以上为部分结果。',
      engine: '引擎',
      path: '路径',
      count: '条数',
      elapsed: '耗时',
      noResults: '没有结果',
      error: '错误',
      loading: '正在读取配置…',
      reload: '重新加载',
      unwritable: '当前 profile 不接受配置写入。',
      enabled: '已启用',
      direct: '直连',
      obscura: 'Obscura',
    }

    const ENGINE_LABELS = {
      duckduckgo: { en: 'DuckDuckGo', zh: 'DuckDuckGo' },
      bing: { en: 'Bing', zh: '必应' },
      google: { en: 'Google', zh: 'Google' },
      brave: { en: 'Brave Search', zh: 'Brave' },
      mojeek: { en: 'Mojeek', zh: 'Mojeek' },
      startpage: { en: 'Startpage', zh: 'Startpage' },
      baidu: { en: 'Baidu', zh: '百度' },
    }

    function langOf() {
      const raw = (typeof document !== 'undefined' && document.documentElement && document.documentElement.lang) || (typeof navigator !== 'undefined' && navigator.language) || 'zh'
      return /^zh/i.test(raw) ? 'zh' : 'en'
    }

    const css = `
.obsx-s-root{box-sizing:border-box;width:100%;max-width:820px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;display:flex;flex-direction:column;gap:16px}
.obsx-s-head h2{font-size:18px;font-weight:500;line-height:26px;margin:0}
.obsx-s-head p{color:var(--dsw-alias-label-secondary);margin:6px 0 0}
.obsx-s-card{border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);padding:14px 16px;display:flex;flex-direction:column;gap:12px}
.obsx-s-card h3{font-size:13.5px;font-weight:600;line-height:20px;margin:0}
.obsx-s-row{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap}
.obsx-s-row>label{color:var(--dsw-alias-label-secondary);flex:0 0 auto;min-width:140px}
.obsx-s-field{display:flex;flex-direction:column;gap:4px;flex:1 1 260px;min-width:0}
.obsx-s-hint{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;margin:0}
.obsx-s-input{box-sizing:border-box;height:32px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;padding:0 10px;min-width:0}
.obsx-s-input:focus{outline:none;border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 0.5px var(--dsw-alias-state-business-primary)}
.obsx-s-input[aria-invalid=true]{border-color:var(--dsw-alias-state-error-primary)}
.obsx-s-btn{border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);height:30px;padding:0 12px;font:inherit;font-size:12.5px;cursor:pointer;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);white-space:nowrap;flex:0 0 auto}
.obsx-s-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.obsx-s-btn:disabled{opacity:.5;cursor:default}
.obsx-s-btn-primary{background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary));border-color:transparent;color:var(--dsw-alias-label-primary-foreground,#fff)}
.obsx-s-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary))}
.obsx-s-badge{display:inline-flex;align-items:center;border-radius:999px;padding:0 8px;height:20px;font-size:11.5px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}
.obsx-s-badge[data-tone=ok]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 12%,transparent);color:var(--dsw-alias-state-success-secondary)}
.obsx-s-badge[data-tone=bad]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}
.obsx-s-engines{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:6px}
.obsx-s-engine{display:flex;align-items:center;gap:8px;border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);padding:6px 10px;cursor:pointer}
.obsx-s-engine input{accent-color:var(--dsw-alias-brand-primary);margin:0}
.obsx-s-select{box-sizing:border-box;height:32px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;padding:0 8px}
.obsx-s-check{display:flex;align-items:center;gap:8px}
.obsx-s-check input{accent-color:var(--dsw-alias-brand-primary);margin:0}
.obsx-s-status{font-size:12.5px;margin:0;display:flex;align-items:center;gap:8px}
.obsx-s-status[data-tone=ok]{color:var(--dsw-alias-state-success-secondary)}
.obsx-s-status[data-tone=bad]{color:var(--dsw-alias-state-error-primary)}
.obsx-s-status[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}
.obsx-s-sources{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.obsx-s-source{border-bottom:0.5px solid var(--dsw-alias-border-l2);padding-bottom:8px}
.obsx-s-source:last-child{border-bottom:0;padding-bottom:0}
.obsx-s-source a{color:var(--dsw-alias-state-business-primary);text-decoration:none;font-weight:500;overflow-wrap:anywhere}
.obsx-s-source p{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}
.obsx-s-source code{color:var(--dsw-alias-label-tertiary);font-size:11.5px;overflow-wrap:anywhere}
.obsx-s-diag{border:0.5px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);overflow:hidden}
.obsx-s-diag table{width:100%;border-collapse:collapse;font-size:12px}
.obsx-s-diag th,.obsx-s-diag td{text-align:left;padding:5px 8px;border-bottom:0.5px solid var(--dsw-alias-border-l2)}
.obsx-s-diag tr:last-child td{border-bottom:0}
.obsx-s-diag th{color:var(--dsw-alias-label-tertiary);font-weight:500}
.obsx-s-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.obsx-s-mono{font-family:var(--dsw-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);overflow-wrap:anywhere}
`

    function tOf(props, key, fallback) {
      const t = props && typeof props.t === 'function' ? props.t : null
      if (t !== null) {
        const value = t(key)
        if (typeof value === 'string' && value !== key) return value
      }
      return fallback
    }

    async function request(path, options) {
      const response = await fetch(API + path, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options,
        headers: {
          accept: 'application/json',
          ...(options && options.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...((options && options.headers) || {}),
        },
      })
      let payload
      try {
        payload = await response.json()
      } catch {
        payload = { ok: false, message: `HTTP ${response.status}` }
      }
      if (!response.ok && payload && payload.message === undefined) payload.message = `HTTP ${response.status}`
      return { status: response.status, payload }
    }

    function LabeledRow(props) {
      return h('div', { className: 'obsx-s-row' }, [
        h('label', { key: 'l' }, props.label),
        h('div', { className: 'obsx-s-field' }, props.children),
      ])
    }

    function NumberInput(props) {
      return h('input', {
        className: 'obsx-s-input',
        type: 'number',
        min: props.min,
        max: props.max,
        value: props.value,
        disabled: props.disabled,
        onChange: (event) => props.onChange(Number(event.target.value)),
        'aria-invalid': props.invalid === true,
      })
    }

    function TextInput(props) {
      return h('input', {
        className: 'obsx-s-input',
        type: 'text',
        value: props.value,
        placeholder: props.placeholder,
        spellCheck: false,
        onChange: (event) => props.onChange(event.target.value),
      })
    }

    function SearchPanel(props) {
      const t = (key, fallback) => tOf(props, key, fallback)
      const [state, setState] = React.useState({ phase: 'loading', status: null, error: null })
      const [draft, setDraft] = React.useState(null)
      const [save, setSave] = React.useState({ phase: 'idle', message: '' })
      const [probe, setProbe] = React.useState({ phase: 'idle', query: '', result: null, error: null })
      const [switchState, setSwitchState] = React.useState({ busy: false, message: '' })
      const providerForm = props.providerForm || null
      const pinnedOf = React.useCallback(() => {
        if (!providerForm) return null
        const snapshot = providerForm.getSnapshot()
        return (snapshot && snapshot.value && snapshot.value.searchProvider) || null
      }, [providerForm])
      const [pinned, setPinned] = React.useState(pinnedOf)
      React.useEffect(() => {
        if (!providerForm) return undefined
        const sync = () => setPinned(pinnedOf())
        sync()
        return providerForm.subscribe(sync)
      }, [providerForm, pinnedOf])

      const load = React.useCallback(async () => {
        setState({ phase: 'loading', status: null, error: null })
        try {
          const { payload } = await request('', { method: 'GET' })
          if (payload && payload.ok) {
            setState({ phase: 'ready', status: payload, error: null })
            setDraft({ ...payload.config })
          } else {
            setState({ phase: 'error', status: null, error: (payload && payload.message) || 'failed to read configuration' })
          }
        } catch (cause) {
          setState({ phase: 'error', status: null, error: cause instanceof Error ? cause.message : String(cause) })
        }
      }, [])

      React.useEffect(() => {
        load()
      }, [load])

      const lang = langOf()
      const config = draft
      const setField = (name, value) => setDraft((previous) => ({ ...previous, [name]: value }))
      const toggleEngine = (id) => {
        setDraft((previous) => {
          const has = previous.engines.includes(id)
          const engines = has ? previous.engines.filter((item) => item !== id) : [...previous.engines, id]
          return { ...previous, engines }
        })
      }

      const saveConfig = async () => {
        setSave({ phase: 'saving', message: '' })
        try {
          const { payload } = await request('/config', { method: 'POST', body: JSON.stringify({ config }) })
          if (payload && payload.ok) {
            setSave({ phase: 'saved', message: t('saved', 'Saved. The plugin reloads with the new configuration.') })
            setDraft({ ...payload.config })
            setState((previous) => ({
              ...previous,
              status: previous.status ? { ...previous.status, config: payload.config } : previous.status,
            }))
          } else {
            setSave({ phase: 'error', message: (payload && payload.message) || t('saveFailed', 'Save failed') })
          }
        } catch (cause) {
          setSave({ phase: 'error', message: cause instanceof Error ? cause.message : String(cause) })
        }
      }

      const canProbe = config?.engines.length > 0 && save.phase !== 'saving' &&
        JSON.stringify(config.engines) === JSON.stringify(state.status?.config.engines)
      const runProbe = async () => {
        if (!canProbe || probe.phase === 'testing' || probe.query.trim() === '') return
        setProbe((previous) => ({ ...previous, phase: 'testing', result: null, error: null }))
        try {
          const { payload } = await request('/test', { method: 'POST', body: JSON.stringify({ query: probe.query }) })
          if (payload && payload.ok) setProbe((previous) => ({ ...previous, phase: 'done', result: payload, error: null }))
          else setProbe((previous) => ({ ...previous, phase: 'done', result: null, error: (payload && (payload.error || payload.message)) || 'test failed' }))
        } catch (cause) {
          setProbe((previous) => ({ ...previous, phase: 'done', result: null, error: cause instanceof Error ? cause.message : String(cause) }))
        }
      }

      const activate = async (provider) => {
        if (!providerForm) {
          setSwitchState({ busy: false, message: t('providerUnavailable', 'Provider switching needs the Harness settings service.') })
          return
        }
        setSwitchState({ busy: true, message: '' })
        try {
          const snapshot = providerForm.getSnapshot()
          const accepted = await providerForm.mutate([{ op: 'set', path: ['searchProvider'], value: provider }], snapshot.revision)
          if (accepted) {
            setPinned(provider)
            setSwitchState({ busy: false, message: `${t('providerPinned', 'Active provider')}: ${provider}` })
          } else {
            setSwitchState({ busy: false, message: t('providerRefused', 'The provider switch was refused.') })
          }
        } catch (cause) {
          setSwitchState({ busy: false, message: cause instanceof Error ? cause.message : String(cause) })
        }
      }

      const recheckObscura = async () => {
        try {
          const { payload } = await request('/obscura-status', { method: 'GET' })
          if (payload && payload.ok) {
            setState((previous) => ({
              ...previous,
              status: previous.status ? { ...previous.status, obscura: payload.obscura } : previous.status,
            }))
          }
        } catch {
          // The next status load retries.
        }
      }

      if (state.phase === 'loading') {
        return h('div', { className: 'obsx-s-root' }, [h('style', { key: 's' }, css), h('p', { key: 'l', className: 'obsx-s-hint' }, t('loading', 'Loading configuration…'))])
      }
      if (state.phase === 'error') {
        return h('div', { className: 'obsx-s-root' }, [
          h('style', { key: 's' }, css),
          h('p', { key: 'e', className: 'obsx-s-status', 'data-tone': 'bad' }, `${t('error', 'Error')}: ${state.error}`),
          h('div', { key: 'a' }, h('button', { className: 'obsx-s-btn', onClick: load }, t('reload', 'Reload'))),
        ])
      }

      const status = state.status
      const { restoreProvider, globalProxy } = status.policy || {}
      const obscura = status.obscura || { found: false, error: null, path: null, version: null }

      return h('div', { className: 'obsx-s-root' }, [
        h('style', { key: 's' }, css),
        h('div', { key: 'head', className: 'obsx-s-head' }, [
          h('h2', { key: 't' }, t('title', 'Obscura search')),
          h('p', { key: 'i' }, t('intro', 'Multi-engine web search with an Obscura fallback.')),
        ]),
        h('section', { key: 'provider', className: 'obsx-s-card' }, [
          h('div', { key: 'h', className: 'obsx-s-row' }, [
            h('h3', { key: 't' }, t('providerTitle', 'Search provider')),
            h('span', { key: 'b', className: 'obsx-s-badge', 'data-tone': pinned === 'obscura-search' ? 'ok' : undefined }, `${t('providerPinned', 'Active provider')}: ${pinned || t('providerAuto', 'Auto')}`),
          ]),
          h('p', { key: 'hint', className: 'obsx-s-hint' }, t('providerHint', '')),
          h('div', { key: 'a', className: 'obsx-s-actions' }, [
            h('button', { key: 'use', className: 'obsx-s-btn obsx-s-btn-primary', disabled: switchState.busy, onClick: () => activate('obscura-search') }, t('useMine', 'Use Obscura search')),
            restoreProvider ? h('button', { key: 'restore', className: 'obsx-s-btn', disabled: switchState.busy, onClick: () => activate(restoreProvider) }, t('restoreOfficial', 'Restore DeepSeek search')) : null,
          ]),
          switchState.message === '' ? null : h('p', { key: 'm', className: 'obsx-s-status', 'data-tone': 'warn' }, switchState.message),
        ]),
        h('section', { key: 'obscura', className: 'obsx-s-card' }, [
          h('div', { key: 'h', className: 'obsx-s-row' }, [
            h('h3', { key: 't' }, t('obscuraTitle', 'Obscura engine')),
            h('span', { key: 'b', className: 'obsx-s-badge', 'data-tone': obscura.found ? 'ok' : 'bad' }, obscura.found ? t('obscuraFound', 'Found') : t('obscuraMissing', 'Not found')),
          ]),
          obscura.found
            ? h('p', { key: 'v', className: 'obsx-s-hint obsx-s-mono' }, `${obscura.version || ''}  ${obscura.path || ''}`)
            : h('p', { key: 'e', className: 'obsx-s-hint' }, obscura.error || ''),
          h(LabeledRow, { key: 'p', label: t('obscuraPathLabel', 'Binary path'), }, h(TextInput, {
            value: config.obscuraPath,
            placeholder: 'obscura',
            onChange: (value) => setField('obscuraPath', value),
          })),
          h('p', { key: 'ph', className: 'obsx-s-hint' }, t('obscuraPathHint', '')),
          h('div', { key: 'a', className: 'obsx-s-actions' }, [
            h('button', { key: 'r', className: 'obsx-s-btn', onClick: recheckObscura }, t('recheck', 'Re-check')),
          ]),
        ]),
        h('section', { key: 'net', className: 'obsx-s-card' }, [
          h('h3', { key: 't' }, t('proxyTitle', 'Network and limits')),
          h(LabeledRow, { key: 'proxy', label: t('proxy', 'Proxy') }, h(TextInput, {
            value: config.proxy,
            placeholder: 'http://127.0.0.1:7890',
            onChange: (value) => setField('proxy', value),
          })),
          h('p', { key: 'proxHint', className: 'obsx-s-hint' }, t(globalProxy ? 'hostProxyHint' : 'proxyHint', '')),
          h(LabeledRow, { key: 'max', label: t('maxResults', 'Results per search') }, h(NumberInput, {
            min: 1, max: 50, value: config.maxResults, onChange: (value) => setField('maxResults', value),
          })),
          h(LabeledRow, { key: 'per', label: t('perEngineLimit', 'Results per engine') }, h(NumberInput, {
            min: 1, max: 20, value: config.perEngineLimit, onChange: (value) => setField('perEngineLimit', value),
          })),
          h(LabeledRow, { key: 'con', label: t('concurrency', 'Parallel engines') }, h(NumberInput, {
            min: 1, max: 6, value: config.concurrency, onChange: (value) => setField('concurrency', value),
          })),
          h(LabeledRow, { key: 'timeout', label: t('timeoutMs', 'Direct timeout (ms)') }, h(NumberInput, {
            min: 1000, max: 60000, step: 500, value: config.timeoutMs, onChange: (value) => setField('timeoutMs', value),
          })),
          h(LabeledRow, { key: 'ua', label: t('userAgent', 'User-Agent') }, h(TextInput, {
            value: config.userAgent, placeholder: '', onChange: (value) => setField('userAgent', value),
          })),
          h('p', { key: 'uah', className: 'obsx-s-hint' }, t('userAgentHint', '')),
        ]),
        h('section', { key: 'engines', className: 'obsx-s-card' }, [
          h('h3', { key: 't' }, t('enginesTitle', 'Search engines')),
          h('p', { key: 'h', className: 'obsx-s-hint' }, t('enginesHint', '')),
          h('div', { key: 'g', className: 'obsx-s-engines' }, (status.engines || []).map((engine) => {
            const label = engine.label && typeof engine.label === 'object' ? engine.label[lang] || engine.id : engine.id
            const checked = config.engines.includes(engine.id)
            return h('label', { key: engine.id, className: 'obsx-s-engine' }, [
              h('input', { key: 'c', type: 'checkbox', checked, onChange: () => toggleEngine(engine.id) }),
              h('span', { key: 'n' }, label),
            ])
          })),
          h(LabeledRow, { key: 'mode', label: t('mode', 'Strategy') }, h('select', {
            className: 'obsx-s-select',
            value: config.mode,
            onChange: (event) => setField('mode', event.target.value),
          }, [
            h('option', { key: 'auto', value: 'auto' }, t('modeAuto', 'API first, then Obscura')),
            h('option', { key: 'api', value: 'api-only' }, t('modeApi', 'API only')),
            h('option', { key: 'obs', value: 'obscura-only' }, t('modeObscura', 'Obscura only')),
          ])),
          h('div', { key: 'stealth', className: 'obsx-s-row' }, [
            h('label', { key: 'l' }, t('stealth', 'Obscura stealth mode')),
            h('div', { key: 'f', className: 'obsx-s-field' }, [
              h('label', { key: 'c', className: 'obsx-s-check' }, [
                h('input', { key: 'i', type: 'checkbox', checked: config.stealth, onChange: (event) => setField('stealth', event.target.checked) }),
                h('span', { key: 's' }, config.stealth ? t('enabled', 'enabled') : 'off'),
              ]),
              h('p', { key: 'h', className: 'obsx-s-hint' }, t('stealthHint', '')),
            ]),
          ]),
          h(LabeledRow, { key: 'ot', label: t('obscuraTimeout', 'Obscura timeout (s)') }, h(NumberInput, {
            min: 5, max: 120, value: config.obscuraTimeoutSeconds, onChange: (value) => setField('obscuraTimeoutSeconds', value),
          })),
          h(LabeledRow, { key: 'dl', label: t('deadlineMs', 'Total time budget (ms)') }, h(NumberInput, {
            min: 5000, max: 60000, step: 1000, value: config.deadlineMs, onChange: (value) => setField('deadlineMs', value),
          })),
          h('p', { key: 'dlh', className: 'obsx-s-hint' }, t('deadlineHint', '')),
        ]),
        h('div', { key: 'save', className: 'obsx-s-actions' }, [
          h('button', { key: 'b', className: 'obsx-s-btn obsx-s-btn-primary', disabled: save.phase === 'saving', onClick: saveConfig },
            save.phase === 'saving' ? t('saving', 'Saving…') : t('save', 'Save')),
          save.phase === 'idle' ? null : h('p', {
            key: 'm',
            className: 'obsx-s-status',
            'data-tone': save.phase === 'error' ? 'bad' : 'ok',
          }, save.message),
        ]),
        h('section', { key: 'test', className: 'obsx-s-card' }, [
          h('h3', { key: 't' }, t('testTitle', 'Test search')),
          h('p', { key: 'h', className: 'obsx-s-hint' }, t('testHint', '')),
          h('div', { key: 'in', className: 'obsx-s-actions' }, [
            h('input', {
              key: 'q',
              className: 'obsx-s-input',
              type: 'text',
              value: probe.query,
              placeholder: t('testPlaceholder', 'Query'),
              style: { flex: '1 1 280px' },
              onChange: (event) => setProbe((previous) => ({ ...previous, query: event.target.value })),
              onKeyDown: (event) => {
                if (event.key === 'Enter') runProbe()
              },
            }),
            h('button', { key: 'b', className: 'obsx-s-btn', disabled: !canProbe || probe.phase === 'testing' || probe.query.trim() === '', onClick: runProbe },
              probe.phase === 'testing' ? t('testing', 'Searching…') : t('runTest', 'Run test')),
          ]),
          probe.error ? h('p', { key: 'e', className: 'obsx-s-status', 'data-tone': 'bad' }, probe.error) : null,
          probe.result && probe.result.deadlineExceeded ? h('p', { key: 'dl', className: 'obsx-s-status', 'data-tone': 'warn' }, t('deadlineNote', '')) : null,
          probe.result
            ? h('div', { key: 'r' }, [
                probe.result.sources && probe.result.sources.length > 0
                  ? h('ul', { key: 's', className: 'obsx-s-sources' }, probe.result.sources.map((source, index) =>
                      h('li', { key: `s${index}`, className: 'obsx-s-source' }, [
                        h('a', { key: 'a', href: source.url, target: '_blank', rel: 'noreferrer noopener' }, source.title || source.url),
                        source.snippet ? h('p', { key: 'p' }, source.snippet) : null,
                        h('code', { key: 'u' }, source.url),
                      ])))
                  : h('p', { key: 'n', className: 'obsx-s-hint' }, t('noResults', 'No results')),
                h('h3', { key: 'dh', style: { marginTop: '12px' } }, t('diagnostics', 'Diagnostics')),
                h('div', { key: 'd', className: 'obsx-s-diag' }, h('table', { key: 'tb' }, [
                  h('thead', { key: 'th' }, h('tr', { key: 'r' }, [
                    h('th', { key: 'e' }, t('engine', 'Engine')),
                    h('th', { key: 'p' }, t('path', 'Path')),
                    h('th', { key: 'c' }, t('count', 'Count')),
                    h('th', { key: 't' }, t('elapsed', 'Elapsed')),
                    h('th', { key: 'x' }, t('error', 'Error')),
                  ])),
                  h('tbody', { key: 'tb' }, (probe.result.diagnostics || []).map((row, index) =>
                    h('tr', { key: `d${index}` }, [
                      h('td', { key: 'e' }, row.engine),
                      h('td', { key: 'p' }, row.path === 'obscura' ? t('obscura', 'Obscura') : t('direct', 'Direct')),
                      h('td', { key: 'c' }, String(row.count ?? 0)),
                      h('td', { key: 't' }, `${row.elapsedMs ?? 0} ms`),
                      h('td', { key: 'x' }, row.error ? String(row.error) : row.challenge ? 'challenge' : ''),
                    ]))),
                ])),
              ])
            : null,
        ]),
      ])
    }

    /** A configuration page renders only for `view: 'page'`; the row summary stays the bundle description. */
    function ConfigPanel(props) {
      if (props.view !== 'page') return null
      return h(SearchPanel, props)
    }

    function apply(ctx) {
      const providerForm = ctx.configForms.get('web')
      const Panel = (props) => h(ConfigPanel, { ...props, providerForm })
      ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'obscura-search: dictionaries')
      ctx.effect(
        () =>
          ctx.slots.inject('plugins.bundle.config', () =>
            ctx.slots.register(
              {
                name: 'plugins.bundle.config',
                key: 'dsh-obscura-search',
                locale: NS,
              },
              Panel,
            ),
          ),
        'obscura-search: bundle configuration page',
      )
      ctx.effect(
        () =>
          ctx.slots.inject('plugins.row.config', () =>
            ctx.slots.register(
              {
                name: 'plugins.row.config',
                key: ROW_KEY,
                locale: NS,
              },
              Panel,
            ),
          ),
        'obscura-search: bundle row configuration page',
      )
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply,
    }
  },
})
