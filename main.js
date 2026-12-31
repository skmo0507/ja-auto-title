'use strict';

/*
 * Japanese Auto Title (ja-auto-title)
 * 無題のノートに、AI が内容から日本語タイトルを付けてファイル名を変更する Obsidian プラグイン。
 * ビルド不要のプレーン JavaScript。デスクトップ・モバイル両対応（通信は requestUrl）。
 */

const obsidian = require('obsidian');
const {
  Plugin,
  PluginSettingTab,
  Setting,
  Notice,
  TFile,
  Modal,
  SuggestModal,
  MarkdownView,
  Platform,
  requestUrl,
  normalizePath,
  arrayBufferToBase64,
} = obsidian;
const SecretComponent = obsidian.SecretComponent; // Obsidian 1.11.1+ のみ存在

const PROVIDERS = {
  gemini: { label: 'Gemini（Google・無料枠あり）', defaultModel: 'gemini-flash-lite-latest', secretId: 'ja-auto-title-gemini' },
  claude: { label: 'Claude（Anthropic・有料）', defaultModel: 'claude-haiku-5-5', secretId: 'ja-auto-title-claude' },
};

const DEFAULT_SETTINGS = {
  provider: 'gemini',
  geminiModel: PROVIDERS.gemini.defaultModel,
  claudeModel: PROVIDERS.claude.defaultModel,
  // SecretStorage（キーチェーン）に保存したキーの「名前」
  geminiKeyName: '',
  claudeKeyName: '',
  // SecretStorage が無い古い Obsidian 用の予備（data.json に平文保存）
  geminiKeyPlain: '',
  claudeKeyPlain: '',
  autoTitle: true,
  idleSeconds: 8,
  minChars: 20,
  maxLength: 30,
  placeholders: '無題のファイル\nUntitled',
  excludedFolders: '',
  extraInstruction: '',
  // 添付ファイル（画像・PDF など）
  attachMode: 'off', // 'off' | 'meaningless' | 'all'（新しく入れた人は NEW_INSTALL_ATTACH_MODE）
  attachPatterns: null, // null = 既定のパターン（DEFAULT_ATTACH_PATTERNS）
  attachRandomNames: true,
  attachFallback: true,
  attachMaxMB: 15,
};

const NEW_INSTALL_ATTACH_MODE = 'meaningless';
const MAX_INPUT_CHARS = 8000;
const MAX_TITLE_BYTES = 180; // ファイル名上限 255 バイトに対し、連番や .md の余裕を残す
const MAX_LENGTH_LIMIT = 60;
const ERROR_PAUSE_MS = 60 * 1000;
const LOCAL_INPUT_WINDOW_MS = 30 * 1000;
const BATCH_INTERVAL_MS = 4000;
const LOCAL_MUTE_KEY = 'ja-auto-title-mute-missing-key';
// 「おかたづけ」：ほかの端末から届いた・前からあるファイルにも名前を付ける（端末ごとの設定。同期しない）
const LOCAL_SWEEP_KEY = 'ja-auto-title-sweep';
const LOCAL_SWEEP_TRIED_KEY = 'ja-auto-title-sweep-tried';
const LOCAL_SWEEP_UNDO_KEY = 'ja-auto-title-sweep-undo';
const LOCAL_SWEEP_PAUSE_KEY = 'ja-auto-title-sweep-pause';
const SWEEP_START_MS = 60 * 1000; // 起動してから最初に見回るまで
const SWEEP_EVERY_MS = 10 * 60 * 1000;
const SWEEP_SETTLE_MS = 2 * 60 * 1000; // 届いた・書かれた直後のファイルは待つ（元の端末が名前を付ける時間を残す）
const SWEEP_ERROR_PAUSE_MS = 60 * 60 * 1000;
const SWEEP_MAX_PER_RUN = 30;
const SWEEP_MAX_FILES = 100;
const SWEEP_SKIP_MAX = 5000;
const DEVICE_NOTE =
  'APIキーは、この端末の中だけに保存されます（同期されません）。Mac・Windows・iPhone・iPadなど、使う端末ごとに一度ずつ設定してください。';
const MISSING_KEY_NOTICE =
  'Japanese Auto Title：この端末ではAPIキーがまだ設定されていないため、タイトルは自動で付きません。\n' +
  'APIキーは端末ごとに必要です。「設定 → Japanese Auto Title」で、この端末にも設定してください。';
const WINDOWS_RESERVED =/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const SAMPLE_NOTE =
  '来週の火曜に厳木駅のコワーキングで、地元の工務店さん向けにLINE公式アカウントの運用相談会をやる。' +
  '参加者は5社くらい。配信頻度と友だち集めの方法、クーポンの使い方を説明する予定。資料はスライド10枚程度。';

/* ---------- エラー ---------- */

class TitleError extends Error {
  /** fatal: キー不正・上限など、続けても無駄なエラー / status: HTTP ステータス（あれば） */
  constructor(message, fatal, status) {
    super(message);
    this.fatal = !!fatal;
    this.status = status || 0;
    this.contentError = false;
  }
}

/* ---------- 純粋関数（テストしやすいよう外に出す） ---------- */

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** 「無題のファイル」「無題のファイル 1」「Untitled-2」などに一致するか */
function isPlaceholderName(basename, placeholders) {
  return placeholders.some((p) => new RegExp('^' + escapeRegExp(p) + '(?:[ _-]?\\d+)?$', 'i').test(basename));
}

function stripFrontmatter(text) {
  return String(text || '').replace(/^﻿?---\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/, '');
}

/** 本文を AI に渡す形に整える（コメント・画像埋め込みを除き、長文は先頭と末尾を残す） */
function prepareBody(text) {
  let body = stripFrontmatter(text)
    .replace(/%%[\s\S]*?%%/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[\[[^\]]*\]\]/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .trim();
  if (body.length > MAX_INPUT_CHARS) {
    const head = body.slice(0, MAX_INPUT_CHARS - 2000);
    const tail = body.slice(-2000);
    body = head + '\n…（中略）…\n' + tail;
  }
  return body;
}

function countMeaningfulChars(text) {
  return Array.from(String(text || '').replace(/[\s\p{P}\p{S}]/gu, '')).length;
}

function utf8Bytes(s) {
  return unescape(encodeURIComponent(s)).length;
}

const BRACKET_PAIRS = [
  ['「', '」'], ['『', '』'], ['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'],
  ['【', '】'], ['[', ']'], ['(', ')'], ['（', '）'], ['**', '**'], ['*', '*'], ['_', '_'],
];

/** タイトル全体を囲む対の括弧だけを外す（「A」のB のような途中の括弧は残す） */
function stripWrappingPairs(t) {
  let changed = true;
  while (changed && t.length > 1) {
    changed = false;
    for (const [open, close] of BRACKET_PAIRS) {
      if (t.startsWith(open) && t.endsWith(close) && t.length > open.length + close.length) {
        const inner = t.slice(open.length, t.length - close.length);
        // 中に同じ閉じ括弧があるなら全体を囲んでいるとは限らない（「A」と「B」など）
        if (open !== close && inner.includes(close)) continue;
        t = inner.trim();
        changed = true;
        break;
      }
    }
  }
  return t;
}

/** AI の返答をファイル名として安全な形にする */
function sanitizeTitle(raw, maxLength) {
  let t = String(raw || '').trim();
  // 最初の空でない行だけ使う
  t = (t.split(/\r?\n/).find((l) => l.trim().length > 0) || '').trim();
  // 「タイトル：」などの前置きを外す
  t = t.replace(/^(?:タイトル|題名|title)\s*[:：]\s*/i, '');
  // 見出し記号・箇条書き記号を外す
  t = t.replace(/^(?:#+|[-*・]|\d+[.)．])\s+/, '').replace(/^#+/, '');
  t = stripWrappingPairs(t.trim());
  // [[リンク]] 形式
  t = t.replace(/^\[\[(.*)\]\]$/, '$1');
  t = t.replace(/\.md$/i, '');
  // ファイル名・リンクに使えない文字を置き換える
  t = t.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]/g, ' ');
  t = t.replace(/\s+/g, ' ').trim();
  // 先頭のドット（隠しファイル化）と末尾のドット・空白を外す
  t = t.replace(/^\.+/, '').replace(/[.\s]+$/, '').trim();
  // 文字数と、ファイル名のバイト数の両方で切り詰める
  let chars = Array.from(t).slice(0, Math.min(maxLength, MAX_LENGTH_LIMIT));
  while (chars.length > 0 && utf8Bytes(chars.join('')) > MAX_TITLE_BYTES) chars.pop();
  t = chars.join('').replace(/[.\s]+$/, '').trim();
  // Windows の予約名（CON, NUL など）を避ける
  if (WINDOWS_RESERVED.test(t)) t = t + '_';
  return t;
}

function buildSystemPrompt(maxLength, extra) {
  let p =
    'あなたはメモ整理の担当者です。渡されたメモを読み、そのメモのファイル名にする日本語のタイトルを1つだけ考えてください。\n' +
    '条件:\n' +
    '- 内容が一目でわかる、具体的で短い名詞句にする（例:「工務店向けLINE運用相談会の準備」）\n' +
    `- ${maxLength}文字以内\n` +
    '- メモが英語など他の言語でも、タイトルは日本語にする（固有名詞・製品名はそのままでよい）\n' +
    '- 出力はタイトルの文字列だけ。説明、前置き、かぎ括弧、引用符、記号、拡張子、日付は付けない';
  if (extra && extra.trim()) p += '\n追加の指示:\n' + extra.trim();
  return p;
}

function isExcludedPath(path, excludedFolders) {
  const parts = path.split('/');
  // 隠しフォルダ（.trash など）は常に対象外
  if (parts.slice(0, -1).some((seg) => seg.startsWith('.'))) return true;
  return excludedFolders.some((f) => {
    const folder = f.replace(/^\/+|\/+$/g, '');
    return folder && (path === folder || path.startsWith(folder + '/'));
  });
}

function joinPath(folder, name) {
  if (!folder || folder === '/') return normalizePath(name);
  return normalizePath(folder + '/' + name);
}

/* ---------- AI 呼び出し ---------- */

function readJson(res) {
  try {
    return res.json;
  } catch (e) {
    try {
      return JSON.parse(res.text);
    } catch (e2) {
      return null;
    }
  }
}

function errorInfoOf(res) {
  const data = readJson(res);
  const err = data && data.error;
  return {
    message: (err && (err.message || err.type)) || '',
    apiStatus: (err && (err.status || err.type)) || '',
  };
}

function errorMessageOf(res) {
  return errorInfoOf(res).message;
}

/**
 * 送ったファイルの中身・形式が原因の 400 か。
 * 残高不足・地域制限・課金・キー・モデルの問題は含めない（そこで「読めない」扱いにすると、日時名に変えてしまうため）。
 */
function isContentError(provider, status, apiStatus, message) {
  if (status !== 400) return false;
  const m = String(message || '');
  if (/credit|balance|billing|quota|location|country|region|precondition|api[ _-]?key|permission|model|account|organization/i.test(m)) return false;
  if (provider === 'Gemini' && apiStatus && apiStatus !== 'INVALID_ARGUMENT') return false;
  return /unable to process|could not process|unsupported|not supported|invalid (image|mime|file|document|pdf)|mime|image|pdf|document|audio|video|media|payload|too large|exceeds|too long|pages|corrupt|decode/i.test(m);
}

function httpError(provider, res) {
  const { message: msg, apiStatus } = errorInfoOf(res);
  const st = res.status;
  let e;
  if (st === 401 || st === 403) e = new TitleError(`${provider}: APIキーが無効か、権限がありません。${msg}`, true, st);
  else if (st === 404) e = new TitleError(`${provider}: モデル名が見つかりません。設定のモデル名を確認してください。${msg}`, true, st);
  else if (st === 429) e = new TitleError(`${provider}: 利用上限（無料枠など）に達しました。しばらく待ってください。${msg}`, true, st);
  else e = new TitleError(`${provider}: エラー ${st} ${msg}`.trim(), st === 400, st);
  e.contentError = isContentError(provider, st, apiStatus, msg);
  return e;
}

/*
 * AI に渡す中身は、文字列か「部品」の配列で表す。
 *   { kind: 'text', text }
 *   { kind: 'image', mime, data }     … data は base64
 *   { kind: 'pdf', data }
 *   { kind: 'media', mime, data }     … 音声・動画（Gemini のみ）
 */
function toGeminiParts(user) {
  if (typeof user === 'string') return [{ text: user }];
  return user.map((p) => {
    if (p.kind === 'text') return { text: p.text };
    const mime = p.kind === 'pdf' ? 'application/pdf' : p.mime;
    return { inlineData: { mimeType: mime, data: p.data } };
  });
}

function toClaudeContent(user) {
  if (typeof user === 'string') return user;
  return user.map((p) => {
    if (p.kind === 'text') return { type: 'text', text: p.text };
    if (p.kind === 'image') return { type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } };
    if (p.kind === 'pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.data } };
    throw new TitleError('Claude はこの種類のファイルを読めません');
  });
}

async function callGemini(apiKey, model, system, user) {
  const m = String(model).replace(/^models\//, '').trim();
  const res = await requestUrl({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent`,
    method: 'POST',
    contentType: 'application/json',
    headers: { 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: toGeminiParts(user) }],
      generationConfig: { maxOutputTokens: 2048 },
    }),
    throw: false,
  });
  if (res.status !== 200) throw httpError('Gemini', res);
  const data = readJson(res) || {};
  const cand = data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const text = parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');
  const reason = cand && cand.finishReason;
  if (!text.trim() || reason === 'MAX_TOKENS') {
    const why = reason || (data.promptFeedback && data.promptFeedback.blockReason) || '不明';
    throw new TitleError(`Gemini: タイトルを最後まで受け取れませんでした（理由: ${why}）`);
  }
  return text;
}

async function listGeminiModels(apiKey) {
  const res = await requestUrl({
    url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
    method: 'GET',
    headers: { 'x-goog-api-key': apiKey },
    throw: false,
  });
  if (res.status !== 200) throw httpError('Gemini', res);
  const data = readJson(res) || {};
  return (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => ({ id: String(m.name).replace(/^models\//, ''), label: m.displayName || m.name }))
    .filter((m) => /gemini|gemma/i.test(m.id) && !/tts|image|embedding|live|audio/i.test(m.id));
}

async function callClaude(apiKey, model, system, user) {
  const send = (disableThinking) => {
    const body = {
      model: String(model).trim(),
      max_tokens: 1024,
      system,
      messages: [{ role: 'user', content: toClaudeContent(user) }],
    };
    // タイトル付けに思考は不要。思考を止められないモデルでは 400 になるので、その時は外して再送する
    if (disableThinking) body.thinking = { type: 'disabled' };
    return requestUrl({
      url: 'https://api.anthropic.com/v1/messages',
      method: 'POST',
      contentType: 'application/json',
      headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify(body),
      throw: false,
    });
  };
  let res = await send(true);
  if (res.status === 400 && /thinking/i.test(errorMessageOf(res))) res = await send(false);
  if (res.status !== 200) throw httpError('Claude', res);
  const data = readJson(res) || {};
  const text = (data.content || [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('');
  if (!text.trim() || data.stop_reason === 'max_tokens') {
    throw new TitleError(`Claude: タイトルを最後まで受け取れませんでした（理由: ${data.stop_reason || '不明'}）`);
  }
  return text;
}

/* ---------- 添付ファイル（画像・PDF など） ---------- */

const NOTE_EXTENSIONS = new Set(['md', 'canvas', 'base']);

const ATTACH_KINDS = {
  image: { label: '画像', exts: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'heic', 'heif', 'avif', 'tif', 'tiff'] },
  pdf: { label: 'PDF', exts: ['pdf'] },
  audio: { label: '音声', exts: ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'flac', 'aac', 'opus', '3gp'] },
  video: { label: '動画', exts: ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'] },
  word: { label: '文書', exts: ['docx'] },
  slides: { label: 'スライド', exts: ['pptx'] },
  sheet: { label: '表', exts: ['xlsx'] },
  text: { label: 'テキスト', exts: ['txt', 'csv', 'tsv', 'json', 'xml', 'html', 'htm', 'log', 'yaml', 'yml', 'svg', 'rtf', 'ics', 'vcf'] },
};

// 自動・まとめて実行・「読めないときの日時名」の対象にする種類（スクリプトや設定ファイルなどは対象外）
const AUTO_KINDS = new Set(['image', 'pdf', 'audio', 'video', 'word', 'slides', 'sheet']);

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mp3', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac',
  aac: 'audio/aac', opus: 'audio/ogg', '3gp': 'audio/3gpp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', m4v: 'video/mp4', avi: 'video/x-msvideo',
};

const MAX_IMAGE_EDGE = 1568;
const MB = 1024 * 1024;
// 送る前のファイルの大きさの上限（base64 で約1.37倍になる）。端末・AI ごとの安全な上限
const GEMINI_INLINE_MAX = 14 * MB;
const CLAUDE_PDF_MAX = 20 * MB;
const MOBILE_FILE_MAX = 10 * MB;
const MOBILE_IMAGE_MAX = 20 * MB;
const DESKTOP_IMAGE_MAX = 50 * MB;
const OFFICE_UNZIP_MAX = 20 * MB;
const PASTE_WINDOW_MS = 10 * 1000;
const MOBILE_INPUT_WINDOW_MS = 15 * 1000;
const AUTO_MIN_INTERVAL_MS = 1500;

// * は「数字・空白・記号（_ - . : , ( ) など）」だけに当たる。言葉が入った名前（IMG_唐津城 など）は対象外
const DEFAULT_ATTACH_PATTERNS = [
  'Pasted image *',
  '貼り付けた画像*',
  'image*',
  'IMG*',
  'IMG-*-WA*',
  'DSC*',
  'DSCN*',
  'DSCF*',
  'PXL_*',
  'photo*',
  'スクリーンショット*',
  'Screenshot*',
  'Screenshot * at *',
  'Screen Shot * at *',
  'Screen Recording * at *',
  '画面収録*',
  '名称未設定*',
  'Untitled*',
  '無題*',
  'download*',
  'ダウンロード*',
  'file*',
  'scan*',
  'スキャン*',
  'document*',
  'Recording*',
  '新規録音*',
  '録音*',
  'Voice*',
  'video*',
  'VID*',
  'MOV*',
  'audio*',
].join('\n');

function attachmentKind(ext) {
  const e = String(ext || '').toLowerCase();
  for (const [kind, def] of Object.entries(ATTACH_KINDS)) if (def.exts.includes(e)) return kind;
  return 'other';
}

function kindLabel(kind) {
  return (ATTACH_KINDS[kind] && ATTACH_KINDS[kind].label) || 'ファイル';
}

const GLOB_STAR = '[0-9\\s_\\-.:,()（）\\[\\]・]*';

/** 「Pasted image *」のような名前パターンを正規表現にする（* は数字・空白・記号だけ。大文字小文字は区別しない） */
function globToRegExp(glob) {
  const body = String(glob)
    .split('*')
    .map((part) => escapeRegExp(part))
    .join(GLOB_STAR);
  return new RegExp('^' + body + '$', 'i');
}

/** 中身の分からない名前か（パターン一致、または英数字・日時だけの機械的な名前） */
function isMeaninglessName(basename, patterns, includeRandom) {
  if (patterns.some((p) => globToRegExp(p).test(basename))) return true;
  if (includeRandom) {
    const raw = basename.trim();
    // UUID・16進の名前は「… 1」「… (2)」のような重複の番号を外して判断する
    const b = raw.replace(/\s+\(?\d{1,3}\)?$/, '');
    // UUID・16進・数字・日時だけの名前（例: 3f2a9c1e-5b7d…, 20261203_120233, 1701234567890）
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b)) return true;
    if (/^[0-9a-f]{12,}$/i.test(b) && /\d/.test(b) && /[a-f]/i.test(b)) return true;
    if (/^[0-9_\-\s.:()]{6,}$/.test(raw)) return true;
  }
  return false;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 読めないファイル用の名前（例: 画像_2026-12-03_120233） */
function fallbackTitle(kind, time) {
  const d = new Date(Number.isFinite(time) && time > 0 ? time : Date.now());
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const clock = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `${kindLabel(kind)}_${date}_${clock}`;
}

/** 「画像_2026-12-03_120233」のような、読めなかったときに付けた名前か（中身の手がかりにならない） */
function isFallbackName(basename) {
  const kinds = Object.values(ATTACH_KINDS)
    .map((k) => k.label)
    .concat(['ファイル'])
    .map(escapeRegExp)
    .join('|');
  return new RegExp(`^(${kinds})_\\d{4}-\\d{2}-\\d{2}_\\d{6}( \\d+)?$`).test(String(basename || '').trim());
}

function buildAttachmentPrompt(maxLength, extra) {
  let p =
    'あなたはファイル整理の担当者です。渡されたファイル（画像・PDF・文書・音声など）の中身を見て、そのファイルのファイル名にする日本語のタイトルを1つだけ考えてください。\n' +
    '条件:\n' +
    '- 何が写っているか・何の書類か・何について話しているかが一目でわかる、具体的で短い名詞句にする（例:「唐津城と桜の遠景」「2026年度 給与支払報告書の記入例」「LINE公式アカウントの配信設定画面」）\n' +
    '- 画像の中の文字や、書類のタイトル・日付・相手先が分かれば、名前に活かす\n' +
    `- ${maxLength}文字以内\n` +
    '- ファイルの中身が英語など他の言語でも、タイトルは日本語にする（固有名詞・製品名はそのままでよい）\n' +
    '- 出力はタイトルの文字列だけ。説明、前置き、かぎ括弧、引用符、拡張子は付けない\n' +
    '- 中身が読み取れない、真っ白、壊れている、意味のある名前を付けられない場合は、UNREADABLE とだけ出力する';
  if (extra && extra.trim()) p += '\n追加の指示:\n' + extra.trim();
  return p;
}

// AI の断りの文（タイトルとしては使わない）。「原因不明の…」のような普通のタイトルは引っかけない
const REFUSAL = /申し訳|できません|わかりません|分かりません|判読でき|I can'?t|I cannot|I'?m unable|unable to|sorry/i;

/** AI の返事が「読めない」の意味か（UNREADABLE の飾り付きや、断りの文も含む） */
function isUnreadableAnswer(raw, title) {
  const r = String(raw || '');
  if (/UNREADABLE/i.test(r) || /UNREADABLE/i.test(String(title || ''))) return true;
  return REFUSAL.test(r);
}

/* --- ZIP（docx / pptx / xlsx）から文字だけ取り出す --- */

/** deflate を展開する。maxBytes を超えたら途中でやめる（圧縮爆弾対策） */
async function inflateRaw(bytes, maxBytes) {
  if (typeof DecompressionStream !== 'function') throw new Error('この環境では展開できません');
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch (e) {
        /* 無視 */
      }
      throw new Error('展開後のサイズが大きすぎます');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

/** ZIP の中から、wanted(name) が true のファイルだけ取り出す。{ name: Uint8Array } を返す */
async function readZipEntries(buf, wanted, maxTotalBytes) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP形式ではありません');
  const count = dv.getUint16(eocd + 10, true);
  if (count > 5000) throw new Error('ファイル数が多すぎます');
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');
  const out = {};
  let used = 0;
  for (let n = 0; n < count && p + 46 <= u8.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    if (local + 30 > u8.length || dv.getUint32(local, true) !== 0x04034b50) continue;
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = u8.subarray(start, Math.min(u8.length, start + csize));
    const room = maxTotalBytes - used;
    if (room <= 0) break;
    let entry = null;
    if (method === 0) entry = data.subarray(0, room);
    else if (method === 8) entry = await inflateRaw(data, room);
    if (entry) {
      out[name] = entry;
      used += entry.byteLength;
    }
  }
  return out;
}

function decodeXmlEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function xmlToText(xml, paragraphTag) {
  return decodeXmlEntities(
    xml
      .replace(new RegExp(`</${paragraphTag}>`, 'g'), '\n')
      .replace(/<[^>]+>/g, '')
  )
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** docx / pptx / xlsx から本文の文字を取り出す（読めなければ空文字） */
async function extractOfficeText(buf, kind) {
  const dec = new TextDecoder('utf-8');
  if (kind === 'word') {
    const e = await readZipEntries(buf, (n) => n === 'word/document.xml', OFFICE_UNZIP_MAX);
    return e['word/document.xml'] ? xmlToText(dec.decode(e['word/document.xml']), 'w:p') : '';
  }
  if (kind === 'slides') {
    const e = await readZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n), OFFICE_UNZIP_MAX);
    const names = Object.keys(e).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    return names.map((n, i) => `[${i + 1}枚目] ` + xmlToText(dec.decode(e[n]), 'a:p')).join('\n');
  }
  if (kind === 'sheet') {
    const e = await readZipEntries(buf, (n) => n === 'xl/workbook.xml' || n === 'xl/sharedStrings.xml', OFFICE_UNZIP_MAX);
    const sheets = e['xl/workbook.xml']
      ? Array.from(dec.decode(e['xl/workbook.xml']).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)).map((m) => decodeXmlEntities(m[1]))
      : [];
    const strings = e['xl/sharedStrings.xml'] ? xmlToText(dec.decode(e['xl/sharedStrings.xml']), 'si') : '';
    return (sheets.length ? `シート名: ${sheets.join(', ')}\n` : '') + strings;
  }
  return '';
}

/**
 * 画像を縮小して JPEG の base64 にする（パソコン・スマホのブラウザ機能を使う。使えなければ null）。
 * 縮小した画像だけを送り、元の画像（撮影場所などの情報を含むことがある）は送らない。
 */
async function imageToJpegBase64(buf, mime, isMobile) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  const blob = new Blob([buf], { type: mime });
  let bmp = null;
  try {
    // 読み込みながら縮小する（大きな写真でもメモリを使いすぎない）
    bmp = await createImageBitmap(blob, { resizeWidth: MAX_IMAGE_EDGE, resizeQuality: 'medium' });
  } catch (e) {
    bmp = null;
  }
  if (!bmp && !isMobile) {
    try {
      bmp = await createImageBitmap(blob);
    } catch (e) {
      return null;
    }
  }
  if (!bmp) return null;
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff'; // 透明部分は白にする
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bmp, 0, 0, w, h);
    const out = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!out) return null;
    return arrayBufferToBase64(await out.arrayBuffer());
  } finally {
    if (typeof bmp.close === 'function') bmp.close();
  }
}

/* --- リンクの書き換え（Obsidian の自動更新が効かなかったときの予備） --- */

/** コード（``` で囲んだ部分・`コード`）の範囲。ここに書かれたリンク風の文字は触らない */
function codeRanges(text) {
  const ranges = [];
  const fence = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm;
  let m;
  while ((m = fence.exec(text))) ranges.push([m.index, m.index + m[0].length]);
  const inline = /(`+)(?!`)[\s\S]*?[^`]\1(?!`)/g;
  while ((m = inline.exec(text))) {
    const s = m.index;
    if (!ranges.some(([a, b]) => s >= a && s < b)) ranges.push([s, s + m[0].length]);
  }
  // 4つの空白（またはタブ）で字下げしたコードブロック（空行のあとに始まるもの。箇条書きの続きは除く）
  const lines = text.split('\n');
  let offset = 0;
  let prevBlank = true;
  let inCode = false;
  let inList = false;
  for (const line of lines) {
    const start = offset;
    offset += line.length + 1;
    const blank = line.trim() === '';
    const indent = (line.match(/^[ \t]*/)[0] || '').replace(/\t/g, '    ').length;
    const inFence = ranges.some(([a, b]) => start >= a && start < b);
    if (blank) {
      prevBlank = true;
      continue;
    }
    if (indent < 4) {
      inCode = false;
      inList = /^\s*([-*+]|\d+[.)])\s/.test(line);
    } else if (!inFence && !inList && (inCode || prevBlank)) {
      inCode = true;
      ranges.push([start, start + line.length]);
    }
    prevBlank = false;
  }
  return ranges;
}

function safeDecode(s) {
  try {
    return decodeURI(s);
  } catch (e) {
    return s;
  }
}

/**
 * 本文のリンクを探す（コードの中は除く）。
 * 戻り値: [{ target: 書かれたままの行き先, from, to: 行き先の位置, kind: 'wiki'|'md', encoded }]
 */
function findLinks(text) {
  const code = codeRanges(text);
  const inCode = (i) => code.some(([a, b]) => i >= a && i < b);
  const out = [];
  const wiki = /!?\[\[([^\]\n]+?)\]\]/g;
  let m;
  while ((m = wiki.exec(text))) {
    if (inCode(m.index)) continue;
    const inner = m[1];
    const cut = inner.search(/[|#]/);
    const target = cut >= 0 ? inner.slice(0, cut) : inner;
    const from = m.index + m[0].indexOf('[[') + 2;
    out.push({ kind: 'wiki', target, from, to: from + target.length, encoded: false, embed: m[0].startsWith('!') });
  }
  const md = /!?\[[^\]\n]*\]\(\s*(<[^>\n]+>|[^)\s\n]+)(?:\s+"[^"\n]*"|\s+'[^'\n]*')?\s*\)/g;
  while ((m = md.exec(text))) {
    if (inCode(m.index)) continue;
    let raw = m[1];
    let offset = m.index + m[0].indexOf(raw, m[0].indexOf(']('));
    let angle = false;
    if (raw.startsWith('<')) {
      raw = raw.slice(1, -1);
      offset += 1;
      angle = true;
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) continue; // https:// などの外部リンク
    const hash = raw.indexOf('#');
    const target = hash >= 0 ? raw.slice(0, hash) : raw;
    out.push({ kind: 'md', target, from: offset, to: offset + target.length, encoded: safeDecode(target) !== target, angle, embed: m[0].startsWith('!') });
  }
  return out;
}

/** 旧ファイル名で終わる行き先を、新しい名前に置き換えた文字列（置き換えられなければ null） */
function retarget(link, oldName, newName) {
  const decoded = link.kind === 'md' ? safeDecode(link.target) : link.target;
  if (!decoded.toLowerCase().endsWith(oldName.toLowerCase())) return null;
  const before = decoded.slice(0, decoded.length - oldName.length);
  if (before && !before.endsWith('/')) return null;
  const next = before + newName;
  if (link.kind !== 'md') return next;
  if (link.encoded) return encodeURI(next);
  if (link.angle) return next; // <...> の中は空白があってもよい
  // マークダウンリンクの行き先に空白・括弧があるとリンクが壊れるので、その文字だけ %エンコードする
  return next.replace(/%/g, '%25').replace(/ /g, '%20').replace(/\(/g, '%28').replace(/\)/g, '%29');
}

/**
 * 本文の中で、allowed（書き換えてよい行き先の集合。なければ旧パス・旧名に一致するもの）のリンクを新しい名前に置き換える変更の一覧。
 * 戻り値: [{ from, to, text }]（後ろから順）
 */
function linkChanges(text, oldPath, oldName, newName, allowed) {
  const changes = [];
  for (const link of findLinks(text)) {
    let ok;
    if (allowed) ok = allowed.has(link.target);
    else {
      const d = link.kind === 'md' ? safeDecode(link.target) : link.target;
      ok = d === oldPath || d === oldName || d.endsWith('/' + oldName);
    }
    if (!ok) continue;
    const next = retarget(link, oldName, newName);
    if (next !== null && next !== link.target) changes.push({ from: link.from, to: link.to, text: next });
  }
  return changes.sort((a, b) => b.from - a.from);
}

function applyChanges(text, changes) {
  let out = text;
  for (const c of changes) out = out.slice(0, c.from) + c.text + out.slice(c.to);
  return out;
}

/** テスト・簡易用：旧パス・旧名へのリンクを新しい名前に置き換えた本文 */
function rewriteLinks(text, oldPath, oldName, newPath, newName) {
  return applyChanges(text, linkChanges(text, oldPath, oldName, newName, null));
}

function linkVariants(path, name) {
  const v = new Set([path, name]);
  for (const x of [path, name]) {
    v.add(encodeURI(x));
    v.add(x.replace(/ /g, '%20'));
  }
  return [...v].filter(Boolean);
}

function textMentionsFile(text, file) {
  if (!text) return false;
  return linkVariants(file.path, file.name).some((v) => text.includes(v));
}

/* ---------- プラグイン本体 ---------- */

class JaAutoTitlePlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.unloaded = false;
    this.timers = new Map(); // TFile -> timeout id
    this.queued = new Set(); // 処理待ち・処理中の TFile
    this.optedOut = new Set(); // 「元に戻す」した TFile（このセッション中は自動で付けない）
    this.chain = Promise.resolve(); // 1件ずつ順番に処理するための列
    this.pausedUntil = 0;
    this.batchRunning = false;
    this.lastRename = null; // { file, oldPath, newPath }
    this.watchingCreate = new Set(); // 貼り付け直後で、ノートに入るのを待っているファイル
    this.localAttachments = new Set(); // この端末でこのセッション中に貼り付けた・名前付けを実行した添付ファイル
    this.noteAttachTried = new Set(); // 画像などからノートのタイトルを付けようとした組み合わせ
    this.firstSeen = new Map(); // TFile -> この端末に現れた時刻
    this.sweepTimer = null;
    this.sweepRunning = false;
    this.sweepDeferred = new Set(); // サービス側のエラーに当たったファイル（次は最後に回す）
    this.lastSweep = []; // 直前のおかたづけで付けた名前 [{ file, oldPath, newPath }]

    await this.migratePlainKeys();
    this.addSettingTab(new JaAutoTitleSettingTab(this.app, this));

    this.addCommand({
      id: 'title-current-note',
      name: 'このノート（ファイル）に名前を付ける',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isNamable(file)) return false;
        if (!checking) this.processFile(file, { manual: true });
        return true;
      },
    });

    this.addCommand({
      id: 'title-all-untitled',
      name: '無題のノートをまとめて名前付けする',
      callback: () => this.confirmBatch('notes'),
    });

    this.addCommand({
      id: 'title-all-attachments',
      name: '「IMG_1234」「image」のような自動で付いた名前の画像・PDFなどに、まとめて名前を付ける',
      callback: () => this.confirmBatch('attachments'),
    });

    this.addCommand({
      id: 'undo-last-title',
      name: '直前の名前付けを元に戻す',
      callback: () => this.undoLast(),
    });

    this.addCommand({
      id: 'undo-last-sweep',
      name: 'ほかの端末のファイルへの直前の名前付けを、まとめて元に戻す',
      callback: () => this.undoSweep(),
    });

    this.registerEvent(
      this.app.workspace.on('file-menu', (menu, file) => {
        if (!(file instanceof TFile) || !this.isNamable(file)) return;
        menu.addItem((item) =>
          item
            .setTitle(file.extension === 'md' ? 'AIでタイトルを付ける' : 'AIでファイル名を付ける')
            .setIcon('sparkles')
            .onClick(() => this.processFile(file, { manual: true }))
        );
      })
    );

    // この端末のエディタで入力したときだけ自動実行する。
    // （同期で届いた変更には反応しない＝Mac と iPhone で二重に付けない）
    this.registerEvent(
      this.app.workspace.on('editor-change', (editor, info) => {
        this.schedule(info && info.file);
      })
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        this.clearTimer(file);
        this.optedOut.delete(file);
        if (this.localAttachments) this.localAttachments.delete(file);
        this.firstSeen.delete(file);
      })
    );

    // この端末でファイルを貼り付けた・ドロップした記録（貼り付けたファイルの数と種類）。
    // 新しくできたファイルを、この記録と1件ずつ突き合わせて「この端末で貼り付けたもの」と判断する。同期で届いたファイルとは区別する
    this.pasteTokens = []; // [{ time, file, remaining, mimes: [] }]
    const onPasteLike = (dataTransfer, info) => {
      const files = dataTransfer && dataTransfer.files;
      if (!files || files.length === 0 || !info || !info.file) return;
      const mimes = Array.from(files).map((f) => String((f && f.type) || ''));
      this.pasteTokens.push({ time: Date.now(), file: info.file, remaining: files.length, mimes });
      this.prunePasteTokens();
    };
    this.registerEvent(this.app.workspace.on('editor-paste', (evt, editor, info) => onPasteLike(evt && evt.clipboardData, info)));
    this.registerEvent(this.app.workspace.on('editor-drop', (evt, editor, info) => onPasteLike(evt && evt.dataTransfer, info)));
    // スマホでは「ファイルを添付」ボタンなど貼り付け以外の方法も多いので、直前の操作（タップ・入力）も手がかりにする
    this.lastMobileInput = null; // { time, file }
    if (Platform && Platform.isMobile) {
      const mark = () => {
        const file = this.app.workspace.getActiveFile();
        if (file && file.extension === 'md') this.lastMobileInput = { time: Date.now(), file };
      };
      for (const type of ['pointerdown', 'touchstart', 'keydown']) {
        this.registerDomEvent(document, type, mark, { capture: true, passive: true });
      }
    }

    this.app.workspace.onLayoutReady(() => {
      // この端末にAPIキーが無ければ、起動時に一度だけ知らせる（キーは端末ごとに必要なため）
      if ((this.settings.autoTitle || this.settings.attachMode !== 'off') && !this.hasKeyOnThisDevice() && !this.isReminderMuted()) {
        this.warnMissingKey();
      }
      // 起動時の読み込みで大量に来る create は無視し、準備ができてから監視を始める
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          this.firstSeen.set(file, Date.now());
          this.onFileCreated(file);
          if (!this.sweepRunning) this.scheduleSweep(SWEEP_SETTLE_MS + 10 * 1000); // 届いたら、落ち着いたころに見回る
        })
      );
      this.registerEvent(this.app.vault.on('rename', (file, oldPath) => this.moveUndoMark(file, oldPath)));
      this.scheduleSweep(SWEEP_START_MS);
    });
  }

  /** 名前を付けられるファイルか（ノート、または添付ファイル） */
  isNamable(file) {
    if (!(file instanceof TFile)) return false;
    if (file.extension === 'md') return true;
    return !NOTE_EXTENSIONS.has(file.extension.toLowerCase());
  }

  isAttachment(file) {
    return file instanceof TFile && !NOTE_EXTENSIONS.has(String(file.extension).toLowerCase());
  }

  /* --- この端末の設定状態 --- */

  currentProvider() {
    return this.settings.provider === 'claude' ? 'claude' : 'gemini';
  }

  hasKeyOnThisDevice() {
    return !!this.getApiKey(this.currentProvider());
  }

  /** 端末ごとに保存する値（同期されない）。古い Obsidian では使えないので確認してから使う */
  hasLocalStorage() {
    return typeof this.app.loadLocalStorage === 'function' && typeof this.app.saveLocalStorage === 'function';
  }

  isReminderMuted() {
    return this.hasLocalStorage() && this.app.loadLocalStorage(LOCAL_MUTE_KEY) === '1';
  }

  setReminderMuted(muted) {
    if (this.hasLocalStorage()) this.app.saveLocalStorage(LOCAL_MUTE_KEY, muted ? '1' : null);
  }

  /** 「この端末ではAPIキーが未設定」を知らせる（1回の起動につき1回まで） */
  warnMissingKey() {
    if (this.missingKeyWarned) return;
    this.missingKeyWarned = true;
    new Notice(MISSING_KEY_NOTICE, 15000);
  }

  onunload() {
    this.unloaded = true;
    for (const t of this.timers.values()) window.clearTimeout(t);
    this.timers.clear();
    if (this.sweepTimer) window.clearTimeout(this.sweepTimer);
  }

  /* --- おかたづけ（ほかの端末から届いた・前からあるファイルにも名前を付ける） --- */

  isSweepOn() {
    return this.hasLocalStorage() && this.app.loadLocalStorage(LOCAL_SWEEP_KEY) === '1';
  }

  setSweepOn(on) {
    if (!this.hasLocalStorage()) return;
    this.app.saveLocalStorage(LOCAL_SWEEP_KEY, on ? '1' : null);
    this.setSweepPause(0);
    this.scheduleSweep(1000); // オフのときは、予定を取り消すだけ
  }

  /** エラーのあとの休み。開き直しても続くように、端末に保存する */
  setSweepPause(until) {
    this.app.saveLocalStorage(LOCAL_SWEEP_PAUSE_KEY, until ? String(until) : null);
  }

  isSweepPaused() {
    return Date.now() < (Number(this.app.loadLocalStorage(LOCAL_SWEEP_PAUSE_KEY)) || 0);
  }

  scheduleSweep(delay) {
    if (this.sweepTimer) window.clearTimeout(this.sweepTimer);
    this.sweepTimer = null;
    if (this.unloaded || !this.isSweepOn()) return;
    this.sweepTimer = window.setTimeout(async () => {
      this.sweepTimer = null;
      try {
        await this.sweep();
      } catch (e) {
        console.error('[ja-auto-title]', e && e.message);
      }
      this.scheduleSweep(SWEEP_EVERY_MS);
    }, delay);
  }

  loadMarks(storageKey) {
    try {
      const v = JSON.parse(this.app.loadLocalStorage(storageKey) || '[]');
      return Array.isArray(v) ? v : [];
    } catch (e) {
      return [];
    }
  }

  addMark(storageKey, mark) {
    if (!this.hasLocalStorage()) return;
    const list = this.loadMarks(storageKey).filter((k) => k !== mark);
    list.push(mark);
    this.app.saveLocalStorage(storageKey, JSON.stringify(list.slice(-SWEEP_SKIP_MAX)));
  }

  /** 元に戻したファイルの目印（同じ名前の別のファイルとは区別する） */
  undoMark(file, path) {
    return `${path || file.path}|${(file.stat && file.stat.ctime) || 0}`;
  }

  /** 名前を付けられなかったファイルの目印（中身や使うAIが変わればまた試す） */
  triedMark(file) {
    return `${file.path}|${(file.stat && file.stat.mtime) || 0}|${this.currentProvider()}`;
  }

  /** 元に戻したファイルを別のフォルダへ移しても、目印が付いていくようにする */
  moveUndoMark(file, oldPath) {
    if (!(file instanceof TFile) || !this.hasLocalStorage()) return;
    const old = this.undoMark(file, oldPath);
    const list = this.loadMarks(LOCAL_SWEEP_UNDO_KEY);
    if (!list.includes(old)) return;
    this.app.saveLocalStorage(LOCAL_SWEEP_UNDO_KEY, JSON.stringify(list.filter((k) => k !== old).concat(this.undoMark(file))));
  }

  /** 届いた・書かれた直後でないか */
  isSettled(file) {
    const changed = Math.max(this.firstSeen.get(file) || 0, (file.stat && file.stat.mtime) || 0);
    return Date.now() - changed >= SWEEP_SETTLE_MS;
  }

  /** おかたづけで名前を付けてよいファイルか。送る前と、名前を変える直前にも確かめる */
  isSweepReady(file) {
    if (this.unloaded || !this.isSweepOn() || !this.isSettled(file)) return false;
    if (this.loadMarks(LOCAL_SWEEP_UNDO_KEY).includes(this.undoMark(file))) return false;
    if (file.extension === 'md') return this.settings.autoTitle && this.isEligible(file);
    return this.isAttachmentEligible(file) && this.hasMeaninglessName(file);
  }

  /** 名前のないファイル。添付ファイルとノートを分けて返す */
  findNameless() {
    const undone = new Set(this.loadMarks(LOCAL_SWEEP_UNDO_KEY));
    const tried = new Set(this.loadMarks(LOCAL_SWEEP_TRIED_KEY));
    const ok = (f) => !this.optedOut.has(f) && !undone.has(this.undoMark(f)) && !tried.has(this.triedMark(f));
    return {
      attachments: this.batchTargets('attachments').filter(ok),
      // プロパティ（auto-title: false）をまだ読み込めていないノートは、次の見回りに回す
      notes: this.batchTargets('notes').filter((f) => this.app.metadataCache.getFileCache(f) && ok(f)),
    };
  }

  /** キー・上限・残高・通信など、どのファイルでも起きる問題か（そのファイルだけの問題と分ける） */
  isServiceError(e) {
    if (!e || e.contentError) return false;
    return !!(e.network || e.fatal || e.status);
  }

  async sweep() {
    if (this.sweepRunning || this.batchRunning || this.unloaded || !this.isSweepOn()) return 0;
    if (!this.hasKeyOnThisDevice() || this.isSweepPaused() || Date.now() < this.pausedUntil) return 0;
    this.sweepRunning = true;
    const renamed = [];
    let calls = 0;
    let reads = 0;
    let badInRow = 0;
    try {
      const found = this.findNameless();
      // 添付ファイルを先にする（ノートは添付ファイルの名前を手がかりにするため）
      const all = found.attachments.concat(found.notes);
      const targets = all.filter((f) => !this.sweepDeferred.has(f)).concat(all.filter((f) => this.sweepDeferred.has(f)));
      for (const f of targets) {
        if (calls >= SWEEP_MAX_PER_RUN || reads >= SWEEP_MAX_FILES) break;
        if (this.batchRunning || !this.isSweepOn() || Date.now() < this.pausedUntil) break;
        if (!this.fileExists(f) || !this.isSweepReady(f)) continue;
        const mark = this.triedMark(f);
        const oldPath = f.path;
        const opts = { manual: false, sweep: true };
        const result = await this.processFile(f, opts);
        if (f.extension !== 'md') reads++;
        if (opts.called) calls++;
        if (result === 'renamed' || result === 'fallback') {
          renamed.push({ file: f, oldPath, newPath: f.path });
          this.sweepDeferred.delete(f);
        } else if (result === 'error' && this.isServiceError(this.lastError)) {
          this.sweepDeferred.add(f);
          this.setSweepPause(Date.now() + SWEEP_ERROR_PAUSE_MS);
          new Notice(`Auto Title：${this.lastError.message}\n（ほかの端末のファイルの名前付けを1時間休みます）`, 8000);
          break;
        } else if (result === 'error' || result === 'unreadable' || (result === 'short' && opts.called)) {
          // このファイルだけの問題。中身が変わるまで送り直さず、次のファイルへ進む
          this.addMark(LOCAL_SWEEP_TRIED_KEY, mark);
        }
        const rejected = opts.called && (result === 'error' || (result === 'fallback' && this.lastFallbackFrom400));
        if (rejected) badInRow++;
        else if (opts.called) badInRow = 0;
        if (badInRow >= 3) {
          this.setSweepPause(Date.now() + SWEEP_ERROR_PAUSE_MS);
          new Notice('Auto Title：AIがファイルを3件続けて受け付けなかったため、ほかの端末のファイルの名前付けを1時間休みます', 8000);
          break;
        }
        if (opts.called) await new Promise((r) => window.setTimeout(r, BATCH_INTERVAL_MS));
      }
    } finally {
      this.sweepRunning = false;
    }
    if (renamed.length > 0) {
      this.lastSweep = renamed;
      const names = renamed.slice(0, 5).map((r) => `・${r.file.name}`).join('\n');
      const more = renamed.length > 5 ? `\nほか${renamed.length - 5}件` : '';
      new Notice(`Auto Title：名前のなかったファイル ${renamed.length}件に名前を付けました\n${names}${more}`, 10000);
    }
    return renamed.length;
  }

  /** 直前のおかたづけで付けた名前を、すべて元に戻す */
  async undoSweep() {
    const list = this.lastSweep;
    if (!list.length) {
      new Notice('元に戻せる自動の名前付けがありません（Obsidianを開き直すと戻せなくなります）');
      return;
    }
    this.lastSweep = [];
    let done = 0;
    for (const entry of list.slice().reverse()) if (!(await this.undoEntry(entry))) done++;
    new Notice(`${done} / ${list.length}件を元の名前に戻しました`, 8000);
  }

  async loadSettings() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // 新しく入れた人は、添付ファイルの名前付けも最初からオン。
    // すでに使っている人は、選んでいないのに画像などが送られ始めないよう、今までの設定（なければオフ）のままにする
    if (!saved) this.settings.attachMode = NEW_INSTALL_ATTACH_MODE;
    if (typeof this.settings.attachPatterns !== 'string') this.settings.attachPatterns = DEFAULT_ATTACH_PATTERNS;
    if (!['off', 'meaningless', 'all'].includes(this.settings.attachMode)) this.settings.attachMode = 'off';
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  /* --- APIキー --- */

  hasSecretStorage() {
    return !!(
      SecretComponent &&
      this.app.secretStorage &&
      typeof this.app.secretStorage.getSecret === 'function' &&
      typeof this.app.secretStorage.setSecret === 'function'
    );
  }

  /** 古い Obsidian で平文保存したキーを、キーチェーンへ移して設定ファイルから消す */
  async migratePlainKeys() {
    if (!this.hasSecretStorage()) return;
    let changed = false;
    for (const provider of ['gemini', 'claude']) {
      const plainField = provider + 'KeyPlain';
      const nameField = provider + 'KeyName';
      const plain = String(this.settings[plainField] || '').trim();
      if (!plain) continue;
      try {
        if (!this.settings[nameField]) {
          const id = PROVIDERS[provider].secretId;
          this.app.secretStorage.setSecret(id, plain);
          this.settings[nameField] = id;
        }
        this.settings[plainField] = '';
        changed = true;
      } catch (e) {
        console.error('[ja-auto-title] キーの移行に失敗', e && e.message);
      }
    }
    if (changed) await this.saveSettings();
  }

  getApiKey(provider) {
    const s = this.settings;
    if (this.hasSecretStorage()) {
      const name = provider === 'claude' ? s.claudeKeyName : s.geminiKeyName;
      const v = name ? this.app.secretStorage.getSecret(name) : null;
      return v ? String(v).trim() : '';
    }
    const plain = provider === 'claude' ? s.claudeKeyPlain : s.geminiKeyPlain;
    return String(plain || '').trim();
  }

  /* --- 判定 --- */

  fileExists(file) {
    return !!file && this.app.vault.getAbstractFileByPath(file.path) === file;
  }

  isEligible(file) {
    if (!(file instanceof TFile) || file.extension !== 'md') return false;
    if (this.optedOut.has(file)) return false;
    if (!isPlaceholderName(file.basename, parseLines(this.settings.placeholders))) return false;
    if (isExcludedPath(file.path, parseLines(this.settings.excludedFolders))) return false;
    const cache = this.app.metadataCache.getFileCache(file);
    const fm = cache && cache.frontmatter;
    if (fm && (fm['auto-title'] === false || fm['auto-title'] === 'false')) return false;
    return true;
  }

  clearTimer(file) {
    const t = this.timers.get(file);
    if (t) window.clearTimeout(t);
    this.timers.delete(file);
  }

  schedule(file) {
    if (this.unloaded || !this.settings.autoTitle || !this.isEligible(file)) return;
    this.clearTimer(file);
    const delay = Math.max(2, Number(this.settings.idleSeconds) || DEFAULT_SETTINGS.idleSeconds) * 1000;
    const id = window.setTimeout(() => {
      this.timers.delete(file);
      this.processFile(file, { manual: false });
    }, delay);
    this.timers.set(file, id);
  }

  /* --- 実行 --- */

  async generateTitle(body) {
    const s = this.settings;
    const maxLength = this.maxTitleLength();
    const system = buildSystemPrompt(maxLength, s.extraInstruction);
    const user = '次のメモにタイトルを付けてください。\n\n<memo>\n' + body + '\n</memo>';
    const raw = await this.callAI(system, user);
    const title = sanitizeTitle(raw, maxLength);
    if (!title || isPlaceholderName(title, parseLines(s.placeholders))) {
      throw new TitleError('使えるタイトルが得られませんでした');
    }
    return title;
  }

  maxTitleLength() {
    return Math.min(MAX_LENGTH_LIMIT, Math.max(5, Number(this.settings.maxLength) || DEFAULT_SETTINGS.maxLength));
  }

  /** 選んでいる AI に送って、返答の文字列を受け取る */
  async callAI(system, user) {
    const s = this.settings;
    this.aiCalls = (this.aiCalls || 0) + 1;
    this.lastAICallAt = Date.now();
    const provider = this.currentProvider();
    const apiKey = this.getApiKey(provider);
    if (!apiKey) {
      throw new TitleError('この端末ではAPIキーが未設定です。APIキーは端末ごとに必要です（設定 → Japanese Auto Title）', true);
    }
    try {
      return await (provider === 'claude'
        ? callClaude(apiKey, s.claudeModel || PROVIDERS.claude.defaultModel, system, user)
        : callGemini(apiKey, s.geminiModel || PROVIDERS.gemini.defaultModel, system, user));
    } catch (e) {
      if (e && !(e instanceof TitleError)) e.network = true; // 圏外など、送れなかった
      throw e;
    }
  }

  /** 同じフォルダで空いているファイル名を探す（大文字小文字の違いも同じ名前とみなす） */
  findFreePath(file, title, ext) {
    const e = ext || 'md';
    const folder = file.parent ? file.parent.path : '';
    const siblings = (file.parent && file.parent.children) || [];
    const taken = new Set(siblings.filter((f) => f !== file).map((f) => f.name.toLowerCase()));
    for (let i = 1; i < 100; i++) {
      const name = i === 1 ? `${title}.${e}` : `${title} ${i}.${e}`;
      const path = joinPath(folder, name);
      const existing = this.app.vault.getAbstractFileByPath(path);
      if ((!existing || existing === file) && !taken.has(name.toLowerCase())) return path;
    }
    return null;
  }

  /** ノートの今の本文（開いているエディタがあればその内容） */
  async currentText(src) {
    const view = this.openViewOf(src);
    if (view) return view.editor.getValue();
    return this.app.vault.cachedRead(src);
  }

  openViewOf(src) {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const v = leaf.view;
      if (v && v.file === src && v.editor) return v;
    }
    return null;
  }

  /**
   * 名前を変え、そのファイルを指していたリンクが古いままになっていないか確かめて直す。
   * （Obsidian の「内部リンクを自動で更新」がオフでも、貼り付けた画像のリンクが切れないように）
   * 名前を変える前に「このファイルを指しているリンク」だけを調べ、変えたあとにそれだけを書き換える。
   */
  async renameSafely(file, newPath, extraSource) {
    const oldPath = file.path;
    const oldName = file.name;
    const plans = []; // { src, targets:Set }
    if (file.extension !== 'md' || extraSource) {
      const candidates = new Set();
      const resolved = this.app.metadataCache.resolvedLinks || {};
      for (const [src, dests] of Object.entries(resolved)) if (dests && dests[oldPath]) candidates.add(src);
      if (extraSource) candidates.add(extraSource.path);
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const v = leaf.view;
        if (v && v.file && v.editor && textMentionsFile(v.editor.getValue(), file)) candidates.add(v.file.path);
      }
      candidates.delete(oldPath);
      for (const srcPath of candidates) {
        const src = this.app.vault.getAbstractFileByPath(srcPath);
        if (!(src instanceof TFile) || src.extension !== 'md') continue;
        const text = await this.currentText(src);
        const targets = new Set();
        for (const link of findLinks(text)) {
          const linkpath = link.kind === 'md' ? safeDecode(link.target) : link.target;
          if (!linkpath) continue;
          const dest = this.app.metadataCache.getFirstLinkpathDest(linkpath, src.path);
          if (dest === file) targets.add(link.target);
        }
        if (targets.size) plans.push({ src, targets });
      }
    }

    await this.app.fileManager.renameFile(file, newPath);

    for (const { src, targets } of plans) {
      if (!this.fileExists(src)) continue;
      try {
        await this.rewriteLinksIn(src, oldPath, oldName, file.name, targets);
      } catch (e) {
        console.error('[ja-auto-title] リンクの更新に失敗', e && e.message);
      }
    }
  }

  async rewriteLinksIn(src, oldPath, oldName, newName, targets) {
    const view = this.openViewOf(src);
    if (view) {
      // 開いているエディタでは、リンクの部分だけを書き換える（カーソルや折りたたみを動かさない）
      const editor = view.editor;
      const changes = linkChanges(editor.getValue(), oldPath, oldName, newName, targets);
      if (!changes.length) return;
      editor.transaction({
        changes: changes.map((c) => ({ from: editor.offsetToPos(c.from), to: editor.offsetToPos(c.to), text: c.text })),
      });
      return;
    }
    await this.app.vault.process(src, (text) => applyChanges(text, linkChanges(text, oldPath, oldName, newName, targets)));
  }

  /**
   * 1件処理する。結果: 'renamed' | 'fallback' | 'skipped' | 'short' | 'unreadable' | 'error'
   * すべて1本の列に並べ、同時に複数の通信をしない。
   */
  processFile(file, opts) {
    if (this.queued.has(file)) return Promise.resolve('skipped');
    this.queued.add(file);
    const work = () => (file.extension === 'md' ? this.processNoteNow(file, opts) : this.processAttachmentNow(file, opts));
    const run = () => {
      const before = this.aiCalls || 0;
      return work().finally(() => {
        opts.called = (this.aiCalls || 0) > before; // この1件で AI に送ったか
        this.queued.delete(file);
      });
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  handleError(e, manual, quietErrors, sweep) {
    const msg = (e && e.message) || String(e);
    console.error('[ja-auto-title]', msg);
    if (sweep) {
      // 知らせる・休むの判断は sweep() がする
    } else if (!manual) {
      this.pausedUntil = Date.now() + ERROR_PAUSE_MS;
      new Notice(`Auto Title：${msg}\n（1分間、自動実行を止めます）`, 8000);
    } else if (!quietErrors) {
      new Notice(`Auto Title：${msg}`, 8000);
    }
    this.lastError = e;
    return 'error';
  }

  /** ノートを送る直前の確認（読み込みや待ち時間の間にオフにされていないか） */
  canSendNote(note, manual, sweep) {
    if (this.unloaded || !this.fileExists(note)) return false;
    if (sweep) return this.isSweepReady(note);
    return manual || (this.settings.autoTitle && this.isEligible(note));
  }

  async processNoteNow(file, { manual, quietErrors, sweep }) {
    if (this.unloaded || !this.fileExists(file)) return 'skipped';
    if (sweep && !this.isSweepReady(file)) return 'skipped';
    if (!manual) {
      if (Date.now() < this.pausedUntil) return 'skipped';
      if (!this.isEligible(file)) return 'skipped';
    }
    // 自動実行でキーが無い端末では、通信もエラー停止もせず、一度だけ知らせて終わる
    if (!manual && !this.hasKeyOnThisDevice()) {
      if (!this.isReminderMuted()) this.warnMissingKey();
      return 'skipped';
    }
    try {
      const content = await this.app.vault.cachedRead(file);
      const body = prepareBody(content);
      const minChars = Math.max(1, Number(this.settings.minChars) || DEFAULT_SETTINGS.minChars);
      let title;
      if (countMeaningfulChars(body) < minChars) {
        // 文字が少ないノートでも、画像などが貼ってあれば（添付ファイルの名前付けがオンのとき）その中身から付ける
        const att = this.settings.attachMode !== 'off' ? this.firstEmbeddedAttachment(content, file) : null;
        title = att ? await this.titleNoteFromAttachment(file, att, body, { manual, quietErrors, sweep }) : null;
        if (!title) {
          if (manual && !quietErrors) {
            new Notice(
              att
                ? '貼ってあるファイルからはタイトルを付けられませんでした'
                : `本文が短すぎます（${minChars}文字以上、または画像などを貼ったノートで付けられます。画像から付けるには、設定で添付ファイルの名前付けをオンにしてください）`,
              8000
            );
          }
          return 'short';
        }
      } else {
        if (!this.canSendNote(file, manual, sweep)) return 'skipped';
        title = await this.generateTitle(body);
      }

      // 待っている間に削除・手動リネーム・プラグイン停止がなかったか確認
      if (this.unloaded || !this.fileExists(file)) return 'skipped';
      if (!manual && !this.isEligible(file)) return 'skipped';
      if (sweep && !this.isSweepReady(file)) return 'skipped'; // 送っている間に書かれた・オフにされた
      if (title === file.basename) return 'skipped';

      const newPath = this.findFreePath(file, title, 'md');
      if (!newPath) throw new TitleError('同じ名前のファイルが多すぎて名前を変更できません');
      const oldPath = file.path;
      await this.renameSafely(file, newPath, null);
      if (!sweep) this.lastRename = { file, oldPath, newPath: file.path };
      if (!sweep) new Notice(`タイトルを付けました：${file.basename}`);
      return 'renamed';
    } catch (e) {
      return this.handleError(e, manual, quietErrors, sweep);
    }
  }

  /** ノートに埋め込まれた最初の添付ファイル（画像・PDF・Office・音声・動画）。なければ null */
  firstEmbeddedAttachment(content, note) {
    const excluded = parseLines(this.settings.excludedFolders);
    // プロパティ（frontmatter）とコメント（%%…%%、<!-- -->）の中の埋め込みは使わない
    const visible = stripFrontmatter(content).replace(/%%[\s\S]*?%%/g, '').replace(/<!--[\s\S]*?-->/g, '');
    for (const link of findLinks(visible)) {
      if (!link.embed) continue;
      const linkpath = link.kind === 'md' ? safeDecode(link.target) : link.target;
      if (!linkpath) continue;
      const dest = this.app.metadataCache.getFirstLinkpathDest(linkpath, note.path);
      if (
        dest instanceof TFile &&
        this.isAttachment(dest) &&
        this.isAutoKind(dest) &&
        !this.optedOut.has(dest) &&
        !isExcludedPath(dest.path, excluded)
      ) {
        return dest;
      }
    }
    return null;
  }

  /**
   * 文字の少ないノートに、貼ってあるファイルからタイトルを付ける。付けられなければ null。
   * - ファイルにすでに意味のある名前があれば、その名前（文字）だけを送り、中身は送らない
   * - 中身を送るのは、この端末でこのセッション中に貼り付けた（または名前付けを実行した）ファイルか、
   *   このノートに対して「名前を付ける」コマンドを実行したときだけ
   * - 一度付けられなかった組み合わせ（ノート × ファイルの版）は、このセッション中は自動で送り直さない
   */
  async titleNoteFromAttachment(note, att, body, { manual, quietErrors, sweep }) {
    if (isFallbackName(att.basename)) return null; // 読めなかったファイル。名前も中身も手がかりにならない
    const key = `${note.path}|${att.path}|${(att.stat && att.stat.mtime) || 0}`;
    if (!manual && this.noteAttachTried.has(key)) return null;
    const meaningless = this.hasMeaninglessName(att);
    const allowContent = this.localAttachments.has(att) || (manual && !quietErrors);
    if (meaningless && !allowContent) return null;

    const maxLength = this.maxTitleLength();
    const placeholders = parseLines(this.settings.placeholders);
    const system =
      buildSystemPrompt(maxLength, this.settings.extraInstruction) +
      '\n- メモには画像などのファイルが貼られている。そのファイルの中身（または名前）から、メモ全体のタイトルを考える' +
      '\n- 中身が読み取れず、意味のあるタイトルを付けられない場合は、UNREADABLE とだけ出力する';
    const memoText = { kind: 'text', text: 'このメモにタイトルを付けてください。\nメモの文字: ' + (body.trim() ? body.trim() : '（なし）') };
    let parts;
    if (!meaningless) {
      parts = [memoText, { kind: 'text', text: `メモに貼られたファイルの名前: ${att.name}` }];
    } else {
      const input = await this.buildAttachmentInput(att, null);
      if (!input.parts) {
        this.noteAttachTried.add(key);
        return null;
      }
      parts = [memoText, ...input.parts.slice(1)]; // ファイル名などの見出しは送らず、中身だけ
    }
    if (!manual && this.lastAICallAt) {
      const wait = AUTO_MIN_INTERVAL_MS - (Date.now() - this.lastAICallAt);
      if (wait > 0) await new Promise((r) => window.setTimeout(r, wait));
    }
    if (!this.canSendNote(note, manual, sweep) || (!manual && this.settings.attachMode === 'off')) return null;
    this.noteAttachTried.add(key);
    let raw = '';
    try {
      raw = await this.callAI(system, parts);
    } catch (e) {
      if (e instanceof TitleError && e.contentError) return null;
      this.noteAttachTried.delete(key); // キー・上限などの問題は、直ったあとにまた試せるようにする
      throw e;
    }
    const title = sanitizeTitle(raw, maxLength);
    if (!title || /UNREADABLE/i.test(raw) || /UNREADABLE/i.test(title)) return null;
    if (isPlaceholderName(title, placeholders) || isMeaninglessName(title, this.attachPatterns(), true)) return null;
    return title;
  }

  /* --- 添付ファイル --- */

  attachPatterns() {
    return parseLines(this.settings.attachPatterns);
  }

  hasMeaninglessName(file) {
    return isMeaninglessName(file.basename, this.attachPatterns(), this.settings.attachRandomNames);
  }

  /** 自動・まとめて実行で名前を付けてよい種類か（画像・PDF・音声・動画・Office） */
  isAutoKind(file) {
    return AUTO_KINDS.has(attachmentKind(file.extension));
  }

  /** 自動で名前を付けてよい添付ファイルか */
  isAttachmentEligible(file) {
    const mode = this.settings.attachMode;
    if (mode !== 'meaningless' && mode !== 'all') return false;
    if (!this.isAttachment(file) || !this.isAutoKind(file) || this.optedOut.has(file)) return false;
    if (isExcludedPath(file.path, parseLines(this.settings.excludedFolders))) return false;
    return mode === 'all' || this.hasMeaninglessName(file);
  }

  prunePasteTokens() {
    const now = Date.now();
    this.pasteTokens = (this.pasteTokens || []).filter((t) => t.remaining > 0 && now - t.time <= PASTE_WINDOW_MS);
  }

  /** 貼り付けたファイルの種類（MIME）と、できたファイルの種類が合うか */
  static mimeMatchesKind(mime, kind) {
    if (!mime) return true; // 種類が分からないときは数だけで判断する
    if (kind === 'image') return mime.startsWith('image/');
    if (kind === 'pdf') return mime === 'application/pdf';
    if (kind === 'audio') return mime.startsWith('audio/');
    if (kind === 'video') return mime.startsWith('video/');
    if (kind === 'word' || kind === 'slides' || kind === 'sheet') return /officedocument|msword|ms-excel|ms-powerpoint|octet-stream/.test(mime);
    return false;
  }

  /** このファイルに合う「貼り付けの記録」（まだ使っていないもの）を探す。なければ null */
  findPasteToken(file) {
    this.prunePasteTokens();
    const kind = attachmentKind(file.extension);
    const created = (file.stat && file.stat.ctime) || Date.now();
    return (
      this.pasteTokens.find(
        (t) =>
          created >= t.time - 2000 &&
          t.mimes.some((m) => JaAutoTitlePlugin.mimeMatchesKind(m, kind))
      ) || null
    );
  }

  /** そのノートが開いていて、本文にこのファイルへのリンクがあるか */
  noteMentions(note, file) {
    const view = note && this.openViewOf(note);
    return !!view && textMentionsFile(view.editor.getValue(), file);
  }

  /** 新しいファイルができたとき：この端末でノートに貼り付けられたものだけ、名前を付ける */
  onFileCreated(file) {
    if (this.unloaded || !this.isAttachment(file) || !this.isAttachmentEligible(file)) return;
    const token = this.findPasteToken(file);
    const mobileNote =
      !token && Platform && Platform.isMobile && this.lastMobileInput && Date.now() - this.lastMobileInput.time <= MOBILE_INPUT_WINDOW_MS
        ? this.lastMobileInput.file
        : null;
    // 直前にこの端末で貼り付け・ドロップ（スマホでは操作）していなければ（同期で届いたファイルなど）、何もしない
    if (!token && !mobileNote) return;
    if (this.watchingCreate.has(file)) return;
    this.watchingCreate.add(file);
    const delays = [500, 1000, 1500, 2500, 4000];
    let i = 0;
    const check = () => {
      if (this.unloaded || !this.fileExists(file)) return this.watchingCreate.delete(file);
      if (token) {
        if (token.remaining > 0 && this.noteMentions(token.file, file)) {
          token.remaining--; // 貼り付けた数より多くは受け付けない
          this.localAttachments.add(file);
          this.watchingCreate.delete(file);
          this.processFile(file, { manual: false, source: token.file });
          return;
        }
      } else if (this.noteMentions(mobileNote, file)) {
        // スマホの「添付」ボタンなどは貼り付けの記録が残らないので、自動では送らず、名前を付けるか聞く
        this.watchingCreate.delete(file);
        // 見回りがオンなら、少し待ってからまとめて名前を付ける（同期で届いたものと区別できないため、すぐには付けない）
        if (!this.isSweepOn() || !this.hasMeaninglessName(file)) this.offerToName(file, mobileNote);
        return;
      }
      if (i >= delays.length) return this.watchingCreate.delete(file);
      window.setTimeout(check, delays[i++]);
    };
    window.setTimeout(check, delays[i++]);
  }

  /** 「このファイルにAIで名前を付けますか？」のお知らせ（ボタンを押したときだけ送る） */
  offerToName(file, note) {
    const text = `「${file.name}」にAIで名前を付けますか？`;
    if (typeof createFragment !== 'function') {
      new Notice(text + '（ファイルを長押し →「AIでファイル名を付ける」）', 10000);
      return;
    }
    let notice = null;
    const frag = createFragment((f) => {
      f.createDiv({ text });
      const btn = f.createEl('button', { text: '名前を付ける' });
      btn.addEventListener('click', (evt) => {
        evt.stopPropagation();
        if (notice) notice.hide();
        this.localAttachments.add(file);
        this.processFile(file, { manual: true, source: note });
      });
    });
    notice = new Notice(frag, 15000);
  }

  /** この端末・選んでいるAIで、そのまま送れるファイルの大きさの上限 */
  sendLimit(kind) {
    const provider = this.currentProvider();
    let limit = Math.max(1, Number(this.settings.attachMaxMB) || DEFAULT_SETTINGS.attachMaxMB) * MB;
    if (provider === 'gemini') limit = Math.min(limit, GEMINI_INLINE_MAX);
    if (provider === 'claude' && kind === 'pdf') limit = Math.min(limit, CLAUDE_PDF_MAX);
    if (Platform && Platform.isMobile) limit = Math.min(limit, MOBILE_FILE_MAX);
    return limit;
  }

  /**
   * ファイルの中身を AI に渡す形にする。読めなければ { unreadable: 理由 }。
   * AI に送るのは「ファイルの種類・元のファイル名・貼り付け先のノート名」と、中身（縮小した画像 / PDF / 文字 / 音声・動画）。
   */
  async buildAttachmentInput(file, source) {
    const kind = attachmentKind(file.extension);
    const provider = this.currentProvider();
    const size = (file.stat && file.stat.size) || 0;
    const isMobile = !!(Platform && Platform.isMobile);
    const header =
      `ファイルの種類: ${kindLabel(kind)}\n元のファイル名: ${file.name}` +
      (source ? `\n貼り付け先のノート: ${source.basename}` : '') +
      '\nこのファイルにタイトルを付けてください。';
    const head = { kind: 'text', text: header };

    if (kind === 'text') {
      if (size > 5 * MB) return { kind, unreadable: '大きすぎます' };
      const text = (await this.app.vault.cachedRead(file)).slice(0, MAX_INPUT_CHARS);
      if (!text.trim()) return { kind, unreadable: '中身が空です' };
      return { kind, parts: [head, { kind: 'text', text: '<file>\n' + text + '\n</file>' }] };
    }
    if (kind === 'word' || kind === 'slides' || kind === 'sheet') {
      if (size > Math.max(1, Number(this.settings.attachMaxMB) || DEFAULT_SETTINGS.attachMaxMB) * MB || (isMobile && size > MOBILE_FILE_MAX)) {
        return { kind, unreadable: '大きすぎます' };
      }
      let text = '';
      try {
        text = await extractOfficeText(await this.app.vault.readBinary(file), kind);
      } catch (e) {
        return { kind, unreadable: '開けませんでした' };
      }
      if (countMeaningfulChars(text) < 3) return { kind, unreadable: '文字がありません' };
      return { kind, parts: [head, { kind: 'text', text: '<file>\n' + text.slice(0, MAX_INPUT_CHARS) + '\n</file>' }] };
    }
    if (kind === 'image') {
      if (size > (isMobile ? MOBILE_IMAGE_MAX : DESKTOP_IMAGE_MAX)) return { kind, unreadable: '大きすぎます' };
      const mime = MIME_BY_EXT[file.extension.toLowerCase()] || 'image/png';
      const jpeg = await imageToJpegBase64(await this.app.vault.readBinary(file), mime, isMobile);
      // 縮小できない形式・環境では送らない（元の画像には撮影場所などが含まれることがあるため）
      if (!jpeg) return { kind, unreadable: 'この形式の画像は、この端末では読めません' };
      return { kind, parts: [head, { kind: 'image', mime: 'image/jpeg', data: jpeg }] };
    }
    if (kind === 'pdf') {
      if (size > this.sendLimit(kind)) return { kind, unreadable: '大きすぎます' };
      return { kind, parts: [head, { kind: 'pdf', data: arrayBufferToBase64(await this.app.vault.readBinary(file)) }] };
    }
    if (kind === 'audio' || kind === 'video') {
      if (provider !== 'gemini') return { kind, unreadable: 'Claude は音声・動画を読めません' };
      if (size > this.sendLimit(kind)) return { kind, unreadable: '大きすぎます' };
      const mime = MIME_BY_EXT[file.extension.toLowerCase()];
      if (!mime) return { kind, unreadable: 'この形式は読めません' };
      return { kind, parts: [head, { kind: 'media', mime, data: arrayBufferToBase64(await this.app.vault.readBinary(file)) }] };
    }
    return { kind, unreadable: 'この種類のファイルは読めません' };
  }

  async processAttachmentNow(file, { manual, quietErrors, source, sweep }) {
    this.lastFallbackFrom400 = false;
    if (manual) this.localAttachments.add(file); // 利用者が自分で実行した（送ることに同意した）ファイル
    if (this.unloaded || !this.fileExists(file)) return 'skipped';
    if (sweep && !this.isSweepReady(file)) return 'skipped';
    if (!manual) {
      if (Date.now() < this.pausedUntil) return 'skipped';
      if (!this.isAttachmentEligible(file)) return 'skipped';
      if (!this.hasKeyOnThisDevice()) {
        if (!this.isReminderMuted()) this.warnMissingKey();
        return 'skipped';
      }
    }
    const originalBasename = file.basename;
    try {
      const input = await this.buildAttachmentInput(file, source);
      let title = '';
      let unreadable = input.unreadable || '';
      if (input.parts) {
        // 自動のときは、続けて貼り付けても少し間をあけて送る（回数上限に配慮）
        if (!manual && this.lastAICallAt) {
          const wait = AUTO_MIN_INTERVAL_MS - (Date.now() - this.lastAICallAt);
          if (wait > 0) await new Promise((r) => window.setTimeout(r, wait));
        }
        // 読み込みや待ち時間の間に、設定をオフにされたり消されたりしていないか、送る直前に確かめる
        if (this.unloaded || !this.fileExists(file)) return 'skipped';
        if (!manual && !this.isAttachmentEligible(file)) return 'skipped';
        if (sweep && !this.isSweepReady(file)) return 'skipped';
        const maxLength = this.maxTitleLength();
        let raw = '';
        try {
          raw = await this.callAI(buildAttachmentPrompt(maxLength, this.settings.extraInstruction), input.parts);
        } catch (e) {
          // 送ったファイルの中身・形式が原因のときだけ「読めない」扱い。残高不足・地域制限・キーなどはエラーにする
          if (e instanceof TitleError && e.contentError) {
            unreadable = '読み取れませんでした';
            this.lastFallbackFrom400 = true;
          } else throw e;
        }
        if (!unreadable) {
          title = sanitizeTitle(raw, maxLength);
          if (isUnreadableAnswer(raw, title)) unreadable = '中身が読み取れませんでした';
          else if (!title || isMeaninglessName(title, this.attachPatterns(), true)) unreadable = '使える名前が得られませんでした';
        }
      }

      let usedFallback = false;
      if (unreadable) {
        // 日時名にするのは、画像・PDF・Office・音声・動画で、元が意味のない名前のときだけ（意味のある名前は壊さない）
        if (!this.settings.attachFallback || !AUTO_KINDS.has(input.kind) || !this.hasMeaninglessName(file)) {
          if (manual && !quietErrors) new Notice(`${file.name}：${unreadable}。名前は変えませんでした`, 8000);
          return 'unreadable';
        }
        title = sanitizeTitle(fallbackTitle(input.kind, file.stat && (file.stat.ctime || file.stat.mtime)), 80);
        usedFallback = true;
      }

      // 待っている間に削除・手動リネーム・プラグイン停止がなかったか確認
      if (this.unloaded || !this.fileExists(file)) return 'skipped';
      if (file.basename !== originalBasename) return 'skipped';
      if (!manual && !this.isAttachmentEligible(file)) return 'skipped';
      if (sweep && !this.isSweepReady(file)) return 'skipped'; // 送っている間に書かれた・オフにされた
      if (title === file.basename) return 'skipped';

      const newPath = this.findFreePath(file, title, file.extension);
      if (!newPath) throw new TitleError('同じ名前のファイルが多すぎて名前を変更できません');
      const oldPath = file.path;
      await this.renameSafely(file, newPath, source || null);
      if (!sweep) this.lastRename = { file, oldPath, newPath: file.path };
      if (!sweep) {
        new Notice(
          usedFallback
            ? `中身を読めなかったため、種類と日時で名前を付けました：${file.name}`
            : `ファイル名を付けました：${file.name}`
        );
      }
      return usedFallback ? 'fallback' : 'renamed';
    } catch (e) {
      return this.handleError(e, manual, quietErrors, sweep);
    }
  }

  /* --- まとめて実行 --- */

  batchTargets(mode) {
    if (mode === 'attachments') {
      const excluded = parseLines(this.settings.excludedFolders);
      return this.app.vault
        .getFiles()
        .filter((f) => this.isAttachment(f) && this.isAutoKind(f) && !isExcludedPath(f.path, excluded) && this.hasMeaninglessName(f));
    }
    return this.app.vault.getMarkdownFiles().filter((f) => this.isEligible(f));
  }

  confirmBatch(mode) {
    if (this.batchRunning) {
      new Notice('まとめて名前付けは実行中です（もう一度コマンドを選ぶと中止できます）');
      this.batchCancel = true;
      return;
    }
    const m = mode === 'attachments' ? 'attachments' : 'notes';
    const targets = this.batchTargets(m);
    if (targets.length === 0) {
      new Notice(m === 'attachments' ? '「IMG_1234」「image」のような自動で付いた名前の画像・PDFなどは見つかりませんでした' : '無題のノートは見つかりませんでした');
      return;
    }
    const provider = PROVIDERS[this.currentProvider()].label;
    const what =
      m === 'attachments'
        ? `「IMG_1234」「image」のような自動で付いた名前の画像・PDFなど ${targets.length}件 の中身を ${provider} に送り、名前を付けます。` +
          (this.settings.attachFallback ? '読めないものは「種類_日付_時刻」の名前にします。' : '')
        : `無題のノート ${targets.length}件 の本文を ${provider} に送り、名前を付けます。` +
          (this.settings.attachMode !== 'off' ? '文字が少ないノートは、貼ってあるファイルの名前を使います。' : '');
    new ConfirmModal(
      this.app,
      what +
        'よろしいですか？\n' +
        `（1件ずつ約${BATCH_INTERVAL_MS / 1000}秒間隔で進みます。途中で止めるには、もう一度このコマンドを選びます）`,
      () => this.runBatch(targets, m)
    ).open();
  }

  async runBatch(targets, mode) {
    const m = mode === 'attachments' ? 'attachments' : 'notes';
    const stillTarget = (f) =>
      this.fileExists(f) &&
      (m === 'attachments' ? this.isAttachment(f) && this.isAutoKind(f) && this.hasMeaninglessName(f) : this.isEligible(f));
    this.batchRunning = true;
    this.batchCancel = false;
    let done = 0;
    let stopped = '';
    let consecutive400 = 0;
    try {
      for (const f of targets) {
        if (this.batchCancel || this.unloaded) {
          stopped = '中止しました';
          break;
        }
        if (!stillTarget(f)) continue;
        const callsBefore = this.aiCalls || 0;
        const result = await this.processFile(f, { manual: true, quietErrors: true });
        if (result === 'renamed' || result === 'fallback') done++;
        if (result === 'error' && this.lastError && this.lastError.fatal) {
          stopped = `エラーのため中止しました：${this.lastError.message}`;
          break;
        }
        // AI に受け付けてもらえない状態が続くなら、何かがおかしいので止める
        consecutive400 = result === 'fallback' && this.lastFallbackFrom400 ? consecutive400 + 1 : 0;
        if (consecutive400 >= 3) {
          stopped = 'AIがファイルを3件続けて受け付けなかったため中止しました（設定やアカウントを確認してください）';
          break;
        }
        if ((this.aiCalls || 0) > callsBefore) await new Promise((r) => window.setTimeout(r, BATCH_INTERVAL_MS));
      }
    } finally {
      this.batchRunning = false;
      this.batchCancel = false;
    }
    new Notice(`${stopped ? stopped + '\n' : ''}${done} / ${targets.length}件に名前を付けました`, 8000);
  }

  /** 1件を元の名前に戻す。戻せなければ理由を返す */
  async undoEntry({ file, oldPath, newPath }) {
    if (!this.fileExists(file) || file.path !== newPath) return 'その後ファイルが移動・変更されたため、元に戻せません';
    if (this.app.vault.getAbstractFileByPath(oldPath)) return '元の名前のファイルが既にあるため、元に戻せません';
    // 元に戻したファイルは、自動で付け直さない
    this.optedOut.add(file);
    this.clearTimer(file);
    await this.renameSafely(file, oldPath, null);
    this.addMark(LOCAL_SWEEP_UNDO_KEY, this.undoMark(file)); // 開き直したあとも、見回りの対象にしない
    return '';
  }

  async undoLast() {
    if (!this.lastRename) {
      new Notice('元に戻せる名前付けがありません');
      return;
    }
    const problem = await this.undoEntry(this.lastRename);
    if (problem) {
      new Notice(problem);
      return;
    }
    this.lastRename = null;
    new Notice('元の名前に戻しました（このファイルは、Obsidianを開き直すまで自動では付けません）');
  }
}

/* ---------- 画面部品 ---------- */

class ConfirmModal extends Modal {
  constructor(app, message, onOk) {
    super(app);
    this.message = message;
    this.onOk = onOk;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: 'Japanese Auto Title' });
    for (const line of this.message.split('\n')) contentEl.createEl('p', { text: line });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText('やめる').onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText('実行する')
          .setCta()
          .onClick(() => {
            this.close();
            this.onOk();
          })
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}

class ModelSuggestModal extends SuggestModal {
  constructor(app, models, onChoose) {
    super(app);
    this.models = models;
    this.onChoose = onChoose;
    this.setPlaceholder('使うモデルを選んでください');
  }
  getSuggestions(query) {
    const q = query.toLowerCase();
    return this.models.filter((m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q));
  }
  renderSuggestion(m, el) {
    el.createEl('div', { text: m.label });
    el.createEl('small', { text: m.id });
  }
  onChooseSuggestion(m) {
    this.onChoose(m.id);
  }
}

/* ---------- 設定画面 ---------- */

class JaAutoTitleSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    const plugin = this.plugin;
    const s = plugin.settings;
    containerEl.empty();

    // いちばん上に「この端末」の設定状態を出す（APIキーは端末ごとに必要なため）
    this.statusEl = containerEl.createDiv({ cls: 'ja-auto-title-device-status' });
    this.renderDeviceStatus();

    new Setting(containerEl).setName('AIの設定').setHeading();

    new Setting(containerEl)
      .setName('使うAI')
      .setDesc('Geminiは無料枠で使えます。Claudeは日本語の質が高めですが有料です。')
      .addDropdown((d) => {
        for (const [k, v] of Object.entries(PROVIDERS)) d.addOption(k, v.label);
        d.setValue(s.provider).onChange(async (v) => {
          s.provider = v;
          await plugin.saveSettings();
          this.display();
        });
      });

    const isClaude = s.provider === 'claude';
    const keyNameField = isClaude ? 'claudeKeyName' : 'geminiKeyName';
    const keyPlainField = isClaude ? 'claudeKeyPlain' : 'geminiKeyPlain';
    const keyHelp = isClaude
      ? 'console.anthropic.com の「API Keys」で作成したキー。'
      : 'aistudio.google.com の「Get API key」で作成したキー（AIza… で始まる）。';

    if (plugin.hasSecretStorage()) {
      new Setting(containerEl)
        .setName('APIキー')
        .setDesc(keyHelp + 'Obsidianのキーチェーンに保存され、設定ファイルには残りません。' + DEVICE_NOTE)
        .addComponent((el) =>
          new SecretComponent(this.app, el).setValue(s[keyNameField] || '').onChange(async (v) => {
            s[keyNameField] = v || '';
            await plugin.saveSettings();
            this.renderDeviceStatus();
          })
        );
    } else {
      new Setting(containerEl)
        .setName('APIキー')
        .setDesc(
          keyHelp +
            '※このObsidianはキーチェーン機能に未対応のため、設定ファイル（同期される）に保存されます。Obsidianを最新版にすると、次回起動時に自動でキーチェーンへ移します。'
        )
        .addText((t) => {
          t.inputEl.type = 'password';
          t.setPlaceholder('APIキーを貼り付け')
            .setValue(s[keyPlainField])
            .onChange(async (v) => {
              s[keyPlainField] = v.trim();
              await plugin.saveSettings();
              this.renderDeviceStatus();
            });
        });
    }

    const modelField = isClaude ? 'claudeModel' : 'geminiModel';
    const modelSetting = new Setting(containerEl)
      .setName('モデル')
      .setDesc(
        isClaude
          ? `既定: ${PROVIDERS.claude.defaultModel}（速くて安いモデル）`
          : `既定: ${PROVIDERS.gemini.defaultModel}（常に最新の軽量モデルを指す名前）`
      )
      .addText((t) =>
        t
          .setPlaceholder(PROVIDERS[s.provider].defaultModel)
          .setValue(s[modelField])
          .onChange(async (v) => {
            s[modelField] = v.trim() || PROVIDERS[s.provider].defaultModel;
            await plugin.saveSettings();
          })
      );
    if (!isClaude) {
      modelSetting.addButton((b) =>
        b.setButtonText('一覧から選ぶ').onClick(async () => {
          const key = plugin.getApiKey('gemini');
          if (!key) return new Notice('先にAPIキーを設定してください');
          try {
            const models = await listGeminiModels(key);
            new ModelSuggestModal(this.app, models, async (id) => {
              s.geminiModel = id;
              await plugin.saveSettings();
              this.display();
            }).open();
          } catch (e) {
            new Notice(e.message, 8000);
          }
        })
      );
    }

    new Setting(containerEl)
      .setName('接続テスト')
      .setDesc('見本のメモでタイトルを作ってみます。')
      .addButton((b) =>
        b.setButtonText('テストする').onClick(async () => {
          b.setDisabled(true);
          try {
            const title = await plugin.generateTitle(SAMPLE_NOTE);
            new Notice(`成功：「${title}」`, 8000);
          } catch (e) {
            new Notice(e.message, 8000);
          } finally {
            b.setDisabled(false);
          }
        })
      );

    new Setting(containerEl).setName('自動で付ける').setHeading();

    new Setting(containerEl)
      .setName('自動でタイトルを付ける')
      .setDesc('無題のノートをこの端末で書いて手を止めると、自動で名前を付けます。オフでもコマンドや右クリックから使えます。')
      .addToggle((t) =>
        t.setValue(s.autoTitle).onChange(async (v) => {
          s.autoTitle = v;
          await plugin.saveSettings();
          this.renderDeviceStatus();
        })
      );

    this.addNumber(containerEl, '待ち時間（秒）', '入力が止まってから、この秒数たつと付けます。', 'idleSeconds', 2, 120);
    this.addNumber(containerEl, '最低文字数', '本文（記号・空白を除く）がこの文字数以上になったら付けます。', 'minChars', 1, 1000);
    this.addNumber(containerEl, 'タイトルの最大文字数', `5〜${MAX_LENGTH_LIMIT}文字`, 'maxLength', 5, MAX_LENGTH_LIMIT);

    new Setting(containerEl)
      .setName('「無題」とみなす名前')
      .setDesc('1行に1つ。後ろに数字が付いた名前（例：無題のファイル 2）も対象になります。')
      .addTextArea((t) =>
        t.setValue(s.placeholders).onChange(async (v) => {
          s.placeholders = v;
          await plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('対象外のフォルダ')
      .setDesc('1行に1つ（例：Daily）。ノートのプロパティに auto-title: false と書いたノートも対象外になります。')
      .addTextArea((t) =>
        t.setValue(s.excludedFolders).onChange(async (v) => {
          s.excludedFolders = v;
          await plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('タイトルの付け方の追加指示')
      .setDesc('例：「先頭に案件名を付ける」「体言止めにする」など。空欄でも動きます。')
      .addTextArea((t) =>
        t.setValue(s.extraInstruction).onChange(async (v) => {
          s.extraInstruction = v;
          await plugin.saveSettings();
        })
      );

    this.displayAttachmentSettings(containerEl);
  }

  displayAttachmentSettings(containerEl) {
    const plugin = this.plugin;
    const s = plugin.settings;
    new Setting(containerEl).setName('添付ファイル（画像・PDFなど）').setHeading();

    const intro = containerEl.createDiv({ cls: 'ja-auto-title-attach-note' });
    intro.createDiv({
      text:
        'ノートに貼り付けた画像・PDF・Word/Excel/PowerPointファイルの中身をAIが読んで、ファイル名を付けます（音声・動画はGeminiのみ）。中身が読めないときは「画像_2026-12-03_120233」のように、種類と日時で重ならない名前にします。テキストファイルなどは、右クリックの「AIでファイル名を付ける」から個別に付けられます。オンにすると、画像だけを貼った無題のノートにも、その画像の中身からタイトルを付けます。',
    });
    intro.createDiv({
      cls: 'ja-auto-title-attach-warning',
      text: '有効にすると、ファイルの中身（縮小した画像・PDF・文書の文字・音声や動画）と、元のファイル名・貼り付け先のノート名が、選んだAI（Google または Anthropic）に送られます。個人情報や機密の書類が多いフォルダは「対象外のフォルダ」に入れてください。',
    });

    new Setting(containerEl)
      .setName('添付ファイルに自動で名前を付ける')
      .setDesc('例：「IMG_1234.jpg」→「唐津城と桜の遠景.jpg」。「スクリーンショット 2026-…」「名称未設定」なども「自動で付いた名前」に含みます。この端末でノートに貼り付けた・ドロップしたファイルが対象です。スマホの「添付」ボタンで追加したファイルは、名前を付けるかをお知らせで確認します。同期で届いたファイルにも付けるには、下の設定をオンにします。')
      .addDropdown((d) => {
        d.addOption('off', '付けない（元の名前のまま）')
          .addOption('meaningless', '「IMG_1234」「image」のような自動で付いた名前なら付ける（おすすめ）')
          .addOption('all', '貼り付けたファイルなら、どんな名前でも付け直す（「唐津城.jpg」なども）')
          .setValue(s.attachMode)
          .onChange(async (v) => {
            s.attachMode = v;
            await plugin.saveSettings();
            this.display();
          });
      });

    if (plugin.hasLocalStorage()) {
      const on = plugin.isSweepOn();
      new Setting(containerEl)
        .setName(`ほかの端末のファイル・前からあるファイルにも名前を付ける：${on ? 'オン' : 'オフ'}`)
        .setDesc(
          'オンにすると、この端末が約10分ごとに保管庫の中を調べて、無題のノートと、「IMG_1234」「image」のような自動で付いた名前の画像・PDFなどに名前を付けます。' +
            'この設定は端末ごとです。2台以上でオンにすると、同じファイルに別々の名前が付くことがあるので、1台だけオンにしてください。'
        )
        .addButton((b) =>
          b.setButtonText(on ? 'オフにする' : 'オンにする').onClick(() => {
            if (on) {
              plugin.setSweepOn(false);
              this.display();
              return;
            }
            if (!plugin.hasKeyOnThisDevice()) {
              new Notice('先に、この端末のAPIキーを設定してください', 8000);
              return;
            }
            const found = plugin.findNameless();
            const turnOnAttach = s.attachMode === 'off';
            const notesPart = s.autoTitle
              ? `無題のノート ${found.notes.length}件`
              : 'ノートは対象外（「自動でタイトルを付ける」がオフのため）';
            new ConfirmModal(
              this.app,
              `今、名前のないファイルは次のとおりです：${notesPart}、「IMG_1234」「image」のような自動で付いた名前の画像・PDFなど ${found.attachments.length}件。\n` +
                `これらと、これから届くファイルの中身（ノートの本文・画像・PDFなど）を ${PROVIDERS[plugin.currentProvider()].label} に送り、名前を付けます。\n` +
                (turnOnAttach ? '「添付ファイルに自動で名前を付ける」も「『IMG_1234』『image』のような自動で付いた名前なら付ける」に変わります。\n' : '') +
                '見られたくない書類や写真があるフォルダは、先に「対象外のフォルダ」に入れてください。\n' +
                'オンにするのは1台だけにしてください。Obsidianを開いている間だけ動きます。',
              async () => {
                if (turnOnAttach) {
                  s.attachMode = 'meaningless';
                  await plugin.saveSettings();
                }
                plugin.setSweepOn(true);
                this.display();
              }
            ).open();
          })
        );
    }

    new Setting(containerEl)
      .setName('「自動で付いた名前」とみなす名前の一覧')
      .setDesc('ふつうは変えなくて大丈夫です。自動の名前付けと、まとめて名前を付けるコマンドが、この一覧を使って対象のファイルを選びます。1行に1つ書きます。* は数字・空白・記号の部分を表し、何もなくても当てはまります（例：「IMG*」は IMG_1234 に当てはまり、IMG_唐津城 には当てはまりません）。大文字・小文字は区別しません。')
      .addTextArea((t) => {
        t.inputEl.rows = 8;
        t.setValue(s.attachPatterns).onChange(async (v) => {
          s.attachPatterns = v;
          await plugin.saveSettings();
        });
      })
      .addExtraButton((b) =>
        b
          .setIcon('rotate-ccw')
          .setTooltip('既定に戻す')
          .onClick(async () => {
            s.attachPatterns = DEFAULT_ATTACH_PATTERNS;
            await plugin.saveSettings();
            this.display();
          })
      );

    new Setting(containerEl)
      .setName('英数字・日時だけの名前も対象にする')
      .setDesc('例：3f2a9c1e-5b7d-…、20261203_120233、1701234567890')
      .addToggle((t) =>
        t.setValue(s.attachRandomNames).onChange(async (v) => {
          s.attachRandomNames = v;
          await plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('読めないときは種類と日時で名前を付ける')
      .setDesc('例：画像_2026-12-03_120233.png、PDF_2026-12-03_120233.pdf（ファイルができた日時）。同じ名前があれば「 2」を付けて重ならないようにします。中身が読めなかったとき、「唐津城」のように人が付けた名前は、元の名前のまま残します。')
      .addToggle((t) =>
        t.setValue(s.attachFallback).onChange(async (v) => {
          s.attachFallback = v;
          await plugin.saveSettings();
        })
      );

    this.addNumber(containerEl, '送るファイルの上限（MB）', 'これより大きいPDF・音声・動画は送らず、「読めない」扱いにします（画像は縮小して送ります）。Geminiは14MB、スマホは10MBまでに自動で抑えます。', 'attachMaxMB', 1, 50);
  }

  /** 設定画面いちばん上の「この端末の状態」欄 */
  renderDeviceStatus() {
    const el = this.statusEl;
    if (!el) return;
    const plugin = this.plugin;
    const ok = plugin.hasKeyOnThisDevice();
    const providerLabel = plugin.currentProvider() === 'claude' ? 'Claude' : 'Gemini';
    el.empty();
    el.toggleClass('is-ready', ok);
    el.toggleClass('is-missing', !ok);
    el.createDiv({
      cls: 'ja-auto-title-device-status-title',
      text: ok
        ? `この端末：設定済み（${providerLabel}のAPIキーあり）`
        : `この端末：未設定（${providerLabel}のAPIキーがありません）`,
    });
    el.createDiv({
      text: ok
        ? 'この端末では、無題のノートに自動でタイトルが付きます。'
        : 'このままでは、この端末ではタイトルが付きません。下の「APIキー」で設定してください。',
    });
    el.createDiv({ cls: 'ja-auto-title-device-status-note', text: DEVICE_NOTE });
    // 何が AI に送られるかを、キーを入れる前に見える場所に出す
    const sent = [];
    if (plugin.settings.autoTitle) sent.push('無題のノートの本文');
    if (plugin.settings.attachMode === 'meaningless') sent.push('ノートに貼り付けた、「IMG_1234」「image」のような自動で付いた名前の画像・PDFなどの中身');
    if (plugin.settings.attachMode === 'all') sent.push('ノートに貼り付けた画像・PDFなどの中身');
    if (sent.length) {
      el.createDiv({
        cls: 'ja-auto-title-attach-warning',
        text: `名前を付けるために、${sent.join('と、')}を ${providerLabel} に自動で送ります。送りたくないものは、下の設定でオフにするか「対象外のフォルダ」に入れてください。`,
      });
    }

    if (!ok && plugin.hasLocalStorage()) {
      new Setting(el)
        .setName('この端末では使わない')
        .setDesc('オンにすると、この端末では「APIキー未設定」のお知らせを出しません（ほかの端末には影響しません）。')
        .addToggle((t) =>
          t.setValue(plugin.isReminderMuted()).onChange((v) => {
            plugin.setReminderMuted(v);
          })
        );
    }
  }

  addNumber(containerEl, name, desc, field, min, max) {
    const s = this.plugin.settings;
    new Setting(containerEl)
      .setName(name)
      .setDesc(desc)
      .addText((t) => {
        t.inputEl.type = 'number';
        t.inputEl.min = String(min);
        t.inputEl.max = String(max);
        t.setValue(String(s[field])).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= min && n <= max) {
            s[field] = Math.round(n);
            await this.plugin.saveSettings();
          }
        });
      });
  }
}

module.exports = JaAutoTitlePlugin;
// テスト用に純粋関数を公開
module.exports._internal = {
  isPlaceholderName,
  stripFrontmatter,
  prepareBody,
  countMeaningfulChars,
  sanitizeTitle,
  buildSystemPrompt,
  isExcludedPath,
  joinPath,
  callGemini,
  callClaude,
  listGeminiModels,
  attachmentKind,
  globToRegExp,
  isMeaninglessName,
  fallbackTitle,
  readZipEntries,
  extractOfficeText,
  rewriteLinks,
  isFallbackName,
  linkChanges,
  findLinks,
  isContentError,
  textMentionsFile,
  isUnreadableAnswer,
  DEFAULT_ATTACH_PATTERNS,
};
