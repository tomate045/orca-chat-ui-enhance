// Chat UI Enhance — Orca の画面に読み込まれるスクリプト（index.html の書き換えから読み込む）。
// このファイルは scripts/build.mjs により src/ 配下のモジュールから生成されます。直接編集せず src/ を編集してください。
//   0. プラグイン設定の同期（設定画面で各機能をオン・オフ）
//   1. 配布済み CSS / JS の指紋を確認し、変更されたファイルを読み直す
//   2. ワークツリーの下の会話一覧（「N 個の Agent」）を、起動したときに開いた状態にする
//   3. 自分のメッセージを書き換えてやり直す鉛筆ボタン（送信した時点で巻き戻しを確定する。Claude・Codex のみ）
//   4. 左の一覧に、閉じた会話・ホバークイック操作・会話専用メニューを並べる
//   5. 下の使用量表示を、ラベル・メーター・%・残り時間の形に整える
//   6. 設定の「使用量の表示形式」に、5. 用の書式を入れるボタンを置く
//   7. 起動直後に使用量を 1 回取り直す（Orca が起動時に Codex の使用量を取り損ねるため）
//   8. Chat Prompt Suggest 連携（ゴーストテキスト提案・Tab 確定・設定画面の動的モデル選択）
(() => {
  const __cueRun = (moduleContext) => {
  const VERSION = '2026-12-12.3'

  // 画面の body ができてから動かす（このファイルは <head> の中で読み込まれるため、最初は body がない）
  const whenReady = (fn) => (document.body ? fn() : document.addEventListener('DOMContentLoaded', fn, { once: true }))
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const waitFor = async (check, timeoutMs, intervalMs = 80) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const value = check()
      if (value) return value
      await sleep(intervalMs)
    }
    return null
  }
  const notify = (options) => window.__cue?.toast?.(options)

  const affectsSelector = (records, selector, includeTarget = true) => records.some((record) => {
    const { target, addedNodes, removedNodes } = record
    const element = target.nodeType === 1 ? target : target.parentElement
    if (includeTarget && element?.closest(selector)) return true
    for (const nodes of [addedNodes, removedNodes]) {
      for (const node of nodes) {
        if (node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector))) return true
      }
    }
    return false
  })

  const isLiveOutput = (node) =>
    Boolean(node.closest?.('[data-native-chat-root], [data-terminal-tab-id]'))

  // Observe mounted UI directly. Parent observers see wrapper replacement without
  // receiving the descendant mutations from chat and terminal output.
  const watchMountedTargets = (select, selector, options, onRecords, onChange) => {
    let targets = [], initialized = false, discovering = false, stopped = false
    const content = new MutationObserver((records) => {
      if (!stopped) onRecords(records)
    })
    const attachment = new MutationObserver((records) => {
      if (stopped || !document?.body) return
      const moved = targets.some((el) => !el.isConnected) ||
        records.some(({ removedNodes }) => [...removedNodes].some((node) => targets.some((el) => node.contains(el))))
      if (moved || affectsSelector(records.filter(({ target }) => !isLiveOutput(target)), selector, false)) refresh(moved)
    })
    const refresh = (moved = false) => {
      if (stopped || !document?.body) return
      const selected = select()
      const next = [...new Set(selected.filter((el) => el?.isConnected))]
      const changed = !initialized || next.length !== targets.length || next.some((el, index) => el !== targets[index])
      const discover = !selected[0]?.isConnected
      if (!changed && !moved && discovering === discover) return
      discovering = discover
      attachment.disconnect()
      if (changed) {
        content.disconnect()
        targets = next
        for (const el of targets) content.observe(el, options)
      }
      if (discovering) attachment.observe(document.body, { childList: true, subtree: true })
      else {
        const parents = new Set()
        for (const el of targets) {
          for (let parent = el.parentElement; parent && !parents.has(parent); parent = parent.parentElement) parents.add(parent)
        }
        for (const parent of parents) attachment.observe(parent, { childList: true })
      }
      if (initialized && changed) onChange()
      initialized = true
    }
    refresh()
    return { refresh, disconnect: () => {
      stopped = true
      content.disconnect()
      attachment.disconnect()
    } }
  }

  const fiberPropsOf = (el, match, limit = 25) => {
    if (!el) return null
    const key = Object.keys(el).find((name) => name.startsWith('__reactFiber$'))
    for (let fiber = key && el[key], i = 0; fiber && i < limit; fiber = fiber.return, i++) {
      const props = fiber.memoizedProps
      if (props && match(props)) return props
    }
    return null
  }

  const uiLang = () => {
    const raw = window.__cueHist?.orca?.store?.getState?.()?.settings?.uiLanguage
      || document.documentElement?.lang || ''
    const code = String(raw).trim().toLowerCase()
    if (code && code !== 'auto' && code !== 'system' && code !== 'default') {
      return /(?:^|[/:-])ja(?:[-_]|$)/.test(code) ? 'ja' : 'en'
    }
    if (typeof location !== 'undefined' && (/^(?:about:blank|https:\/\/(?:test\.invalid|orca\.local)(?:\/|$))/.test(location.href))) return 'ja'
    const nav = String(typeof navigator !== 'undefined' ? navigator.language || '' : '').toLowerCase()
    return !nav || nav.startsWith('ja') ? 'ja' : 'en'
  }
  const t = (ja, en) => (uiLang() === 'ja' ? ja : en)

  const isProjectWorktreeBlocked = (repoId) => Boolean(repoId &&
    (window.__cuePrefs?.isProjectWorktreeBlocked?.(repoId) ?? pref('enableNoWorktreeMode')))

  // Pure parsers matching Orca's execution-host / workspace-id formats (avoids importing internal chunks).
  const parseExecutionHost = (value) => {
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    if (!trimmed) return null
    if (trimmed === 'local') return { kind: 'local', id: 'local' }
    const isSsh = trimmed.startsWith('ssh:')
    if (!isSsh && !trimmed.startsWith('runtime:')) return null
    const raw = trimmed.slice(isSsh ? 4 : 8)
    if (!raw || raw.includes('|')) return null
    try {
      const decoded = decodeURIComponent(raw)
      if (!decoded) return null
      return isSsh
        ? { kind: 'ssh', id: `ssh:${raw}`, targetId: decoded }
        : { kind: 'runtime', id: `runtime:${raw}`, environmentId: decoded }
    } catch { return null }
  }
  const parseRowHost = (identity) => {
    if (typeof identity !== 'string') return undefined
    const sep = identity.indexOf('|')
    if (sep <= 0) return undefined
    return parseExecutionHost(identity.slice(0, sep))?.id
  }
  const resolveRuntimeTarget = (hostId) => {
    const host = parseExecutionHost(hostId)
    if (!host || host.id === 'runtime:unresolved-owner') return null
    return host.kind === 'runtime'
      ? { kind: 'environment', environmentId: host.environmentId }
      : { kind: 'local' }
  }
  const workspaceKindOf = (wid) =>
    wid === 'global-floating-terminal' ? 'floating'
      : (typeof wid === 'string' && wid.startsWith('folder:') && wid.length > 7) ? 'folder'
      : 'git-worktree'

  // Pair a mounted card only with the preceding header in its virtual section.
  const syncFlatRepoClasses = (root, state, blocked = isProjectWorktreeBlocked) => {
    const byRepo = new Map(), byWorktree = new Map()
    const headerSelector = '[data-repo-header-id]'
    const rowSelector = '[data-worktree-id][role="option"]'
    const list = root.querySelector('[data-sidebar-projects-list]')
    for (const header of list?.querySelectorAll(headerSelector) ?? []) {
      const repoId = header.dataset.repoHeaderId
      const restricted = blocked(repoId)
      header.classList.toggle('cue-worktree-blocked', restricted)
      const trees = state?.worktreesByRepo?.[repoId]
      if (!restricted || !Array.isArray(trees) || trees.length !== 1 || !trees[0]?.id) continue
      const tree = trees[0]
      const host = tree.hostId || tree.executionHostId || 'local'
      const headerHost = header.getAttribute('data-root-project-header-host')
      if (headerHost && headerHost !== host) continue
      byRepo.set(header, { repoId, tree, wid: tree.id, host, wtRow: null })
    }
    if (byRepo.size) {
      const virtual = [...list.querySelectorAll('[data-worktree-virtual-row]')]
      const ordered = virtual.length ? virtual.sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
        : [...list.querySelectorAll(headerSelector + ', ' + rowSelector)]
      let header, pair, lastIndex
      for (const el of ordered) {
        const index = el.hasAttribute('data-index') ? Number(el.dataset.index) : undefined
        const nextHeader = el.matches(headerSelector) ? el : el.querySelector(headerSelector)
        if (nextHeader || /^(hdr|host):/.test(el.dataset.worktreeVirtualRowKey || '') ||
            (index !== undefined && lastIndex !== undefined && index !== lastIndex + 1)) {
          header = nextHeader
          pair = byRepo.get(header)
        }
        lastIndex = index
        if (!pair || pair.wtRow) continue
        const row = el.matches(rowSelector) ? el : el.querySelector(rowSelector)
        if (row?.dataset.worktreeId !== pair.wid) continue
        const section = row.dataset.worktreeSectionKey
        const headerKey = header.closest('[data-worktree-virtual-row]')?.dataset.worktreeVirtualRowKey
        if (section && headerKey && !headerKey.endsWith(':' + section)) continue
        pair.wtRow = row
        byWorktree.set(row, { ...pair, repoHeader: header })
      }
    }
    for (const el of root.querySelectorAll(headerSelector + '.cue-flat-repo')) {
      if (byRepo.has(el)) continue
      el.classList.remove('cue-flat-repo', 'cue-flat-active')
      delete el.dataset.cueFlatWorktreeId
    }
    for (const el of root.querySelectorAll(rowSelector + '.cue-flat-wt')) {
      if (!byWorktree.has(el)) el.classList.remove('cue-flat-wt')
    }
    for (const [header, { wid, wtRow, host }] of byRepo) {
      header.classList.add('cue-flat-repo')
      header.classList.toggle('cue-flat-active', wtRow?.matches('[aria-current="page"]') ||
        (wid === state?.activeWorktreeId && host === (state.activeWorkspaceExecutionHostId || 'local')))
      if (header.dataset.cueFlatWorktreeId !== wid) header.dataset.cueFlatWorktreeId = wid
    }
    for (const [row] of byWorktree) row.classList.add('cue-flat-wt')
    return { byRepo, byWorktree }
  }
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
  // 3. 自分のメッセージを書き換えてやり直す（Claude・Codex のみ。Orca の巻き戻しに対応したエージェントだけ）
  //    鉛筆を押すと元の文が入力欄に入るだけで、会話はまだ消さない。送信した時点で巻き戻しを確定し、書き換えた文を送る
  //    Orca の「ここに巻き戻す」ボタンは CSS で隠し、裏で使う
  const EDIT_REV = 21
  if (window.__cueEdit?.rev !== EDIT_REV) { whenReady(() => {
    window.__cueEdit?.stop?.()
    const REWIND = 'button:has(> svg.lucide-history), button:has(> svg.lucide-undo-2), button:has(> svg.lucide-undo2)'
    const ITEM = '[data-native-chat-rewind-item]'
    const EDITOR = '[data-native-chat-prompt-editor]'
    const ROOT = '[data-native-chat-root]'
    const COMPOSER = '[data-native-chat-composer-scope]'
    const CHAT = `${ROOT}, ${ITEM}, ${COMPOSER}`
    const EDIT_PARTS = `${CHAT}, ${EDITOR}, svg.lucide-history, svg.lucide-undo-2, svg.lucide-undo2`
    const PENCIL = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil size-3.5" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg>'
    const LABEL = () => t('書き換えてやり直す', 'Edit and resend')
    const editTarget = (item) => {
      const root = item?.closest(ROOT)
      const ed = root?.querySelector(EDITOR)
      const scope = ed?.closest(COMPOSER)
      const key = scope?.dataset.nativeChatComposerScope
      if (!key || !ed.editor?.getJSON || !ed.editor.getText || !ed.editor.commands?.setContent) return null
      const props = fiberPropsOf(item, ({ message }) => message?.id === item.dataset.nativeChatMessageId
        && message?.role === 'user', Infinity)
      // A single text block can be edited without discarding attachments or guessing separators.
      const blocks = props?.message.blocks
      if (blocks?.length !== 1 || blocks[0].type !== 'text' || typeof blocks[0].text !== 'string') return null
      return { root, ed, scope, key, text: blocks[0].text }
    }
    const itemById = (root, id) => [...root.querySelectorAll(ITEM)].find((item) => item.dataset.nativeChatMessageId === id)
    const setText = (ed, text) => {
      const content = text.split('\n').map((line) => line
        ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
        : { type: 'paragraph' })
      ed.editor.commands.setContent({ type: 'doc', content }, true)
      ed.editor.commands.focus('end')
    }
    const plain = (ed) => ed.editor.getText({ blockSeparator: '\n' })

    let edit = null // { id, ed, draft, bar }
    const endEdit = (restore) => {
      if (!edit) return
      const e = edit; edit = null
      e.bar.remove()
      document.querySelectorAll('.cue-editing').forEach((el) => el.classList.remove('cue-editing'))
      if (restore && e.ed.isConnected && e.scope.dataset.nativeChatComposerScope === e.key) e.ed.editor.commands.setContent(e.draft, true)
    }
    const startEdit = (item) => {
      const target = editTarget(item)
      if (!target || committing) return
      const { root, ed, scope, key, text } = target
      endEdit(true)
      const id = item.getAttribute('data-native-chat-message-id')
      const draft = ed.editor.getJSON()
      const bar = document.createElement('div')
      bar.className = 'cue-editbar'
      bar.innerHTML = `<span>${t('送信すると、このメッセージ以降が消えます。', 'Sending will remove this message and later ones.')}</span><button type="button">${t('キャンセル', 'Cancel')}</button>`
      bar.querySelector('button').onclick = () => endEdit(true)
      const box = ed.closest('[class*="rounded"][class*="border"]') || ed.parentElement
      box.parentElement.insertBefore(bar, box)
      item.classList.add('cue-editing')
      edit = { id, ed, draft, bar, root, scope, key }
      setText(ed, text)
    }
    // 送信の確定：巻き戻し → Orca が戻した文を書き換えた文に差し替え → 送信
    let committing = false
    let editStopped = false
    const commit = async () => {
      const e = edit
      if (!e || committing || editStopped) return
      const text = plain(e.ed)
      if (!text.trim()) return
      const samePane = () => e.root.isConnected && e.root.contains(e.scope) && e.scope.contains(e.ed)
        && e.scope.dataset.nativeChatComposerScope === e.key && e.ed.getClientRects().length > 0
      const recover = () => notify({ title: t('編集文を送信できませんでした', 'Could not send edited message'), body: text,
        actions: [{ label: t('編集文をコピー', 'Copy text'), run: () => navigator.clipboard.writeText(text) }] })
      if (!samePane()) { endEdit(false); recover(); return }
      committing = true
      try {
        const item = itemById(e.root, e.id)
        const rw = item && item.querySelector(REWIND)
        if (!rw || !e.root.contains(rw) || rw.disabled || rw.getAttribute('aria-disabled') === 'true') { notify({ title: t('巻き戻せませんでした', 'Could not rewind'), body: t('エージェントが動いている間や、巻き戻しに対応していない会話では使えません。', 'Unavailable while the agent is running or in unsupported chats.') }); return }
        const confirmSelector = '[role="dialog"] button, [role="alertdialog"] button, [data-state="open"] button'
        const existing = new Set([...document.querySelectorAll(confirmSelector)].filter((b) => b.offsetParent !== null))
        rw.click()
        const ok = await waitFor(() => {
          if (editStopped || edit !== e || !samePane() || !item.isConnected) return 'abort'
          return [...document.querySelectorAll(confirmSelector)]
            .find((b) => !existing.has(b)
              && /^(?:巻き戻す|Rewind)$/.test(b.textContent.trim())
              && b.offsetParent !== null
              && !b.disabled
              && b.getAttribute('aria-disabled') !== 'true')
        }, 15000)
        if (editStopped || edit !== e) return
        if (!samePane() || !item.isConnected) { endEdit(false); recover(); return }
        if (!ok || ok === 'abort') { notify({ title: t('巻き戻しを確認できませんでした', 'Could not confirm rewind') }); return }
        ok.click()
        endEdit(false)
        const removed = await waitFor(() => editStopped || !itemById(e.root, e.id) || !samePane(), 15000)
        if (editStopped) return
        if (!removed || !samePane()) { recover(); return }
        const ed = e.ed
        // Orca は巻き戻した元の文を少し遅れて入力欄に戻すので、戻り終わるのを待ってから差し替える
        await waitFor(() => editStopped || plain(ed).trim(), 2500)
        if (editStopped) return
        let last = null, same = 0
        await waitFor(() => { if (editStopped) return true; const v = plain(ed); same = v === last ? same + 1 : 0; last = v; return same >= 4 }, 2500)
        if (editStopped) return
        for (let i = 0; i < 3 && !editStopped && samePane() && plain(ed) !== text; i++) { setText(ed, text); await sleep(150) }
        if (editStopped) return
        if (!samePane() || plain(ed) !== text) { recover(); return }
        const send = [...e.scope.querySelectorAll('button')].find((b) => b.querySelector('svg[class*="arrow-up"]'))
        if (!send || send.disabled) { recover(); return }
        sending = true
        try { send.click() } finally { sending = false }
      } catch {
        if (!editStopped) recover()
      } finally { committing = false }
    }
    let sending = false
    const isSendButton = (el) => {
      const b = el instanceof Element ? el.closest('button') : null
      return b && edit && b.querySelector('svg[class*="arrow-up"]') && b.closest(COMPOSER) === edit.scope ? b : null
    }
    const onKey = (ev) => {
      if (!edit || sending || ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return
      if (!(ev.target instanceof Element) || ev.target.closest(EDITOR) !== edit.ed) return
      ev.preventDefault(); ev.stopImmediatePropagation()
      commit()
    }
    const onClick = (ev) => {
      if (!isSendButton(ev.target)) return
      ev.preventDefault(); ev.stopImmediatePropagation()
      commit()
    }
    const onEsc = (ev) => { if (edit && ev.key === 'Escape' && ev.target instanceof Element && ev.target.closest(EDITOR) === edit.ed) endEdit(true) }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('keydown', onEsc, true)
    document.addEventListener('click', onClick, true)

    const cleanupDom = () => {
      document.querySelectorAll('.cue-edit, .cue-editbar').forEach((el) => el.remove())
      document.querySelectorAll('.cue-editing, .cue-actrow, .cue-time, .cue-rewind-hidden').forEach((el) =>
        el.classList.remove('cue-editing', 'cue-actrow', 'cue-time', 'cue-rewind-hidden'))
    }
    cleanupDom()
    const decorate = () => {
      if (editStopped || !pref('enableEditRewrite')) return
      const roots = [...document.querySelectorAll(ROOT)]
      const panes = roots.length ? roots.filter((root) => !root.closest('[inert], [hidden]')) : [document]
      const rewinds = panes.flatMap((pane) => [...pane.querySelectorAll(ITEM + ' :is(' + REWIND + ')')])
      for (const rewind of rewinds) {
        const row = rewind.parentElement
        const mine = row.querySelectorAll(':scope > .cue-edit')
        for (let i = 1; i < mine.length; i++) mine[i].remove()
        let btn = mine[0] || null
        if (!editTarget(rewind.closest(ITEM))) {
          btn?.remove()
          if (rewind.classList.contains('cue-rewind-hidden')) rewind.classList.remove('cue-rewind-hidden')
          continue
        }
        if (!btn) {
          btn = document.createElement('button')
          btn.type = 'button'
          btn.className = rewind.className + ' cue-edit'
          btn.classList.remove('cue-rewind-hidden')
          const label = LABEL()
          btn.setAttribute('aria-label', label)
          btn.title = label
          btn.innerHTML = PENCIL
          btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation()
            const item = btn.closest(ITEM)
            if (item) startEdit(item)
          })
          // コピーの隣に置く
          let copy = row.querySelector('button:has(> svg.lucide-copy)')
          while (copy && copy.parentElement !== row) copy = copy.parentElement
          if (copy) copy.after(btn); else rewind.before(btn)
        }
        if (!rewind.classList.contains('cue-rewind-hidden')) rewind.classList.add('cue-rewind-hidden')
        // 並びを他メッセージと揃えて「コピー・書き換え・時刻」にする（時刻を末尾へ。並べ替えと余白は CSS）
        if (!row.classList.contains('cue-actrow')) {
          row.classList.add('cue-actrow')
          for (const c of row.children) if (c.tagName !== 'BUTTON' && !c.querySelector('button')) c.classList.add('cue-time')
        }
        const off = rewind.disabled || rewind.getAttribute('aria-disabled') === 'true'
        if (btn.disabled !== off) btn.disabled = off
      }
      if (edit && (!edit.ed.isConnected || !itemById(edit.root, edit.id)) && !committing) endEdit(false) // 別のタブへ移った・会話が変わった
    }
    const affectsEdit = (records) => records.some((record) => {
      const { target, type, attributeName } = record
      if (!target || target.nodeType !== 1) return false
      if (type === 'attributes') {
        if (attributeName === 'disabled' || attributeName === 'aria-disabled') {
          return target.matches(REWIND) && target.closest(ITEM)
        }
        if (attributeName === 'hidden' || attributeName === 'inert') {
          return target.matches(ROOT) || target.querySelector(ROOT)
        }
        return target.closest(CHAT)
      }
      // Text and tool output can stream inside the chat without changing the composer or rewind controls.
      const parts = target.closest(CHAT) ? EDIT_PARTS : CHAT
      return affectsSelector([record], parts, false)
    })
    let frame = null
    const mo = new MutationObserver((records) => {
      if (frame !== null || !pref('enableEditRewrite') || !affectsEdit(records)) return
      frame = requestAnimationFrame(() => { frame = null; decorate() })
    })
    mo.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['disabled', 'aria-disabled', 'data-native-chat-composer-scope', 'data-native-chat-message-id', 'hidden', 'inert'] })
    decorate()
    const unsubEditPref = onPrefChange(() => {
      if (pref('enableEditRewrite')) decorate()
      else {
        try { endEdit(true) } finally { cleanupDom() }
      }
    })
    window.__cueEdit = { rev: EDIT_REV, stop: () => {
      editStopped = true
      unsubEditPref()
      mo.disconnect()
      if (frame !== null) cancelAnimationFrame(frame)
      endEdit(false)
      document.removeEventListener('keydown', onKey, true); document.removeEventListener('keydown', onEsc, true); document.removeEventListener('click', onClick, true)
      cleanupDom()
    } }
  }) }
  // 4. 左の一覧に、閉じた会話も並べる（ChatGPT・Claude のように、開いているタブかどうかに関係なく全部出す）
  //    会話は「ワークツリー + セッション ID」で扱う。題名は表示にだけ使う。
  //      - 会話の一覧：Orca の履歴（window.api.aiVault.listSessions）
  //      - 開いている会話：Orca のストアのタブ（unifiedTabsByWorktree の entityId）
  //      - Orca の行がどの会話か：行の React の paneKey → タブ ID → セッション ID
  //      - 閉じた会話を開く：Orca の「ID で開く」関数（Automations と同じ呼び方）
  //    Orca の中身が見つからないとき（更新で変わったなど）は、題名で照合する旧方式に戻る。
  //    置き場所：
  //      a) Orca の一覧が「見出し + 展開領域」の形 → 展開領域（.compact-agent-expansion-content）の中。開閉は Orca に従う
  //      b) Orca の一覧が行だけの形 → その一覧の中
  //      c) Orca の一覧が無い（開いている会話が 0 件）→ 自前の一覧。開閉は直前の Orca の一覧の状態を引き継ぐ
  //    並びは最後に使った順。開いている会話（Orca の行）も同じ順に並べ替える（CSS の order）
  const HIST_REV = 50
  if (window.__cueHist?.rev !== HIST_REV) { whenReady(() => {
    const previousHistory = window.__cueHist
    previousHistory?.stop?.()
    const store = {
      get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v) } catch (e) { return d } },
      set: (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch (e) {} },
    }
    // 旧名（orcajp:）で保存した値を新しい名前へ移す（ピン留め・アーカイブ・折りたたみ・既読など）
    try {
      const legacyPrefix = 'orca' + 'jp:'
      for (const k of Object.keys(localStorage)) {
        if (!k.startsWith(legacyPrefix)) continue
        const nk = 'cue:' + k.slice(legacyPrefix.length)
        if (localStorage.getItem(nk) == null) localStorage.setItem(nk, localStorage.getItem(k))
        localStorage.removeItem(k)
      }
    } catch (e) {}

    const sessionsByWt = new Map() // worktree id -> [{ id, title, agent, at, ss }]（新しい順。ss は Orca の structuredSession）
    // サービスの印（svg）。タブ 0 件で起動しても出せるよう覚えておく
    const ICON_KEY = 'cue:agent-icons'
    const icons = new Map(Object.entries(store.get(ICON_KEY, {})))
    const iconKey = (a) => (a === 'opencode2' ? 'opencode' : a)
    const FOLD_KEY = 'cue:worktree-folds'
    const previousFolds = store.get(FOLD_KEY, null)
    const folded = new Set(previousFolds ?? [
      ...store.get('cue:collapsed-agent-lists', []), ...store.get('cue:hist-collapsed', []),
    ])
    const saveFolded = () => store.set(FOLD_KEY, [...folded])
    if (previousFolds === null) saveFolded()
    const requestedFold = new WeakMap()
    const SUMMARY = '.compact-agent-summary-button[aria-expanded]'


    const WT_SEL = '[data-sidebar-projects-list] [data-worktree-id][role="option"]'
    const ROW_SEL = '[data-workspace-agent-row]'
    const TAB_PREFIX = 'structured-agent-session-'
    const ago = (t) => {
      const s = Math.max(0, (Date.now() - t) / 1000)
      return s < 60 ? 'now' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : Math.floor(s / 86400) + 'd'
    }
    const wtPath = (id) => id.split('::').slice(1).join('::')
    const titleOf = (row) => (row.querySelector('.truncate > span:first-child') || row.querySelector('.truncate') || row).textContent.trim()
    const setText = (el, v) => { if (el && el.textContent !== v) el.textContent = v }
    const setOrder = (el, v) => { if (el.style.order !== v) el.style.order = v }
    const originalOrders = new Map()
    const setOpenOrder = (item, order) => {
      if (item.style.order === order) return
      if (!originalOrders.has(item)) originalOrders.set(item, item.style.order)
      setOrder(item, order)
    }

    // Orca の modulepreload から、チャンクのハッシュや短縮 export 名に依存せず探す。
    const pickUniqueExport = (modules, pred) => {
      const hits = new Set()
      for (const m of modules) {
        for (const v of Object.values(m)) {
          try { if (pred(v)) hits.add(v) } catch {}
        }
      }
      return hits.size === 1 ? hits.values().next().value : null
    }
    const pickUnique = (modules, pred) => pickUniqueExport(modules, (v) =>
      typeof v === 'function' && pred(v, Function.prototype.toString.call(v)))
    const pickStore = (modules) => pickUniqueExport(modules, (v) =>
      typeof v?.getState === 'function' && 'unifiedTabsByWorktree' in v.getState())
    const isHistoryOpener = (v, s) =>
      v.length === 2 && /kind\s*:\s*[`'"]history[`'"]/.test(s) && /\bstructuredSession\s*:/.test(s)
    const isCapabilityCheck = (v, s) =>
      v.length >= 2 && /\{\s*supported\s*:/.test(s) && /\[0\]/.test(s) && !/\bruntimeId\s*:/.test(s)
    const isSessionRpc = (v, s) => v.length === 3 && /agentSession\.rewind/.test(s) && /timeoutMs/.test(s)
    const isCurrentRevision = (v, s) =>
      v.length === 1 && /\.revision\b/.test(s) && /kind\s*:\s*[`'"]environment[`'"]/.test(s) && /\benvironmentId\s*:/.test(s)
    const resolveSessionAdapter = (rpcMods, repoMods) => ({
      currentRevision: pickUnique(rpcMods, isCurrentRevision),
      matchRevision: pickUnique(rpcMods, (v, s) => v.length === 2 && /\bnew Set\b/.test(s) && /for\s*\(\s*;[^;]*\.has\([^;]*&&\s*![\w$]+\.has\(/.test(s) && /\.add\(/.test(s) && /\.get\(/.test(s)) || pickUnique(rpcMods, (v, s) => v.length === 2 && /\bnew Set\b/.test(s) && /\.has\(/.test(s) && /\.add\(/.test(s)),
      hasCapability: pickUnique(rpcMods, isCapabilityCheck),
      callRpc: pickUnique(repoMods, isSessionRpc),
    })
    const buildSessionOps = (adapter) => {
      if (!adapter || ['currentRevision', 'matchRevision', 'hasCapability', 'callRpc'].some((k) => typeof adapter[k] !== 'function')) {
        return { deleteSession: null, renameSession: null }
      }
      const resolveTarget = typeof adapter.resolveTarget === 'function' ? adapter.resolveTarget : resolveRuntimeTarget
      const resolveRemoteOptions = async (target, session, capability) => {
        if (target.kind !== 'environment') return undefined
        const environmentId = target.environmentId
        const revision = session.pairingRevision === undefined
          ? adapter.currentRevision(environmentId) : adapter.matchRevision(environmentId, session.pairingRevision)
        if (revision === undefined) throw new Error('host-unavailable')
        if (capability && !await adapter.hasCapability(environmentId, capability)) throw new Error('host-unavailable')
        return { expectedEnvironmentPairingRevision: revision }
      }
      return {
        deleteSession: async (session) => {
          if (!session?.id || !session?.hostId) throw new Error('host-unavailable')
          const target = resolveTarget(session.hostId)
          if (!target) throw new Error('host-unavailable')
          const options = await resolveRemoteOptions(target, session, 'agentSession.delete.v1')
          return adapter.callRpc(target, 'agentSession.delete', { sessionId: session.id }, options)
        },
        renameSession: async (session, name) => {
          const trimmed = typeof name === 'string' ? name.trim() : ''
          if (!trimmed) throw new Error('empty-name')
          if (!session?.id || !session?.hostId) throw new Error('host-unavailable')
          const target = resolveTarget(session.hostId)
          if (!target) throw new Error('host-unavailable')
          const options = await resolveRemoteOptions(target, session, null)
          return adapter.callRpc(target, 'agentSession.rename', { sessionId: session.id, name: trimmed }, options)
        },
      }
    }
    const importAll = async (urls) => (await Promise.all(urls.map((u) => import(u).catch(() => null)))).filter(Boolean)
    const orca = { store: null, open: null, deleteSession: null, renameSession: null }
    const diagnostics = {
      mode: 'pending',
      store: false,
      open: false,
      currentRevision: false,
      matchRevision: false,
      hasCapability: false,
      callRpc: false,
      missing: [],
    }
    const updateDiagnostics = (adapter, warnOnMissing) => {
      diagnostics.store = !!orca.store
      diagnostics.open = typeof orca.open === 'function'
      const hasDirectOps = typeof orca.deleteSession === 'function' || typeof orca.renameSession === 'function'
      diagnostics.currentRevision = typeof adapter?.currentRevision === 'function' || hasDirectOps
      diagnostics.matchRevision = typeof adapter?.matchRevision === 'function' || hasDirectOps
      diagnostics.hasCapability = typeof adapter?.hasCapability === 'function' || hasDirectOps
      diagnostics.callRpc = typeof adapter?.callRpc === 'function' || hasDirectOps
      diagnostics.mode = diagnostics.store ? 'id' : 'fallback'
      diagnostics.missing = ['store', 'open', 'currentRevision', 'matchRevision', 'hasCapability', 'callRpc'].filter((k) => !diagnostics[k])
      if (warnOnMissing && diagnostics.missing.length > 0) {
        console.warn('[Chat UI Enhance] loadOrca missing:', diagnostics.missing.join(', '))
        notify({
          key: 'cue-missing-left-column',
          title: t('Chat UI Enhance: 一部の内部フックが未接続です', 'Chat UI Enhance: Some Orca hooks are missing'),
          body: `left-column: ${diagnostics.missing.join(', ')}`,
          autoCloseMs: 8000,
        })
      }
    }
    const loadOrca = async () => {
      let adapter = null
      if (window.__cueTestOrca) {
        Object.assign(orca, window.__cueTestOrca)
        if (window.__cueTestOrca.deleteAdapter) {
          adapter = window.__cueTestOrca.deleteAdapter
          Object.assign(orca, buildSessionOps(adapter))
        }
        updateDiagnostics(adapter, false)
        return
      }
      const hrefs = [...document.querySelectorAll('link[rel="modulepreload"]')].map((l) => l.href)
      const load = (pattern) => importAll(hrefs.filter((href) => pattern.test(href)))
      const loadOr = async (primary, fallback) => {
        const mods = await load(primary)
        return mods.length ? mods : load(fallback)
      }
      const [storeMods, openMods, rpcMods, repoMods] = await Promise.all([
        loadOr(/\/store-(?!patch-)[^/]+\.js$/, /\/client-[^/]+\.js$/),
        loadOr(/\/open-existing-structured-session-[^/]+\.js$/, /\/App-[^/]+\.js$/),
        loadOr(/\/runtime-rpc-call-(?!queue-)[^/]+\.js$/, /\/client-[^/]+\.js$/),
        loadOr(/\/repo-removal-[^/]+\.js$/, /\/client-[^/]+\.js$/),
      ])
      orca.store = pickStore(storeMods)
      orca.open = pickUnique(openMods, isHistoryOpener)
      adapter = resolveSessionAdapter(rpcMods, repoMods)
      Object.assign(orca, buildSessionOps(adapter))
      updateDiagnostics(adapter, hrefs.length > 0)
    }
    // 開いている会話タブ（tab id -> { sid, wid }）
    const agentTabs = (tabGroups = readOrcaState()?.unifiedTabsByWorktree) => {
      const m = new Map()
      for (const [wid, list] of Object.entries(tabGroups || {})) {
        if (!Array.isArray(list)) continue
        for (const t of list) if (t && t.contentType === 'agent-session' && t.entityId) m.set(t.id, { sid: t.entityId, wid: t.worktreeId || wid })
      }
      return m
    }
    const readOrcaState = () => {
      try { return orca.store?.getState?.() } catch { return undefined }
    }
    const paneKeyOf = (el) => fiberPropsOf(el, (p) => typeof p.paneKey === 'string', 40)?.paneKey ?? null
    // Orca の行 → { sid, wid }（分からなければ null）
    const sessionIdOfRow = (row, tabs) => {
      const pk = paneKeyOf(row)
      if (!pk) return null
      return tabs.get(pk.slice(0, pk.lastIndexOf(':'))) || tabs.get(pk) || null
    }
    const idMode = () => !!orca.store

    // ---- 履歴を取る（取得中に来た変化は覚えておき、終わったらもう一度取る）----
    let historyStopped = false, historyReady = false
    let historyGeneration = 0
    const historyActive = () => historyReady && !historyStopped && pref('enableLeftHistory')
    let fetching = false, again = false
    let workerSessionIds = new Set()
    const worktreeIds = () => [...new Set([...document.querySelectorAll(WT_SEL)].map((e) => e.dataset.worktreeId))]
    const refreshWorkerSessions = async (isCurrent) => {
      const plugins = window.api?.plugins
      const prefs = window.__cuePrefs
      const run = typeof plugins?.runCommand === 'function'
      if ((!run && typeof plugins?.invokeCommand !== 'function') || !prefs?.resolvePluginKey) return
      let timer, expired = false
      const request = async () => {
        const key = await prefs.resolvePluginKey()
        if (!key || expired || !isCurrent()) return
        const args = { op: 'list-worker-sessions' }
        return run ? plugins.runCommand(key, 'search-cjk-sessions', args)
          : plugins.invokeCommand({ pluginKey: key, commandId: 'search-cjk-sessions', args, timeoutMs: 3000 })
      }
      try {
        const result = await Promise.race([request(), new Promise((resolve) => { timer = setTimeout(resolve, 3000) })])
        if (isCurrent() && result?.ok && Array.isArray(result.sessionIds)) {
          workerSessionIds = new Set(result.sessionIds.filter((id) => typeof id === 'string'))
        }
      } catch {} finally {
        expired = true
        clearTimeout(timer)
      }
    }
    const fetchAll = async () => {
      const api = window.api?.aiVault
      if (!historyActive() || !api || document.visibilityState !== 'visible') return
      if (fetching) { again = true; return }
      const generation = historyGeneration
      const isCurrent = () => historyActive() && generation === historyGeneration
      fetching = true; again = false
      try {
        await refreshWorkerSessions(isCurrent)
        for (const id of worktreeIds().filter((id) => id?.includes('::'))) {
          if (!isCurrent() || document.visibilityState !== 'visible') break
          try {
            const r = await api.listSessions({ limit: 200, scopePaths: [wtPath(id)], includeAntigravityIdeSessions: false })
            if (!isCurrent()) break
            const list = (r.sessions || []).filter((x) => x.structuredSession?.workspaceId === id &&
              !workerSessionIds.has(x.structuredSession.sessionId))
              .map((x) => ({ id: x.structuredSession.sessionId, title: (x.title || '').trim(), agent: x.agent, hostId: x.executionHostId, pairingRevision: x.hostPairingRevision, at: Date.parse(x.updatedAt || x.modifiedAt || x.createdAt) || 0, ss: x.structuredSession }))
              .filter((x) => x.title)
              .sort((a, b) => b.at - a.at)
            sessionsByWt.set(id, list)
          } catch (e) {}
        }
      } finally {
        fetching = false
        if (isCurrent()) render()
        if (again) void fetchAll()
      }
    }
    let fetchTimer = null
    const scheduleFetch = (delay) => {
      if (!historyActive()) return
      clearTimeout(fetchTimer)
      fetchTimer = setTimeout(() => { fetchTimer = null; void fetchAll() }, delay)
    }

    // ---- 閉じた会話の行（Orca の行と同じ形を自前で組む。Orca の行は複製しない）----
    // 行を包む div の class は、同じ一覧にある Orca の行に合わせる（字下げを揃えるため）。0 件のとき用に覚えておく
    const WRAP_KEY = 'cue:agent-row-wrap'
    let wrapClass = store.get(WRAP_KEY, 'min-w-0 ms-2')
    const makeRow = (s) => {
      const item = document.createElement('div')
      item.className = (wrapClass ? wrapClass + ' ' : '') + 'cue-closed-row'
      item.dataset.session = s.id
      item.innerHTML = '<div class="compact-agent-row agent-disclosure-row group/compact-agent-row min-w-0 cursor-pointer rounded-sm px-1 text-[11px] leading-none text-muted-foreground worktree-agent-row-hover flex h-6 items-center gap-1" data-workspace-agent-row="">'
        + '<span class="inline-flex shrink-0 items-center justify-center cue-dot"></span>'
        + '<span class="inline-flex shrink-0 cue-icon"></span>'
        + '<span class="min-w-0 flex-1 truncate"><span class="font-normal text-muted-foreground"></span></span>'
        + '<span class="shrink-0 text-[10px] tabular-nums text-muted-foreground/60"></span></div>'
      return item
    }
    const fillRow = (item, s, order) => {
      const r = item.firstElementChild
      setText(r.querySelector('.truncate > span'), s.title)
      if (r.title !== s.title) r.title = s.title
      setText(r.querySelector('.tabular-nums'), ago(s.at))
      const ic = r.querySelector('.cue-icon')
      const markup = icons.get(iconKey(s.agent)) || icons.get(s.agent)
      if (markup && ic.dataset.agent !== s.agent) { ic.innerHTML = markup; ic.dataset.agent = s.agent }
      setOrder(item, String(order))
    }

    // ---- ピン留め・アーカイブ・日付区切り・折りたたみ・異常終了ドットの既読管理 ----
    const PIN_KEY = 'cue:pinned-sessions'
    const pinnedSet = new Set(store.get(PIN_KEY, []))
    const pinKey = (wid, sid) => `${wid}::${sid}`
    const isPinned = (wid, sid) => pinnedSet.has(pinKey(wid, sid))
    const togglePin = (wid, sid) => {
      const k = pinKey(wid, sid)
      if (pinnedSet.has(k)) pinnedSet.delete(k); else pinnedSet.add(k)
      store.set(PIN_KEY, [...pinnedSet])
      render()
    }
    const ARCHIVE_KEY = 'cue:archived-sessions'
    const archivedSet = new Set(store.get(ARCHIVE_KEY, []))
    const archiveKey = (wid, sid) => `${wid}::${sid}`
    const isArchived = (wid, sid) => archivedSet.has(archiveKey(wid, sid))
    // 起動時は必ず閉じた状態から始めるため、アーカイブ枠の展開状態はメモリ内のみに保持する
    const expandedArchiveWts = new Set()
    const isArchiveExpanded = (wid) => expandedArchiveWts.has(wid)
    const toggleArchiveExpand = (wid) => {
      if (expandedArchiveWts.has(wid)) expandedArchiveWts.delete(wid); else expandedArchiveWts.add(wid)
      render()
    }
    const justArchived = new Map()
    const isJustArchived = (k) => {
      const at = justArchived.get(k)
      if (!at) return false
      if (Date.now() - at > 3000) { justArchived.delete(k); return false }
      return true
    }
    const unarchiveSession = (wid, sid, opts = {}) => {
      const k = archiveKey(wid, sid)
      justArchived.delete(k)
      if (!archivedSet.delete(k) && !opts.restorePin) return
      store.set(ARCHIVE_KEY, [...archivedSet])
      if (opts.restorePin) {
        pinnedSet.add(pinKey(wid, sid))
        store.set(PIN_KEY, [...pinnedSet])
      }
      render()
    }
    const archiveSession = (wid, sid, openTabId) => {
      if (!wid || !sid) return
      const k = archiveKey(wid, sid)
      archivedSet.add(k)
      store.set(ARCHIVE_KEY, [...archivedSet])
      const pk = pinKey(wid, sid)
      const wasPinned = pinnedSet.delete(pk)
      if (wasPinned) store.set(PIN_KEY, [...pinnedSet])
      if (openTabId) {
        justArchived.set(k, Date.now())
        closeSessionTab(openTabId)
      }
      render()
      notify({
        title: t('アーカイブしました', 'Archived'),
        compact: true,
        autoCloseMs: 5000,
        actions: [{
          label: t('元に戻す', 'Undo'),
          primary: true,
          run: () => { unarchiveSession(wid, sid, { restorePin: wasPinned }) },
        }],
      })
    }
    const FOLD_BUCKET_KEY = 'cue:folded-buckets'
    const foldedBuckets = new Set(store.get(FOLD_BUCKET_KEY, []))
    const bucketFoldKey = (wid, bucket) => `${wid}::${bucket}`
    const isBucketFolded = (wid, bucket) => foldedBuckets.has(bucketFoldKey(wid, bucket))
    const toggleBucketFold = (wid, bucket) => {
      const k = bucketFoldKey(wid, bucket)
      if (foldedBuckets.has(k)) foldedBuckets.delete(k); else foldedBuckets.add(k)
      store.set(FOLD_BUCKET_KEY, [...foldedBuckets])
      render()
    }
    const BUCKET_EN = { 'ピン留め': 'Pinned', '今日': 'Today', '昨日': 'Yesterday', '7 日以内': 'Previous 7 days', '30 日以内': 'Previous 30 days', 'それ以前': 'Older' }
    const bucketLabel = (bucket) => (uiLang() === 'ja' ? bucket : (BUCKET_EN[bucket] || bucket))
    const dateBucket = (at, todayStart) => {
      if (!at) return 'それ以前'
      const day = 86400000
      if (at >= todayStart) return '今日'
      if (at >= todayStart - day) return '昨日'
      if (at >= todayStart - 7 * day) return '7 日以内'
      if (at >= todayStart - 30 * day) return '30 日以内'
      return 'それ以前'
    }
    const SEEN_KEY = 'cue:seen-status'
    const DISMISSABLE_STATES = new Set(['failed', 'interrupted', 'unconfirmed', 'unverifiable'])
    const DOM_STATE_MAP = new Map([
      ['完了', 'done'], ['処理完了', 'done'], ['Done', 'done'], ['Completed', 'done'],
      ['失敗', 'failed'], ['Failed', 'failed'],
      ['中断', 'interrupted'], ['Interrupted', 'interrupted'],
      ['Couldn’t confirm', 'unconfirmed'], ["Couldn't confirm", 'unconfirmed'],
      ['No recent update', 'unverifiable'],
    ])
    const seenStatus = store.get(SEEN_KEY, {})
    const saveSeenStatus = () => {
      const entries = Object.entries(seenStatus)
      if (entries.length > 200) {
        entries.sort((a, b) => (b[1]?.savedAt || 0) - (a[1]?.savedAt || 0))
        for (const [k] of entries.slice(200)) delete seenStatus[k]
      }
      store.set(SEEN_KEY, seenStatus)
    }
    const recentlyReopened = new Map()
    const isRecentlyReopened = (sid) => {
      const at = recentlyReopened.get(sid)
      if (!at) return false
      if (Date.now() - at > 4000) { recentlyReopened.delete(sid); return false }
      return true
    }
    const rowStatusInfo = (row, tabs) => {
      const pk = paneKeyOf(row)
      const tab = pk ? (tabs?.get(pk.slice(0, pk.lastIndexOf(':'))) || tabs?.get(pk) || null) : null
      if (!tab?.sid) return null
      let state = null, unread = false, stamp = null, queued = false
      const dot = row.querySelector(':scope > span.inline-flex:first-child')
      const dotProps = fiberPropsOf(dot, (p) => typeof p.state === 'string', 10)
      if (dotProps) {
        state = dotProps.state
        unread = !!dotProps.unread
      }
      const rowProps = fiberPropsOf(row, (p) => p.row?.entry || (p.paneKey && p.entry), 25)
      const rowModel = rowProps?.row || rowProps
      if (rowModel) {
        if (!state && typeof rowModel.state === 'string') state = rowModel.state
        const e = rowModel.entry
        if (e) {
          stamp = e.stateStartedAt ?? e.updatedAt ?? stamp
          if (e.queuedMessageCount > 0 || e.pendingQueueCount > 0 || e.rateLimitRetryAt) queued = true
        }
      }
      try {
        const st = orca.store?.getState?.()
        const entry = (pk && st?.agentStatusByPaneKey?.get?.(pk)) || st?.agentStatusByPaneKey?.get?.(TAB_PREFIX + tab.sid)
        if (entry) {
          if (!state) state = entry.state || entry.payload?.state || null
          if (stamp === null) stamp = entry.stateStartedAt ?? entry.mainAgent?.stateStartedAt ?? entry.payload?.mainAgent?.stateStartedAt ?? entry.updatedAt ?? entry.timing?.updatedAt ?? null
          if (entry.queuedMessageCount > 0 || entry.pendingQueueCount > 0 || entry.rateLimitRetryAt) queued = true
        }
      } catch {}
      if (!state && dot) {
        const label = dot.getAttribute('aria-label') || dot.querySelector('[aria-label]')?.getAttribute('aria-label') || ''
        if (DOM_STATE_MAP.has(label)) state = DOM_STATE_MAP.get(label)
        else if (/完了|Done|Completed/.test(label)) { state = 'done'; unread = /未読|Unread/.test(label) }
      }
      if (!state) return null
      return { sid: tab.sid, state, unread, stamp: stamp ?? 0, queued }
    }
    const markStatusSeen = (info) => {
      if (!info || info.queued || !DISMISSABLE_STATES.has(info.state)) return
      const cur = seenStatus[info.sid]
      if (cur && cur.state === info.state && cur.stamp === info.stamp) return
      seenStatus[info.sid] = { state: info.state, stamp: info.stamp, savedAt: Date.now() }
      saveSeenStatus()
    }
    const shouldHideDot = (info, focused) => {
      if (!info || info.queued) return false
      if (info.state === 'done') return !info.unread || focused || isRecentlyReopened(info.sid)
      if (!pref('enableStatusDismiss') || !DISMISSABLE_STATES.has(info.state)) return false
      const cur = seenStatus[info.sid]
      return !!(cur && cur.state === info.state && cur.stamp === info.stamp)
    }
    let lastFocusedSid = null

    // ---- 置き場所 ----
    // Orca の一覧 → { box, expanded }。box は閉じた会話の行を入れる入れ物（null なら入れない）
    const placeOf = (list) => {
      const panel = [...list.children].find((c) => c.classList.contains('compact-agent-summary-panel'))
      if (panel) {
        const btn = panel.querySelector(SUMMARY)
        const expanded = btn ? btn.getAttribute('aria-expanded') === 'true' : true
        const grid = [...panel.children].find((c) => c.classList.contains('compact-agent-expansion-grid'))
        const content = grid && grid.querySelector(':scope > div > .compact-agent-expansion-content')
        return { box: content || null, expanded, btn } // 一度も開いていなければ展開領域が無い → 入れない
      }
      return { box: list, expanded: true }
    }
    // 入れ物の中の Orca の行（直下の子 1 つ = 1 件。中の最初の行がその会話）
    const orcaItemsOf = (box) => [...box.children].filter((c) => !c.classList.contains('cue-closed-row') && !c.classList.contains('cue-date-sep'))
      .map((c) => ({ item: c, row: c.matches(ROW_SEL) ? c : c.querySelector(ROW_SEL) })).filter((x) => x.row)

    const cleanupDom = (clearLegacyOrder = false) => {
      cancelModal?.()
      closeMenu()
      document.querySelectorAll('.cue-closed-row, .cue-date-sep, .cue-hist-own, .cue-history-menu, .cue-confirm, .cue-row-actions').forEach((el) => el.remove())
      const classes = ['cue-flat-folded', 'cue-own-fold', 'cue-own-folded', 'cue-flat-repo', 'cue-flat-wt', 'cue-flat-active', 'cue-worktree-blocked',
        'cue-pinned', 'cue-status-seen', 'cue-status-shown', 'cue-bucket-hidden', 'cue-archived-hidden', 'cue-menu-open']
      for (const el of document.querySelectorAll(classes.map((name) => '.' + name).join(', '))) {
        el.classList.remove(...classes)
        delete el.dataset.cueFlatWorktreeId
      }
      for (const [item, order] of originalOrders) setOrder(item, order)
      originalOrders.clear()
      if (!clearLegacyOrder) return
      for (const wt of document.querySelectorAll(WT_SEL)) {
        const list = wt.querySelector('[data-compact-agent-list]')
        const box = list && placeOf(list).box
        if (box) for (const { item } of orcaItemsOf(box)) setOrder(item, '')
      }
    }

    // ---- 描く（何度呼んでも同じ結果。変わったところだけ触る）----
    const render = () => {
      if (!historyActive()) return
      for (const [item, order] of originalOrders) {
        if (item.isConnected) continue
        setOrder(item, order)
        originalOrders.delete(item)
      }
      let iconsChanged = false
      for (const el of document.querySelectorAll('[data-agent-icon]')) {
        const k = el.getAttribute('data-agent-icon')
        if (k && !icons.has(k) && el.querySelector('svg, img')) {
          icons.set(k, el.innerHTML)
          iconsChanged = true
        }
      }
      if (iconsChanged) store.set(ICON_KEY, Object.fromEntries(icons))
      const tabs = idMode() ? agentTabs() : null
      const nowDate = new Date()
      const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime()
      let currentFocusedSid = null
      syncFlatRepoClasses(document, orca.store?.getState?.())

      for (const wt of document.querySelectorAll(WT_SEL)) {
        const wid = wt.getAttribute('data-worktree-id')
        const isFlat = wt.classList.contains('cue-flat-wt')
        const sessions = sessionsByWt.get(wid)
        const card = wt.querySelector('[data-worktree-card-surface]')
        const orcaList = wt.querySelector('[data-compact-agent-list]')
        let own = wt.querySelector('.cue-hist-own')

        let box = null
        let customFold = false
        if (orcaList) {
          if (own) { own.remove(); own = null }
          const p = placeOf(orcaList)
          const desired = isFlat ? false : folded.has(wid)
          if (p.btn) {
            if (p.expanded !== desired) requestedFold.delete(p.btn)
            else if (requestedFold.get(p.btn) !== desired) {
              requestedFold.set(p.btn, desired)
              p.btn.click()
            }
          }
          customFold = !isFlat && !p.btn
          orcaList.classList.toggle('cue-flat-folded', customFold && desired)
          box = p.box
          if (box) box.querySelectorAll(':scope > .cue-closed-row, :scope > .cue-date-sep').forEach((r) => { if (!sessions) r.remove() })
          orcaList.querySelectorAll('.cue-closed-row, .cue-date-sep').forEach((r) => { if (r.parentElement !== box) r.remove() })
        } else if (sessions && sessions.length) {
          if (!own) {
            const head = wt.querySelector('[data-worktree-card-hover-trigger]')
            own = document.createElement('div')
            own.className = 'cue-hist-own flex flex-col gap-0.5 -mt-1'
            own.setAttribute('role', 'tree')
            // Orca の一覧と同じく、押したときに見出し（ワークツリーの選択・ドラッグ）へ伝わらないようにする
            for (const ev of ['pointerdown', 'mousedown', 'click', 'dblclick']) own.addEventListener(ev, (e) => e.stopPropagation())
            ;((head && head.parentElement) || wt).appendChild(own)
          }
          const ownHidden = isFlat ? false : folded.has(wid)
          if (own.hidden !== ownHidden) own.hidden = ownHidden
          box = own
          customFold = !isFlat
        } else if (own) { own.remove(); own = null } // 開いている会話も履歴も 0 件 → 何も置かない
        card?.classList.toggle('cue-own-fold', customFold)
        card?.classList.toggle('cue-own-folded', customFold && folded.has(wid))
        if (!sessions || !box) continue

        // Orca 本体の履歴から再度開かれたアーカイブ会話は自動で解除する（直前にアーカイブしてタブ閉じ待ちのものは除く）
        const openIds = new Set()
        if (tabs) {
          let archivedChanged = false
          for (const t of tabs.values()) {
            if (t.wid !== wid) continue
            openIds.add(t.sid)
            const ak = archiveKey(wid, t.sid)
            if (archivedSet.has(ak) && !isJustArchived(ak)) {
              archivedSet.delete(ak)
              archivedChanged = true
            }
          }
          if (archivedChanged) store.set(ARCHIVE_KEY, [...archivedSet])
        }
        const activeSessions = []
        const archivedSessions = []
        for (const s of sessions) {
          if (workerSessionIds.has(s.id)) continue
          const ak = archiveKey(wid, s.id)
          if (archivedSet.has(ak)) {
            if (!openIds.has(s.id)) justArchived.delete(ak)
            archivedSessions.push(s)
          } else {
            activeSessions.push(s)
          }
        }

        // ピン留めを先頭に並べ、日付区切りを計算する（ピン留めがあるとき、または 4 件以上かつ 2 期間以上のときに出す）
        const pinnedList = [], unpinnedList = []
        for (const s of activeSessions) (isPinned(wid, s.id) ? pinnedList : unpinnedList).push(s)
        const ordered = [...pinnedList, ...unpinnedList]
        const bucketStarts = []
        const bucketOfSid = new Map()
        const bucketCounts = new Map()
        const allowDividers = pref('enableDateDividers')
        if (allowDividers) {
          if (pinnedList.length) {
            bucketStarts.push(['ピン留め', 0])
            bucketCounts.set('ピン留め', pinnedList.length)
            for (const s of pinnedList) bucketOfSid.set(s.id, 'ピン留め')
            let prevBucket = null
            unpinnedList.forEach((s, j) => {
              const b = dateBucket(s.at, todayStart)
              bucketOfSid.set(s.id, b)
              bucketCounts.set(b, (bucketCounts.get(b) || 0) + 1)
              if (b !== prevBucket) { bucketStarts.push([b, pinnedList.length + j]); prevBucket = b }
            })
          } else if (ordered.length >= 4) {
            let prevBucket = null
            ordered.forEach((s, i) => {
              const b = dateBucket(s.at, todayStart)
              bucketOfSid.set(s.id, b)
              bucketCounts.set(b, (bucketCounts.get(b) || 0) + 1)
              if (b !== prevBucket) { bucketStarts.push([b, i]); prevBucket = b }
            })
          }
        }
        const useDateSeps = allowDividers && (pinnedList.length > 0 ? (unpinnedList.length > 0 || bucketStarts.length >= 1) : bucketStarts.length >= 2)
        const orderFor = (idx) => (idx < 0 ? '-1' : String(useDateSeps ? idx * 2 + 1 : idx))

        // 開いている会話（Orca の行）を特定して、同じ順に並べ替える
        const rank = new Map(ordered.map((s, i) => [s.id, i]))
        const items = orcaItemsOf(box)
        if (items.length) {
          const wc = items[0].item.matches(ROW_SEL) ? '' : items[0].item.className.trim()
          if (wc !== wrapClass) {
            wrapClass = wc; store.set(WRAP_KEY, wc)
            for (const r of box.querySelectorAll(':scope > .cue-closed-row')) r.className = (wc ? wc + ' ' : '') + 'cue-closed-row' + (r.classList.contains('cue-archived-row') ? ' cue-archived-row' : '')
          }
        }
        const canCloseTabs = (() => {
          try {
            const st = orca.store?.getState?.()
            return typeof st?.closeUnifiedTab === 'function' || typeof st?.closeTab === 'function'
          } catch { return false }
        })()
        const uniqueSessionIds = new Set()
        const idCounts = new Map()
        for (const s of sessions) idCounts.set(s.id, (idCounts.get(s.id) || 0) + 1)
        for (const [id, c] of idCounts) if (c === 1) uniqueSessionIds.add(id)
        let want
        if (tabs) {
          for (const { item, row } of items) {
            const t = sessionIdOfRow(row, tabs)
            const archived = !!(t?.sid && isArchived(wid, t.sid))
            if (item.classList.contains('cue-archived-hidden') !== archived) item.classList.toggle('cue-archived-hidden', archived)
            setOpenOrder(item, orderFor(t && rank.has(t.sid) ? rank.get(t.sid) : -1))
            const pinned = !!(t?.sid && !archived && isPinned(wid, t.sid))
            if (row.classList.contains('cue-pinned') !== pinned) row.classList.toggle('cue-pinned', pinned)
            const focused = row.getAttribute('data-focused-agent-pane') === 'true'
            if (focused && t?.sid) currentFocusedSid = t.sid
            const b = t?.sid ? bucketOfSid.get(t.sid) : null
            const bucketHidden = !!(useDateSeps && b && !focused && isBucketFolded(wid, b))
            if (item.classList.contains('cue-bucket-hidden') !== bucketHidden) item.classList.toggle('cue-bucket-hidden', bucketHidden)
            const info = rowStatusInfo(row, tabs)
            if (info && focused && t?.sid && (t.sid !== lastFocusedSid || isRecentlyReopened(t.sid))) markStatusSeen(info)
            const hideDot = shouldHideDot(info, focused)
            if (row.classList.contains('cue-status-seen') !== hideDot) row.classList.toggle('cue-status-seen', hideDot)
            // 作業中などの印が見えている行: 印をサービスの印の列に置き、題名の位置を他の行とそろえる（CSS）
            const dotEl = row.firstElementChild
            const showDot = Boolean(info && !hideDot &&
              dotEl?.matches('span.inline-flex:not([data-agent-icon], [hidden], .hidden, [aria-label="完了"], [aria-label="処理完了"], [aria-label="Done"], [aria-label="Completed"])') &&
              dotEl.style.display !== 'none')
            if (row.classList.contains('cue-status-shown') !== showDot) row.classList.toggle('cue-status-shown', showDot)
            const hasUnique = !!(t?.sid && t.wid === wid && uniqueSessionIds.has(t.sid))
            syncRowActions(row, hasUnique ? (canCloseTabs ? 'open' : 'closed') : null)
          }
          want = ordered.map((s, i) => [s, useDateSeps ? i * 2 + 1 : i, false]).filter(([s]) => !openIds.has(s.id))
        } else {
          // 旧方式：題名で照合（同じ題名が複数あるときは、開いている数だけ新しい順に伏せる）
          const openLeft = new Map(), firstRank = new Map()
          ordered.forEach((s, i) => { if (!firstRank.has(s.title)) firstRank.set(s.title, i) })
          for (const { item, row } of items) {
            const t = titleOf(row)
            openLeft.set(t, (openLeft.get(t) || 0) + 1)
            setOpenOrder(item, orderFor(firstRank.has(t) ? firstRank.get(t) : -1))
            if (item.classList.contains('cue-bucket-hidden')) item.classList.remove('cue-bucket-hidden')
            if (item.classList.contains('cue-archived-hidden')) item.classList.remove('cue-archived-hidden')
            syncRowActions(row, null)
          }
          want = []
          ordered.forEach((s, i) => { const n = openLeft.get(s.title) || 0; if (n > 0) openLeft.set(s.title, n - 1); else want.push([s, useDateSeps ? i * 2 + 1 : i, false]) })
        }

        const haveSeps = new Map([...box.querySelectorAll(':scope > .cue-date-sep:not(.cue-archive-sep)')].map((el) => [el.dataset.bucket, el]))
        const keepSeps = new Set(useDateSeps ? bucketStarts.map(([b]) => b) : [])
        for (const [b, el] of haveSeps) if (!keepSeps.has(b)) el.remove()
        if (useDateSeps) {
          for (let si = 0; si < bucketStarts.length; si++) {
            const [b, idx] = bucketStarts[si]
            let el = haveSeps.get(b)
            if (!el) {
              el = document.createElement('button')
              el.type = 'button'
              el.className = 'cue-date-sep'
              el.tabIndex = 0
              el.dataset.bucket = b
              box.appendChild(el)
            }
            const isFolded = isBucketFolded(wid, b)
            const count = bucketCounts.get(b) || 0
            const displayBucket = bucketLabel(b)
            setText(el, isFolded ? `${displayBucket} (${count})` : displayBucket)
            if (el.classList.contains('cue-bucket-folded') !== isFolded) el.classList.toggle('cue-bucket-folded', isFolded)
            const expStr = String(!isFolded)
            if (el.getAttribute('aria-expanded') !== expStr) el.setAttribute('aria-expanded', expStr)
            const isFirst = si === 0
            if (el.classList.contains('cue-flat-first') !== isFirst) el.classList.toggle('cue-flat-first', isFirst)
            setOrder(el, String(idx * 2))
          }
        }

        // アーカイブ折りたたみ見出し（0 件のときは非表示、起動時は常に折りたたみ）
        let archSep = box.querySelector(':scope > .cue-archive-sep')
        if (archivedSessions.length > 0) {
          if (!archSep) {
            archSep = document.createElement('button')
            archSep.type = 'button'
            archSep.className = 'cue-date-sep cue-archive-sep'
            archSep.tabIndex = 0
            box.appendChild(archSep)
          }
          const expanded = isArchiveExpanded(wid)
          setText(archSep, `${t('アーカイブ', 'Archived')} (${archivedSessions.length})`)
          if (archSep.classList.contains('cue-bucket-folded') !== !expanded) archSep.classList.toggle('cue-bucket-folded', !expanded)
          const expStr = String(expanded)
          if (archSep.getAttribute('aria-expanded') !== expStr) archSep.setAttribute('aria-expanded', expStr)
          setOrder(archSep, '10000')
          if (expanded) {
            archivedSessions.forEach((s, j) => {
              want.push([s, 10001 + j, true])
            })
          }
        } else if (archSep) {
          archSep.remove()
        }

        const have = new Map([...box.querySelectorAll(':scope > .cue-closed-row')].map((r) => [r.dataset.session, r]))
        const keep = new Set(want.map(([s]) => s.id))
        for (const [id, r] of have) if (!keep.has(id)) r.remove()
        for (const [s, ord, archived] of want) {
          let item = have.get(s.id)
          if (!item) { item = makeRow(s); box.appendChild(item) }
          fillRow(item, s, ord)
          if (item.classList.contains('cue-archived-row') !== archived) item.classList.toggle('cue-archived-row', archived)
          const pinned = !archived && isPinned(wid, s.id)
          const rowEl = item.firstElementChild
          if (rowEl && rowEl.classList.contains('cue-pinned') !== pinned) rowEl.classList.toggle('cue-pinned', pinned)
          if (rowEl) syncRowActions(rowEl, uniqueSessionIds.has(s.id) ? 'closed' : null)
          const b = archived ? null : bucketOfSid.get(s.id)
          const bucketHidden = !!(useDateSeps && b && isBucketFolded(wid, b))
          if (item.classList.contains('cue-bucket-hidden') !== bucketHidden) item.classList.toggle('cue-bucket-hidden', bucketHidden)
        }
      }
      if (currentFocusedSid !== null || !document.querySelector(`${WT_SEL} ${ROW_SEL}[data-focused-agent-pane="true"]`)) {
        lastFocusedSid = currentFocusedSid
      }
    }

    // ---- 閉じた会話を開き直す ----
    let reopening = false
    let cancelReopen
    // ID で開く。互換関数は文字列を返し、現行版では present に詳細な結果も渡す。
    // 開いたあと、その ID のタブがストアにできたことまで確かめる。接続先（ローカル・リモート）は Orca に決めさせる（target は渡さない）
    // 戻り値：true（開けた）/ 'gone' / false（開けなかった）。失敗しても題名で開く方式には切り替えない（同名の別の会話を開かないため）
    const hasTab = (sid, wid) => [...agentTabs().values()].some((t) => t.sid === sid && t.wid === wid)
    const reopenById = async (s, wid, isCancelled) => {
      let status, result
      try {
        status = await orca.open({ ...(s.ss || {}), workspaceId: wid, sessionId: s.id }, {
          current: () => !isCancelled(),
          initialize: () => true,
          present: (_, detail) => { result = detail },
        })
      } catch (e) { return false }
      if (isCancelled()) return 'cancelled'
      if (status === 'gone' || (result?.kind === 'failed' && result.failure?.reason === 'gone')) return 'gone'
      if (result?.kind ? result.kind !== 'opened' : status !== 'activated') return false
      const found = await waitFor(() => isCancelled() || hasTab(s.id, wid), 5000, 60)
      if (isCancelled()) return 'cancelled'
      if (!found) return false
      return true
    }
    const reopen = async (s, wid) => {
      if (reopening || !historyActive()) return
      reopening = true
      recentlyReopened.set(s.id, Date.now())
      const generation = historyGeneration
      let timedOut = false, opened = false
      let timeoutId
      const isCancelled = () => timedOut || generation !== historyGeneration
      try {
        if (!orca.open) notify({ title: t('会話を開けませんでした', 'Could not open chat'), body: t('右サイドバーの「Agent」から開いてください。', 'Open it from the Agent panel in the right sidebar.') })
        else {
          // 20 秒で待つのをやめる（次の操作ができるように）。Orca 側が後から開いても、開くのは同じ ID の会話
          const activeWorktree = () => { try { return orca.store?.getState?.()?.activeWorktreeId } catch { return undefined } }
          const initial = activeWorktree()
          const timeout = new Promise((resolve) => {
            timeoutId = setTimeout(() => { timedOut = true; resolve('timeout') }, 20000)
            cancelReopen = () => { clearTimeout(timeoutId); resolve('cancelled') }
          })
          const r = await Promise.race([reopenById(s, wid, isCancelled), timeout])
          if (generation !== historyGeneration) return
          opened = r === true
          if (opened) {
            try {
              const state = orca.store?.getState?.()
              if (state && state.activeWorktreeId === initial && initial !== wid) state.setActiveWorktree(wid)
            } catch {}
          }
          if (r === 'timeout') notify({ title: t('会話を開いています', 'Opening chat'), body: t('Orca からの応答を待っています。開かなければ、右サイドバーの「Agent」から開いてください。', 'Waiting for Orca. If it does not open, use the Agent panel in the right sidebar.') })
          else if (r === 'gone') notify({ title: t('会話を開けませんでした', 'Could not open chat'), body: t('この会話は見つかりませんでした。', 'This chat could not be found.') })
          else if (r !== true) notify({ title: t('会話を開けませんでした', 'Could not open chat'), body: t('右サイドバーの「Agent」から開いてください。', 'Open it from the Agent panel in the right sidebar.') })
        }
      } finally {
        clearTimeout(timeoutId)
        cancelReopen = null
        if (!opened) recentlyReopened.delete(s.id)
        reopening = false
        if (generation === historyGeneration) scheduleFetch(1500)
      }
    }

    // ---- 右クリック →「この会話を削除」（Orca 自身の削除 agentSession.delete を呼ぶ）----
    let menuReturnFocus = null
    let menuAnchorRow = null
    const closeMenu = (restoreFocus = false) => {
      document.querySelector('.cue-history-menu')?.remove()
      if (menuAnchorRow) {
        menuAnchorRow.classList.remove('cue-menu-open')
        menuAnchorRow = null
      }
      if (restoreFocus && menuReturnFocus?.isConnected) {
        if (menuReturnFocus.tabIndex < 0 && !menuReturnFocus.hasAttribute('tabindex')) menuReturnFocus.tabIndex = -1
        menuReturnFocus.focus({ preventScroll: true })
      }
      menuReturnFocus = null
    }
    // 削除対象をワークツリーの履歴から一意に特定する。
    const sessionOfRow = (row) => {
      const closed = row.closest('.cue-closed-row')
      const wt = row.closest(WT_SEL)
      if (!wt) return null
      const wid = wt.getAttribute('data-worktree-id')
      const list = sessionsByWt.get(wid) || []
      const findUnique = (id) => {
        const matches = list.filter((x) => x.id === id)
        return matches.length === 1 ? matches[0] : null
      }
      if (closed) return findUnique(closed.dataset.session)
      // 開いている会話（Orca の行）は、行から ID を確定できたときだけ。ストアが無い（旧方式）ときは出さない
      if (!idMode()) return null
      const t = sessionIdOfRow(row, agentTabs())
      if (!t || t.wid !== wid) return null
      return findUnique(t.sid)
    }
    let cancelModal
    const confirmDelete = (title) => new Promise((resolve) => {
      cancelModal?.()
      const wrap = document.createElement('div'); wrap.className = 'cue-confirm'
      wrap.innerHTML = `<div class="cue-confirm-box" role="alertdialog" aria-modal="true"><div class="cue-confirm-title">${t('この会話を削除しますか？', 'Delete this chat?')}</div><div class="cue-confirm-name"></div><div class="cue-confirm-body">${t('元に戻せません。', 'This cannot be undone.')}</div><div class="cue-confirm-actions"><button type="button" class="cue-confirm-cancel">${t('キャンセル', 'Cancel')}</button><button type="button" class="cue-confirm-ok">${t('削除', 'Delete')}</button></div></div>`
      wrap.querySelector('.cue-confirm-name').textContent = title
      const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false) } }
      const done = (v) => {
        cancelModal = null
        wrap.remove()
        document.removeEventListener('keydown', key, true)
        resolve(v)
      }
      cancelModal = () => done(false)
      wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) done(false) })
      wrap.querySelector('.cue-confirm-cancel').addEventListener('click', () => done(false))
      wrap.querySelector('.cue-confirm-ok').addEventListener('click', () => done(true))
      document.addEventListener('keydown', key, true)
      document.body.appendChild(wrap)
      wrap.querySelector('.cue-confirm-cancel').focus()
    })
    const removeSession = async (s) => {
      if (!(await confirmDelete(s.title)) || !historyActive()) return
      try {
        const res = await orca.deleteSession(s)
        if (res?.outcome !== 'deleted' && res?.reason !== 'not-found') throw new Error(res?.reason || 'failed')
        const wid = s.ss?.workspaceId
        if (wid) {
          const list = sessionsByWt.get(wid)
          if (list) sessionsByWt.set(wid, list.filter((x) => x.id !== s.id || x.hostId !== s.hostId))
          if (archivedSet.delete(archiveKey(wid, s.id))) store.set(ARCHIVE_KEY, [...archivedSet])
          if (pinnedSet.delete(pinKey(wid, s.id))) store.set(PIN_KEY, [...pinnedSet])
        }
        if (!historyStopped) render()
      } catch (e) {
        const fixed = ['group', 'home', 'workers'].includes(e.message)
        if (!historyStopped) notify({ title: t('会話を削除できませんでした', 'Could not delete chat'), body: fixed ? t('この会話は Orca の仕組み上、削除できません。', 'This chat cannot be deleted in Orca.') : t('右サイドバーの「Agent」から削除してください。', 'Delete it from the Agent panel in the right sidebar.') })
      }
      scheduleFetch(800)
    }
    const promptRename = (currentTitle) => new Promise((resolve) => {
      cancelModal?.()
      const wrap = document.createElement('div'); wrap.className = 'cue-confirm'
      wrap.innerHTML = `<div class="cue-confirm-box" role="dialog" aria-modal="true"><div class="cue-confirm-title">${t('会話の名前を変更', 'Rename chat')}</div><input type="text" class="cue-rename-input"><div class="cue-confirm-actions"><button type="button" class="cue-confirm-cancel">${t('キャンセル', 'Cancel')}</button><button type="button" class="cue-rename-ok">${t('保存', 'Save')}</button></div></div>`
      const input = wrap.querySelector('.cue-rename-input')
      input.value = currentTitle || ''
      const key = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(null) }
        else if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); e.stopPropagation(); submit() }
      }
      const done = (v) => {
        cancelModal = null
        wrap.remove()
        document.removeEventListener('keydown', key, true)
        resolve(v)
      }
      const submit = () => {
        const next = input.value.trim()
        if (!next || next === currentTitle) { done(null); return }
        done(next)
      }
      cancelModal = () => done(null)
      wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) done(null) })
      wrap.querySelector('.cue-confirm-cancel').addEventListener('click', () => done(null))
      wrap.querySelector('.cue-rename-ok').addEventListener('click', submit)
      document.addEventListener('keydown', key, true)
      document.body.appendChild(wrap)
      input.focus()
      input.select()
    })
    const renameSessionItem = async (s) => {
      const next = await promptRename(s.title)
      if (!next || !historyActive()) return
      try {
        await orca.renameSession(s, next)
        s.title = next
        try {
          const st = orca.store?.getState?.()
          if (typeof st?.setTabCustomLabel === 'function') {
            for (const [tabId, info] of agentTabs()) {
              if (info.sid === s.id && info.wid === s.ss?.workspaceId) st.setTabCustomLabel(tabId, next, { recordInteraction: false })
            }
          }
        } catch {}
        if (!historyStopped) render()
      } catch {
        if (!historyStopped) notify({ title: t('名前を変更できませんでした', 'Could not rename chat'), body: t('タブのタイトルをダブルクリックして変更してください。', 'Double-click the tab title to rename it.') })
      }
      scheduleFetch(800)
    }

    // ---- 入力 ----
    const toggleDateDivider = (e) => {
      const sep = e.target.closest?.('[data-sidebar-projects-list] .cue-date-sep')
      if (!sep) return false
      e.preventDefault(); e.stopPropagation()
      const wid = sep.closest(WT_SEL)?.getAttribute('data-worktree-id')
      if (!e.repeat && wid) {
        if (sep.classList.contains('cue-archive-sep')) toggleArchiveExpand(wid)
        else if (sep.dataset.bucket) toggleBucketFold(wid, sep.dataset.bucket)
      }
      return true
    }
    const onClick = (e) => {
      if (!historyActive() || !e.target.closest) return
      if (e.target.closest('.cue-nc-row, .cue-wt-newchat')) { closeMenu(); return }
      const rowActionBtn = e.target.closest('[data-sidebar-projects-list] .cue-row-btn')
      if (rowActionBtn) {
        e.preventDefault(); e.stopPropagation()
        const row = rowActionBtn.closest(ROW_SEL)
        const s = row && sessionOfRow(row)
        if (!row || !s) return
        const wid = row.closest(WT_SEL)?.getAttribute('data-worktree-id') || s.ss?.workspaceId || ''
        const openTabId = row.closest('.cue-closed-row') ? null : tabIdForSession(s.id, wid)
        if (rowActionBtn.classList.contains('cue-row-close')) {
          closeMenu()
          if (openTabId) closeSessionTab(openTabId)
          return
        }
        if (rowActionBtn.classList.contains('cue-row-menu')) {
          if (menuAnchorRow === row && document.querySelector('.cue-history-menu')) {
            closeMenu(true)
            return
          }
          const rect = rowActionBtn.getBoundingClientRect()
          showOwnMenu(rect.left, rect.bottom + 4, s, wid, openTabId, row, rowActionBtn)
          return
        }
      }
      if (toggleDateDivider(e)) return
      const openRow = e.target.closest(`[data-sidebar-projects-list] ${ROW_SEL}`)
      if (openRow && !openRow.closest('.cue-closed-row') && idMode()) {
        const info = rowStatusInfo(openRow, agentTabs())
        if (info) { markStatusSeen(info); render() }
      }
      const summary = e.isTrusted && e.target.closest(SUMMARY)
      const summaryWid = summary && summary.closest(WT_SEL)?.dataset.worktreeId
      if (summaryWid) {
        const nextFold = summary.getAttribute('aria-expanded') === 'true'
        if (nextFold) folded.add(summaryWid); else folded.delete(summaryWid)
        requestedFold.set(summary, nextFold)
        saveFolded()
      }
      // 閉じた会話の行 → 開き直す（アーカイブ済みなら解除して開く）
      const closed = e.target.closest('[data-sidebar-projects-list] .cue-closed-row')
      if (closed) {
        e.preventDefault(); e.stopPropagation()
        const wt = closed.closest(WT_SEL)
        const wid = wt && wt.getAttribute('data-worktree-id')
        const s = (sessionsByWt.get(wid) || []).find((x) => x.id === closed.dataset.session)
        if (s) {
          if (wid && isArchived(wid, s.id)) unarchiveSession(wid, s.id)
          reopen(s, wid)
        }
        return
      }
      // 開閉ボタンのない一覧では、ワークツリー名で切り替える。
      const head = e.target.closest('[data-worktree-card-hover-trigger]')
      if (!head || e.target.closest('button, a, input, [role="button"]')) return
      const wt = head.closest(WT_SEL)
      if (!wt || !head.closest('.cue-own-fold')) return
      const wid = wt.getAttribute('data-worktree-id')
      if (folded.has(wid)) folded.delete(wid); else folded.add(wid)
      saveFolded()
      render()
    }
    // 右クリック：会話行の上ではワークツリー全体のメニューではなく、会話専用のメニュー（ピン留め / 名前変更 / コピー / タブを閉じる / 削除）を出す。
    // ワークツリー見出し（master など）の右クリックは Orca 純正のまま通す。
    const TRASH = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-trash-2 size-3.5" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>'
    const PENCIL_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pencil size-3.5" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg>'
    const PIN_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-pin size-3.5" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>'
    const COPY_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-copy size-3.5" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>'
    const CLOSE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-x size-3.5" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>'
    const MORE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-ellipsis size-3.5" aria-hidden="true"><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/></svg>'
    const ARCHIVE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-archive size-3.5" aria-hidden="true"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>'
    const UNARCHIVE_ICON = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-archive-restore size-3.5" aria-hidden="true"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h2"/><path d="M20 8v11a2 2 0 0 1-2 2h-2"/><path d="m9 15 3-3 3 3"/><path d="M12 12v9"/></svg>'
    const syncRowActions = (row, mode) => {
      let wrap = row.querySelector(':scope > .cue-row-actions')
      if (!mode) { wrap?.remove(); return }
      if (wrap && wrap.dataset.mode === mode) return
      if (!wrap) {
        wrap = document.createElement('span')
        wrap.className = 'cue-row-actions'
        for (const ev of ['pointerdown', 'mousedown', 'dblclick']) {
          wrap.addEventListener(ev, (e) => { e.stopPropagation() })
        }
        row.appendChild(wrap)
      }
      wrap.dataset.mode = mode
      const menuBtn = document.createElement('button')
      menuBtn.type = 'button'
      menuBtn.className = 'cue-row-btn cue-row-menu'
      const menuLabel = t('会話メニュー', 'Chat menu')
      menuBtn.setAttribute('aria-label', menuLabel)
      menuBtn.title = menuLabel
      menuBtn.innerHTML = MORE_ICON
      if (mode === 'open') {
        const closeBtn = document.createElement('button')
        closeBtn.type = 'button'
        closeBtn.className = 'cue-row-btn cue-row-close'
        const closeLabel = t('タブを閉じる', 'Close tab')
        closeBtn.setAttribute('aria-label', closeLabel)
        closeBtn.title = closeLabel
        closeBtn.innerHTML = CLOSE_ICON
        wrap.replaceChildren(menuBtn, closeBtn)
      } else {
        wrap.replaceChildren(menuBtn)
      }
    }
    const tabIdForSession = (sid, wid) => {
      if (!idMode()) return null
      for (const [tabId, info] of agentTabs()) if (info.sid === sid && info.wid === wid) return tabId
      return null
    }
    const closeSessionTab = (tabId) => {
      try {
        const st = orca.store?.getState?.()
        if (typeof st?.closeUnifiedTab === 'function') st.closeUnifiedTab(tabId)
        else if (typeof st?.closeTab === 'function') st.closeTab(tabId)
      } catch {}
      if (!unsubStore) scheduleFetch(200)
    }
    const appendMenuGroups = (menu, groups) => {
      for (const group of groups) {
        if (!group.length) continue
        if (menu.childElementCount) {
          const sep = document.createElement('div')
          sep.className = 'cue-ctx-sep'
          sep.setAttribute('role', 'separator')
          menu.appendChild(sep)
        }
        menu.append(...group)
      }
    }
    const showOwnMenu = (x, y, s, wid, openTabId, row, returnFocusEl = row) => {
      closeMenu()
      const m = document.createElement('div'); m.className = 'cue-ctx cue-history-menu'; m.setAttribute('role', 'menu')
      const menuItem = (cls, iconSvg, label, onRun) => {
        const b = document.createElement('button')
        b.type = 'button'; b.className = 'cue-ctx-item ' + cls; b.setAttribute('role', 'menuitem')
        b.innerHTML = iconSvg + '<span></span>'
        b.lastChild.textContent = label
        b.addEventListener('click', () => { closeMenu(true); onRun() })
        return b
      }
      const archived = !!(wid && isArchived(wid, s.id))
      const primaryActions = [], closeAndArchive = [], rename = [], deleteItems = []
      if (archived) {
        primaryActions.push(menuItem('cue-ctx-unarchive', UNARCHIVE_ICON, t('アーカイブを解除', 'Unarchive'), () => unarchiveSession(wid, s.id)))
      } else if (wid) {
        const pinned = isPinned(wid, s.id)
        primaryActions.push(menuItem('cue-ctx-pin', PIN_ICON, pinned ? t('ピン留めを解除', 'Unpin') : t('ピン留め', 'Pin'), () => togglePin(wid, s.id)))
      }
      if (s.title) {
        primaryActions.push(menuItem('cue-ctx-copy', COPY_ICON, t('タイトルをコピー', 'Copy title'), () => {
          const writer = navigator.clipboard?.writeText
          if (typeof writer !== 'function') {
            notify({ title: t('コピーに失敗しました', 'Failed to copy'), compact: true, autoCloseMs: 2500 })
            return
          }
          Promise.resolve(writer.call(navigator.clipboard, s.title)).then(
            () => { if (!historyStopped) notify({ title: t('タイトルをコピーしました', 'Copied title'), compact: true, autoCloseMs: 2000 }) },
            () => { if (!historyStopped) notify({ title: t('コピーに失敗しました', 'Failed to copy'), compact: true, autoCloseMs: 2500 }) }
          )
        }))
      }
      if (!archived && openTabId) {
        const st = orca.store?.getState?.()
        if (typeof st?.closeUnifiedTab === 'function' || typeof st?.closeTab === 'function') {
          closeAndArchive.push(menuItem('cue-ctx-close', CLOSE_ICON, t('タブを閉じる', 'Close tab'), () => closeSessionTab(openTabId)))
        }
      }
      if (!archived && wid) {
        closeAndArchive.push(menuItem('cue-ctx-archive', ARCHIVE_ICON, t('アーカイブ', 'Archive'), () => archiveSession(wid, s.id, openTabId)))
      }
      if (!archived && orca.renameSession && s.hostId) {
        rename.push(menuItem('cue-ctx-rename', PENCIL_ICON, t('タイトルを変更', 'Rename'), () => renameSessionItem(s)))
      }
      if (orca.deleteSession && s.hostId) {
        deleteItems.push(menuItem('cue-ctx-danger', TRASH, t('この会話を削除', 'Delete chat'), () => removeSession(s)))
      }
      appendMenuGroups(m, [primaryActions, closeAndArchive, rename, deleteItems])
      if (!m.childElementCount) return
      menuReturnFocus = returnFocusEl
      menuAnchorRow = row || null
      menuAnchorRow?.classList.add('cue-menu-open')
      document.body.appendChild(m)
      m.style.left = Math.max(4, Math.min(x, innerWidth - m.offsetWidth - 4)) + 'px'
      m.style.top = Math.max(4, Math.min(y, innerHeight - m.offsetHeight - 4)) + 'px'
      m.querySelector('button')?.focus()
    }
    const cancelContext = () => { closeMenu() }
    const onContext = (e) => {
      if (!historyActive()) return
      cancelContext()
      if (!pref('enableLeftHistory')) return
      const row = e.target.closest && e.target.closest(`[data-sidebar-projects-list] ${ROW_SEL}`)
      if (!row) return
      const s = sessionOfRow(row)
      if (!s) return
      const wid = row.closest(WT_SEL)?.getAttribute('data-worktree-id') || s.ss?.workspaceId || ''
      if (!wid && (!s.hostId || (!orca.deleteSession && !orca.renameSession))) return
      const openTabId = row.closest('.cue-closed-row') ? null : tabIdForSession(s.id, wid)
      e.preventDefault()
      e.stopPropagation()
      showOwnMenu(e.clientX, e.clientY, s, wid, openTabId, row)
    }
    const onDown = (e) => { if (!e.target.closest?.('.cue-ctx, .cue-row-menu')) cancelContext() }
    const onKey = (e) => {
      if (!historyActive()) return
      const menu = document.querySelector('.cue-history-menu')
      if (!menu) {
        if (e.key === 'Enter' || e.key === ' ') toggleDateDivider(e)
        return
      }
      if (e.key === 'Escape') {
        e.preventDefault(); e.stopPropagation()
        closeMenu(true)
        return
      }
      if (!menu.contains(e.target)) return
      if (e.key === 'Tab') { closeMenu(true); return }
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return
      e.preventDefault(); e.stopPropagation()
      const items = [...menu.querySelectorAll('button:not(:disabled)')]
      const index = items.indexOf(document.activeElement)
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1
        : (index + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
      items[next]?.focus()
    }
    const onVisible = () => {
      if (!historyActive() || document.visibilityState !== 'visible') return
      refreshQueued = false
      void fetchAll()
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('contextmenu', onContext, true)
    document.addEventListener('mousedown', onDown, true)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('blur', cancelContext)

    // ---- 更新のきっかけ ----
    const SIDEBAR = '[data-sidebar-projects-list]'
    const SIDEBAR_SHELL = '[data-sidebar-content-shell]'
    const TAB_STRIP = '.terminal-tab-strip'
    const DOM_TAB = `[data-tab-id^="${TAB_PREFIX}"]`
    const worktreeSignature = () => JSON.stringify(worktreeIds().sort())
    const tabSignature = (groups) => JSON.stringify(idMode()
      ? [...agentTabs(groups)].map(([id, { sid, wid }]) => JSON.stringify([id, sid, wid])).sort()
      : [...document.querySelectorAll(DOM_TAB)].map((el) => el.dataset.tabId).sort())
    let lastWorktrees, lastTabs
    const worktreesChanged = () => {
      const next = worktreeSignature()
      if (next === lastWorktrees) return false
      lastWorktrees = next
      return true
    }
    const tabsChanged = (groups) => {
      const next = tabSignature(groups)
      if (next === lastTabs) return false
      lastTabs = next
      return true
    }
    let frame = null, refreshQueued = false
    const queueRender = (refresh = false) => {
      refreshQueued ||= refresh
      if (frame !== null) return
      const generation = historyGeneration
      frame = requestAnimationFrame(() => {
        if (generation !== historyGeneration) return
        frame = null
        const refresh = refreshQueued
        refreshQueued = false
        render()
        if (refresh) void fetchAll()
      })
    }
    let unsubStore, sigTimer, slowTimer, sidebarObserver
    let updating = false
    const onSidebarMutations = (records) => {
      if (!historyActive()) return
      const sidebarChanged = affectsSelector(records, SIDEBAR)
      const worktreeChanged = sidebarChanged &&
        (affectsSelector(records, `${SIDEBAR}, [data-worktree-id][role="option"]`, false)
          || records.some((record) => record.attributeName === 'data-worktree-id')) && worktreesChanged()
      const tabChanged = !idMode() &&
        (affectsSelector(records, DOM_TAB, false)
          || records.some((record) => record.attributeName === 'data-tab-id')) && tabsChanged()
      if (sidebarChanged || tabChanged) queueRender(worktreeChanged || tabChanged)
    }
    const startUpdates = () => {
      if (updating || !historyActive()) return
      updating = true
      lastWorktrees = worktreeSignature()
      let previousState = readOrcaState()
      lastTabs = tabSignature(previousState?.unifiedTabsByWorktree)
      try {
        unsubStore = orca.store?.subscribe?.((state) => {
          if (!historyActive() || !state) return
          const previous = previousState
          previousState = state
          const refresh = state.unifiedTabsByWorktree !== previous?.unifiedTabsByWorktree
            && tabsChanged(state.unifiedTabsByWorktree)
          if (refresh || state.agentStatusByPaneKey !== previous?.agentStatusByPaneKey
            || state.agentStatusEpoch !== previous?.agentStatusEpoch
            || state.activeWorktreeId !== previous?.activeWorktreeId) queueRender(refresh)
        })
      } catch {}
      sidebarObserver = watchMountedTargets(() => [
        document.querySelector(SIDEBAR_SHELL) ?? document.querySelector(SIDEBAR),
        !idMode() && document.querySelector(TAB_STRIP),
      ], `${SIDEBAR_SHELL}, ${SIDEBAR}, ${TAB_STRIP}`, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['aria-expanded', 'data-focused-agent-pane', 'aria-label', 'data-worktree-id', 'data-tab-id'],
      }, onSidebarMutations, () => queueRender(worktreesChanged() || (!idMode() && tabsChanged())))
      if (typeof unsubStore !== 'function') {
        unsubStore = null
        sigTimer = setInterval(() => {
          if (!historyActive()) return
          const worktrees = worktreesChanged()
          const tabs = tabsChanged()
          if (worktrees || tabs) queueRender(true)
        }, 1500)
      }
      slowTimer = setInterval(fetchAll, 60000) // 他の場所で増えた会話と、経過時間の表示を更新する
      void fetchAll()
    }
    const stopUpdates = () => {
      updating = false
      historyGeneration++
      again = false
      clearInterval(sigTimer)
      clearInterval(slowTimer)
      clearTimeout(fetchTimer)
      fetchTimer = null
      cancelReopen?.()
      unsubStore?.()
      unsubStore = null
      sidebarObserver?.disconnect()
      sidebarObserver = null
      if (frame !== null) cancelAnimationFrame(frame)
      frame = null
      refreshQueued = false
      cleanupDom()
    }
    cleanupDom(previousHistory?.rev < HIST_REV)
    const unsubHistPref = onPrefChange(() => {
      if (historyActive()) {
        if (updating) render()
        else startUpdates()
      } else if (updating) stopUpdates()
    })
    const ready = Promise.all([loadOrca().catch(() => {}), window.__cuePrefs?.ready]).then(() => {
      historyReady = true
      startUpdates()
    })

    const expandWorktree = (wid, row) => {
      if (!historyActive()) return false
      if (folded.delete(wid)) saveFolded()
      const summary = row?.querySelector(SUMMARY)
      if (summary?.getAttribute('aria-expanded') === 'false') {
        requestedFold.set(summary, false)
        summary.click()
      }
      queueRender(false)
      return true
    }
    window.__cueHist = { rev: HIST_REV, orca, ready, diagnostics, expandWorktree, stop: () => {
      historyStopped = true
      unsubHistPref()
      stopUpdates()
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('contextmenu', onContext, true)
      document.removeEventListener('mousedown', onDown, true)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('blur', cancelContext)
    } }
  }) }
  // 8. 左カラムのセッション検索に SQLite の部分一致を加える。
  const VAULT_SEARCH_REV = 5
  if (window.__cueVaultSearch?.rev !== VAULT_SEARCH_REV) { whenReady(() => {
    window.__cueVaultSearch?.stop?.()

    const shellSelector = '[data-sidebar-content-shell]'
    const viewportSelector = '[data-sidebar-content-viewport]'
    const nativeSearchSelector = 'button:has(> .lucide-search)'
    const getScopes = () => [['all', t('全て', 'All')], ['project', t('プロジェクト', 'Project')], ['workspace', t('ワークスペース', 'Workspace')]]
    const localHost = 'local'
    const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uff01-\uff60]/
    const formatDate = (date) => new Intl.DateTimeFormat(uiLang() === 'ja' ? 'ja-JP' : 'en-US', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date)
    const state = () => window.__cueHist?.orca?.store?.getState?.()
    const pathKey = (value) => (value || '').replace(/\\/g, '/').replace(/(.)\/+$/, '$1').toLowerCase()
    const hostOf = (entry) => entry.executionHostId || entry.hostId || localHost
    const append = (parent, tag, className, content) => {
      const element = document.createElement(tag)
      element.className = className
      if (content != null) element.textContent = content
      parent?.append(element)
      return element
    }
    const icon = (parent, d) => {
      const ns = 'http://www.w3.org/2000/svg'
      const svg = document.createElementNS(ns, 'svg')
      const line = document.createElementNS(ns, 'path')
      svg.setAttribute('viewBox', '0 0 24 24')
      svg.setAttribute('fill', 'none')
      svg.setAttribute('stroke', 'currentColor')
      svg.setAttribute('stroke-width', '2')
      svg.setAttribute('stroke-linecap', 'round')
      svg.setAttribute('aria-hidden', 'true')
      line.setAttribute('d', d)
      svg.append(line)
      parent.append(svg)
      return svg
    }
    const worktrees = (store) => Object.values(store?.worktreesByRepo || {}).flat()
    const projectKeyOf = (projectId, repoId) => projectId
      ? (projectId.startsWith('repo:') ? projectId : 'project:' + projectId)
      : (repoId ? 'repo:' + repoId : null)
    const getContext = (scope) => {
      if (scope === 'all') return { scope, scopePaths: [], executionHostScope: 'all' }
      const store = state()
      const trees = worktrees(store)
      const activeId = store?.activeWorktreeId
      const activeHost = store?.activeWorkspaceExecutionHostId || localHost
      const workspace = activeId && (store.getKnownWorktreeById?.(activeId, activeHost) ||
        trees.find((tree) => tree.id === activeId && hostOf(tree) === activeHost))
      const activePath = workspace?.path ?? activeId?.split('::').slice(1).join('::')
      const repoId = workspace?.repoId || store?.activeRepoId || activeId?.split('::')[0]
      const repos = Array.isArray(store?.repos) ? store.repos : []
      const repo = repos.find((entry) => entry.id === repoId && hostOf(entry) === activeHost)
      const setups = Array.isArray(store?.projectHostSetups) ? store.projectHostSetups : []
      const projectId = workspace?.projectId ?? repo?.projectId ??
        setups.find((setup) => setup.repoId === repoId && hostOf(setup) === activeHost)?.projectId
      const projectKey = projectKeyOf(projectId, repoId)
      const executionHostScope = scope === 'workspace' ? activeHost : 'all'
      const workspacePaths = []
      if (activePath && activeHost === localHost && hostOf(workspace || repo || {}) === localHost) {
        workspacePaths.push(activePath)
        for (const priorId of workspace?.priorWorktreeIds || []) {
          const [priorRepo, ...parts] = priorId.split('::')
          const priorPath = parts.join('::')
          if (priorRepo === repoId && priorPath &&
              !trees.some((tree) => tree.id !== workspace.id && hostOf(tree) === localHost &&
                pathKey(tree.path) === pathKey(priorPath))) workspacePaths.push(priorPath)
        }
      }
      let scopePaths = []
      let within
      if (scope === 'workspace') {
        const worktreeId = workspace?.id || activeId
        if (worktreeId) within = { kind: 'workspace', worktreeId }
        scopePaths = workspacePaths
      } else if (scope === 'project') {
        if (projectKey) within = { kind: 'project', projectKey }
        const matchesProject = (entry, id) => Boolean(id && id === repoId) || Boolean(projectKey &&
          (projectKeyOf(entry.projectId, id) === projectKey ||
            setups.some((setup) => setup.repoId === id && projectKeyOf(setup.projectId, id) === projectKey)))
        const paths = [
          ...workspacePaths,
          ...trees.filter((tree) => matchesProject(tree, tree.repoId) && hostOf(tree) === localHost).map((tree) => tree.path),
          ...repos.filter((entry) => matchesProject(entry, entry.id) && hostOf(entry) === localHost).map((entry) => entry.path),
          ...setups.filter((setup) => matchesProject(setup, setup.repoId) && hostOf(setup) === localHost).map((setup) => setup.path),
        ]
        scopePaths = [...new Map(paths.filter(Boolean).map((value) => [pathKey(value), value])).values()].sort()
      }
      return { scope, scopePaths, within, executionHostScope }
    }

    const searchNative = async (query, context) => {
      const { within, scope, executionHostScope, scopePaths } = context
      if (scope !== 'all' && !within && !scopePaths.length) return []
      const filters = {}
      if (!within && scope !== 'all') filters.scopePaths = scopePaths
      const request = { query, limit: 50, filters, ...(within ? { within } : {}) }
      const reply = await window.api?.aiVault?.searchSessions?.(request, executionHostScope)
      if (reply?.kind !== 'results') return null
      return (reply.hits || []).map((hit) => ({
        ...hit,
        sessionId: hit.sessionId || hit.structuredSession?.sessionId,
        executionHostId: hit.executionHostId || (executionHostScope === 'all' ? localHost : executionHostScope),
        filePath: hit.source?.filePath ?? hit.filePath,
        snippet: hit.evidence?.snippet ?? hit.snippet,
        fromNative: true,
      }))
    }

    const searchSqlite = async (query, { scope, scopePaths, executionHostScope }, current) => {
      const plugins = window.api?.plugins
      if (!hasCjk.test(query) || (executionHostScope !== 'all' && executionHostScope !== localHost) ||
          (scope !== 'all' && !scopePaths.length)) return
      if (!plugins?.invokeCommand) return null
      const prefs = window.__cuePrefs
      if (!prefs?.pluginKey?.()) await prefs?.sync?.()
      const key = prefs?.pluginKey?.() || await prefs?.resolvePluginKey?.()
      const candidates = [...new Set([key, ...(prefs?.fallbackPluginKeys?.() || [])].filter(Boolean))]
      for (const pluginKey of candidates) {
        if (!current()) return
        try {
          const reply = await plugins.invokeCommand({
            pluginKey, commandId: 'search-cjk-sessions', args: { query, scopePaths, limit: 50 }, timeoutMs: 10000,
          })
          // The plugin command bridge returns the handler's result.
          if (typeof reply?.ok === 'boolean' && Array.isArray(reply.hits)) {
            return reply.ok ? reply.hits.map((hit) => ({ ...hit, executionHostId: localHost, fromSqlite: true })) : null
          }
        } catch {}
      }
      return null
    }

    const idKey = (hit) => hit.sessionId && JSON.stringify([hostOf(hit), hit.agent, hit.sessionId])
    const fileKey = (hit) => hit.filePath && JSON.stringify([hostOf(hit), hit.agent, pathKey(hit.filePath)])
    const findSession = (hit, entries) => {
      const byId = entries.find((entry) => idKey(hit) && idKey(entry) === idKey(hit))
      if (byId) return byId
      const files = entries.filter((entry) => fileKey(hit) && fileKey(entry) === fileKey(hit) &&
        (!hit.sessionId || !entry.sessionId))
      return files.length === 1 ? files[0] : null
    }
    const searchTerms = (query) => [...new Set(query.split(/[\s\u3000]+/).filter(Boolean))]
      .sort((a, b) => b.length - a.length)
    const mergeHits = (native, sqlite, terms) => {
      const merged = []
      for (const hit of [...native, ...sqlite]) {
        const prior = findSession(hit, merged)
        if (!prior) {
          merged.push({ ...hit })
          continue
        }
        prior.sessionId ||= hit.sessionId
        prior.structuredSession ||= hit.structuredSession
        prior.filePath ||= hit.filePath
        prior.resumeCommand ||= hit.resumeCommand
        prior.updatedAt ||= hit.updatedAt
        prior.title ||= hit.title
        prior.cwd ||= hit.cwd
        prior.branch ||= hit.branch
        if (hit.fromSqlite && hit.snippet) prior.snippet = hit.snippet
        prior.snippet ||= hit.snippet
        prior.fromSqlite ||= hit.fromSqlite
        prior.fromNative ||= hit.fromNative
        if (hit.fromSqlite) prior.sqliteScore = hit.score
      }
      const rank = (hit) => {
        const title = String(hit.title || '').toLowerCase()
        return (terms.every((term) => title.includes(term.toLowerCase())) ? 4 : 0) +
          (hit.fromNative && hit.fromSqlite ? 2 : 0) + (hit.fromSqlite && (hit.sqliteScore ?? hit.score) === 2 ? 1 : 0)
      }
      const time = (hit) => new Date(hit.updatedAt).getTime() || 0
      return merged.sort((a, b) => rank(b) - rank(a) || time(b) - time(a))
    }
    const highlight = (parent, text, terms) => {
      const pattern = new RegExp(terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'giu')
      let offset = 0
      for (const match of text.matchAll(pattern)) {
        parent.append(document.createTextNode(text.slice(offset, match.index)))
        append(parent, 'mark', 'cue-vs-hl', match[0])
        offset = match.index + match[0].length
      }
      parent.append(document.createTextNode(text.slice(offset)))
    }
    const agentNames = new Map([
      ['codex', ['Cx', 'Codex']], ['claude', ['Cl', 'Claude']], ['antigravity', ['Ag', 'Antigravity']],
      ['antigravity-ide', ['Ag', 'Antigravity IDE']], ['opencode', ['OC', 'OpenCode']],
    ])

    let mount, observer, observedShell, attachmentObserver, observedStore, unsubscribeStore
    let discoveryTimer = null
    let stopped = false, enabled = false, nextId = 0

    function mountSearch(viewport, searchBlock, nativeButton) {
      const listeners = new AbortController()
      const { signal } = listeners
      const id = 'cue-vs-list-' + ++nextId
      const box = append(null, 'div', 'cue-vs-box')
      const searchIcon = append(box, 'span', 'cue-vs-icon')
      searchIcon.setAttribute('aria-hidden', 'true')
      const searchSvg = icon(searchIcon, 'M21 21l-4.35-4.35M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z')
      searchSvg.classList.add('size-4')
      searchSvg.setAttribute('width', '16')
      searchSvg.setAttribute('height', '16')
      const input = append(box, 'input', 'cue-vs-input')
      input.type = 'text'
      input.placeholder = t('検索', 'Search')
      input.autocomplete = 'off'
      input.spellcheck = false
      input.setAttribute('aria-label', t('セッションを検索', 'Search sessions'))
      input.setAttribute('role', 'combobox')
      input.setAttribute('aria-autocomplete', 'list')
      input.setAttribute('aria-controls', id)
      input.setAttribute('aria-expanded', 'false')
      const clear = append(box, 'button', 'cue-vs-clear')
      clear.type = 'button'
      clear.hidden = true
      clear.title = t('検索をクリア', 'Clear search')
      clear.setAttribute('aria-label', clear.title)
      icon(clear, 'm6 6 12 12M18 6 6 18')
      const panel = append(null, 'div', 'cue-vs-panel')
      panel.hidden = true
      const scopeGroup = append(panel, 'div', 'cue-vs-scope')
      scopeGroup.setAttribute('role', 'radiogroup')
      scopeGroup.setAttribute('aria-label', t('検索範囲', 'Search scope'))
      const scopeButtons = getScopes().map(([value, label]) => {
        const button = append(scopeGroup, 'button', 'cue-vs-scope-btn', label)
        button.type = 'button'
        button.dataset.scope = value
        button.setAttribute('role', 'radio')
        return button
      })
      let scope = 'all'
      const paintScope = () => {
        for (const button of scopeButtons) {
          const selected = button.dataset.scope === scope
          button.setAttribute('aria-checked', String(selected))
          button.dataset.state = selected ? 'on' : 'off'
          button.tabIndex = selected ? 0 : -1
        }
      }
      paintScope()
      const results = append(panel, 'div', 'cue-vs-results')
      results.id = id
      results.setAttribute('role', 'listbox')
      results.setAttribute('aria-label', t('検索結果', 'Search results'))
      const header = append(results, 'div', 'cue-vs-header')
      header.setAttribute('role', 'status')

      const hideClass = 'cue-vs-native-hidden'
      const hidden = new Set()
      const syncSidebar = () => {
        if (box.nextElementSibling !== nativeButton) nativeButton.before(box)
        if (panel.previousElementSibling !== searchBlock) searchBlock.after(panel)
        const natives = new Set([nativeButton])
        if (!panel.hidden) {
          // The search button shares its navigation block with other buttons in the viewport.
          for (let branch = nativeButton; branch !== viewport; branch = branch.parentElement) {
            for (const sibling of branch.parentElement.children) {
              if (sibling === branch || sibling === box || sibling === panel ||
                  sibling.matches('.pointer-events-none, [data-scrolled-under], .cue-nc-row')) continue
              if (hidden.has(sibling)) {
                natives.add(sibling)
              } else if (!sibling.hidden) {
                const style = getComputedStyle(sibling)
                if (style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse') {
                  natives.add(sibling)
                }
              }
            }
          }
        }
        for (const element of hidden) {
          if (!natives.has(element)) {
            element.classList.remove(hideClass)
            hidden.delete(element)
          }
        }
        for (const element of natives) {
          if (!element.classList.contains(hideClass)) {
            element.classList.add(hideClass)
            hidden.add(element)
          }
        }
      }

      let reqId = 0, timer, contextKey, query = '', active = true, composing = false, opening = false
      let rows = [], selected = -1, renderedHits = [], listCache
      const lookupSessions = (scopePaths) => {
        const key = JSON.stringify(scopePaths)
        const now = Date.now()
        if (listCache?.key === key && listCache.expires > now) return listCache.promise
        const promise = Promise.resolve().then(() => window.api?.aiVault?.listSessions?.({
          limit: 500, scopePaths, includeAntigravityIdeSessions: false, executionHostScope: localHost,
          ...(scopePaths.length ? { scopeOnly: true } : {}),
        })).then((reply) => (reply?.sessions || []).filter((entry) => entry.structuredSession).map((entry) => ({
          ...entry, sessionId: entry.sessionId || entry.structuredSession.sessionId,
        }))).catch(() => [])
        listCache = { key, expires: now + 15000, promise }
        return promise
      }
      const openHit = async (hit) => {
        if (!hit || !active || opening) return
        opening = true
        const toast = (title) => notify({ title, compact: true, autoCloseMs: 2500 })
        try {
          let structured = hit.structuredSession
          if (!structured && hit.fromSqlite) {
            const entries = await lookupSessions(getContext(scope).scopePaths)
            structured = findSession(hit, entries)?.structuredSession
          }
          if (!active) return
          if (structured) {
            const orca = window.__cueHist?.orca
            const initial = state()
            let result
            const status = await orca?.open?.(structured, {
              current: () => active,
              initialize: () => true,
              present: (_, detail) => { result = detail },
            })
            if (!active) return
            if (result?.kind === 'opened' || (!result && status === 'activated')) {
              const current = state()
              const workspaceId = structured.workspaceId
              if (workspaceId && current?.activeWorktreeId === initial?.activeWorktreeId &&
                  current?.activeWorkspaceExecutionHostId === initial?.activeWorkspaceExecutionHostId &&
                  (current?.activeWorktreeId !== workspaceId ||
                    (hostOf(hit) !== localHost && current?.activeWorkspaceExecutionHostId !== hostOf(hit)))) {
                if (hostOf(hit) === localHost) current?.setActiveWorktree?.(workspaceId)
                else current?.setActiveWorktree?.(workspaceId, hostOf(hit))
              }
              return
            }
          } else if (hit.resumeCommand) {
            if (window.api?.ui?.writeClipboardText) await window.api.ui.writeClipboardText(hit.resumeCommand)
            else await navigator.clipboard.writeText(hit.resumeCommand)
            if (active) toast(t('再開コマンドをコピーしました', 'Copied resume command'))
            return
          }
          toast(t('セッションを開けませんでした', 'Could not open session'))
        } catch {
          if (active) toast(t('セッションを開けませんでした', 'Could not open session'))
        } finally {
          opening = false
        }
      }
      const selectRow = (index, scroll = false) => {
        const update = (row, on) => {
          row?.classList.toggle('cue-vs-row-selected', on)
          row?.setAttribute('aria-selected', String(on))
        }
        update(rows[selected], false)
        selected = index
        const row = rows[index]
        update(row, true)
        if (row) input.setAttribute('aria-activedescendant', row.id)
        else input.removeAttribute('aria-activedescendant')
        if (scroll) row?.scrollIntoView?.({ block: 'nearest' })
      }
      const render = (hits, loading, terms, failed = false) => {
        const previous = renderedHits[selected]
        results.replaceChildren(header)
        results.setAttribute('aria-busy', String(loading))
        header.textContent = loading ? t('検索中…', 'Searching…') : hits.length ? t(hits.length + ' 件の結果', hits.length + (hits.length === 1 ? ' result' : ' results')) : ''
        renderedHits = hits
        if (!loading && !hits.length) {
          append(results, 'div', 'cue-vs-empty', failed ? t('検索できませんでした', 'Search failed') : t('一致するセッションがありません', 'No matching sessions'))
        }
        rows = hits.map((hit, index) => {
          const row = append(results, 'button', 'cue-vs-row')
          row.type = 'button'
          row.tabIndex = -1
          row.id = id + '-' + index
          row.dataset.index = String(index)
          row.setAttribute('role', 'option')
          row.setAttribute('aria-selected', 'false')
          const top = append(row, 'div', 'cue-vs-row-top')
          const agent = String(hit.agent || '')
          const [shortName, name] = agentNames.get(agent) || [agent.slice(0, 2), agent]
          const badge = append(top, 'span', 'cue-vs-agent', shortName)
          badge.title = name
          badge.setAttribute('aria-label', name)
          const title = hit.title || hit.sessionId || t('無題のセッション', 'Untitled session')
          append(top, 'span', 'cue-vs-title', title).title = title
          const date = new Date(hit.updatedAt)
          append(top, 'span', 'cue-vs-time', hit.updatedAt && Number.isFinite(date.getTime()) ? formatDate(date) : '')
          if (typeof hit.snippet === 'string' && hit.snippet) {
            highlight(append(row, 'div', 'cue-vs-snippet'), hit.snippet, terms)
          }
          const folder = hit.cwd?.split(/[\\/]/).filter(Boolean).at(-1)
          const meta = [folder, hit.branch].filter(Boolean).join(' · ')
          if (meta) append(row, 'div', 'cue-vs-meta', meta)
          return row
        })
        selected = -1
        const retained = previous && findSession(previous, hits)
        selectRow(retained ? hits.indexOf(retained) : -1)
      }
      const updateSearch = (delay) => {
        const nextQuery = input.value.trim()
        const context = getContext(scope)
        const nextKey = JSON.stringify(context)
        clear.hidden = input.value.length === 0
        if (nextQuery === query && nextKey === contextKey) return
        query = nextQuery
        contextKey = nextKey
        const request = ++reqId
        clearTimeout(timer)
        panel.hidden = !query
        input.setAttribute('aria-expanded', String(Boolean(query)))
        syncSidebar()
        const terms = searchTerms(query)
        render([], Boolean(query), terms)
        if (!query) return
        const run = () => {
          let pending = 2
          const parts = [undefined, undefined]
          const current = () => active && request === reqId
          const complete = (index, hits) => {
            if (!current()) return
            parts[index] = hits
            pending--
            const merged = mergeHits(parts[0] || [], parts[1] || [], terms)
            if (merged.some((hit) => hit.fromSqlite && !hit.structuredSession)) void lookupSessions(context.scopePaths)
            render(merged, pending > 0, terms, parts.includes(null) && !parts.some(Array.isArray))
          }
          searchNative(nextQuery, context).then((hits) => complete(0, hits), () => complete(0, null))
          searchSqlite(nextQuery, context, current).then((hits) => complete(1, hits), () => complete(1, null))
        }
        if (delay) timer = setTimeout(run, delay)
        else run()
      }
      const clearQuery = () => {
        input.value = ''
        composing = false
        updateSearch(0)
        input.focus()
      }
      const setScope = (button) => {
        if (scope !== button.dataset.scope) {
          scope = button.dataset.scope
          paintScope()
          updateSearch(0)
        }
      }
      input.addEventListener('input', (event) => {
        if (!composing && !event.isComposing) updateSearch(180)
      }, { signal })
      input.addEventListener('compositionstart', () => { composing = true }, { signal })
      input.addEventListener('compositionend', () => { composing = false; updateSearch(180) }, { signal })
      clear.addEventListener('click', clearQuery, { signal })
      scopeGroup.addEventListener('click', (event) => {
        const button = event.target.closest('.cue-vs-scope-btn')
        if (button) setScope(button)
      }, { signal })
      results.addEventListener('click', (event) => {
        const row = event.target.closest('.cue-vs-row')
        if (!row) return
        selectRow(Number(row.dataset.index))
        void openHit(renderedHits[selected])
      }, { signal })
      const onKey = (event) => {
        if (composing || event.isComposing || event.keyCode === 229) return
        const scopeIndex = scopeButtons.indexOf(event.target)
        if (event.key === 'Escape' && input.value) clearQuery()
        else if (scopeIndex >= 0) {
          const offset = ['ArrowLeft', 'ArrowUp'].includes(event.key) ? -1 :
            ['ArrowRight', 'ArrowDown'].includes(event.key) ? 1 : 0
          if (!offset) return
          const next = scopeButtons[(scopeIndex + offset + scopeButtons.length) % scopeButtons.length]
          setScope(next)
          next.focus()
        } else if (event.key === 'ArrowDown' && rows.length) {
          selectRow(Math.min(selected + 1, rows.length - 1), true)
          input.focus()
        } else if (event.key === 'ArrowUp' && rows.length) {
          selectRow(selected <= 0 ? rows.length - 1 : selected - 1, true)
          input.focus()
        } else if (event.key === 'Enter' && event.target === input && rows.length) {
          if (selected < 0) selectRow(0)
          void openHit(renderedHits[selected])
        } else return
        event.preventDefault()
        event.stopPropagation()
      }
      box.addEventListener('keydown', onKey, { signal })
      panel.addEventListener('keydown', onKey, { signal })
      const transferFocus = document.activeElement === nativeButton
      updateSearch(0)
      if (transferFocus) input.focus()
      const syncContext = () => { if (query && scope !== 'all' && !composing) updateSearch(0) }
      return {
        nativeButton, viewport, searchBlock,
        mounted: () => box.isConnected && panel.isConnected,
        owns: (node) => box.contains(node) || panel.contains(node),
        syncContext,
        sync: () => {
          syncSidebar()
          syncContext()
        },
        stop: () => {
          active = false
          reqId++
          clearTimeout(timer)
          listeners.abort()
          const transfer = box.contains(document.activeElement) || panel.contains(document.activeElement)
          box.remove()
          panel.remove()
          for (const element of hidden) element.classList.remove(hideClass)
          if (transfer && nativeButton.isConnected) nativeButton.focus()
        },
      }
    }

    const stopDiscovery = () => {
      if (discoveryTimer !== null) clearInterval(discoveryTimer)
      discoveryTimer = null
    }
    const watchContext = () => {
      const source = window.__cueHist?.orca?.store
      if (source === observedStore) return
      unsubscribeStore?.()
      observedStore = source
      const snapshot = (current) => [current?.activeWorktreeId, current?.activeWorkspaceExecutionHostId,
        current?.activeRepoId, current?.worktreesByRepo, current?.repos, current?.projectHostSetups]
      let previous = snapshot(source?.getState?.())
      unsubscribeStore = source?.subscribe?.((current) => {
        const next = snapshot(current)
        if (next.some((value, index) => value !== previous[index])) mount?.syncContext()
        previous = next
      })
      mount?.syncContext()
    }
    const watchAttachment = (shell) => {
      attachmentObserver?.disconnect()
      if (!shell) return
      attachmentObserver ??= new MutationObserver((records) => {
        const current = observedShell
        if (!current?.isConnected) scan()
        else if (records.some(({ removedNodes }) => [...removedNodes].some((node) => node.contains(current)))) {
          watchAttachment(current)
        }
      })
      // A shell observer misses removal of the shell itself. Watch only its
      // ancestors' direct children so message streaming stays outside discovery.
      for (let parent = shell.parentElement; parent; parent = parent.parentElement) {
        attachmentObserver.observe(parent, { childList: true })
      }
    }
    const scan = () => {
      if (!enabled || stopped) return
      const shell = document.querySelector(shellSelector)
      if (shell !== observedShell) {
        observer?.disconnect()
        observedShell = shell
        watchAttachment(shell)
        if (shell) {
          observer = new MutationObserver((records) => {
            if (records.some((record) => !mount?.owns(record.target))) scan()
          })
          observer.observe(shell, { subtree: true, childList: true, attributes: true,
            attributeFilter: ['aria-current', 'data-worktree-id'] })
        }
      }
      const viewport = shell?.querySelector(viewportSelector)
      const nativeButton = viewport?.querySelector(nativeSearchSelector)
      let searchBlock = nativeButton
      while (searchBlock && searchBlock.parentElement !== viewport) searchBlock = searchBlock.parentElement
      if (mount && (mount.nativeButton !== nativeButton || mount.viewport !== viewport ||
          mount.searchBlock !== searchBlock || !mount.mounted())) {
        mount.stop()
        mount = null
      }
      if (searchBlock && !mount) mount = mountSearch(viewport, searchBlock, nativeButton)
      else mount?.sync()
      if (mount) {
        stopDiscovery()
        watchContext()
      }
      else if (discoveryTimer === null) discoveryTimer = setInterval(scan, 400)
    }
    const teardown = () => {
      stopDiscovery()
      observer?.disconnect()
      attachmentObserver?.disconnect()
      observer = observedShell = attachmentObserver = null
      unsubscribeStore?.()
      observedStore = unsubscribeStore = null
      mount?.stop()
      mount = null
    }
    const applyPref = () => {
      const next = pref('enableJapaneseSearch')
      if (stopped || enabled === next) return
      enabled = next
      if (!enabled) { teardown(); return }
      scan()
      void window.__cueHist?.ready?.then(() => {
        if (enabled && !stopped && mount) watchContext()
      })
    }
    const unsubscribe = onPrefChange(applyPref)
    window.__cueVaultSearch = {
      rev: VAULT_SEARCH_REV,
      stop: () => {
        stopped = true
        unsubscribe()
        teardown()
      },
    }
    const prefsReady = window.__cuePrefs?.ready
    if (prefsReady) void Promise.resolve(prefsReady).then(applyPref, applyPref)
    else applyPref()
  }) }
  // 9. 左上とワークツリー行から、Orca の新規エージェントタブを開く。
  const NEW_CHAT_REV = 19
  if (window.__cueNewChat?.rev !== NEW_CHAT_REV) { whenReady(() => {
    window.__cueNewChat?.stop?.()

    const shellSelector = '[data-sidebar-content-shell]'
    const worktreeSelector = '[data-sidebar-projects-list] [data-worktree-id][role="option"]'
    const surfaceSelector = '[data-worktree-card-surface]'
    const timeSelector = '[data-worktree-card-hover-trigger] [data-worktree-card-slot="time"]'
    const searchSelector = 'button:has(> .lucide-search)'
    const paneHostSelector = '[data-retained-pane-host], [data-workspace-shell-content]'
    const homeGroupSelector = '[data-workspace-shell-content]'
    const tabStripSelector = '[data-tab-group-strip-id] .terminal-tab-strip'
    const titlebarTabsSelector = '.titlebar #titlebar-tabs'
    const navigationSelector = '.compact-agent-row, .terminal-tab-strip [data-tab-id]'
    const byWorktreeKey = 'cue:last-agent-by-wt'
    const lastAgentKey = 'cue:last-agent'
    const newChatLabel = () => t('新しいチャット', 'New chat')
    const pen = '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M16.376 3.622a1 1 0 0 1 4.002 4.002L12.368 15.634a2 2 0 0 1-.843.497l-2.51.742a.5.5 0 0 1-.621-.621l.742-2.51a2 2 0 0 1 .497-.843z"/>'
    const icon = (size, paths) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`
    const folder = icon(14, '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2Z"/>')
    const plus = icon(14, '<path d="M12 5v14M5 12h14"/>')
    const folderPlus = icon(14, '<path d="M20 20H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h4l2 2h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2ZM12 10v6m-3-3h6"/>')
    const arrow = icon(16, '<path d="M12 19V5m-7 7 7-7 7 7"/>')
    const effortLabelsJa = { off: 'オフ', minimal: '最小', low: '低', medium: '中', high: '高', xhigh: '最高', max: '最大', default: '既定' }
    const effortLabelsEn = { off: 'Off', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Max', max: 'Max', default: 'Default' }
    const effortLabels = () => (uiLang() === 'ja' ? effortLabelsJa : effortLabelsEn)
    const read = (key, fallback) => {
      try { return JSON.parse(localStorage.getItem(key)) ?? fallback } catch { return fallback }
    }
    let launchSequence = 0, lastRemembered = 0
    const lastRememberedByWorktree = new Map()
    const lastAgent = () => {
      try { return localStorage.getItem(lastAgentKey) } catch { return null }
    }
    const remember = (wid, agent, sequence) => {
      try {
        if (sequence > (lastRememberedByWorktree.get(wid) || 0)) {
          localStorage.setItem(byWorktreeKey, JSON.stringify({ ...read(byWorktreeKey, {}), [wid]: agent }))
          lastRememberedByWorktree.set(wid, sequence)
        }
        if (sequence > lastRemembered) {
          localStorage.setItem(lastAgentKey, agent)
          lastRemembered = sequence
        }
      } catch {}
    }
    const error = (title = t('新しいチャットを開けませんでした', 'Could not open new chat')) => notify({ title, compact: true, autoCloseMs: 2500 })
    const quickLaunch = () => window.__cuePrefs?.get?.('enableNewChatQuickLaunch') === true

    const pickUnique = (values, matches) => {
      const hits = new Set(values.filter((value) => {
        try { return matches(value) } catch { return false }
      }))
      return hits.size === 1 ? hits.values().next().value : null
    }
    const fnSource = (value) => Function.prototype.toString.call(value)
    const fnWith = (values, ...patterns) => pickUnique(values, (value) =>
      typeof value === 'function' && patterns.every((pattern) => typeof pattern === 'function' ? pattern(value, fnSource(value)) : pattern.test(fnSource(value))))

    const loadOrca = async () => {
      const urls = [...new Set([...document.querySelectorAll('link[rel="modulepreload"]')].map((link) => link.href))]
      const importBy = async (pattern) => {
        const mods = await Promise.all(urls.filter((url) => pattern.test(new URL(url).pathname)).map((url) => import(url).catch(() => null)))
        return mods.filter(Boolean)
      }
      const exportsOf = (mods) => mods.flatMap((mod) => Object.values(mod))
      const importOr = async (primary, fallback) => {
        const mods = await importBy(primary)
        return mods.length ? mods : importBy(fallback)
      }
      const [storeMods, launchMods, repoMods, detectMods, prefMods, availMods, providerMods, statusMods, catalogMods] = await Promise.all([
        importOr(/\/store-(?!patch-)[\w$-]+\.js$/, /\/client-[\w$-]+\.js$/),
        importOr(/\/launch-agent-in-new-tab-[\w$-]+\.js$/, /\/worktree-activation-[\w$-]+\.js$/),
        importOr(/\/repo-removal-[\w$-]+\.js$/, /\/client-[\w$-]+\.js$/),
        importOr(/\/agent-detection-target-inventory-[\w$-]+\.js$/, /\/worktree-activation-[\w$-]+\.js$/),
        importOr(/\/use-host-agent-launch-preferences-[\w$-]+\.js$/, /\/worktree-activation-[\w$-]+\.js$/),
        importOr(/\/host-chat-program-acquisition-[\w$-]+\.js$/, /\/worktree-activation-[\w$-]+\.js$/),
        importOr(/\/chat-provider-agents-[\w$-]+\.js$/, /\/worktree-activation-[\w$-]+\.js$/),
        importBy(/\/runtime-status-owner-[\w$-]+\.js$/),
        importBy(/\/agent-catalog-[\w$-]+\.js$/),
      ])
      const storeExports = exportsOf(storeMods)
      const launchExports = exportsOf(launchMods)
      const repoExports = exportsOf(repoMods)
      const detectExports = exportsOf(detectMods)
      const prefExports = exportsOf(prefMods)
      const availabilityExports = exportsOf(availMods)
      const providerExports = exportsOf(providerMods)
      const statusExports = exportsOf(statusMods)
      const catalogExports = exportsOf(catalogMods)

      const store = pickUnique(storeExports, (value) =>
        typeof value?.subscribe === 'function' && typeof value?.getState === 'function' &&
        'activeWorktreeId' in value.getState() && 'unifiedTabsByWorktree' in value.getState())
      // launch-agent-in-new-tab-*.js in modulepreload exports launchAgentInNewTabWithOutcome under a minified name.
      const launch = fnWith(launchExports, (v) => v.length === 1, /\.agent\b/, /\btry\s*\{/, /\bcatch\b/)
      const rpc = fnWith(repoExports, (v) => v.length === 3, /agentSession\.rewind/, /timeoutMs/)
      const focus = fnWith(storeExports, /\.cancel\(\)/, /\.reclaim\(/, /pointerdown/, /\brequest\s*:/)
      const terminalFocus = fnWith(storeExports, /requestAnimationFrame\(/, /data-terminal-chat-view/, /\.xterm-helper-textarea/, /shouldFocus/)
      const detectedIdsFallback = fnWith(detectExports, (v) => v.length === 2, /return\s+[\w$]+\?[\w$]+\([\w$]+,[\w$]+\):null/)
      const detectedInventory = fnWith(detectExports, (v) => v.length === 2, /\bids\s*:\s*null/, /[`'"]unresolved[`'"]/)
        || (detectedIdsFallback ? (context, wid) => ({ ids: detectedIdsFallback(context, wid) ?? null }) : null)
      const detect = fnWith(detectExports, (v) => v.length === 2, /Promise\.resolve\(\[\]\)/, (v, s) => !/listSessions/.test(s))
      const preferences = fnWith(prefExports, (v) => v.length === 2, /\bworktreeId\b/, /\bkind\s*:/, (v, s) => !/JSON\.stringify/.test(s))
      const available = fnWith(availabilityExports, /\bexecutionHostId\b/, /\.filter\(/, /\bnew Set\b/)
      const programStatus = fnWith(availabilityExports, /\bprogram\s*:/, /\bchatEligibility\s*:/, /\bcatalogReady\s*:/)
      const availabilityTarget = fnWith(availabilityExports, /\bowner\s*:/, /\.worktreeId\b/, /[`'"]ssh:[`'"]/)
      const watchAvailability = fnWith(availabilityExports, /\.executionHostId\b/, /\.runtimeId\b/,
        /\.pairingRevision\b/, /\.holders\b/, /queueMicrotask\(/)
      const availabilityModel = fnWith(availabilityExports, /\.get\(/, /\?\.model\b/)
      const availListeners = [...new Set(availabilityExports)].filter((v) => typeof v === 'function' && v.length === 1 && /\.add\(/.test(fnSource(v)) && /\.delete\(/.test(fnSource(v)))
      const onAvailabilityChange = fnWith(availabilityExports, (v) => v.length === 1, /\.add\(/, /\.delete\(/)
        || (availListeners.length ? (cb) => { const unsubs = availListeners.map((fn) => fn(cb)); return () => { for (const u of unsubs) if (typeof u === 'function') u() } } : null)
      const nativeAvailability = programStatus && availabilityTarget && watchAvailability && onAvailabilityChange
        ? { programStatus, availabilityTarget, watchAvailability, availabilityModel, onAvailabilityChange }
        : null
      const hostAgents = fnWith(providerExports, (v) => v.length === 2, /\bnew Set\b/, /\.map\(/, /\.agent\b/, (v, s) => !/managedRuntime/.test(s))
      const hostStatuses = fnWith(statusExports, (v) => v.length === 0, /\.readStatuses\(\)/)
      const agentLabel = fnWith(catalogExports, (v) => v.length === 1, /\.find\(/, /\?\.label\b/)
      const resolved = {
        store, launch, rpc, focus, terminalFocus, detectedInventory, detect, preferences, available,
        nativeAvailability, hostAgents, hostStatuses, agentLabel,
      }
      const requiredKeys = Object.keys(resolved)
      diagnostics.missing = requiredKeys.filter((k) => !resolved[k])
      diagnostics.ready = diagnostics.missing.length === 0
      if (urls.length > 0 && diagnostics.missing.length > 0) {
        console.warn('[Chat UI Enhance] new-chat loadOrca missing:', diagnostics.missing.join(', '))
        notify({
          key: 'cue-missing-new-chat',
          title: t('Chat UI Enhance: 一部の内部フックが未接続です', 'Chat UI Enhance: Some Orca hooks are missing'),
          body: `new-chat: ${diagnostics.missing.join(', ')}`,
          autoCloseMs: 8000,
        })
      }
      return resolved
    }

    const diagnostics = { ready: false, missing: [] }

    let stopped = false
    let lifetime = null, adapterPromise, orca, unsubscribeStore, observer
    let topRow, home, menu, lastWorktree, pendingFocus, pendingActivation, quickMode
    let queued = false, frame = null
    const pens = new Map()
    let flatPairs
    const iconMarkup = new WeakMap()
    const state = () => orca?.store?.getState()
    const treeHost = (tree) => tree?.hostId || tree?.executionHostId
    let indexedWorktrees, treesById
    const findTree = (current, wid, host) => {
      if (host) {
        const known = current?.getKnownWorktreeById?.(wid, host)
        if (known) return known
      }
      const groups = current?.worktreesByRepo
      if (!treesById || groups !== indexedWorktrees) {
        indexedWorktrees = groups
        treesById = new Map()
        for (const tree of Object.values(groups ?? {}).flat()) {
          const matches = treesById.get(tree.id)
          if (matches) matches.push(tree)
          else treesById.set(tree.id, [tree])
        }
      }
      const matches = treesById.get(wid) ?? []
      if (host) return matches.find((item) => (treeHost(item) || 'local') === host)
      if (matches.length === 1) return matches[0]
      if (!matches.length) return current?.getKnownWorktreeById?.(wid)
    }
    const rowInfo = (row, current) => {
      const wid = row.dataset.worktreeId
      const identity = row.dataset.worktreeHostIdentity
      const rowHost = (identity && parseRowHost(identity)) || undefined
      const tree = findTree(current, wid, rowHost) ??
        fiberPropsOf(row.querySelector(surfaceSelector), (props) => props.worktree?.id === wid)?.worktree
      const host = rowHost || treeHost(tree)
      return { wid, host, tree, row }
    }
    const worktreeRows = (root, current) => [...root.querySelectorAll(worktreeSelector)].map((row) => rowInfo(row, current))
    const worktree = (target, current = state()) => {
      const { wid, host, row } = target
      const tree = target.tree ?? findTree(current, wid, host)
      if (!tree && !row?.isConnected) return null
      const branch = tree?.branch?.replace(/^refs\/heads\//, '')
      const fallback = tree?.path || wid.split('::').at(-1)
      const repo = current?.repos?.find((item) => item.id === tree?.repoId)?.displayName
      const name = tree?.displayName || branch || row?.querySelector('[data-worktree-title-inline-rename]')?.textContent?.trim() ||
        fallback.split(/[\\/]/).filter(Boolean).at(-1) || repo || wid
      return { wid, host: host || treeHost(tree), row, name, repo, repoId: tree?.repoId ?? target.repoId }
    }
    const worktreeKey = ({ wid, host }) => JSON.stringify([wid, host ?? 'local'])
    const worktrees = () => {
      const current = state()
      const rows = worktreeRows(document, current)
      const stored = Object.values(current?.worktreesByRepo ?? {}).flat()
        .filter((tree) => tree.id && tree.id !== 'global-floating-terminal')
        .map((tree) => ({ wid: tree.id, host: treeHost(tree), tree }))
      const entries = new Map()
      for (const entry of [...rows, ...stored]) {
        const target = worktree(entry, current)
        if (target && !entries.has(worktreeKey(target))) entries.set(worktreeKey(target), target)
      }
      return [...entries.values()]
    }
    const destination = (rows, current = state()) => {
      const currentId = current?.activeWorktreeId
      if (currentId && currentId !== 'global-floating-terminal') {
        const host = current.activeWorkspaceExecutionHostId ?? undefined
        const row = rows.find((item) => item.wid === currentId && (!host || item.host === host)) ??
          rows.find((item) => item.wid === currentId && item.row.matches('[aria-current="page"]'))
        const active = worktree({ wid: currentId, host, row: row?.row, tree: row?.tree }, current)
        if (active) {
          lastWorktree = { wid: active.wid, host: active.host }
          return active
        }
      }
      const previous = lastWorktree && worktree({
        ...lastWorktree, ...rows.find((item) => item.wid === lastWorktree.wid &&
          (!lastWorktree.host || item.host === lastWorktree.host || !item.host)),
      }, current)
      const stored = Object.values(current?.worktreesByRepo ?? {}).flat()
        .find((tree) => tree?.id && tree.id !== 'global-floating-terminal')
      return previous || (rows.length ? worktree(rows[0], current) :
        stored ? worktree({ wid: stored.id, tree: stored }, current) : null)
    }
    const workspaceState = (current, target) =>
      target.host && target.host !== current.activeWorkspaceExecutionHostId
        ? { ...current, activeWorktreeId: target.wid, activeWorkspaceExecutionHostId: target.host }
        : current
    const choices = (target, current = state()) => {
      const empty = { agents: [], initial: null, immediate: null, detected: null }
      if (!target || !current || !orca.detectedInventory || !orca.preferences) return empty
      const context = workspaceState(current, target)
      const detected = orca.detectedInventory(context, target.wid)?.ids ?? null
      const found = Array.isArray(detected) ? detected : []
      const workspace = { kind: workspaceKindOf(target.wid), worktreeId: target.wid }
      const prefs = orca.preferences(context, target.wid)
      const disabled = new Set(prefs?.disabledTuiAgents ?? current.settings?.disabledTuiAgents)
      const availability = orca.nativeAvailability
      const endpoint = availability?.availabilityTarget(context, workspace)
      const candidates = new Set(found)
      if (availability) {
        for (const agent of orca.available?.(context, workspace, detected) ?? []) candidates.add(agent)
        // Orca's launchable-agent list can omit a provider until its first snapshot.
        const statuses = context.hostStatuses ?? orca.hostStatuses?.()
        if (endpoint && statuses) {
          for (const agent of orca.hostAgents?.(endpoint.executionHostId, statuses) ?? []) candidates.add(agent)
        }
      }
      let needsAvailability = false
      const installed = [...candidates].filter((agent) => {
        if (typeof agent !== 'string' || agent === 'auto' || agent === 'blank' || disabled.has(agent)) return false
        const program = availability?.programStatus(context, agent, workspace, detected)?.program
        if (program === 'unlearned' || program === 'unknown') needsAvailability = true
        return program === 'available' || found.includes(agent)
      })
      const agents = installed.includes('opencode2') ? installed.filter((agent) => agent !== 'opencode') : installed
      const active = activeTabAgent(current, target)
      const activeHere = target.wid === current.activeWorktreeId ? active : null
      const previous = read(byWorktreeKey, {})
      const perWorktree = Object.hasOwn(previous, target.wid) ? previous[target.wid] : null
      const globalAgent = lastAgent()
      const initial = [activeHere, perWorktree, active, prefs?.defaultTuiAgent, globalAgent].find((agent) => agents.includes(agent)) ?? agents[0]
      const immediate = [prefs?.defaultTuiAgent, perWorktree, globalAgent].find((agent) => agents.includes(agent)) ?? agents[0]
      return { agents, initial, immediate, detected, endpoint, needsAvailability }
    }
    const waitForAvailability = async ({ endpoint, needsAvailability }, signal) => {
      const availability = orca.nativeAvailability
      if (!availability || !needsAvailability || !endpoint?.target || endpoint.runtimeId === undefined || signal.aborted) return
      if (Array.isArray(endpoint.hostCapabilities) &&
          !endpoint.hostCapabilities.includes('agent-session.structured.availability.v1')) return
      const readModel = () => availability.availabilityModel?.(endpoint.executionHostId, endpoint.runtimeId, endpoint.pairingRevision)
      const initial = readModel()
      if (initial?.state === 'received') return
      const { promise, resolve } = Promise.withResolvers()
      let unsubscribe, release, timer
      signal.addEventListener('abort', resolve, { once: true })
      try {
        unsubscribe = availability.onAvailabilityChange(() => {
          if (!availability.availabilityModel || readModel() !== initial) resolve()
        })
        release = availability.watchAvailability(endpoint)
        timer = setTimeout(resolve, 1200)
        await promise
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', resolve)
        try { unsubscribe?.() } finally { release?.() }
      }
    }
    const agentName = (agent) => orca?.agentLabel?.(agent) ||
      ({ claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', opencode2: 'OpenCode 2', pi: 'Pi' })[agent] || agent
    const titleFor = (target, agent) => [newChatLabel(), [...new Set([target?.repo, target?.name].filter(Boolean))].join(' / '),
      agent && agentName(agent)].filter(Boolean).join(' · ')

    const activeTabAgent = (current, target) => {
      const groups = current?.unifiedTabsByWorktree
      if (groups && typeof groups === 'object') {
        const wid = current.activeWorktreeId || target?.wid
        const list = Array.isArray(groups[wid]) ? groups[wid] : Object.values(groups).flat()
        const tab = (current.activeTabId && list.find((item) => item?.id === current.activeTabId)) ||
          (target?.wid && Array.isArray(groups[target.wid]) ? groups[target.wid].find((item) => item?.isActive || item?.active) : null)
        const agent = tab?.agentSessionAgent || tab?.agent
        if (typeof agent === 'string' && agent) return agent
      }
      const focused = document?.querySelector('.compact-agent-row[data-focused-agent-pane="true"] [data-agent-icon]')
        ?? document?.querySelector('.terminal-tab-strip [data-tab-id][data-active="true"] [data-agent-icon]')
      return focused?.dataset?.agentIcon || null
    }
    const fallbackAgentIcons = {
      claude: "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" aria-hidden=\"true\"><path fill=\"#D97757\" d=\"M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z\"/></svg>",
      codex: "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" fill=\"currentColor\" fill-rule=\"evenodd\" aria-hidden=\"true\"><path d=\"M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z\"/></svg>",
      opencode: "<svg viewBox=\"0 0 512 512\" width=\"14\" height=\"14\" fill=\"none\" aria-hidden=\"true\"><path d=\"M320 224V352H192V224H320Z\" fill=\"currentColor\" fill-opacity=\"0.28\"/><path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M384 416H128V96H384V416ZM320 160H192V352H320V160Z\" fill=\"currentColor\"/></svg>",
      opencode2: "<svg viewBox=\"0 0 512 512\" width=\"14\" height=\"14\" fill=\"none\" aria-hidden=\"true\"><path d=\"M320 224V352H192V224H320Z\" fill=\"currentColor\" fill-opacity=\"0.28\"/><path fill-rule=\"evenodd\" clip-rule=\"evenodd\" d=\"M384 416H128V96H384V416ZM320 160H192V352H320V160Z\" fill=\"currentColor\"/></svg>",
      pi: "<svg viewBox=\"0 0 24 24\" width=\"14\" height=\"14\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\"><path d=\"M5 7h14M9 7v11M15 7v8a3 3 0 0 0 3 3\"/></svg>",
      antigravity: "<img src=\"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAMAAACdt4HsAAABYlBMVEVHcEw5iPw2i/IziPztaDo3ifeJwGA6iPhkhug3ifjtVEg6ivgujO00h/8wivRztHQ0iftrgdLrhy41ifA0iPs+mMJNrp7rWEgwifjgryrcVmJ4wXDiUlmPeMCGxWK3w0FhprPZVmJato0pktxVjflCqKqjbqeLxWKQeL/opSZBp6z1Uj3Xuy01ifwwiPg1h/87if8wh/wvivRCiv4vi+8zktxNjPsvjek1ltEwj+Q5nMTwV0BDpK9Rg+hZifJ5e8tMq6C7ZHk+h/k2h/nOW2lXsJBAn7mGdrx1vG9dgd1Jh/SebZ3lU07meDlitoKuZo1kfszdWlOgvlBWk69wgttBhe/Ia14/iOTaZ01Cj87gpSxzfbOHdqeVcaxMh9O7uz90loxwiKFah77GelWfrVdToKGSe4uud2+kcIXlky6Sm22+qENyp37Mh0iHq2pfpo6tmVeuh2LSszGJhonJlkKWi3VeO12PAAAALXRSTlMARBro/o/8f/1lxVMt8q79vAf6/cv6i23YVBo4QcePmg6TzuC5S3QaM6re4bufpM1dAAADxklEQVRYhZ2X+T9iURTAXz2VVIQYxowxY4wxM7wShWwVSrIvlchStopR+P/n3O0t3tqcH933/d5zzj339sFxBjE40dOz3dbxwegbI/z09AEE221tsf9STJyC4IEIYh2t83+aTVEAht+t8l+aRPC4TVJoNYfBi4tms3b6+voIhjw2fG1JcAFRq9WwoJxv2wdB7GMrBcgE5e18Pr8fy7ZSxPgBRKVSe35+fmyUy2VsiMU+WU8A85UKCBpIcAKCbDZrOYURkkDlqfpcbSDDyUl+HxmspjB84HQ6nyCq1epbo3F3d0INVlNwyniIO2RYW0OGbkv8kNOZTnd1ddXr9cvLt5e3WzDEicHanRjGfB3zl5cvL7e39/fxeBwMFmvA/E79LwQIrmSGtX0rwzSUTqd3dtYBv7k5PLyCOEOGXWywUEP3MObXAUcCMBSvzs62qMFKDV0if4ji+rpYLIJhaxcbzPlxzK+uLi5ubBz2AS8z7MbXzGepX+L7+gqFAjLsIcM5TsL8Un9T8oVSqbS3t7dSTFGDqYDxCwtzc8DnmCGVOscGs4MckvjC3OzsbC6XWyqVNsFAFLs/zFog7Y/w+RwyLG1Khs9mLZDx8/PRaDSHFZugoAZjvlvOR6Mzvb29x8fHS0s4CWRInf80FIwp+RlqOMaGoxWkMG5Cv5Kfnp5KJpMJ0QCKlHETfsl5wKeQIJkARYYYQGHEj0j8DOGxAAyZDBja25HAqAlj8v0RHgqFiAAZlrHhyGXUAjUPIYiG5XZQGDWhT1F/iPKCMCk3tOs/rXbF/qGQz+9wu12dvDAZDCbCCSRACpuuwE3nj/C8h/3dFhCCwWA4HIlEkMGhK+iU56/4zI0F4Qwx6AogAbw/4t3KJRsxkBzsOrxXxqvOSm5wa9EQDjpAwHeqV11YgAyR7zqCUfEAfFrLAZZCJKJ9kHapgZoHZReLiHi01jmX2AC/doYu0aBdwyi7QSG9LvvENmiterUnQB50GsLaNTjEG6A/6zwzaBXJTlA9AlLYBGYYUa15WAJJfZ7jBphBvcsAK0BvzHB4BWRACtUKK4A34jnOzwzv9/GzBPQvOw67QA3vNvIyPmDMw2ERQTCsPMkA8NPoDdObISl8NAdFCh46gkZHyMImCEQh/7aX8gPmPLxbzCBl20l+RKwUwIpACrFfbsZr31JVeAVqoJfGy34E9F/bd+GhBgEPg53xGs+YXriYAU0NT/PXeUW0w8EM3Zyr9f3lOTg4fqq1+lm4icDHEd7kBmiFF58mz9n40IDL2r8yqiQCvN/+D+aPcPZ+RgT3AAAAAElFTkSuQmCC\" width=\"14\" height=\"14\" alt=\"\" aria-hidden=\"true\">",
    }
    const ownIconSelector = '[data-cue-home], .cue-home-pop, [data-cue-home-tab], [data-cue-new-chat-top]'
    const agentIcon = (container, agent, hideWhenMissing = false) => {
      if (!agent) {
        if (container.dataset.agentIcon) delete container.dataset.agentIcon
        if (iconMarkup.get(container)) {
          iconMarkup.set(container, '')
          container.replaceChildren()
        }
        if (hideWhenMissing && !container.hidden) container.hidden = true
        return
      }
      if (container.dataset.agentIcon !== agent) container.dataset.agentIcon = agent
      const keys = agent === 'opencode2' ? [agent, 'opencode'] : [agent]
      const cached = read('cue:agent-icons', {})
      const live = [...document.querySelectorAll('[data-agent-icon]')]
        .find((element) => element !== container && !element.closest?.(ownIconSelector) &&
          keys.includes(element.dataset.agentIcon) && element.querySelector('svg, img'))
      const markup = live?.innerHTML ||
        keys.map((key) => cached[key]).find((value) => typeof value === 'string') ||
        keys.map((key) => fallbackAgentIcons[key]).find((value) => typeof value === 'string') || ''
      if (iconMarkup.get(container) !== markup) {
        iconMarkup.set(container, markup)
        container.innerHTML = markup
      }
      if (hideWhenMissing && container.hidden !== !markup) container.hidden = !markup
    }

    const closeMenu = (restoreFocus = false) => {
      if (!menu) return
      const { element, button, onChoice } = menu
      menu = null
      element.removeEventListener('click', onChoice)
      element.remove()
      button.setAttribute('aria-expanded', 'false')
      if (restoreFocus && button.isConnected) button.focus({ preventScroll: true })
    }
    const closeHome = (restoreFocus = false) => {
      if (!home) return
      const { root, tab, trigger, anchor, controller, switching } = home
      home = null
      closeMenu()
      switching?.abort()
      controller.abort()
      root.remove()
      tab?.remove()
      observer?.refresh()
      if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
      anchor?.classList.remove('cue-nc-open')
      trigger?.setAttribute('aria-expanded', 'false')
    }
    const finishLaunch = (target, agent, sequence, signal) => {
      if (signal.aborted) return
      remember(target.wid, agent, sequence)
      const rows = worktreeRows(document, state())
      const row = rows.find((item) => item.wid === target.wid &&
        (item.host === target.host || item.row === target.row))?.row ??
        (rows.filter((item) => item.wid === target.wid).length === 1 ? rows.find((item) => item.wid === target.wid).row : null)
      if (!window.__cueHist?.expandWorktree?.(target.wid, row)) {
        row?.querySelector('.compact-agent-summary-button[aria-expanded="false"]')?.click()
      }
      sync()
    }
    const tabCount = (current, wid) => {
      const tabs = current?.unifiedTabsByWorktree?.[wid]
      return Array.isArray(tabs) ? tabs.length : 0
    }
    const surfaceReady = (current, { wid, host, tabId, beforeTabId, beforeCount }) => {
      if (wid && current?.activeWorktreeId && current.activeWorktreeId !== wid) return false
      if (host && (current?.activeWorkspaceExecutionHostId || 'local') !== host) return false
      if (tabId) {
        if (current?.activeTabId === tabId) return true
        const tabs = current?.unifiedTabsByWorktree?.[wid]
        return Array.isArray(tabs) && tabs.some((entry) => (entry?.id ?? entry?.tabId ?? entry) === tabId)
      }
      return current?.activeTabId !== beforeTabId || tabCount(current, wid) > beforeCount
    }
    const launch = async (target, agent, { prompt, model, effort, onSurfaceReady, onSurfacePending } = {}) => {
      const signal = lifetime.signal
      let focusIntent
      try {
        const current = state()
        if (!orca?.launch || !orca.focus || typeof current?.setActiveWorktree !== 'function' ||
            !worktree(target, current) || !choices(target, current).agents.includes(agent)) {
          error()
          return false
        }
        const sequence = ++launchSequence
        const options = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
        focusIntent = pendingFocus = orca.focus()
        const before = { wid: target.wid, host: target.host || 'local', tabId: null, beforeTabId: current.activeTabId, beforeCount: tabCount(current, target.wid) }
        const outcome = orca.launch({
          agent, worktreeId: target.wid, requestId: window.crypto.randomUUID(), focusIntent,
          launchSource: 'tab_bar_quick_launch', workspaceExecutionHostId: target.host,
          ...(prompt ? { prompt, promptDelivery: 'auto-submit' } : {}),
          ...(model || effort ? { sessionOptions: options, chatSessionOptions: options } : {}),
        })
        if (!outcome?.surface || 'refused' in outcome) {
          focusIntent.cancel()
          if (!outcome?.refused?.failureNotified) error()
          return false
        }
        before.tabId = outcome.surface.tabId ?? null
        // Native tab creation selects the tab in its group. Switch the visible workspace
        // without spawning its default tab, which would compete with the new surface.
        const active = state()
        if (active.activeView !== 'terminal') active.setActiveView?.('terminal')
        if (active.activeWorktreeId !== target.wid ||
            (target.host && (active.activeWorkspaceExecutionHostId || 'local') !== target.host)) {
          if (target.repoId && active.activeRepoId !== target.repoId) active.setActiveRepo?.(target.repoId)
          active.setActiveWorktree(target.wid, target.host, { skipActivationSpawn: true })
        }
        if (outcome.surface.kind === 'local-terminal' || surfaceReady(state(), before)) onSurfaceReady?.()
        else onSurfacePending?.(before)
        if (outcome.surface.kind === 'local-terminal') {
          state()?.setActiveTabType?.('terminal', target.wid)
          orca.terminalFocus?.(outcome.surface.tabId, undefined, {
            shouldFocus: () => !signal.aborted && state()?.activeWorktreeId === target.wid,
          })
        }
        if (outcome.structuredSettlement) {
          const result = await outcome.structuredSettlement
          if (result?.kind !== 'structured' && result?.kind !== 'terminal') {
            if (!signal.aborted && !result?.notified) error()
            return false
          }
        } else if (outcome.terminalCompletion) {
          const result = await outcome.terminalCompletion
          if (result?.outcome?.status !== 'created') {
            if (!signal.aborted) error()
            return false
          }
        }
        finishLaunch(target, agent, sequence, signal)
        return !signal.aborted
      } catch {
        focusIntent?.cancel()
        if (!signal.aborted) error()
        return false
      }
    }
    const prepareChoices = async (target, signal) => {
      let options = choices(target)
      if (options.detected === null && orca.detect) {
        let timer
        try {
          await Promise.race([
            orca.detect(workspaceState(state(), target), target.wid),
            new Promise((resolve) => { timer = setTimeout(resolve, 1500) }),
          ])
        } catch (cause) {
          console.warn('[cue:new-chat] agent detection', cause)
        } finally {
          clearTimeout(timer)
        }
        if (signal.aborted) return null
        options = choices(target)
      }
      if (options.needsAvailability) {
        await waitForAvailability(options, signal)
        if (signal.aborted) return null
        options = choices(target)
      }
      return options
    }
    const effortChoices = (model) => {
      const entries = model?.efforts ?? model?.thinkingLevels
      if (!Array.isArray(entries)) return []
      const labels = effortLabels()
      return entries.flatMap((entry) => {
        const value = entry?.value ?? entry?.id
        if (typeof value !== 'string' || !value) return []
        return [{ value, label: Object.hasOwn(labels, value) ? labels[value] : entry.label ?? value }]
      })
    }
    const savedOptions = (view) => state()?.settings?.nativeChatSessionOptions?.[view.agent]
    const selectModel = (view, model, fallbackEffort) => {
      const effort = savedOptions(view)?.valuesByModel?.[model?.id]?.effort ?? fallbackEffort
      view.model = model
      view.effort = !view.models.length || effortChoices(model).some((entry) => entry.value === effort) ? effort : undefined
    }
    const createHomeTab = (view) => {
      const tab = document.createElement('div')
      tab.className = 'cue-home-tab'
      tab.setAttribute('data-cue-home-tab', '')
      tab.setAttribute('role', 'tab')
      tab.setAttribute('aria-selected', 'true')
      const tabLabel = newChatLabel()
      tab.title = tabLabel
      tab.innerHTML = `<span class="cue-home-tab-icon" aria-hidden="true"></span><span class="cue-home-tab-label">${tabLabel}</span>
        <button type="button" class="cue-home-tab-close" aria-label="${t('新しいチャットを閉じる', 'Close new chat')}">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>`
      const close = tab.querySelector('.cue-home-tab-close')
      const listeners = { signal: view.controller.signal }
      for (const type of ['pointerdown', 'mousedown']) close.addEventListener(type, (event) => event.stopPropagation(), listeners)
      close.addEventListener('click', (event) => {
        event.stopPropagation()
        if (event.button === 0) closeHome(true)
      }, listeners)
      tab.addEventListener('auxclick', (event) => {
        if (event.button !== 1) return
        event.preventDefault()
        event.stopPropagation()
        closeHome(true)
      }, listeners)
      tab.addEventListener('click', (event) => {
        event.stopPropagation()
        view.input.focus({ preventScroll: true })
      }, listeners)
      return tab
    }
    const isUsablePane = (el) => {
      if (!el || !el.isConnected) return false
      for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
        if (cur.hidden || cur.inert === true || cur.hasAttribute?.('inert') || cur.getAttribute?.('aria-hidden') === 'true') return false
        const style = cur.style
        if (style?.display === 'none' || style?.visibility === 'hidden' || style?.pointerEvents === 'none' || style?.opacity === '0') return false
        if (typeof getComputedStyle === 'function') {
          const cs = getComputedStyle(cur)
          if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none' || cs.opacity === '0') return false
        }
      }
      return true
    }
    const isUsableTitlebarSlot = (el) => {
      const bar = el?.closest?.('.titlebar')
      return Boolean(bar && isUsablePane(bar))
    }
    const attachHomeTab = (view) => {
      const group = view.root.closest(homeGroupSelector)
      const strip = (group && [...group.querySelectorAll(tabStripSelector)].find(isUsablePane))
        ?? (group && [...group.querySelectorAll(titlebarTabsSelector)].find(isUsableTitlebarSlot))
        ?? [...document.querySelectorAll(titlebarTabsSelector)].find(isUsableTitlebarSlot)
        ?? [...document.querySelectorAll(tabStripSelector)].find(isUsablePane)
        ?? null
      if (strip) {
        if (strip.lastElementChild !== view.tab) {
          strip.append(view.tab)
          view.tab.scrollIntoView?.({ inline: 'nearest', block: 'nearest' })
        }
      } else if (view.tab.isConnected) {
        view.tab.remove()
      }
    }
    const syncHome = (view) => {
      const { pills, root, tab, input, send, busy, switching, agent, model, effort, loading, target } = view
      const efforts = effortChoices(model)
      const text = { worktree: target.name, agent: agent ? agentName(agent) : t('エージェント', 'Agent'),
        model: model?.label ?? model?.id ?? t('モデル', 'Model'), effort: efforts.find((entry) => entry.value === effort)?.label ?? t('既定', 'Default') }
      for (const [kind, pill] of Object.entries(pills)) {
        pill.querySelector('.cue-home-pill-label').textContent = text[kind]
        pill.disabled = busy || (kind !== 'worktree' && !!switching) ||
          (kind === 'agent' && !view.agents.length) || (kind === 'model' && !view.models.length)
      }
      pills.model.hidden = !loading && !model
      pills.effort.hidden = !efforts.length
      if (loading) pills.model.dataset.loading = 'true'
      else delete pills.model.dataset.loading
      if (switching) pills.agent.dataset.loading = 'true'
      else delete pills.agent.dataset.loading
      agentIcon(root.querySelector('.cue-home-head-icon'), agent, true)
      agentIcon(pills.agent.querySelector('.cue-home-pill-icon'), agent, true)
      const tabIcon = tab.querySelector('.cue-home-tab-icon')
      agentIcon(tabIcon, agent, false)
      if (!tabIcon.firstElementChild) tabIcon.innerHTML = icon(14, pen)
      if (busy) tab.dataset.busy = 'true'
      else delete tab.dataset.busy
      input.disabled = busy
      send.disabled = busy || !!switching || !agent
      if (busy) send.dataset.busy = 'true'
      else delete send.dataset.busy
      const empty = !input.value.trim()
      if (empty) send.dataset.empty = 'true'
      else delete send.dataset.empty
      send.setAttribute('aria-label', empty ? t('新しいチャットを開く', 'Open new chat') : t('送信', 'Send'))
    }
    const loadModels = async (view) => {
      const generation = ++view.modelGeneration
      const { target, agent, endpoint } = view
      const saved = savedOptions(view)
      view.models = []
      selectModel(view, saved?.model ? { id: saved.model, label: saved.model } : null)
      view.loading = !!(agent && orca.rpc)
      syncHome(view)
      if (!view.loading) return
      let models = []
      let configured = null
      try {
        const rpcTarget = endpoint?.target ?? { kind: 'local' }
        const baseParams = { agent, ...(target.wid ? { worktree: 'id:' + target.wid } : {}) }
        let catalog = await orca.rpc(rpcTarget, 'agentSession.modelCatalog', baseParams)
        for (let attempt = 0; attempt < 2 && catalog && (catalog.listingInProgress || catalog.waitExpired) &&
            !(Array.isArray(catalog.models) && catalog.models.length); attempt++) {
          if (home !== view || generation !== view.modelGeneration) return
          catalog = await orca.rpc(rpcTarget, 'agentSession.modelCatalog', { ...baseParams, waitForListing: true })
        }
        if (Array.isArray(catalog?.models)) models = catalog.models.filter((model) => typeof model?.id === 'string' && model.id)
        if (catalog?.configured && typeof catalog.configured === 'object') configured = catalog.configured
      } catch {}
      if (home !== view || generation !== view.modelGeneration) return
      if (models.length) {
        view.models = models
        const preferred = models.find((model) => model.id === saved?.model) ??
          (configured?.model ? models.find((model) => model.id === configured.model) : null) ??
          models.find((model) => model.isDefault) ?? models[0]
        const configuredEffort = configured?.model === preferred?.id ? configured?.effort : undefined
        selectModel(view, preferred, configuredEffort)
      }
      view.loading = false
      syncHome(view)
    }
    const setHomeTarget = async (view, target) => {
      view.switching?.abort()
      const attempt = view.switching = new AbortController()
      view.modelGeneration++
      Object.assign(view, { target, agent: null, agents: [], model: null, models: [], effort: null, loading: false })
      syncHome(view)
      let options
      try { options = await prepareChoices(target, attempt.signal) } catch {}
      if (home !== view || attempt.signal.aborted) return
      view.switching = null
      view.agents = options?.agents ?? []
      view.agent = options?.initial
      view.endpoint = options?.endpoint
      if (!view.agent) error(t('利用できるエージェントがありません', 'No available agents'))
      void loadModels(view)
    }
    const navigation = (current = state()) => [current?.activeTabId, current?.activeWorktreeId, current?.activeView]
    const submitHome = async (view) => {
      if (view.busy || view.switching || !view.agent) return
      const draft = view.input.value
      closeMenu()
      view.busy = true
      syncHome(view)
      const success = await launch(view.target, view.agent, {
        prompt: draft.trim(), model: view.model?.id, effort: view.effort,
        onSurfaceReady: () => { if (home === view) closeHome() },
        onSurfacePending: (before) => { if (home === view) view.pendingLaunch = before },
      })
      if (success) {
        if (home === view) closeHome()
        return
      }
      if (home === view) {
        view.navigation = navigation()
        view.pendingLaunch = null
        view.busy = false
        syncHome(view)
        view.input.focus({ preventScroll: true })
      } else if (!home && draft.trim() && !lifetime?.signal.aborted) {
        openHome(view.target, view.trigger?.isConnected ? view.trigger : null, {
          agents: view.agents,
          initial: view.agent,
          endpoint: view.endpoint,
        })
        if (home) {
          home.input.value = draft
          if (view.model) home.model = view.model
          if (view.effort) home.effort = view.effort
          syncHome(home)
          home.input.focus({ preventScroll: true })
        }
      }
    }
    const choose = (index) => {
      const entry = menu?.entries[index]
      if (!entry || !home) return
      const { kind } = menu
      const view = home
      if (entry.action) {
        const current = state()
        closeMenu()
        if (typeof current?.openModal !== 'function') return
        if (entry.action === 'new-worktree') {
          const { agent, target } = view
          if (isProjectWorktreeBlocked(target.repoId)) return
          closeHome()
          current.openModal('new-workspace-composer', {
            ...(target?.repoId ? { initialRepoId: target.repoId } : {}),
            ...(agent ? { recovery: { agent } } : {}), telemetrySource: 'sidebar',
          })
        } else {
          view.awaitingProject = { beforeKeys: new Set(worktrees().map(worktreeKey)), sawModal: false }
          current.openModal('add-repo', {})
        }
        return
      }
      closeMenu(true)
      if (kind === 'worktree') {
        if (worktreeKey(view.target) !== entry.value) void setHomeTarget(view, entry.target)
      } else if (kind === 'agent') {
        if (view.agent !== entry.value) {
          view.agent = entry.value
          void loadModels(view)
        }
      } else {
        if (kind === 'model') selectModel(view, entry.model)
        else view.effort = entry.value
        syncHome(view)
      }
    }
    const openMenu = (view, button) => {
      const toggle = menu?.button === button
      closeMenu(toggle)
      if (toggle || view.busy || button.disabled) return
      const kind = button.dataset.cueHomePicker
      const selected = { worktree: worktreeKey(view.target), agent: view.agent, model: view.model?.id, effort: view.effort }[kind]
      const entries = kind === 'worktree' ? worktrees().map((target) =>
        ({ value: worktreeKey(target), label: target.name, sub: target.repo, target })) : kind === 'agent'
        ? view.agents.map((agent) => ({ value: agent, label: agentName(agent) }))
        : kind === 'model' ? view.models.map((model) =>
          ({ value: model.id, label: model.label ?? model.id, sub: model.description, model }))
          : effortChoices(view.model)
      const workspaceCount = entries.length
      if (kind === 'worktree' && typeof state()?.openModal === 'function') {
        if (!isProjectWorktreeBlocked(view.target.repoId)) entries.push({ action: 'new-worktree', label: t('新しいワークツリー…', 'New worktree…'), icon: plus })
        entries.push({ action: 'new-project', label: t('新しいプロジェクト…', 'New project…'), icon: folderPlus })
      }
      if (!entries.length) return
      const element = document.createElement('div')
      element.className = 'cue-ctx cue-home-pop'
      element.setAttribute('role', 'menu')
      const items = entries.map((entry, index) => {
        if (entry.action && workspaceCount && index === workspaceCount) {
          const separator = document.createElement('div')
          separator.className = 'cue-ctx-sep cue-home-pop-sep'
          separator.setAttribute('role', 'separator')
          element.append(separator)
        }
        const item = document.createElement('button')
        item.type = 'button'
        item.className = 'cue-ctx-item cue-home-pop-item'
        item.tabIndex = -1
        item.innerHTML = '<span class="cue-home-pop-icon" aria-hidden="true" hidden></span><span class="cue-home-pop-name"></span>'
        if (entry.action) {
          item.classList.add('cue-home-pop-action')
          item.dataset.cueHomeAction = entry.action
          item.setAttribute('role', 'menuitem')
        } else {
          item.setAttribute('role', 'menuitemradio')
          item.setAttribute('aria-checked', String(entry.value === selected))
          item.insertAdjacentHTML('beforeend', '<span class="cue-home-pop-check" aria-hidden="true"></span>')
        }
        if (kind === 'agent') agentIcon(item.firstElementChild, entry.value, true)
        else if (kind === 'worktree') { item.firstElementChild.innerHTML = entry.icon ?? folder; item.firstElementChild.hidden = false }
        item.querySelector('.cue-home-pop-name').textContent = entry.label
        if (entry.sub) {
          const sub = document.createElement('span')
          sub.className = 'cue-home-pop-sub'
          sub.textContent = entry.sub
          item.lastElementChild.before(sub)
        }
        element.append(item)
        return item
      })
      const onChoice = (event) => choose(items.indexOf(event.target.closest('.cue-home-pop-item')))
      element.addEventListener('click', onChoice)
      menu = { element, button, items, entries, kind, onChoice }
      button.setAttribute('aria-expanded', 'true')
      document.body.append(element)
      const rect = button.getBoundingClientRect()
      element.style.left = Math.max(4, Math.min(rect.left, innerWidth - element.offsetWidth - 4)) + 'px'
      element.style.top = Math.max(4, Math.min(rect.bottom + 4, innerHeight - element.offsetHeight - 4)) + 'px'
      ;(items[entries.findIndex((entry) => !entry.action && entry.value === selected)] || items[0]).focus({ preventScroll: true })
    }
    const homePane = () =>
      [...document.querySelectorAll('[data-retained-pane-host]')].find(isUsablePane) ??
      [...document.querySelectorAll('[data-workspace-shell-content] > .relative')].find(isUsablePane) ??
      [...document.querySelectorAll('[data-workspace-shell-content]')].find(isUsablePane) ??
      null
    const openHome = (target, trigger, options) => {
      const pane = homePane()
      if (!pane) { error(); return }
      const root = document.createElement('div')
      root.className = 'cue-home'
      root.setAttribute('data-cue-home', '')
      root.setAttribute('role', 'dialog')
      root.setAttribute('aria-label', newChatLabel())
      const pill = (kind, logo) => `<button type="button" class="cue-home-pill" data-cue-home-picker="${kind}" aria-haspopup="menu" aria-expanded="false">${logo === undefined ? '' : `<span class="cue-home-pill-icon" aria-hidden="true">${logo}</span>`}<span class="cue-home-pill-label"></span><span class="cue-home-pill-caret" aria-hidden="true"></span></button>`
      root.innerHTML = `<div class="cue-home-panel"><div class="cue-home-inner">
        <div class="cue-home-head"><span class="cue-home-head-icon" aria-hidden="true" hidden></span><h1 class="cue-home-title">${t('何に取り組みましょうか？', 'What would you like to work on?')}</h1></div>
        <div class="cue-home-card"><textarea class="cue-home-input" rows="2" placeholder="${t('メッセージを入力…', 'Type a message…')}" aria-label="${t('メッセージ', 'Message')}"></textarea>
          <div class="cue-home-bar"><div class="cue-home-bar-left">${pill('worktree', folder)}</div>
            <div class="cue-home-bar-right">${pill('agent', '')}${pill('model')}${pill('effort')}<button type="button" class="cue-home-send" data-empty="true" aria-label="${t('新しいチャットを開く', 'Open new chat')}">${arrow}</button></div>
          </div>
        </div>
      </div></div>`
      const input = root.querySelector('.cue-home-input')
      const send = root.querySelector('.cue-home-send')
      const pills = Object.fromEntries([...root.querySelectorAll('[data-cue-home-picker]')].map((button) =>
        [button.dataset.cueHomePicker, button]))
      const anchor = trigger?.closest('.cue-nc-row, [data-repo-header-id], ' + surfaceSelector)
      const controller = new AbortController()
      const view = home = {
        root, trigger, anchor, controller, input, send, pills, target, agents: options.agents,
        agent: options.initial, endpoint: options.endpoint, navigation: navigation(), opening: true, modelGeneration: 0, models: [],
      }
      view.tab = createHomeTab(view)
      const listeners = { signal: controller.signal }
      input.addEventListener('input', () => syncHome(view), listeners)
      send.addEventListener('click', () => { void submitHome(view) }, listeners)
      for (const button of Object.values(pills)) button.addEventListener('click', () => openMenu(view, button), listeners)
      anchor?.classList.add('cue-nc-open')
      trigger?.setAttribute('aria-expanded', 'true')
      try {
        pane.append(root)
        attachHomeTab(view)
        observer?.refresh()
        input.focus({ preventScroll: true })
      } finally {
        view.navigation = navigation()
        view.opening = false
      }
      void loadModels(view)
    }
    const cancelActivation = () => {
      pendingActivation?.abort()
      pendingActivation = null
    }
    const bindAdapter = (adapter, signal) => {
      if (!adapter?.store || !adapter?.launch) adapterPromise = null
      if (signal?.aborted || !document?.body) return adapter
      orca = adapter
      if (orca?.store && !unsubscribeStore) {
        let previous = sidebarSnapshot(state())
        unsubscribeStore = orca.store.subscribe((current = state()) => {
          if (home) {
            syncAddedProject()
            if (home?.busy && home.pendingLaunch && surfaceReady(current, home.pendingLaunch)) closeHome()
            if (home && !home.opening && !home.busy && !home.awaitingProject &&
                navigation(current).some((value, index) => value !== home.navigation[index])) closeHome()
          }
          const next = sidebarSnapshot(current)
          if (next.length !== previous.length || next.some((value, index) => value !== previous[index])) schedule()
          previous = next
        })
      }
      sync()
      return adapter
    }
    const ensureAdapter = (signal) => {
      if (orca?.store && orca?.launch) return Promise.resolve(orca)
      adapterPromise ??= loadOrca().catch(() => null)
      return adapterPromise.then((adapter) => bindAdapter(adapter, signal))
    }
    const activate = async (button) => {
      cancelActivation()
      const toggle = home?.trigger === button
      closeHome(toggle)
      if (toggle) return
      const attempt = pendingActivation = new AbortController()
      const { signal } = attempt
      const repoHeader = button.closest('[data-repo-header-id].cue-flat-repo')
      const clickedRepoId = repoHeader?.getAttribute('data-repo-header-id') || null
      const row = button.closest(worktreeSelector)
      try {
        await ensureAdapter(lifetime?.signal)
        if (signal.aborted) return
        const current = state()
        const livePair = repoHeader ? syncFlatRepoClasses(document, current).byRepo.get(repoHeader) : null
        const target = livePair ? worktree({ ...livePair, row: livePair.wtRow }, current)
          : row ? worktree(rowInfo(row, current), current) : destination(worktreeRows(document, current), current)
        if (!target) return
        if (!orca?.launch || !orca.focus || !orca.detectedInventory || !orca.preferences) {
          error()
          return
        }
        const options = await prepareChoices(target, signal)
        if (signal.aborted) return
        sync()
        const verified = worktree(target, state())
        if (!verified) return
        if (!options.agents.length) error(t('利用できるエージェントがありません', 'No available agents'))
        else if (quickLaunch()) void launch(verified, options.immediate)
        else {
          const sameHeader = button.isConnected && (!clickedRepoId ||
            button.closest('[data-repo-header-id]')?.getAttribute('data-repo-header-id') === clickedRepoId)
          const fallbackTrigger = [...(flatPairs?.byRepo ?? [])].find(([, entry]) =>
            entry.repoId === verified.repoId && entry.wid === verified.wid &&
            entry.host === (verified.host || 'local'))?.[0]?.querySelector('.cue-wt-newchat')
          openHome(verified, sameHeader ? button : fallbackTrigger ?? topRow?.firstElementChild, options)
        }
      } catch (cause) {
        console.warn('[cue:new-chat]', cause)
        if (!signal.aborted) error()
      } finally {
        if (pendingActivation === attempt) pendingActivation = null
      }
    }
    const onButton = (event) => {
      event.stopPropagation()
      if (event.type === 'click' && event.button === 0) void activate(event.currentTarget)
      else if (event.type === 'contextmenu') event.preventDefault()
    }
    const buttonEvents = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'click', 'contextmenu']
    const bindButton = (button, add) => {
      for (const type of buttonEvents) {
        if (add) button.addEventListener(type, onButton)
        else button.removeEventListener(type, onButton)
      }
    }
    const createTop = () => {
      const row = document.createElement('div')
      row.className = 'cue-nc-row'
      row.setAttribute('data-cue-new-chat-top', '')
      const topLabel = newChatLabel()
      row.innerHTML = `<button type="button" class="cue-nc-main" aria-label="${topLabel}"><span class="cue-nc-icon" aria-hidden="true">${icon(16, pen)}</span><span class="cue-nc-label">${topLabel}</span><span class="cue-nc-dest"><span class="cue-nc-dest-agent" aria-hidden="true" hidden></span><span class="cue-nc-dest-wt"></span></span></button>`
      bindButton(row.firstElementChild, true)
      return row
    }
    const removePen = (slot, button) => {
      bindButton(button, false)
      button.remove()
      pens.delete(slot)
    }
    const syncMenuAria = (button) => {
      if (quickMode) {
        button.removeAttribute('aria-haspopup')
        button.removeAttribute('aria-expanded')
      } else if (!button.hasAttribute('aria-haspopup')) {
        button.setAttribute('aria-haspopup', 'dialog')
        button.setAttribute('aria-expanded', 'false')
      }
    }
    const syncAddedProject = () => {
      const view = home
      const waiting = view?.awaitingProject
      if (!waiting && !view?.projectModalOpen) return
      const modal = state()?.activeModal
      view.projectModalOpen = !!modal && modal !== 'none'
      view.navigation = navigation()
      if (!waiting) return
      if (view.projectModalOpen) waiting.sawModal = true
      const added = worktrees().find((item) => !waiting.beforeKeys.has(worktreeKey(item)))
      if (added || (waiting.sawModal && !view.projectModalOpen)) {
        view.awaitingProject = null
        if (added) void setHomeTarget(view, added)
      }
    }
    const sync = () => {
      const shell = document?.querySelector(shellSelector)
      if (!shell && !topRow && pens.size === 0) return
      const current = state()
      const rows = shell ? worktreeRows(shell, current) : []
      const native = shell?.querySelector(searchSelector)
      const replacement = shell?.querySelector('.cue-vs-box')
      const search = replacement && replacement.nextElementSibling !== native ? replacement : native || replacement
      if (search) {
        topRow ??= createTop()
        // Vault Search keeps its hidden native button adjacent to the replacement input.
        if (search.nextElementSibling !== topRow) search.after(topRow)
        const target = destination(rows, current)
        const agent = quickMode ? choices(target, current).immediate : null
        const main = topRow.firstElementChild
        syncMenuAria(main)
        const name = main.querySelector('.cue-nc-dest-wt')
        const nextTitle = quickMode ? titleFor(target, agent) : newChatLabel()
        if (main.title !== nextTitle) main.title = nextTitle
        if (main.disabled !== !target) main.disabled = !target
        const dest = main.querySelector('.cue-nc-dest')
        const hideDest = !quickMode || !target
        if (dest.hidden !== hideDest) dest.hidden = hideDest
        if (name.textContent !== (target?.name || '')) name.textContent = target?.name || ''
        agentIcon(main.querySelector('.cue-nc-dest-agent'), agent, true)
      } else topRow?.remove()
      const slots = new Set()
      flatPairs = syncFlatRepoClasses(shell || document, current)
      const ensurePen = (slot, target) => {
        slots.add(slot)
        let button = pens.get(slot)
        if (!button) {
          button = document.createElement('button')
          button.type = 'button'
          button.className = 'cue-wt-newchat'
          button.setAttribute('aria-label', newChatLabel())
          button.innerHTML = icon(14, pen)
          bindButton(button, true)
          pens.set(slot, button)
        }
        syncMenuAria(button)
        const title = titleFor(target, quickMode ? choices(target, current).immediate : null)
        if (button.title !== title) button.title = title
        return button
      }
      for (const [header, pair] of flatPairs.byRepo) {
        const target = worktree({ ...pair, row: pair.wtRow }, current)
        const button = ensurePen(header, target)
        const actions = header.querySelector('[data-repo-header-actions]')
        if (actions) {
          if (actions.firstElementChild !== button) actions.prepend(button)
        } else if (button.parentElement !== header) header.append(button)
      }
      for (const entry of rows) {
        if (flatPairs.byWorktree.has(entry.row)) continue
        const surface = entry.row.querySelector(surfaceSelector)
        if (entry.row.matches('[data-repo-header-id]') || !surface) continue
        const time = surface.querySelector(timeSelector)
        if (!time) continue
        const target = worktree(entry, current)
        const button = ensurePen(time, target)
        if (time.nextElementSibling !== button) time.after(button)
      }
      for (const [slot, button] of pens) if (!slots.has(slot)) removePen(slot, button)
      if (home) {
        syncAddedProject()
        if (!home.root.isConnected || !isUsablePane(home.root.parentElement)) {
          const pane = homePane()
          if (pane) pane.append(home.root)
          else if (!home.awaitingProject && !home.projectModalOpen) closeHome()
        }
        if (home?.root.isConnected && !home.busy) attachHomeTab(home)
        observer?.refresh()
      }
    }
    const schedule = () => {
      if (!lifetime || queued) return
      queued = true
      const signal = lifetime.signal
      const run = () => {
        if (signal.aborted) return
        frame = null
        queued = false
        if (document?.body) sync()
      }
      if (typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(run)
      else queueMicrotask(run)
    }
    const sidebarSnapshot = (current) => [
      current?.activeWorktreeId, current?.activeWorkspaceExecutionHostId, current?.worktreesByRepo, current?.repos,
      current?.settings?.defaultTuiAgent, current?.settings?.disabledTuiAgents,
      ...(quickMode ? [
        current?.hostStatuses, current?.detectedAgentIds, current?.localDetectedAgentIdsByContext,
        current?.remoteDetectedAgentIds, current?.runtimeDetectedAgentIds, current?.settings?.agentDefaultSurface,
        current?.settings?.nativeChatProviders,
      ] : []),
    ]
    const outside = (event) => {
      if (event.target.closest?.('.cue-home-tab')) return
      if (event.target.closest?.(navigationSelector)) {
        cancelActivation()
        closeHome()
        return
      }
      if (menu?.element.contains(event.target) || menu?.button.contains(event.target)) return
      if (event.target.closest?.('.cue-nc-main, .cue-wt-newchat')) return
      // History opens the native summary with click() after a launch.
      if (!event.isTrusted && event.target.closest?.('.compact-agent-summary-button')) return
      cancelActivation()
      closeMenu()
    }
    const contextmenu = (event) => {
      if (event.target.closest?.('[data-repo-header-actions], button')) return
      const header = event.target.closest?.('[data-repo-header-id].cue-flat-repo')
      if (!header) return
      // The virtualizer can recycle a row before the scheduled sync runs.
      const pair = syncFlatRepoClasses(document, state()).byRepo.get(header)
      const surface = pair?.wtRow?.querySelector(surfaceSelector)
      if (!surface) return
      event.preventDefault()
      event.stopPropagation()
      surface.dispatchEvent(new MouseEvent('contextmenu', {
        bubbles: true, cancelable: true, button: 2, clientX: event.clientX, clientY: event.clientY,
      }))
    }
    const blur = () => { cancelActivation(); closeMenu() }
    const keydown = (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape' && (home || pendingActivation)) {
        const modal = state()?.activeModal
        if (modal && modal !== 'none') return
        event.preventDefault()
        event.stopPropagation()
        cancelActivation()
        if (menu) closeMenu(true)
        else closeHome(true)
        return
      }
      if (!home) return
      if (event.key === 'Enter' && home.root.contains(event.target) &&
          ((event.ctrlKey || event.metaKey) || (event.target === home.input && !event.shiftKey && home.input.value.trim()))) {
        event.preventDefault()
        event.stopPropagation()
        void submitHome(home)
        return
      }
      if (!menu || !menu.element.contains(event.target)) return
      const { items } = menu
      const index = items.indexOf(document.activeElement)
      if (!['ArrowUp', 'ArrowDown', 'Home', 'End', 'Tab', 'Enter'].includes(event.key)) return
      event.stopPropagation()
      if (event.key !== 'Tab') event.preventDefault()
      if (event.key === 'Tab') closeMenu(true)
      else if (event.key === 'Enter') choose(index)
      else if (event.key === 'Home') items[0].focus()
      else if (event.key === 'End') items.at(-1).focus()
      else items[(index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length].focus()
    }
    const teardown = () => {
      cancelActivation()
      closeHome(true)
      pendingFocus?.cancel()
      pendingFocus = null
      lifetime?.abort()
      lifetime = null
      if (frame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      frame = null
      observer?.disconnect()
      observer = null
      unsubscribeStore?.()
      unsubscribeStore = null
      if (topRow) {
        for (const button of topRow.querySelectorAll('button')) bindButton(button, false)
        topRow.remove()
        topRow = null
      }
      for (const [slot, button] of pens) removePen(slot, button)
      flatPairs = syncFlatRepoClasses(document, null, () => false)
      queued = false
    }
    const applyPref = () => {
      if (stopped || !document?.body) return
      if (!pref('enableLeftHistory')) { teardown(); return }
      const nextMode = quickLaunch()
      if (lifetime) {
        if (quickMode !== nextMode) {
          quickMode = nextMode
          cancelActivation()
          closeHome(true)
          observer?.refresh()
        }
        closeMenu()
        sync()
        return
      }
      quickMode = nextMode
      lifetime = new AbortController()
      const { signal } = lifetime
      document.addEventListener('pointerdown', outside, { capture: true, signal })
      document.addEventListener('click', outside, { capture: true, signal })
      document.addEventListener('contextmenu', contextmenu, { capture: true, signal })
      window.addEventListener('blur', blur, { signal })
      window.addEventListener('keydown', keydown, { capture: true, signal })
      observer = watchMountedTargets(() => {
        const group = home && (home.root.isConnected ? home.root.closest(homeGroupSelector) ?? home.root.parentElement : homePane())
        const strip = (home || quickMode) && (group?.querySelector(tabStripSelector) ?? document.querySelector(tabStripSelector))
        const titlebar = home && document.querySelector('.titlebar')
        return [
          document.querySelector(shellSelector),
          group,
          strip && !group?.contains(strip) && strip,
          titlebar && !group?.contains(titlebar) && titlebar,
        ]
      }, `${shellSelector}, ${paneHostSelector}, ${tabStripSelector}, .titlebar, ${titlebarTabsSelector}`, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['aria-current', 'data-worktree-id', 'data-agent-icon', 'data-sidebar-content-shell', 'data-index', 'data-repo-header-id', 'data-worktree-virtual-row-key'],
      }, (records) => {
        const relevant = records.filter(({ target }) => !isLiveOutput(target))
        if (affectsSelector(relevant, shellSelector) ||
            ((quickMode || home) && affectsSelector(relevant, '[data-agent-icon]')) ||
            (home && (!home.root.isConnected || !home.tab.isConnected || affectsSelector(relevant, paneHostSelector, false) ||
              affectsSelector(relevant, tabStripSelector) || affectsSelector(relevant, '.titlebar') ||
              affectsSelector(relevant, titlebarTabsSelector)))) schedule()
      }, schedule)
      void ensureAdapter(signal)
      sync()
    }
    const unsubscribePref = onPrefChange(applyPref)
    window.__cueNewChat = { rev: NEW_CHAT_REV, diagnostics, stop: () => {
      stopped = true
      unsubscribePref()
      teardown()
    } }
    const prefsReady = window.__cuePrefs?.ready
    if (prefsReady) void Promise.resolve(prefsReady).then(applyPref, applyPref)
    else applyPref()
  }) }
  // 5. 下の使用量表示を見やすくする（ラベル・細いメーター・%・残り時間）。クリック時のメニューなどは Orca のまま
  //    Orca の設定「使用量の表示形式」を、この処理用の印「«CUE»」付きの形式にしてある:
  //      «CUE»[ 5h={5h}][@({5h.reset})][ 週={7d}][@({7d.reset})][ Fable={fable}][ 30日={30d}]
  //    印のある文字だけを読み取って作り直し、元の文字は CSS で隠す。印がなければ何もしない（Orca の表示のまま）
  const USAGE_REV = 17
  if (window.__cueUsage?.rev !== USAGE_REV) { whenReady(() => {
    window.__cueUsage?.stop?.()
    document.querySelectorAll('.cue-usage').forEach((el) => el.remove())
    const MARK = '«CUE»'
    const level = (v) => (v >= 95 ? 'bad' : v >= 80 ? 'warn' : '')
    const parse = (text) => {
      if (!text.includes(MARK)) return []
      const out = []
      const re = /(5h|週|7d|Week|Fable|30日|30d)=(\d+)%?(?:@\(([^)]*)\))?/g
      let m
      while ((m = re.exec(text))) out.push({ k: m[1], v: +m[2], t: (m[3] || '').replace(/\s+/g, '') })
      return out
    }
    const usageRow = (w) => {
      const span = (name, value) => {
        const el = document.createElement('span')
        el.className = name
        if (value !== undefined) el.textContent = value
        return el
      }
      const row = span('cue-u')
      const track = span('cue-ut ' + level(w.v))
      const fill = document.createElement('i')
      fill.style.width = Math.min(100, w.v) + '%'
      track.append(fill)
      row.append(span('cue-uk', w.k), track, span('cue-uv ' + level(w.v), w.v + '%'))
      if (w.t) row.append(span('cue-ur', w.t))
      return row
    }
    let stopped = false
    const apply = () => {
      if (stopped) return
      if (!pref('enableUsageFormat')) {
        document.querySelectorAll('.cue-usage').forEach((el) => el.remove())
        document.querySelectorAll('.cue-usage-src').forEach((el) => el.classList.remove('cue-usage-src'))
        return
      }
      // 元の文字と整形済みの表示は同じ親を持つため、可視性の読み取りを共有する。
      const visibility = new WeakMap()
      const shown = (el) => {
        const parent = el.parentElement
        if (!parent) return false
        if (!visibility.has(parent)) {
          visibility.set(parent, parent.getClientRects().length > 0 && getComputedStyle(parent).visibility !== 'hidden')
        }
        return visibility.get(parent)
      }
      // 元の文字が入れ替わったあとに残った表示を片付ける（作り直した表示は、元の文字のすぐ後ろにだけ置く）
      for (const el of document.querySelectorAll('.cue-usage')) {
        const src = el.previousElementSibling
        if (!src || !src.matches('span.whitespace-pre.tabular-nums') || !src.textContent.includes(MARK) || !shown(el)) el.remove()
      }
      for (const src of document.querySelectorAll('[data-usage-trigger] span.whitespace-pre.tabular-nums')) {
        if (!src.textContent.includes(MARK)) { src.classList.remove('cue-usage-src'); continue }
        if (!shown(src)) continue // Orca が隠している版（幅が足りないとき用の短い版など）は扱わない
        const items = parse(src.textContent)
        let mine = src.nextElementSibling
        if (!mine || !mine.classList.contains('cue-usage')) {
          if (!items.length) { src.classList.remove('cue-usage-src'); continue } // 読み取れなければ元の表示を出す
          mine = document.createElement('span'); mine.className = 'cue-usage'
          src.after(mine)
        }
        if (!items.length) { mine.remove(); src.classList.remove('cue-usage-src'); continue }
        src.classList.add('cue-usage-src')
        const signature = JSON.stringify(items)
        if (mine.dataset.h !== signature) { mine.replaceChildren(...items.map(usageRow)); mine.dataset.h = signature }
      }
    }
    let pend = false
    const schedule = () => {
      if (pend) return
      pend = true
      requestAnimationFrame(() => { pend = false; apply() })
    }
    const statusSelector = '[data-orca-status-bar], [data-usage-trigger]'
    const statusTargets = () => {
      const bar = document.querySelector('[data-orca-status-bar]')
      if (bar) return [bar]
      return [...document.querySelectorAll('[data-usage-trigger]')].map((trigger) =>
        trigger.parentElement === document.body ? trigger : trigger.parentElement)
    }
    const observer = watchMountedTargets(statusTargets, statusSelector,
      { childList: true, subtree: true, characterData: true },
      (records) => { if (affectsSelector(records, '[data-usage-trigger], .cue-usage')) schedule() }, schedule)
    apply()
    const unsubUsagePref = onPrefChange(apply)
    window.__cueUsage = { rev: USAGE_REV, usageRow, stop: () => {
      stopped = true
      unsubUsagePref()
      observer.disconnect()
      document.querySelectorAll('.cue-usage').forEach((el) => el.remove())
      document.querySelectorAll('.cue-usage-src').forEach((el) => el.classList.remove('cue-usage-src'))
    } }
  }) }
  // 6. 設定画面の「使用量の表示形式」の横に「Chat UI Enhance の表示にする」ボタンを置く
  //    押すと、5. が読み取る印付きの書式を設定欄に入れる（元に戻すときは Orca の「リセット」）
  const FMT_REV = 7
  if (window.__cueFmt?.rev !== FMT_REV) { whenReady(() => {
    window.__cueFmt?.stop?.()
    document.querySelectorAll('.cue-fmt-btn').forEach((el) => el.remove())
    const TEMPLATE_JA = '«CUE»[ 5h={5h}][@({5h.reset})][ 週={7d}][@({7d.reset})][ Fable={fable}][ 30日={30d}]'
    const TEMPLATE_EN = '«CUE»[ 5h={5h}][@({5h.reset})][ 7d={7d}][@({7d.reset})][ Fable={fable}][ 30d={30d}]'
    const currentTemplate = () => (uiLang() === 'ja' ? TEMPLATE_JA : TEMPLATE_EN)
    const setValue = (input, v) => {
      const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(input, v)
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      input.focus(); input.blur()
    }
    let stopped = false
    const decorate = () => {
      if (stopped) return
      const isUsageTitle = (text) => /^(?:使用量の表示形式|Usage(?:\s+display)?\s+format)$/i.test((text || '').trim())
      const title = [...document.querySelectorAll('[data-settings-row] :is(div, span, h3, h4, label, p), [data-settings-search-title]')]
        .find((e) => isUsageTitle(e.getAttribute('data-settings-search-title')) || (e.children.length === 0 && isUsageTitle(e.textContent)))
      const placeholderInput = !title ? document.querySelector('[data-settings-row] :is(input, textarea)[placeholder*="{5h}"]') : null
      const box = (title || placeholderInput)?.closest('[data-settings-row], [data-settings-search-title]')
      const input = placeholderInput || (box && box.querySelector('input, textarea'))
      if (!box || !input) return
      const reset = [...box.querySelectorAll('button')].find((b) => /^(?:リセット|Reset)$/i.test(b.textContent.trim()))
      let btn = box.querySelector('.cue-fmt-btn')
      if (!btn) {
        btn = document.createElement('button')
        btn.type = 'button'
        btn.className = 'cue-fmt-btn ' + (reset ? reset.className : '')
        btn.addEventListener('click', () => { setValue(input, currentTemplate()); decorate() })
        if (reset) reset.before(btn); else input.parentElement.after(btn)
      }
      const val = input.value.trim()
      const on = val === TEMPLATE_JA || val === TEMPLATE_EN
      const label = on
        ? t('Chat UI Enhance の表示を使用中', 'Using Chat UI Enhance format')
        : t('Chat UI Enhance の表示にする', 'Use Chat UI Enhance format')
      if (btn.textContent !== label) btn.textContent = label
      btn.disabled = on
    }
    let pend = false
    const settingsSelector = '.settings-view-shell, [data-settings-row], [data-settings-search-title]'
    const mo = new MutationObserver((records) => {
      if (pend) return
      const relevant = records.filter(({ target }) => !isLiveOutput(target))
      if (!affectsSelector(relevant, settingsSelector) || !document.querySelector(settingsSelector)) return
      pend = true
      requestAnimationFrame(() => { pend = false; decorate() })
    })
    mo.observe(document.body, { childList: true, subtree: true })
    const onInput = (e) => { if (e.target.closest?.('[data-settings-row]')) decorate() }
    document.addEventListener('input', onInput, true)
    decorate()
    window.__cueFmt = { rev: FMT_REV, stop: () => {
      stopped = true
      mo.disconnect()
      document.removeEventListener('input', onInput, true)
      document.querySelectorAll('.cue-fmt-btn').forEach((el) => el.remove())
    } }
  }) }
  // 7. 起動直後に使用量を 1 回取り直す
  //    Orca は起動時に Claude の使用量だけをすぐ取り、残り（Codex など）は 1 秒後に「ウィンドウにフォーカスがあれば」取る作り。
  //    起動直後はまだフォーカスがないことが多く空振りし、次は 15 分後の定期更新まで Codex が出ない。
  //    そこで、起動後にウィンドウへフォーカスが入ったら、Orca の取り直し（↻ と同じもの）を 1 回だけ呼ぶ
  const BOOT_REV = 4
  if (!window.__cueStartupRefresh) {
    window.__cueStartupRefresh = true
    const run = () => {
      window.removeEventListener('focus', run)
      const refresh = async (remaining) => {
        try {
          if (typeof window.api?.rateLimits?.refresh === 'function') { await window.api.rateLimits.refresh(); return }
        } catch {}
        if (remaining > 0) setTimeout(() => refresh(remaining - 1), 1000)
      }
      setTimeout(() => refresh(3), 1500)
    }
    if (document.hasFocus()) run(); else window.addEventListener('focus', run)
  }

  // 画面の中に出すお知らせ（右下）。既存 window.__cue.toast があれば再利用し、なければ CUE 標準トーストを描画する
  const prevCue = window.__cue
  const defaultToast = ({ title, body, actions = [], key, compact = false, autoCloseMs = 0 }) => {
    if (key && document.querySelector(`.cue-toast[data-key="${key}"]`)) return
    let stack = document.querySelector('.cue-toasts')
    if (!stack) { stack = document.createElement('div'); stack.className = 'cue-toasts'; document.body.appendChild(stack) }
    const el = document.createElement('div')
    el.className = compact ? 'cue-toast cue-toast-compact' : 'cue-toast'
    el.setAttribute('role', 'status')
    if (key) el.dataset.key = key
    let timer = null
    const close = () => {
      if (timer) { clearTimeout(timer); timer = null }
      el.remove()
      if (!stack.firstElementChild) stack.remove()
    }
    const h = document.createElement('div'); h.className = 'cue-toast-title'; h.textContent = title; el.appendChild(h)
    if (body) { const b = document.createElement('div'); b.className = 'cue-toast-body'; b.textContent = body; el.appendChild(b) }
    if (!compact || actions.length > 0) {
      const row = document.createElement('div'); row.className = 'cue-toast-actions'
      for (const a of [{ label: t('閉じる', 'Close') }, ...actions]) {
        const btn = document.createElement('button')
        btn.type = 'button'; btn.textContent = a.label
        if (a.primary) btn.dataset.primary = ''
        btn.onclick = async () => {
          btn.disabled = true
          try { await a.run?.(); close() }
          catch { btn.disabled = false }
        }
        row.appendChild(btn)
      }
      el.appendChild(row)
    }
    stack.appendChild(el)
    if (autoCloseMs > 0) timer = setTimeout(close, autoCloseMs)
  }

  const toast = typeof prevCue?.toast === 'function' ? prevCue.toast : defaultToast

  window.__cue = {
    version: VERSION,
    latest: VERSION,
    latestBootRev: BOOT_REV,
    bootRev: BOOT_REV,
    toast,
    stopUpdateCheck: () => {
      document.querySelector('.cue-toasts:empty')?.remove()
    },
  }
  }
  const __cueStop = () => {
    for (const name of ['__cuePrefs', '__cueEdit', '__cueHist', '__cueVaultSearch', '__cueUsage', '__cueNewChat']) {
      try { window[name]?.stop?.() } catch {}
      delete window[name]
    }
    try { window.__cue?.stopUpdateCheck?.() } catch {}
    delete window.__cue
  }
  if (window.UIModuleLoader?.register) {
    window.UIModuleLoader.register({ id: 'chat-ui-enhance', mount: __cueRun, unmount: __cueStop })
  } else {
    __cueRun()
  }
})()
