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
  attachMode: 'off', // 'off' | 'meaningless' | 'all'
  attachPatterns: null, // null = 既定のパターン（DEFAULT_ATTACH_PATTERNS）
  attachRandomNames: true,
  attachFallback: true,
  attachMaxMB: 15,
};

const MAX_INPUT_CHARS = 8000;
const MAX_TITLE_BYTES = 180; // ファイル名上限 255 バイトに対し、連番や .md の余裕を残す
const MAX_LENGTH_LIMIT = 60;
const ERROR_PAUSE_MS = 60 * 1000;
const LOCAL_INPUT_WINDOW_MS = 30 * 1000;
const BATCH_INTERVAL_MS = 4000;
const LOCAL_MUTE_KEY = 'ja-auto-title-mute-missing-key';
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

function errorMessageOf(res) {
  const data = readJson(res);
  return (data && data.error && (data.error.message || data.error.type)) || '';
}

function httpError(provider, res) {
  const msg = errorMessageOf(res);
  const st = res.status;
  if (st === 401 || st === 403) return new TitleError(`${provider}: APIキーが無効か、権限がありません。${msg}`, true, st);
  if (st === 404) return new TitleError(`${provider}: モデル名が見つかりません。設定のモデル名を確認してください。${msg}`, true, st);
  if (st === 429) return new TitleError(`${provider}: 利用上限（無料枠など）に達しました。しばらく待ってください。${msg}`, true, st);
  return new TitleError(`${provider}: エラー ${st} ${msg}`.trim(), st === 400, st);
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

const MIME_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', bmp: 'image/bmp',
  heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mp3', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac',
  aac: 'audio/aac', opus: 'audio/ogg', '3gp': 'audio/3gpp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', m4v: 'video/mp4', avi: 'video/x-msvideo',
};

// そのまま送ってよい画像形式（縮小できなかったときの予備）
const GEMINI_RAW_IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);
const CLAUDE_RAW_IMAGE = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const CLAUDE_RAW_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_EDGE = 1568;

const DEFAULT_ATTACH_PATTERNS = [
  'Pasted image *',
  '貼り付けた画像*',
  'image',
  'image *',
  'image-*',
  'image_*',
  'IMG_*',
  'IMG-*',
  'IMG *',
  'DSC*',
  'PXL_*',
  'photo*',
  'スクリーンショット*',
  'Screenshot*',
  'Screen Shot*',
  'Screen Recording*',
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
  'LINE_*',
  'line_*',
  'Recording*',
  '新規録音*',
  'Voice*',
].join('\n');

function attachmentKind(ext) {
  const e = String(ext || '').toLowerCase();
  for (const [kind, def] of Object.entries(ATTACH_KINDS)) if (def.exts.includes(e)) return kind;
  return 'other';
}

function kindLabel(kind) {
  return (ATTACH_KINDS[kind] && ATTACH_KINDS[kind].label) || 'ファイル';
}

/** 「Pasted image *」のような * 入りの名前パターンを正規表現にする（大文字小文字は区別しない） */
function globToRegExp(glob) {
  const body = String(glob)
    .split('*')
    .map((part) => escapeRegExp(part))
    .join('.*');
  return new RegExp('^' + body + '$', 'i');
}

/** 中身の分からない名前か（パターン一致、または英数字・記号だけの機械的な名前） */
function isMeaninglessName(basename, patterns, includeRandom) {
  if (patterns.some((p) => globToRegExp(p).test(basename))) return true;
  if (includeRandom) {
    const b = basename.trim();
    // UUID・16進・数字・日時だけの名前（例: 3f2a9c1e-5b7d…, 20261203_120233, 1701234567890）
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(b)) return true;
    if (/^[0-9a-f]{12,}$/i.test(b) && /\d/.test(b)) return true;
    if (/^[0-9_\-\s.:]{6,}$/.test(b)) return true;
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

function isUnreadableAnswer(raw) {
  return /^\s*["'「]?UNREADABLE/i.test(String(raw || ''));
}

/* --- ZIP（docx / pptx / xlsx）から文字だけ取り出す --- */

async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') throw new Error('この環境では展開できません');
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** ZIP の中から、wanted(name) が true のファイルだけ取り出す。{ name: Uint8Array } を返す */
async function readZipEntries(buf, wanted, maxTotalBytes) {
  const u8 = new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  // 末尾の「中央ディレクトリ終端」を探す
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP形式ではありません');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder('utf-8');
  const out = {};
  let total = 0;
  for (let n = 0; n < count && p + 46 <= u8.length; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const usize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (!wanted(name)) continue;
    if (local + 30 > u8.length || dv.getUint32(local, true) !== 0x04034b50) continue;
    total += usize;
    if (total > maxTotalBytes) break; // 展開しすぎ防止
    const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
    const data = u8.subarray(start, start + csize);
    if (method === 0) out[name] = data;
    else if (method === 8) out[name] = await inflateRaw(data);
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
  const MAX = 20 * 1024 * 1024;
  if (kind === 'word') {
    const e = await readZipEntries(buf, (n) => n === 'word/document.xml', MAX);
    return e['word/document.xml'] ? xmlToText(dec.decode(e['word/document.xml']), 'w:p') : '';
  }
  if (kind === 'slides') {
    const e = await readZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/.test(n), MAX);
    const names = Object.keys(e).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    return names.map((n, i) => `[${i + 1}枚目] ` + xmlToText(dec.decode(e[n]), 'a:p')).join('\n');
  }
  if (kind === 'sheet') {
    const e = await readZipEntries(buf, (n) => n === 'xl/workbook.xml' || n === 'xl/sharedStrings.xml', MAX);
    const sheets = e['xl/workbook.xml']
      ? Array.from(dec.decode(e['xl/workbook.xml']).matchAll(/<sheet\b[^>]*\bname="([^"]*)"/g)).map((m) => decodeXmlEntities(m[1]))
      : [];
    const strings = e['xl/sharedStrings.xml'] ? xmlToText(dec.decode(e['xl/sharedStrings.xml']), 'si') : '';
    return (sheets.length ? `シート名: ${sheets.join(', ')}\n` : '') + strings;
  }
  return '';
}

/** 画像を縮小して JPEG の base64 にする（パソコン・スマホのブラウザ機能を使う。使えなければ null） */
async function imageToJpegBase64(buf, mime) {
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
  let bmp;
  try {
    bmp = await createImageBitmap(new Blob([buf], { type: mime }));
  } catch (e) {
    return null;
  }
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
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.85));
    if (!blob) return null;
    return arrayBufferToBase64(await blob.arrayBuffer());
  } finally {
    if (bmp && typeof bmp.close === 'function') bmp.close();
  }
}

/* --- リンクの書き換え（Obsidian の自動更新が効かなかったときの予備） --- */

function linkVariants(path, name) {
  const v = new Set([path, name]);
  for (const x of [path, name]) {
    v.add(encodeURI(x));
    v.add(x.replace(/ /g, '%20'));
  }
  return [...v].filter(Boolean).sort((a, b) => b.length - a.length);
}

/**
 * ノート本文の中の、旧ファイルへのリンク（[[...]] / ![[...]] / [..](...) / ![..](...)）を新しい名前に置き換える。
 * 置き換えたあとの本文を返す（変更なしなら同じ文字列）。
 */
function rewriteLinks(text, oldPath, oldName, newPath, newName) {
  let out = text;
  // ウィキリンク: [[パス or 名前(|別名)(#見出し)]]
  out = out.replace(/(!?\[\[)([^\]\n]+?)(\]\])/g, (m, open, inner, close) => {
    const cut = inner.search(/[|#]/);
    const target = cut >= 0 ? inner.slice(0, cut) : inner;
    const rest = cut >= 0 ? inner.slice(cut) : '';
    let replaced = null;
    if (target === oldPath) replaced = newPath;
    else if (target === oldName) replaced = newName;
    else if (target.endsWith('/' + oldName)) replaced = target.slice(0, -oldName.length) + newName;
    return replaced === null ? m : open + replaced + rest + close;
  });
  // マークダウンリンク: [文字](パス) / ![文字](<パス>)
  out = out.replace(/(!?\[[^\]\n]*\]\()(<?)([^)\n>]+?)(>?)(\))/g, (m, open, lt, target, gt, close) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return m; // https:// などの外部リンクは触らない
    let decoded = target;
    try {
      decoded = decodeURI(target);
    } catch (e) {
      /* そのまま */
    }
    const encodeLike = (s) => (target === decoded ? s : lt ? s : encodeURI(s));
    if (decoded === oldPath) return open + lt + encodeLike(newPath) + gt + close;
    if (decoded === oldName) return open + lt + encodeLike(newName) + gt + close;
    if (decoded.endsWith('/' + oldName)) {
      return open + lt + encodeLike(decoded.slice(0, -oldName.length) + newName) + gt + close;
    }
    return m;
  });
  return out;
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
      name: '中身の分からない名前の添付ファイルをまとめて名前付けする',
      callback: () => this.confirmBatch('attachments'),
    });

    this.addCommand({
      id: 'undo-last-title',
      name: '直前の名前付けを元に戻す',
      callback: () => this.undoLast(),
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
      })
    );

    // この端末で人が操作した時刻（キー入力・タップ・貼り付け・ドロップ）。同期で届いたファイルと見分けるのに使う
    this.lastUserInputAt = 0;
    const markInput = () => {
      this.lastUserInputAt = Date.now();
    };
    for (const type of ['keydown', 'pointerdown', 'touchstart', 'paste', 'drop']) {
      this.registerDomEvent(document, type, markInput, { capture: true, passive: true });
    }

    this.app.workspace.onLayoutReady(() => {
      // この端末にAPIキーが無ければ、起動時に一度だけ知らせる（キーは端末ごとに必要なため）
      if ((this.settings.autoTitle || this.settings.attachMode !== 'off') && !this.hasKeyOnThisDevice() && !this.isReminderMuted()) {
        this.warnMissingKey();
      }
      // 起動時の読み込みで大量に来る create は無視し、準備ができてから監視を始める
      this.registerEvent(this.app.vault.on('create', (file) => this.onFileCreated(file)));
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
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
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
    const provider = this.currentProvider();
    const apiKey = this.getApiKey(provider);
    if (!apiKey) {
      throw new TitleError('この端末ではAPIキーが未設定です。APIキーは端末ごとに必要です（設定 → Japanese Auto Title）', true);
    }
    return provider === 'claude'
      ? callClaude(apiKey, s.claudeModel || PROVIDERS.claude.defaultModel, system, user)
      : callGemini(apiKey, s.geminiModel || PROVIDERS.gemini.defaultModel, system, user);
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

  /**
   * 名前を変え、そのファイルを指していたリンクが古いままになっていないか確かめて直す。
   * （Obsidian の「内部リンクを自動で更新」がオフでも、貼り付けた画像のリンクが切れないように）
   */
  async renameSafely(file, newPath, extraSource) {
    const oldPath = file.path;
    const oldName = file.name;
    const sources = new Set();
    const resolved = this.app.metadataCache.resolvedLinks || {};
    for (const [src, dests] of Object.entries(resolved)) if (dests && dests[oldPath]) sources.add(src);
    if (extraSource) sources.add(extraSource.path);
    if (file.extension !== 'md') {
      // 開いているノートに、まだ保存前のリンクがあるかもしれない
      for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
        const v = leaf.view;
        if (v && v.file && v.editor && textMentionsFile(v.editor.getValue(), file)) sources.add(v.file.path);
      }
    }
    sources.delete(oldPath);

    await this.app.fileManager.renameFile(file, newPath);
    const newName = file.name;
    if (file.extension === 'md' && !extraSource) return; // ノートは Obsidian の処理に任せる

    for (const srcPath of sources) {
      const src = this.app.vault.getAbstractFileByPath(srcPath);
      if (!(src instanceof TFile) || src.extension !== 'md') continue;
      // 同じ名前の別ファイルがあって古いリンクがまだ有効なら、触らない
      const stillResolves = this.app.metadataCache.getFirstLinkpathDest(oldName, src.path);
      if (stillResolves && stillResolves !== file) continue;
      try {
        await this.rewriteLinksIn(src, oldPath, oldName, file.path, newName);
      } catch (e) {
        console.error('[ja-auto-title] リンクの更新に失敗', e && e.message);
      }
    }
  }

  async rewriteLinksIn(src, oldPath, oldName, newPath, newName) {
    // 開いているエディタがあれば、そこで直す（入力中のカーソルを動かさない）
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view || view.file !== src || !view.editor) continue;
      const editor = view.editor;
      const before = editor.getValue();
      const after = rewriteLinks(before, oldPath, oldName, newPath, newName);
      if (after === before) return;
      let start = 0;
      while (start < before.length && start < after.length && before[start] === after[start]) start++;
      let endB = before.length;
      let endA = after.length;
      while (endB > start && endA > start && before[endB - 1] === after[endA - 1]) {
        endB--;
        endA--;
      }
      editor.replaceRange(after.slice(start, endA), editor.offsetToPos(start), editor.offsetToPos(endB));
      return;
    }
    await this.app.vault.process(src, (text) => rewriteLinks(text, oldPath, oldName, newPath, newName));
  }

  /**
   * 1件処理する。結果: 'renamed' | 'fallback' | 'skipped' | 'short' | 'unreadable' | 'error'
   * すべて1本の列に並べ、同時に複数の通信をしない。
   */
  processFile(file, opts) {
    if (this.queued.has(file)) return Promise.resolve('skipped');
    this.queued.add(file);
    const work = () => (file.extension === 'md' ? this.processNoteNow(file, opts) : this.processAttachmentNow(file, opts));
    const run = () => work().finally(() => this.queued.delete(file));
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  handleError(e, manual, quietErrors) {
    const msg = (e && e.message) || String(e);
    console.error('[ja-auto-title]', msg);
    if (!manual) {
      this.pausedUntil = Date.now() + ERROR_PAUSE_MS;
      new Notice(`Auto Title：${msg}\n（1分間、自動実行を止めます）`, 8000);
    } else if (!quietErrors) {
      new Notice(`Auto Title：${msg}`, 8000);
    }
    this.lastError = e;
    return 'error';
  }

  async processNoteNow(file, { manual, quietErrors }) {
    if (this.unloaded || !this.fileExists(file)) return 'skipped';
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
      if (countMeaningfulChars(body) < minChars) {
        if (manual && !quietErrors) new Notice(`本文が短すぎます（${minChars}文字以上で付けられます）`);
        return 'short';
      }

      const title = await this.generateTitle(body);

      // 待っている間に削除・手動リネーム・プラグイン停止がなかったか確認
      if (this.unloaded || !this.fileExists(file)) return 'skipped';
      if (!manual && !this.isEligible(file)) return 'skipped';
      if (title === file.basename) return 'skipped';

      const newPath = this.findFreePath(file, title, 'md');
      if (!newPath) throw new TitleError('同じ名前のファイルが多すぎて名前を変更できません');
      const oldPath = file.path;
      await this.renameSafely(file, newPath, null);
      this.lastRename = { file, oldPath, newPath: file.path };
      new Notice(`タイトルを付けました：${file.basename}`);
      return 'renamed';
    } catch (e) {
      return this.handleError(e, manual, quietErrors);
    }
  }

  /* --- 添付ファイル --- */

  attachPatterns() {
    return parseLines(this.settings.attachPatterns);
  }

  hasMeaninglessName(file) {
    return isMeaninglessName(file.basename, this.attachPatterns(), this.settings.attachRandomNames);
  }

  /** 自動で名前を付けてよい添付ファイルか */
  isAttachmentEligible(file) {
    const mode = this.settings.attachMode;
    if (mode !== 'meaningless' && mode !== 'all') return false;
    if (!this.isAttachment(file) || this.optedOut.has(file)) return false;
    if (isExcludedPath(file.path, parseLines(this.settings.excludedFolders))) return false;
    return mode === 'all' || this.hasMeaninglessName(file);
  }

  /** この端末で、いま開いているノートに貼り付けられたファイルなら、そのノートを返す */
  findLocalSource(file) {
    if (Date.now() - this.lastUserInputAt > LOCAL_INPUT_WINDOW_MS) return null;
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view || !view.editor || !view.file) continue;
      if (textMentionsFile(view.editor.getValue(), file)) return view.file;
    }
    return null;
  }

  /** 新しいファイルができたとき：この端末でノートに貼り付けられたものだけ、名前を付ける */
  onFileCreated(file) {
    if (this.unloaded || !this.isAttachment(file) || !this.isAttachmentEligible(file)) return;
    if (this.watchingCreate.has(file)) return;
    this.watchingCreate.add(file);
    const delays = [800, 1500, 2500, 4000, 6000];
    let i = 0;
    const check = () => {
      if (this.unloaded || !this.fileExists(file)) return this.watchingCreate.delete(file);
      const source = this.findLocalSource(file);
      if (source) {
        this.watchingCreate.delete(file);
        this.processFile(file, { manual: false, source });
        return;
      }
      if (i >= delays.length) return this.watchingCreate.delete(file);
      window.setTimeout(check, delays[i++]);
    };
    window.setTimeout(check, delays[i++]);
  }

  /** ファイルの中身を AI に渡す形にする。読めなければ { unreadable: 理由 } */
  async buildAttachmentInput(file, source) {
    const kind = attachmentKind(file.extension);
    const provider = this.currentProvider();
    const size = (file.stat && file.stat.size) || 0;
    const maxBytes = Math.max(1, Number(this.settings.attachMaxMB) || DEFAULT_SETTINGS.attachMaxMB) * 1024 * 1024;
    const header =
      `ファイルの種類: ${kindLabel(kind)}\n元のファイル名: ${file.name}` +
      (source ? `\n貼り付け先のノート: ${source.basename}` : '') +
      '\nこのファイルにタイトルを付けてください。';
    const head = { kind: 'text', text: header };

    if (kind === 'text') {
      if (size > 5 * 1024 * 1024) return { kind, unreadable: '大きすぎます' };
      const text = (await this.app.vault.cachedRead(file)).slice(0, MAX_INPUT_CHARS);
      if (!text.trim()) return { kind, unreadable: '中身が空です' };
      return { kind, parts: [head, { kind: 'text', text: '<file>\n' + text + '\n</file>' }] };
    }
    if (kind === 'word' || kind === 'slides' || kind === 'sheet') {
      if (size > maxBytes * 3) return { kind, unreadable: '大きすぎます' };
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
      if (size > 50 * 1024 * 1024) return { kind, unreadable: '大きすぎます' };
      const buf = await this.app.vault.readBinary(file);
      const mime = MIME_BY_EXT[file.extension.toLowerCase()] || 'image/png';
      const jpeg = await imageToJpegBase64(buf, mime);
      if (jpeg) return { kind, parts: [head, { kind: 'image', mime: 'image/jpeg', data: jpeg }] };
      // 縮小できない環境・形式では、AI が受け付ける形式ならそのまま送る
      const rawOk =
        provider === 'gemini'
          ? GEMINI_RAW_IMAGE.has(mime) && size <= maxBytes
          : CLAUDE_RAW_IMAGE.has(mime) && size <= Math.min(maxBytes, CLAUDE_RAW_IMAGE_MAX_BYTES);
      if (!rawOk) return { kind, unreadable: 'この形式の画像は読めません' };
      return { kind, parts: [head, { kind: 'image', mime, data: arrayBufferToBase64(buf) }] };
    }
    if (kind === 'pdf') {
      if (size > maxBytes) return { kind, unreadable: '大きすぎます' };
      return { kind, parts: [head, { kind: 'pdf', data: arrayBufferToBase64(await this.app.vault.readBinary(file)) }] };
    }
    if (kind === 'audio' || kind === 'video') {
      if (provider !== 'gemini') return { kind, unreadable: 'Claude は音声・動画を読めません' };
      if (size > maxBytes) return { kind, unreadable: '大きすぎます' };
      const mime = MIME_BY_EXT[file.extension.toLowerCase()];
      if (!mime) return { kind, unreadable: 'この形式は読めません' };
      return { kind, parts: [head, { kind: 'media', mime, data: arrayBufferToBase64(await this.app.vault.readBinary(file)) }] };
    }
    return { kind, unreadable: 'この種類のファイルは読めません' };
  }

  async processAttachmentNow(file, { manual, quietErrors, source }) {
    if (this.unloaded || !this.fileExists(file)) return 'skipped';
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
        const maxLength = this.maxTitleLength();
        let raw = '';
        try {
          raw = await this.callAI(buildAttachmentPrompt(maxLength, this.settings.extraInstruction), input.parts);
        } catch (e) {
          // 400 = 送ったファイルを AI が受け付けなかった（形式・中身の問題）。キーや上限の問題とは分けて扱う
          if (e instanceof TitleError && e.status === 400 && !/api key|model/i.test(e.message)) unreadable = '読み取れませんでした';
          else throw e;
        }
        if (!unreadable) {
          if (isUnreadableAnswer(raw)) unreadable = '中身が読み取れませんでした';
          else {
            title = sanitizeTitle(raw, maxLength);
            if (!title || isMeaninglessName(title, this.attachPatterns(), true)) unreadable = '使える名前が得られませんでした';
          }
        }
      }

      let usedFallback = false;
      if (unreadable) {
        // 意味のない名前のときだけ「種類_日付_時刻」にする（意味のある名前は壊さない）
        if (!this.settings.attachFallback || !this.hasMeaninglessName(file)) {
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
      if (title === file.basename) return 'skipped';

      const newPath = this.findFreePath(file, title, file.extension);
      if (!newPath) throw new TitleError('同じ名前のファイルが多すぎて名前を変更できません');
      const oldPath = file.path;
      await this.renameSafely(file, newPath, source || null);
      this.lastRename = { file, oldPath, newPath: file.path };
      new Notice(
        usedFallback
          ? `中身を読めなかったため、種類と日時で名前を付けました：${file.name}`
          : `ファイル名を付けました：${file.name}`
      );
      return usedFallback ? 'fallback' : 'renamed';
    } catch (e) {
      return this.handleError(e, manual, quietErrors);
    }
  }

  /* --- まとめて実行 --- */

  batchTargets(mode) {
    if (mode === 'attachments') {
      const excluded = parseLines(this.settings.excludedFolders);
      return this.app.vault
        .getFiles()
        .filter((f) => this.isAttachment(f) && !isExcludedPath(f.path, excluded) && this.hasMeaninglessName(f));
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
      new Notice(m === 'attachments' ? '中身の分からない名前の添付ファイルは見つかりませんでした' : '無題のノートは見つかりませんでした');
      return;
    }
    const provider = PROVIDERS[this.currentProvider()].label;
    const what =
      m === 'attachments'
        ? `中身の分からない名前の添付ファイル ${targets.length}件 の中身（画像・PDFなど）を ${provider} に送り、名前を付けます。` +
          (this.settings.attachFallback ? '読めないものは「種類_日付_時刻」の名前にします。' : '')
        : `無題のノート ${targets.length}件 の本文を ${provider} に送り、名前を付けます。`;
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
      this.fileExists(f) && (m === 'attachments' ? this.isAttachment(f) && this.hasMeaninglessName(f) : this.isEligible(f));
    this.batchRunning = true;
    this.batchCancel = false;
    let done = 0;
    let stopped = '';
    try {
      for (const f of targets) {
        if (this.batchCancel || this.unloaded) {
          stopped = '中止しました';
          break;
        }
        if (!stillTarget(f)) continue;
        const result = await this.processFile(f, { manual: true, quietErrors: true });
        if (result === 'renamed' || result === 'fallback') done++;
        if (result === 'error' && this.lastError && this.lastError.fatal) {
          stopped = `エラーのため中止しました：${this.lastError.message}`;
          break;
        }
        if (result === 'renamed' || result === 'error' || (result === 'fallback' && f.extension !== 'md')) {
          await new Promise((r) => window.setTimeout(r, BATCH_INTERVAL_MS));
        }
      }
    } finally {
      this.batchRunning = false;
      this.batchCancel = false;
    }
    new Notice(`${stopped ? stopped + '\n' : ''}${done} / ${targets.length}件に名前を付けました`, 8000);
  }

  async undoLast() {
    const last = this.lastRename;
    if (!last) {
      new Notice('元に戻せる名前付けがありません');
      return;
    }
    const { file, oldPath, newPath } = last;
    if (!this.fileExists(file) || file.path !== newPath) {
      new Notice('その後ファイルが移動・変更されたため、元に戻せません');
      return;
    }
    if (this.app.vault.getAbstractFileByPath(oldPath)) {
      new Notice('元の名前のファイルが既にあるため、元に戻せません');
      return;
    }
    // 元に戻したファイルは、このセッション中は自動で付け直さない
    this.optedOut.add(file);
    this.clearTimer(file);
    await this.renameSafely(file, oldPath, null);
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
        'ノートに貼り付けた画像・PDF・Word/Excel/PowerPointファイル・テキストなどの中身をAIが読んで、ファイル名を付けます（音声・動画はGeminiのみ）。中身が読めないときは「画像_2026-12-03_120233」のように、種類と日時で重ならない名前にします。',
    });
    intro.createDiv({
      cls: 'ja-auto-title-attach-warning',
      text: '有効にすると、画像やPDFの中身が選んだAI（Google または Anthropic）に送られます。個人情報や機密の書類が多いフォルダは「対象外のフォルダ」に入れてください。',
    });

    new Setting(containerEl)
      .setName('添付ファイルに自動で名前を付ける')
      .setDesc('この端末でノートに貼り付けた（ドロップした）ファイルが対象です。同期で届いたファイルには反応しません。')
      .addDropdown((d) => {
        d.addOption('off', '付けない')
          .addOption('meaningless', '中身の分からない名前のときだけ（おすすめ）')
          .addOption('all', '貼り付けたファイルすべて')
          .setValue(s.attachMode)
          .onChange(async (v) => {
            s.attachMode = v;
            await plugin.saveSettings();
            this.display();
          });
      });

    new Setting(containerEl)
      .setName('中身の分からない名前のパターン')
      .setDesc('1行に1つ。* は「何でも」の意味です（例：Pasted image *、IMG_*、スクリーンショット*）。大文字・小文字は区別しません。まとめて名前付けのコマンドもこの一覧を使います。')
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
      .setDesc('例：画像_2026-12-03_120233.png、PDF_2026-12-03_120233.pdf（ファイルができた日時）。同じ名前があれば「 2」を付けて重ならないようにします。元の名前が意味のある名前のときは変えません。')
      .addToggle((t) =>
        t.setValue(s.attachFallback).onChange(async (v) => {
          s.attachFallback = v;
          await plugin.saveSettings();
        })
      );

    this.addNumber(containerEl, '送るファイルの上限（MB）', 'これより大きいPDF・音声・動画は送らず、「読めない」扱いにします（画像は縮小して送ります）。', 'attachMaxMB', 1, 50);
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
  textMentionsFile,
  isUnreadableAnswer,
  DEFAULT_ATTACH_PATTERNS,
};
