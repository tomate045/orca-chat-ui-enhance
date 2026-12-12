// Chat UI Enhance — Orca の見た目と使い勝手の調整を UI Module Loader + UI Runtime 上で提供する。
// Orca の起動時にこのワーカーが次を行う:
//   1. 同梱 assets（chat-ui-enhance.js / .css）と module.json を ui-module-loader/modules/<pluginKey>/ へ配置（ダウングレード保護付き）
//   2. 重要フックの互換性を検証し、非互換を検知した場合は自動で unpublish（自動復元オン時）
//   3. No Worktree Mode が有効、または対象プロジェクトが制限対象なら新規ワークツリーの作成を拒否する
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const MODULE_VERSION = '2.0.1'
// Orca installs workers under plugins/<registered key>/<content hash>/.
// Git installs can use the repository owner instead of the manifest publisher.
function registeredKey(root) {
  const { id, publisher } = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
  const parent = path.dirname(root)
  const key = path.basename(parent)
  if (path.basename(path.dirname(parent)) === 'plugins' &&
      /^[a-f0-9]{64}$/i.test(path.basename(root)) &&
      key.endsWith('.' + id) && key.length > id.length + 1) return key
  return publisher + '.' + id
}
const PLUGIN_KEY = registeredKey(path.dirname(fileURLToPath(import.meta.url)))
const SRC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets')

// Orca のインストール先（Orca.exe のあるフォルダ）
export function orcaDir() {
  const exe = path.dirname(process.execPath)
  if (fs.existsSync(path.join(exe, 'resources', 'app.asar.unpacked'))) return exe
  return path.join(process.env.LOCALAPPDATA || '', 'Programs', 'orca')
}
export const indexPath = (dir) => path.join(dir, 'resources', 'app.asar.unpacked', 'out', 'renderer', 'index.html')
export const moduleDir = (dir) => path.join(dir, 'ui-module-loader', 'modules', PLUGIN_KEY)

function writeAtomic(to, data, tmpSuffix = '.tmp') {
  fs.mkdirSync(path.dirname(to), { recursive: true })
  const tmp = to + tmpSuffix
  fs.writeFileSync(tmp, data)
  try {
    fs.renameSync(tmp, to)
  } catch (e) {
    try { fs.unlinkSync(tmp) } catch {}
    throw e
  }
}

function isStrictlyNewer(existingVer, ourVer) {
  const parse = (v) => {
    const m = String(v || '').trim().match(/^(\d+)\.(\d+)\.(\d+)/)
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
  }
  const a = parse(existingVer)
  const b = parse(ourVer)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]
  return false
}
function readExistingModuleMeta(dst) {
  try { return JSON.parse(fs.readFileSync(path.join(dst, 'module.json'), 'utf8')) } catch { return null }
}

export function publishModule(dir, srcDir = SRC_DIR) {
  const dst = moduleDir(dir)
  const existingMeta = readExistingModuleMeta(dst)
  if (existingMeta && isStrictlyNewer(existingMeta.version, MODULE_VERSION)) return existingMeta
  fs.mkdirSync(dst, { recursive: true })
  const hash = createHash('sha256')
  const files = ['chat-ui-enhance.js', 'chat-ui-enhance.css']
  for (const f of files) {
    const buf = fs.readFileSync(path.join(srcDir, f))
    hash.update(f).update(buf)
    writeAtomic(path.join(dst, f), buf)
  }
  const meta = {
    id: 'chat-ui-enhance',
    pluginKey: PLUGIN_KEY,
    version: MODULE_VERSION,
    loaderApi: 1,
    layer: 'theme',
    priority: 20,
    requires: { 'ui-runtime': '^1.0.0' },
    scripts: ['chat-ui-enhance.js'],
    styles: ['chat-ui-enhance.css'],
    rev: hash.digest('hex').slice(0, 16),
  }
  writeAtomic(path.join(dst, 'module.json'), Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8'))
  return meta
}

export function unpublishModule(dir) {
  const dst = moduleDir(dir)
  if (!fs.existsSync(dst)) return 'already-clean'
  fs.rmSync(dst, { recursive: true, force: true })
  return 'removed'
}

async function showNotice(orca, text, tooltip) {
  const item = { id: 'notice', text, tooltip, tone: 'warning', visible: true }
  try { await orca.host.call('statusBar.update', item) }
  catch { await orca.host.call('statusBar.update', { ...item, tone: 'neutral' }).catch(() => {}) }
}

const escapeSearchLike = (text) => text.replace(/[\\%_]/g, '\\$&')
const normalizeSearchPath = (value) => {
  const normalized = value.trim().replace(/\\/g, '/')
  return normalized.replace(/\/+$/, '').toLowerCase() || (normalized.startsWith('/') ? '/' : '')
}

function orcaDataDir() {
  let config = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  if (process.platform === 'darwin') config = path.join(os.homedir(), 'Library', 'Application Support')
  if (process.platform === 'linux') config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config')
  return path.join(config, 'orca')
}

function searchDbPath() {
  return path.join(orcaDataDir(), 'ai-vault', 'session-search.sqlite')
}

function orchestrationDbPath() {
  return path.join(orcaDataDir(), 'orchestration.db')
}

export function listOrchestrationWorkerSessionIds(options = {}) {
  let db
  try {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync
    const dbPath = options.dbPath ?? orchestrationDbPath()
    if (!DatabaseSync || !fs.existsSync(dbPath)) return { ok: false, sessionIds: [] }
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare(`SELECT DISTINCT process_incarnation, pane_key FROM worker_terminal_resources
      WHERE process_incarnation LIKE 'structured:%' OR pane_key LIKE 'structured-agent-session-%'`).all()
    const sessionIds = new Set()
    for (const { process_incarnation, pane_key } of rows) {
      const fromProcess = /^structured:([^:\s]+)$/.exec(process_incarnation)?.[1]
      const fromPane = /^structured-agent-session-([^:\s]+):/.exec(pane_key)?.[1]
      if (fromProcess) sessionIds.add(fromProcess)
      if (fromPane) sessionIds.add(fromPane)
    }
    return { ok: true, sessionIds: [...sessionIds] }
  } catch {
    return { ok: false, sessionIds: [] }
  } finally {
    try { db?.close() } catch {}
  }
}

function searchSnippet(text, tokens) {
  const compact = text.replace(/[\s\u3000]+/g, ' ').trim()
  // SQLite LOWER folds ASCII only. Preserve offsets for all other characters.
  const folded = compact.replace(/[A-Z]/g, (letter) => letter.toLowerCase())
  const positions = tokens.map((token) => folded.indexOf(token)).filter((index) => index >= 0)
  const first = positions.length ? Math.min(...positions) : 0
  let start = Math.max(0, first - 45)
  let end = Math.min(compact.length, first + Math.max(65, ...tokens.map((token) => token.length)))
  if (/[\udc00-\udfff]/.test(compact.charAt(start))) start--
  if (/[\udc00-\udfff]/.test(compact.charAt(end))) end++
  return (start ? '…' : '') + compact.slice(start, end).trim() + (end < compact.length ? '…' : '')
}

export function searchCjkSessions(args, options = {}) {
  const query = typeof args?.query === 'string' ? args.query.trim().slice(0, 200) : ''
  const tokens = [...new Set(query.split(/[\s\u3000]+/).filter(Boolean)
    .map((token) => token.replace(/[A-Z]/g, (letter) => letter.toLowerCase())))].slice(0, 8)
    .sort((a, b) => b.length - a.length)
  if (!tokens.length) return { ok: true, hits: [] }

  let db
  try {
    const DatabaseSync = process.getBuiltinModule?.('node:sqlite')?.DatabaseSync
    if (!DatabaseSync) return { ok: false, hits: [], reason: 'sqlite-unavailable' }
    const dbPath = options.dbPath ?? searchDbPath()
    if (!fs.existsSync(dbPath)) return { ok: false, hits: [], reason: 'db-missing' }
    db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA temp_store = MEMORY')

    const strings = (values) => Array.isArray(values) ? values.filter((value) => typeof value === 'string' && value.trim()) : []
    const scopePaths = [...new Set(strings(args.scopePaths).map(normalizeSearchPath))]
    const agents = [...new Set(strings(args.agents))]
    const limit = Number.isFinite(args.limit) ? Math.min(100, Math.max(1, Math.trunc(args.limit))) : 50
    const terms = tokens.map((_, index) => '$term' + index)
    const termBindings = Object.fromEntries(terms.map((key, index) => [key, '%' + escapeSearchLike(tokens[index]) + '%']))
    const bindings = { ...termBindings }
    const fullMask = (1 << terms.length) - 1
    const fields = ['c0', 'c1', 'c2', 'c3']
    // A separator absent from every token prevents a LIKE from crossing field boundaries.
    const separator = Array.from({ length: 201 }, (_, index) => String.fromCharCode(0xe000 + index))
      .find((value) => !query.includes(value))
    const messageText = "LOWER(concat_ws('" + separator + "', " +
      fields.map((field) => 'SUBSTR(f.' + field + ', 1)').join(', ') + '))'
    const like = (field, term) => field + " LIKE LOWER(" + term + ") ESCAPE '\\'"
    const mask = terms.map((term, index) => {
      const literal = '$literal' + index
      bindings[literal] = tokens[index]
      return '(CASE WHEN INSTR(text_blob, CAST(' + literal + ' AS BLOB)) = 0 THEN 0 WHEN ' +
        like('text', term) + ' THEN ' + (1 << index) + ' ELSE 0 END)'
    }).join(' + ')
    const allTerms = terms.map((_, index) => 'MAX(mask & ' + (1 << index) + ') > 0').join(' AND ')
    const predicates = []
    if (agents.length) {
      bindings.$agents = JSON.stringify(agents)
      predicates.push('agent IN (SELECT value FROM json_each($agents))')
    }
    if (scopePaths.length) {
      bindings.$paths = JSON.stringify(scopePaths.map((cwd) => [cwd, escapeSearchLike(cwd === '/' ? '' : cwd) + '/%']))
      db.function('cue_search_path_key', { deterministic: true }, (value) =>
        typeof value === 'string' ? normalizeSearchPath(value) : null)
      predicates.push("EXISTS (SELECT 1 FROM json_each($paths) WHERE cue_search_path_key(cwd_key)" +
        " = (value ->> 0) OR cue_search_path_key(cwd_key) LIKE (value ->> 1) ESCAPE '\\')")
    }
    if (tokens.length >= 4 && tokens[1].length > 1) {
      // The index on messages.session_row_id lets each candidate stop scanning at its first anchor hit.
      for (const index of [0, 1]) {
        const literal = '$literal' + index
        const includes = (text) => 'INSTR(CAST(LOWER(' + text + ') AS BLOB), CAST(' + literal + ' AS BLOB)) > 0'
        predicates.push('(' + includes('s.title') + ' OR EXISTS (SELECT 1 FROM messages m ' +
          'JOIN messages_fts_content f ON f.id = m.id WHERE m.session_row_id = s.id AND (' +
          fields.map((field) => includes('f.' + field)).join(' OR ') + ')))')
      }
    }

    // A bit per term keeps the AND at session level while retaining whole-message matches.
    const rows = db.prepare([
      'WITH candidates AS MATERIALIZED (SELECT * FROM sessions s',
      predicates.length ? 'WHERE ' + predicates.join(' AND ') : '',
      '), text_rows AS MATERIALIZED (',
      'SELECT id AS sid, 1 AS is_title, LOWER(title) AS text FROM candidates',
      'UNION ALL',
      'SELECT m.session_row_id, 0, ' + messageText,
      'FROM candidates s JOIN messages m ON m.session_row_id = s.id JOIN messages_fts_content f ON f.id = m.id',
      '), matches AS MATERIALIZED (',
      'SELECT sid, is_title, ' + mask + ' AS mask FROM (SELECT *, CAST(text AS BLOB) AS text_blob FROM text_rows)',
      '), scores AS (',
      'SELECT sid, MAX(CASE WHEN mask = ' + fullMask + ' THEN 2 + is_title ELSE is_title END) AS score',
      'FROM matches WHERE mask > 0 GROUP BY sid HAVING ' + allTerms,
      '), ranked AS (',
      'SELECT s.*, MAX(scores.score) OVER (PARTITION BY s.agent, s.session_id) AS score,',
      'FIRST_VALUE(s.id) OVER best_match AS matched_id, FIRST_VALUE(s.title) OVER best_match AS matched_title,',
      'ROW_NUMBER() OVER (PARTITION BY s.agent, s.session_id',
      'ORDER BY s.updated_at DESC, s.id DESC) AS duplicate_rank',
      'FROM candidates s LEFT JOIN scores ON s.id = scores.sid',
      'WINDOW best_match AS (PARTITION BY s.agent, s.session_id ORDER BY scores.score DESC, s.updated_at DESC, s.id DESC)',
      ') SELECT * FROM ranked WHERE duplicate_rank = 1 AND score IS NOT NULL',
      'ORDER BY score DESC, updated_at DESC, id DESC LIMIT $limit',
    ].join('\n')).all({ ...bindings, $limit: limit })

    const roles = ['user', 'assistant', 'tool', 'identifiers']
    const snippets = rows.length ? fields.map((field, index) => ({
      role: roles[index],
      query: db.prepare([
        'SELECT f.' + field + ' AS text FROM messages m JOIN messages_fts_content f ON f.id = m.id',
        'WHERE m.session_row_id = $id AND (' + terms.map((term) => like('LOWER(f.' + field + ')', term)).join(' OR ') + ')',
        'ORDER BY m.id LIMIT 1',
      ].join('\n')),
    })) : []
    return { ok: true, hits: rows.map((row) => {
      let text = row.matched_title
      let matchedIn = 'title'
      for (const { role, query } of snippets) {
        const match = query.get({ ...termBindings, $id: row.matched_id })
        if (!match) continue
        text = match.text
        matchedIn = role
        break
      }
      return {
        agent: row.agent, sessionId: row.session_id, filePath: row.file_path, title: row.title,
        cwd: row.cwd, branch: row.branch, updatedAt: row.updated_at, messageCount: row.message_count,
        resumeCommand: row.resume_command, snippet: searchSnippet(text, tokens), matchedIn, score: row.score,
      }
    }) }
  } catch {
    return { ok: false, hits: [], reason: 'db-error' }
  } finally {
    db?.close()
  }
}

const NO_WORKTREE_SETTING = 'enableNoWorktreeMode'
const LEGACY_NO_WORKTREE_SETTING = 'noWorktreeMode'
const BLOCKED_PROJECTS_KEY = 'noWorktree.blockedProjects'
const ALLOWED_PROJECTS_KEY = 'noWorktree.allowedProjects'

function isJaLocale(locale) {
  const raw = locale ?? (process.env.LC_ALL || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale || '')
  return /^ja\b/i.test(String(raw).trim())
}
const msg = (ja, en, locale) => (isJaLocale(locale) ? ja : en)
const worktreesBlockedReason = (locale) => msg(
  'このプロジェクトでは新規ワークツリーの作成を制限しています。解除はプラグイン設定またはコマンド「このプロジェクトのワークツリー作成を切り替え」から行えます。',
  'New worktrees are blocked in this project. Change this in plugin settings or via "Chat UI Enhance: Toggle worktrees in this project".',
  locale,
)

function toStringIds(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item) => typeof item === 'string' && item.length > 0))]
}

async function readNoWorktreeMode(orca) {
  const current = await orca.settings?.get?.(NO_WORKTREE_SETTING)
  if (typeof current === 'boolean') return current
  const legacy = await orca.settings?.get?.(LEGACY_NO_WORKTREE_SETTING)
  if (typeof legacy === 'boolean') return legacy
  return true
}

export async function isWorktreeBlocked(orca, projectId) {
  if (typeof projectId !== 'string' || !projectId) return false
  const [mode, blocked, allowed] = await Promise.all([
    readNoWorktreeMode(orca),
    orca.storage?.get?.(BLOCKED_PROJECTS_KEY),
    orca.storage?.get?.(ALLOWED_PROJECTS_KEY),
  ])
  if (mode === true) return !toStringIds(allowed).includes(projectId)
  return toStringIds(blocked).includes(projectId)
}

export async function handleWorktreeCreateBefore(orca, event, next) {
  if (event?.kind === 'worktree' && await isWorktreeBlocked(orca, event.projectId)) {
    return { deny: worktreesBlockedReason() }
  }
  return next(event)
}

async function resolveActiveGitProject(orca) {
  const context = await orca.host.call('workspace.readContext', {})
  if (!context?.workspaceId) return null
  const [workspaceReply, projectReply] = await Promise.all([
    orca.host.call('workspace.list', {}),
    orca.host.call('project.list', {}),
  ])
  const workspace = (workspaceReply?.workspaces || []).find((item) => item.id === context.workspaceId)
  if (!workspace?.projectId) return null
  const project = (projectReply?.projects || []).find((item) => item.id === workspace.projectId && item.kind === 'git')
  if (!project) return null
  return { id: project.id, name: project.name || project.id }
}

export async function toggleProjectWorktrees(orca, options = {}) {
  const project = await resolveActiveGitProject(orca)
  if (!project) return msg('Git プロジェクトを開いてから実行してください。', 'Open a Git project first.', options.locale)
  const modeOn = await readNoWorktreeMode(orca)
  const key = modeOn ? ALLOWED_PROJECTS_KEY : BLOCKED_PROJECTS_KEY
  const current = toStringIds(await orca.storage.get(key))
  const exists = current.includes(project.id)
  const nextList = exists ? current.filter((id) => id !== project.id) : [...current, project.id]
  await orca.storage.set(key, nextList)
  const blocked = modeOn === exists
  return blocked
    ? `${project.name}: ${msg('新しいワークツリーの作成を制限しました', 'new worktrees blocked', options.locale)}`
    : `${project.name}: ${msg('新しいワークツリーの作成を許可しました', 'new worktrees allowed', options.locale)}`
}

const COMPAT_FINGERPRINT_KEY = 'compat.okAssetsFingerprint'
const AUTO_RESTORE_SETTING = 'autoRestoreOnCompatFailure'
const CRITICAL_COMPAT_TOKENS = [
  'launchAgentInNewTabWithOutcome',
  'agentSession.modelCatalog',
  'agentSession.subscribeAvailability',
  'unifiedTabsByWorktree',
  'nativeChatSessionOptions',
  'disabledTuiAgents',
  'data-sidebar-content-shell',
  'data-sidebar-projects-list',
  'data-worktree-id',
  'data-worktree-card-surface',
  'data-repo-header-id',
  'data-compact-agent-list',
  'data-orca-status-bar',
  'data-native-chat-root',
  'data-native-chat-rewind-item',
  'data-tab-group-strip-id',
  'data-app-rail-item',
]

export function checkOrcaCompat(dir, options = {}) {
  const assetsDir = path.join(dir, 'resources', 'app.asar.unpacked', 'out', 'renderer', 'assets')
  if (!fs.existsSync(assetsDir)) return { ok: true, skipped: true, fingerprint: '', missing: [] }
  const files = fs.readdirSync(assetsDir).filter((name) => name.endsWith('.js') || name.endsWith('.css')).sort()
  if (!files.length) return { ok: true, skipped: true, fingerprint: '', missing: [] }
  const fingerprint = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 16)
  if (options.previousFingerprint && options.previousFingerprint === fingerprint) {
    return { ok: true, skipped: true, fingerprint, missing: [] }
  }
  const remaining = new Set(CRITICAL_COMPAT_TOKENS)
  for (const name of files) {
    if (!remaining.size) break
    let text
    try { text = fs.readFileSync(path.join(assetsDir, name), 'utf8') } catch { continue }
    for (const token of remaining) {
      if (text.includes(token)) remaining.delete(token)
    }
  }
  return { ok: remaining.size === 0, skipped: false, fingerprint, missing: [...remaining] }
}

export default async function activate(orca) {
  try {
    const current = await orca.settings?.get?.(NO_WORKTREE_SETTING)
    if (current === undefined) {
      const legacy = await orca.settings?.get?.(LEGACY_NO_WORKTREE_SETTING)
      if (typeof legacy === 'boolean') await orca.settings?.set?.(NO_WORKTREE_SETTING, legacy)
    }
  } catch {}
  orca.hooks.on('workspace.create.before', (event, next) => handleWorktreeCreateBefore(orca, event, next))
  orca.commands.register('toggle-project-worktrees', async () => {
    const result = await toggleProjectWorktrees(orca)
    await showNotice(orca, 'Chat UI Enhance: ' + result, msg('クリックで閉じる', 'Click to dismiss'))
    return result
  })
  orca.commands.register('search-cjk-sessions', async (args) => {
    if (args?.op === 'worktree-policy') {
      const [blocked, allowed] = await Promise.all([
        orca.storage.get(BLOCKED_PROJECTS_KEY),
        orca.storage.get(ALLOWED_PROJECTS_KEY),
      ])
      return { blocked: toStringIds(blocked), allowed: toStringIds(allowed) }
    }
    return args?.op === 'list-worker-sessions' ? listOrchestrationWorkerSessionIds(args) : searchCjkSessions(args)
  })
  orca.commands.register('dismiss-notice', () => orca.host.call('statusBar.update', { id: 'notice', visible: false }).catch(() => {}))
  let result = 'skipped', copied = false, restoreStatus = null, autoRestore = true
  let compat = { ok: true, skipped: true, fingerprint: '', missing: [] }
  try {
    const dir = orcaDir()
    const autoRestoreSetting = await orca.settings?.get?.(AUTO_RESTORE_SETTING).catch(() => undefined)
    autoRestore = autoRestoreSetting !== false && process.env.CUE_NO_AUTO_RESTORE !== '1'
    const prevFp = await orca.storage?.get?.(COMPAT_FINGERPRINT_KEY).catch(() => null)
    compat = checkOrcaCompat(dir, { previousFingerprint: typeof prevFp === 'string' ? prevFp : '' })
    if (!compat.ok && autoRestore) {
      restoreStatus = unpublishModule(dir) === 'removed' ? 'restored' : 'already-clean'
    } else {
      publishModule(dir)
      copied = true
      result = 'ok'
      if (compat.ok && !compat.skipped && compat.fingerprint) {
        await orca.storage?.set?.(COMPAT_FINGERPRINT_KEY, compat.fingerprint).catch(() => {})
      }
    }
  } catch (e) {
    result = 'error: ' + (e && e.message ? e.message : String(e))
  }
  orca.log(`chat-ui-enhance: ${result}${copied ? ' (assets updated)' : ''}${!compat.ok ? ` (compat missing: ${compat.missing.join(', ')}; autoRestore=${autoRestore}; restore=${restoreStatus})` : ''}`)
  if (!compat.ok) {
    const missingList = compat.missing.slice(0, 5).join(', ') + (compat.missing.length > 5 ? ` (+${compat.missing.length - 5})` : '')
    if (!autoRestore) {
      await showNotice(orca,
        msg('Chat UI Enhance: Orca 更新との非互換を検知しました（自動復元オフ）',
          'Chat UI Enhance: Incompatible Orca update detected (auto-restore off)'),
        msg(`未検出: ${missingList}。クリックで閉じる`, `Missing: ${missingList}. Click to dismiss`))
    } else if (restoreStatus === 'restored') {
      await showNotice(orca,
        msg('Chat UI Enhance: Orca 更新との非互換を検知したため標準へ戻しました（再起動で反映）',
          'Chat UI Enhance: Incompatible Orca update detected; restored default UI (restart to apply)'),
        msg(`未検出: ${missingList}。左下の歯車から Orca を再起動してください。`,
          `Missing: ${missingList}. Restart Orca from Settings.`))
    } else if (restoreStatus === 'already-clean') {
      await showNotice(orca,
        msg('Chat UI Enhance: Orca 更新との非互換を検知したため標準のまま起動しています',
          'Chat UI Enhance: Incompatible Orca update detected; using default UI'),
        msg(`未検出: ${missingList}。クリックで閉じる`, `Missing: ${missingList}. Click to dismiss`))
    } else {
      await showNotice(orca,
        msg('Chat UI Enhance: 非互換を検知しました（自動復元に失敗）',
          'Chat UI Enhance: Incompatible Orca update detected (auto-restore failed)'),
        msg(`理由: ${restoreStatus} / 未検出: ${missingList}。クリックで閉じる`,
          `Reason: ${restoreStatus} / Missing: ${missingList}. Click to dismiss`))
    }
  } else if (result === 'patched') {
    await showNotice(orca, msg('Chat UI Enhance: 再起動で反映', 'Chat UI Enhance: Restart to apply'),
      msg('左下の歯車から Orca を再起動してください。', 'Restart Orca from the Settings button at the bottom left.'))
  } else if (result !== 'ok') {
    await showNotice(orca, msg('Chat UI Enhance: 入れられませんでした', 'Chat UI Enhance: Could not apply'),
      msg(`理由: ${result}。Orca を管理者権限が必要な場所に入れている場合は、ユーザー用の場所に入れ直してください。クリックで閉じる`,
        `Reason: ${result}. If Orca is installed in a location requiring admin rights, reinstall it in a user folder. Click to dismiss`))
  } else {
    await orca.host.call('statusBar.update', { id: 'notice', visible: false }).catch(() => {})
  }
}
