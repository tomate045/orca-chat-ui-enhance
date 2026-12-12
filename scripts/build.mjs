// Chat UI Enhance ビルドスクリプト（外部依存なし）
// src/ 配下の機能別モジュールを単一 IIFE の assets/chat-ui-enhance.js へ決定論的に結合する。
//   node scripts/build.mjs          -> assets/chat-ui-enhance.js を生成
//   node scripts/build.mjs --check  -> 生成結果と既存ファイルが一致するか検証
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC_DIR = path.join(ROOT, 'src')
const OUT_FILE = path.join(ROOT, 'assets', 'chat-ui-enhance.js')

export const SCRIPT_VERSION = '2026-12-12.3'

const MODULES = [
  'common.js',
  'prefs.js',
  'edit-rewrite.js',
  'left-column.js',
  'vault-search.js',
  'new-chat.js',
  'usage.js',
  'boot.js',
]

export function renderBundle() {
  const header = [
    '// Chat UI Enhance — Orca の画面に読み込まれるスクリプト（index.html の書き換えから読み込む）。',
    '// このファイルは scripts/build.mjs により src/ 配下のモジュールから生成されます。直接編集せず src/ を編集してください。',
    '//   0. プラグイン設定の同期（設定画面で各機能をオン・オフ）',
    '//   1. 配布済み CSS / JS の指紋を確認し、変更されたファイルを読み直す',
    '//   2. ワークツリーの下の会話一覧（「N 個の Agent」）を、起動したときに開いた状態にする',
    '//   3. 自分のメッセージを書き換えてやり直す鉛筆ボタン（送信した時点で巻き戻しを確定する。Claude・Codex のみ）',
    '//   4. 左の一覧に、閉じた会話・ホバークイック操作・会話専用メニューを並べる',
    '//   5. 下の使用量表示を、ラベル・メーター・%・残り時間の形に整える',
    '//   6. 設定の「使用量の表示形式」に、5. 用の書式を入れるボタンを置く',
    '//   7. 起動直後に使用量を 1 回取り直す（Orca が起動時に Codex の使用量を取り損ねるため）',
    '//   8. Chat Prompt Suggest 連携（ゴーストテキスト提案・Tab 確定・設定画面の動的モデル選択）',
    '(() => {\n  const __cueRun = (moduleContext) => {',
    `  const VERSION = '${SCRIPT_VERSION}'`,
    '',
    '  // 画面の body ができてから動かす（このファイルは <head> の中で読み込まれるため、最初は body がない）',
    "  const whenReady = (fn) => (document.body ? fn() : document.addEventListener('DOMContentLoaded', fn, { once: true }))",
    '',
  ].join('\n')

  const parts = MODULES.map((name) => {
    const body = fs.readFileSync(path.join(SRC_DIR, name), 'utf8').replace(/\r\n/g, '\n').trimEnd()
    return body
  })

  const footer = [
    '  }',
    '  const __cueStop = () => {',
    "    for (const name of ['__cuePrefs', '__cueEdit', '__cueHist', '__cueVaultSearch', '__cueUsage', '__cueNewChat']) {",
    '      try { window[name]?.stop?.() } catch {}',
    '      delete window[name]',
    '    }',
    '    try { window.__cue?.stopUpdateCheck?.() } catch {}',
    '    delete window.__cue',
    '  }',
    '  if (window.UIModuleLoader?.register) {',
    "    window.UIModuleLoader.register({ id: 'chat-ui-enhance', mount: __cueRun, unmount: __cueStop })",
    '  } else {',
    '    __cueRun()',
    '  }',
    '})()',
    '',
  ].join('\n')
  return header + parts.join('\n') + '\n' + footer
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const checkOnly = process.argv.includes('--check')
  const built = renderBundle()
  if (checkOnly) {
    const existing = fs.existsSync(OUT_FILE)
      ? fs.readFileSync(OUT_FILE, 'utf8').replace(/\r\n/g, '\n')
      : ''
    if (existing !== built) {
      console.error('assets/chat-ui-enhance.js is out of sync with src/. Run `node scripts/build.mjs`.')
      process.exit(1)
    }
    console.log(`ok: assets/chat-ui-enhance.js matches src/ (${SCRIPT_VERSION})`)
  } else {
    fs.writeFileSync(OUT_FILE, built, 'utf8')
    console.log(`built: ${OUT_FILE} (${built.length} chars, VERSION=${SCRIPT_VERSION})`)
  }
}
