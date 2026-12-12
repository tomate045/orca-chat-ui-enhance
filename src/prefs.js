  // 0. プラグイン設定の同期（取得できない環境では各設定の既定値を使う）
  const PREFS_REV = 10
  if (window.__cuePrefs?.rev !== PREFS_REV) {
    if (window.__cuePrefs) {
      window.__cuePrefs.stop?.()
      // 設定の購読先が変わるので、同じ版の機能も配布 JS の読み直しで再初期化する。
      for (const name of ['__cueEdit', '__cueHist', '__cueVaultSearch', '__cueUsage', '__cueNewChat']) {
        window[name]?.stop?.()
        delete window[name]
      }
    }
    const DEFAULTS = {
      enableEditRewrite: true,
      enableLeftHistory: true,
      enableDateDividers: true,
      enableStatusDismiss: true,
      enableHoverActions: true,
      enableUsageFormat: true,
      enableJapaneseSearch: true,
      enableNewChatQuickLaunch: false,
      enableNoWorktreeMode: true,
    }
    const PLUGIN_ID = 'chat-ui-enhance'
    const FALLBACK_KEYS = ['tomathinn.chat-ui-enhance', 'tomate045.chat-ui-enhance', 'personal.chat-ui-enhance', 'local.chat-ui-enhance']
    const values = { ...DEFAULTS }
    const listeners = new Set()
    let prefsStopped = false, pendingSync = null
    let resolvedPluginKey = typeof moduleContext !== 'undefined' && moduleContext?.pluginKey?.endsWith('.' + PLUGIN_ID) ? moduleContext.pluginKey : null
    const getPref = (key) => values[key] !== false
    const applyRootFlags = () => {
      document.documentElement?.classList.toggle('cue-no-hover-actions', !getPref('enableHoverActions'))
      document.documentElement?.classList.toggle('cue-no-worktree', getPref('enableNoWorktreeMode'))
    }
    const notifyPrefs = () => {
      applyRootFlags()
      for (const fn of listeners) { try { fn() } catch {} }
    }
    const resolvePluginKey = async () => {
      if (resolvedPluginKey) return resolvedPluginKey
      const listFn = window.api?.plugins?.list
      if (typeof listFn === 'function') {
        try {
          const listed = await listFn()
          const items = Array.isArray(listed) ? listed : Array.isArray(listed?.plugins) ? listed.plugins : []
          const matches = items
            .map((p) => (typeof p?.pluginKey === 'string' ? p.pluginKey : ''))
            .filter((k) => k === PLUGIN_ID || k.endsWith('.' + PLUGIN_ID))
          if (matches.length > 0) {
            resolvedPluginKey = matches.find((k) => k === FALLBACK_KEYS[0]) || matches[0]
            return resolvedPluginKey
          }
        } catch {}
      }
      return null
    }
    const readSettings = async (getter) => {
      const discovered = await resolvePluginKey()
      const candidates = discovered ? [discovered] : FALLBACK_KEYS
      for (const pluginKey of candidates) {
        try {
          const res = await getter({ pluginKey })
          const raw = res?.values
          if (raw && typeof raw === 'object') {
            if (!resolvedPluginKey && (Object.keys(raw).length > 0 || pluginKey === candidates[candidates.length - 1])) {
              resolvedPluginKey = pluginKey
            }
            if (discovered || Object.keys(raw).length > 0 || pluginKey === candidates[candidates.length - 1]) {
              return raw
            }
          }
        } catch {}
      }
      return null
    }
    const syncPrefs = () => {
      if (pendingSync) return pendingSync
      const getter = window.api?.plugins?.getSettings
      if (prefsStopped || typeof getter !== 'function') return
      pendingSync = readSettings(getter).then((raw) => {
        if (prefsStopped || !raw || typeof raw !== 'object') return
        let changed = false
        for (const key of Object.keys(DEFAULTS)) {
          const val = raw[key] === undefined && key === 'enableNoWorktreeMode' ? raw.noWorktreeMode : raw[key]
          const next = val === undefined ? DEFAULTS[key] : val === true
          if (values[key] !== next) { values[key] = next; changed = true }
        }
        if (changed) notifyPrefs()
      }).catch(() => {}).finally(() => { pendingSync = null })
      return pendingSync
    }
    let exceptions = { blocked: new Set(), allowed: new Set() }
    let pendingExceptions
    const syncExceptions = () => {
      const plugins = window.api?.plugins
      if (prefsStopped || !plugins?.invokeCommand) return
      if (pendingExceptions) return pendingExceptions
      pendingExceptions = Promise.resolve().then(async () => {
        const pluginKey = resolvedPluginKey || await resolvePluginKey()
        if (!pluginKey || prefsStopped) return
        const reply = await plugins.invokeCommand({
          pluginKey, commandId: 'search-cjk-sessions', args: { op: 'worktree-policy' }, timeoutMs: 1500,
        })
        if (prefsStopped || !Array.isArray(reply?.blocked) || !Array.isArray(reply?.allowed)) return
        const next = { blocked: new Set(reply.blocked), allowed: new Set(reply.allowed) }
        if (Object.keys(next).some((key) => next[key].size !== exceptions[key].size ||
            [...next[key]].some((id) => !exceptions[key].has(id)))) {
          exceptions = next
          notifyPrefs()
        }
      }).catch(() => {}).finally(() => { pendingExceptions = null })
      return pendingExceptions
    }
    const onFocus = () => { void syncPrefs(); void syncExceptions() }
    const onVisible = () => { if (document.visibilityState === 'visible') onFocus() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    // 設定画面を開いている間だけ短周期で同期し、普段のチャット中は IPC を叩かない
    const settingsTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && document.querySelector('.settings-view-shell')) {
        void syncPrefs()
        void syncExceptions()
      }
    }, 1200)
    applyRootFlags()
    const initialPrefs = syncPrefs()
    const initialExceptions = Promise.resolve(initialPrefs).then(syncExceptions)
    window.__cuePrefs = {
      rev: PREFS_REV,
      get: getPref,
      pluginKey: () => resolvedPluginKey,
      resolvePluginKey: async () => resolvedPluginKey || await resolvePluginKey(),
      fallbackPluginKeys: () => [...FALLBACK_KEYS],
      sync: syncPrefs,
      ready: initialPrefs,
      exceptionsReady: initialExceptions,
      isProjectWorktreeBlocked: (id) => getPref('enableNoWorktreeMode') ? !exceptions.allowed.has(id) : exceptions.blocked.has(id),
      onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      stop: () => {
        prefsStopped = true
        clearInterval(settingsTimer)
        window.removeEventListener('focus', onFocus)
        document.removeEventListener('visibilitychange', onVisible)
        listeners.clear()
        document.documentElement?.classList.remove('cue-no-hover-actions', 'cue-no-worktree')
      },
    }
  }
  const pref = (key) => key === 'enableNewChatQuickLaunch'
    ? window.__cuePrefs?.get?.(key) === true : window.__cuePrefs?.get?.(key) !== false
  const onPrefChange = (fn) => window.__cuePrefs?.onChange?.(fn) || (() => {})

