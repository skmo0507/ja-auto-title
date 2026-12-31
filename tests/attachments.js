'use strict';
// 添付ファイル（画像・PDF など）の名前付けのテスト。obsidian モジュールはモック。
const Module = require('module');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let requestLog = [];
let nextResponse = null;
const notices = [];
const secrets = { gem: 'AIzaTEST', cla: 'sk-ant-TEST' };

class TFile {
  constructor(p, size, ctime) {
    this.stat = { size: size || 1000, ctime: ctime || new Date(2026, 11, 3, 12, 2, 33).getTime(), mtime: 0 };
    this.setPath(p);
  }
  setPath(p) {
    this.path = p;
    this.name = p.split('/').pop();
    this.extension = this.name.includes('.') ? this.name.split('.').pop() : '';
    this.basename = this.name.replace(/\.[^.]+$/, '');
    const folder = p.split('/').slice(0, -1).join('/');
    this.parent = { path: folder || '/', children: [] };
  }
}

const mock = {
  Plugin: class {
    constructor(app) {
      this.app = app;
      this._data = null;
    }
    addSettingTab() {}
    addCommand() {}
    registerEvent() {}
    registerDomEvent() {}
    async loadData() {
      return this._data;
    }
    async saveData(d) {
      this._data = JSON.parse(JSON.stringify(d));
    }
  },
  PluginSettingTab: class {},
  Setting: class {},
  Modal: class {
    open() {
      mock._lastModal = this;
    }
  },
  SuggestModal: class {},
  MarkdownView: class {},
  Notice: class {
    constructor(m) {
      notices.push(m);
    }
  },
  TFile,
  normalizePath: (p) => p.replace(/\/+/g, '/').replace(/^\/|\/$/g, ''),
  requestUrl: async (req) => {
    requestLog.push(req);
    return nextResponse(req);
  },
  arrayBufferToBase64: (b) => Buffer.from(b).toString('base64'),
  SecretComponent: class {},
  Platform: { isMobile: false },
};

const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'obsidian') return mock;
  return origLoad.call(this, req, ...rest);
};
// 画像の縮小（ブラウザ機能）のモック。HEIC だけは読めない端末という想定
const bitmapCalls = [];
global.createImageBitmap = async (blob, opts) => {
  bitmapCalls.push({ type: blob.type, opts });
  if (/heic/.test(blob.type)) throw new Error('decode failed');
  return { width: 4032, height: 3024, close() {} };
};
global.document = {
  createElement: () => ({
    getContext: () => ({ fillRect() {}, drawImage() {} }),
    toBlob: (cb) => cb(new Blob(['small-jpeg'])),
  }),
};
global.window = { setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 3)), clearTimeout };

const Plugin = require(path.join(__dirname, '..', 'main.js'));
const I = Plugin._internal;
const fx = (n) => {
  const b = fs.readFileSync(path.join(__dirname, 'fixtures', n));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 純粋関数 ----------
assert.strictEqual(I.attachmentKind('PNG'), 'image');
assert.strictEqual(I.attachmentKind('pdf'), 'pdf');
assert.strictEqual(I.attachmentKind('m4a'), 'audio');
assert.strictEqual(I.attachmentKind('docx'), 'word');
assert.strictEqual(I.attachmentKind('zip'), 'other');

const pats = I.DEFAULT_ATTACH_PATTERNS.split('\n');
for (const n of ['Pasted image 20261203120233', 'IMG_1234', 'IMG_1234 2', 'IMG-20261203-WA0001', 'スクリーンショット 2026-12-03 12.02.33', 'Screenshot 2026-12-03 at 12.02.33', 'Screen Shot 2026-12-03 at 12.02.33', 'image', 'image (1)', 'image-2', 'PXL_20261203_030233123', 'DSC00123', 'download (3)', '名称未設定', '名称未設定 2', 'Untitled', 'scan001', '新規録音 3', 'Recording 5', 'photo']) {
  assert(I.isMeaninglessName(n, pats, true), n);
}
// 言葉が入った名前は「意味のある名前」（レビューで見つかった例）
for (const n of ['唐津城の夜景', '見積書_山田様', 'imagination', 'profile-photo-kei', 'filet', 'photosynthesis-diagram', 'document-retention-policy', 'file-format-spec', 'scanner_manual', 'Voice of Customer 2025', 'Recording studio contract', 'DSCR計算', 'line_chart_sales', 'image-of-karatsu-castle', 'Untitled Goose design', 'downloads-howto', 'IMG_唐津城', 'photo_祖母の結婚式', 'Screenshot 2026 LINE設定画面', 'file_utils']) {
  assert.strictEqual(I.isMeaninglessName(n, pats, true), false, n);
}
assert(I.isMeaninglessName('3f2a9c1e-5b7d-4e8a-9c21-7d4e5f6a8b90', [], true));
assert(I.isMeaninglessName('99dfcf56b73d4064f0ecc2054717c0de 1', [], true), '英数字＋重複の番号');
assert(I.isMeaninglessName('99dfcf56b73d4064f0ecc2054717c0de (2)', [], true));
assert(!I.isMeaninglessName('2026年 1', [], true));
assert(I.isMeaninglessName('1234 5', [], true) && I.isMeaninglessName('0001 (2)', [], true), '数字だけの名前は今までどおり');
assert(!I.isMeaninglessName('Project 2', [], true) && !I.isMeaninglessName('Report (3)', [], true));
assert(I.isFallbackName('画像_2026-12-03_120233') && I.isFallbackName('PDF_2026-12-03_120233 2'));
assert(!I.isFallbackName('画像_唐津城'));
assert(!I.isUnreadableAnswer('原因不明のエラー画面'), '「不明」を含む普通のタイトル');
assert(I.isMeaninglessName('20261203_120233', [], true));
assert(I.isMeaninglessName('1701234567890', [], true));
assert(!I.isMeaninglessName('20261203_120233', [], false));
assert(!I.isMeaninglessName('2026年の計画', [], true));
assert(I.globToRegExp('a.b(1)*').test('a.b(1) 2'));
assert(!I.globToRegExp('a.b(1)*').test('a.b(1) x'), '* は数字・記号だけ');
assert(!I.globToRegExp('a.b').test('axb'));

assert.strictEqual(I.fallbackTitle('image', new Date(2026, 11, 3, 12, 2, 33).getTime()), '画像_2026-12-03_120233');
assert.strictEqual(I.fallbackTitle('other', new Date(2026, 0, 5, 9, 4, 7).getTime()), 'ファイル_2026-01-05_090407');
assert(I.isUnreadableAnswer('UNREADABLE'));
assert(I.isUnreadableAnswer('「UNREADABLE」'));
assert(I.isUnreadableAnswer('**UNREADABLE**'));
assert(I.isUnreadableAnswer('`UNREADABLE`'));
assert(I.isUnreadableAnswer('申し訳ありませんが、この画像は読み取れません'));
assert(I.isUnreadableAnswer("I'm unable to see the image"));
assert(!I.isUnreadableAnswer('唐津城'));

// 400 の見分け：中身の問題だけ「読めない」、残高不足・地域制限などはエラー
assert(I.isContentError('Gemini', 400, 'INVALID_ARGUMENT', 'Unable to process input image. Please retry or report'));
assert(!I.isContentError('Gemini', 400, 'FAILED_PRECONDITION', 'User location is not supported for the API use.'));
assert(!I.isContentError('Gemini', 400, 'INVALID_ARGUMENT', 'API key not valid. Please pass a valid API key.'));
assert(I.isContentError('Claude', 400, 'invalid_request_error', 'Could not process image'));
assert(!I.isContentError('Claude', 400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'));
assert(!I.isContentError('Claude', 429, 'rate_limit_error', 'image'));

// リンクの書き換え
const RW = (t) => I.rewriteLinks(t, 'att/Pasted image 1.png', 'Pasted image 1.png', 'att/唐津城の夜景.png', '唐津城の夜景.png');
assert.strictEqual(RW('a ![[Pasted image 1.png]] b'), 'a ![[唐津城の夜景.png]] b');
assert.strictEqual(RW('![[Pasted image 1.png|300]]'), '![[唐津城の夜景.png|300]]');
assert.strictEqual(RW('![[att/Pasted image 1.png]]'), '![[att/唐津城の夜景.png]]');
assert.strictEqual(RW('![](att/Pasted%20image%201.png)'), '![](att/' + encodeURI('唐津城の夜景.png') + ')');
assert.strictEqual(RW('![](<att/Pasted image 1.png>)'), '![](<att/唐津城の夜景.png>)');
assert.strictEqual(RW('![x](../att/Pasted%20image%201.png)'), '![x](../att/' + encodeURI('唐津城の夜景.png') + ')');
assert.strictEqual(RW('![[Pasted image 10.png]] と Pasted image 1.png という文字'), '![[Pasted image 10.png]] と Pasted image 1.png という文字');
assert.strictEqual(RW('[[別のノート]] [リンク](https://example.com/Pasted image 1.png)'), '[[別のノート]] [リンク](https://example.com/Pasted image 1.png)');
// コードの中のリンク風の文字は触らない
const fenced = '```\n![[Pasted image 1.png]]\n```\n`![[Pasted image 1.png]]` と ![[Pasted image 1.png]]';
assert.strictEqual(RW(fenced), '```\n![[Pasted image 1.png]]\n```\n`![[Pasted image 1.png]]` と ![[唐津城の夜景.png]]');
// 新しい名前に空白がある：マークダウンリンクの行き先は %20 にする（<...> の中はそのまま）
const RW2 = (t) => I.rewriteLinks(t, 'att/IMG_1234.png', 'IMG_1234.png', 'att/2026年度 給与支払報告書.png', '2026年度 給与支払報告書.png');
assert.strictEqual(RW2('![](att/IMG_1234.png)'), '![](att/2026年度%20給与支払報告書.png)');
assert.strictEqual(RW2('![](<att/IMG_1234.png>)'), '![](<att/2026年度 給与支払報告書.png>)');
assert.strictEqual(RW2('![[IMG_1234.png]]'), '![[2026年度 給与支払報告書.png]]');
// 字下げしたコードブロックの中は触らない（箇条書きの続きは普通の文章）
const ind = '本文\n\n    ![[IMG_1234.png]]\n    コードの続き\n\n- 箇条書き\n\n    ![[IMG_1234.png]]\n\n![[IMG_1234.png]]';
assert.strictEqual(RW2(ind), '本文\n\n    ![[IMG_1234.png]]\n    コードの続き\n\n- 箇条書き\n\n    ![[2026年度 給与支払報告書.png]]\n\n![[2026年度 給与支払報告書.png]]');
// タイトル付きのマークダウンリンク
assert.strictEqual(RW('![図](att/Pasted%20image%201.png "説明")'), '![図](att/' + encodeURI('唐津城の夜景.png') + ' "説明")');
// 大文字小文字だけ違う書き方
assert.strictEqual(RW('![[pasted image 1.PNG]]'), '![[pasted image 1.PNG]]', '許可リストなしでは完全一致のみ');
assert(I.textMentionsFile('![[Pasted image 1.png]]', { path: 'att/Pasted image 1.png', name: 'Pasted image 1.png' }));
assert(I.textMentionsFile('![](att/Pasted%20image%201.png)', { path: 'att/Pasted image 1.png', name: 'Pasted image 1.png' }));
assert(!I.textMentionsFile('ほかの文章', { path: 'att/Pasted image 1.png', name: 'Pasted image 1.png' }));

(async () => {
  // ---------- Office から文字を取り出す ----------
  const docx = await I.extractOfficeText(fx('sample.docx'), 'word');
  assert(docx.includes('2026年度 唐津くんち 出店者募集のご案内'), docx);
  assert(docx.includes('応募締切は8月31日です & 先着順'), docx);
  const pptx = await I.extractOfficeText(fx('sample.pptx'), 'slides');
  assert(pptx.indexOf('運用相談会') < pptx.indexOf('3つのコツ') && pptx.indexOf('3つのコツ') < pptx.indexOf('まとめ'), pptx);
  const xlsx = await I.extractOfficeText(fx('sample.xlsx'), 'sheet');
  assert(xlsx.includes('12月の売上') && xlsx.includes('経費&交通費') && xlsx.includes('商品名'), xlsx);
  assert((await I.extractOfficeText(fx('stored.docx'), 'word')).includes('無圧縮の文書'));
  await assert.rejects(() => I.extractOfficeText(fx('broken.docx'), 'word'));
  // 圧縮爆弾（30MB に展開される文書）は途中でやめる
  await assert.rejects(() => I.extractOfficeText(fx('bomb.docx'), 'word'), /大きすぎ/);

  // ---------- プラグイン統合 ----------
  const files = new Map(); // path -> { f, content(text) | bin(ArrayBuffer) }
  const add = (p, opts = {}) => {
    const f = new TFile(p, opts.size, opts.ctime);
    files.set(p, { f, content: opts.content || '', bin: opts.bin || new ArrayBuffer(16) });
    return f;
  };
  // 開いているエディタ（貼り付け先のノート）
  const editorState = { text: '', file: null };
  const editor = {
    getValue: () => editorState.text,
    offsetToPos: (o) => o,
    replaceRange: (t, from, to) => {
      editorState.text = editorState.text.slice(0, from) + t + editorState.text.slice(to);
    },
    transaction: ({ changes }) => {
      // 後ろから順に適用（linkChanges は後ろから並べて返す）
      for (const c of changes) editorState.text = editorState.text.slice(0, c.from) + c.text + editorState.text.slice(c.to);
    },
  };
  const app = {
    secretStorage: { getSecret: (n) => secrets[n] || null, setSecret: (n, v) => (secrets[n] = v) },
    vault: {
      on: () => ({}),
      getAbstractFileByPath: (p) => (files.get(p) || {}).f || null,
      cachedRead: async (f) => files.get(f.path).content,
      readBinary: async (f) => files.get(f.path).bin,
      process: async (f, fn) => {
        const r = files.get(f.path);
        r.content = fn(r.content);
        return r.content;
      },
      getMarkdownFiles: () => [...files.values()].map((x) => x.f).filter((f) => f.extension === 'md'),
      getFiles: () => [...files.values()].map((x) => x.f),
    },
    metadataCache: {
      getFileCache: () => ({ frontmatter: null }),
      resolvedLinks: {},
      // リンクの行き先を探す（パスの完全一致 → 名前の一致）
      getFirstLinkpathDest: (linkpath) => {
        const all = [...files.values()].map((x) => x.f);
        return all.find((f) => f.path === linkpath) || all.find((f) => f.path.endsWith('/' + linkpath) || f.name === linkpath) || null;
      },
    },
    fileManager: {
      // Obsidian の「リンクを自動更新」がオフの想定：名前だけ変わる
      renameFile: async (f, newPath) => {
        if (files.has(newPath)) throw new Error('Destination file already exists!');
        const rec = files.get(f.path);
        files.delete(f.path);
        f.setPath(newPath);
        files.set(newPath, rec);
      },
    },
    workspace: {
      getActiveFile: () => null,
      on: () => ({}),
      onLayoutReady: (cb) => cb(),
      getLeavesOfType: () => (editorState.file ? [{ view: { file: editorState.file, editor } }] : []),
    },
  };

  // 新しく入れた人（保存された設定がない）は、添付ファイルの名前付けがオン。使っている人は今までのまま
  const attachModeFor = async (saved) => {
    const q = new Plugin(app);
    q._data = saved;
    await q.loadSettings();
    return q.settings.attachMode;
  };
  assert.strictEqual(await attachModeFor(null), 'meaningless');
  assert.strictEqual(await attachModeFor({ geminiKeyName: 'gem' }), 'off', '選んでいない人は勝手にオンにしない');
  assert.strictEqual(await attachModeFor({ attachMode: 'off' }), 'off');
  assert.strictEqual(await attachModeFor({ attachMode: 'all' }), 'all');

  const p = new Plugin(app);
  p._data = { geminiKeyName: 'gem', attachMode: 'meaningless' };
  await p.onload();
  assert.strictEqual(p.settings.attachMode, 'meaningless');
  assert(p.settings.attachPatterns.includes('Pasted image *'));

  // この端末での貼り付け（ファイル数・種類）を記録する
  const paste = (n, count = 1, mime = 'image/png') => {
    p.pasteTokens.push({ time: Date.now() - 100, file: n, remaining: count, mimes: Array(count).fill(mime) });
  };
  const geminiOK = (text) => () => ({ status: 200, json: { candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] } });

  // 1) この端末で貼り付けた画像 → AI の名前に変わり、ノートのリンクも直る
  const note = add('メモ.md', { content: '' });
  editorState.file = note;
  const img = add('att/Pasted image 20261203120233.png', { ctime: Date.now(), bin: new Uint8Array([137, 80, 78, 71]).buffer });
  editorState.text = '今日の写真\n![[Pasted image 20261203120233.png]]\n';
  paste(note);
  nextResponse = geminiOK('唐津城と桜の遠景');
  p.onFileCreated(img);
  await sleep(80);
  await p.chain;
  assert.strictEqual(img.path, 'att/唐津城と桜の遠景.png', img.path);
  assert.strictEqual(editorState.text, '今日の写真\n![[唐津城と桜の遠景.png]]\n', editorState.text);
  const body = JSON.parse(requestLog[0].body);
  const parts = body.contents[0].parts;
  assert(parts[0].text.includes('元のファイル名: Pasted image 20261203120233.png'));
  assert(parts[0].text.includes('貼り付け先のノート: メモ'));
  assert.strictEqual(parts[1].inlineData.mimeType, 'image/jpeg', '縮小した JPEG だけを送る');
  assert.strictEqual(Buffer.from(parts[1].inlineData.data, 'base64').toString(), 'small-jpeg');
  assert.strictEqual(bitmapCalls[0].opts.resizeWidth, 1568, '読み込みながら縮小する');
  assert(body.systemInstruction.parts[0].text.includes('UNREADABLE'));
  assert(notices.some((n) => n.includes('ファイル名を付けました')));

  // 元に戻す（リンクも戻る）
  await p.undoLast();
  assert.strictEqual(img.path, 'att/Pasted image 20261203120233.png');
  assert(editorState.text.includes('![[Pasted image 20261203120233.png]]'), editorState.text);
  p.optedOut.clear();

  // 2) 同期で届いたもの（この端末で操作していない） → 何もしない
  requestLog = [];
  const synced = add('att/Pasted image 20261203130000.png', { ctime: Date.now() });
  editorState.text += '![[Pasted image 20261203130000.png]]\n';
  p.pasteTokens = [];
  p.onFileCreated(synced);
  await sleep(80);
  await p.chain;
  assert.strictEqual(requestLog.length, 0);
  assert.strictEqual(synced.name, 'Pasted image 20261203130000.png');

  // 3) ノートに貼られていない（ファイル一覧に直接置いた）→ 何もしない
  const loose = add('att/IMG_0001.jpg', { ctime: Date.now() });
  paste(note);
  p.onFileCreated(loose);
  await sleep(80);
  await p.chain;
  assert.strictEqual(requestLog.length, 0);

  // 4) 意味のある名前の新しいファイル → 「中身の分からない名前のときだけ」では対象外
  const named = add('att/見積書_山田様.pdf', { ctime: Date.now() });
  editorState.text += '![[見積書_山田様.pdf]]\n';
  paste(note);
  p.onFileCreated(named);
  await sleep(80);
  await p.chain;
  assert.strictEqual(requestLog.length, 0);

  // 5) AI が「読めない」→ 種類と日時の名前（ファイルができた日時）
  const blank = add('att/image.png', { ctime: new Date(2026, 11, 3, 12, 2, 33).getTime() });
  nextResponse = geminiOK('UNREADABLE');
  assert.strictEqual(await p.processFile(blank, { manual: true }), 'fallback');
  assert.strictEqual(blank.path, 'att/画像_2026-12-03_120233.png');
  // 同じ日時のものがもう1つ → 重ならない
  const blank2 = add('att/image (1).png', { ctime: new Date(2026, 11, 3, 12, 2, 33).getTime() });
  blank2.parent.children = [blank, blank2];
  assert.strictEqual(await p.processFile(blank2, { manual: true }), 'fallback');
  assert.strictEqual(blank2.path, 'att/画像_2026-12-03_120233 2.png');

  // 6) AI がファイルを受け付けない（400）→ 種類と日時
  const bad = add('att/IMG_9999.png');
  nextResponse = () => ({ status: 400, json: { error: { message: 'Unable to process input image', status: 'INVALID_ARGUMENT' } } });
  assert.strictEqual(await p.processFile(bad, { manual: true }), 'fallback');
  assert(bad.basename.startsWith('画像_'), bad.path);

  // 地域制限・課金など（400 でも中身の問題ではない）→ エラー。日時名にはしない
  const geo = add('att/IMG_7777.png');
  nextResponse = () => ({ status: 400, json: { error: { message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' } } });
  assert.strictEqual(await p.processFile(geo, { manual: true }), 'error');
  assert.strictEqual(geo.name, 'IMG_7777.png');

  // AI が断りの文を返した／飾り付きの UNREADABLE → 日時名
  const refuse = add('att/IMG_7778.png');
  nextResponse = geminiOK('申し訳ありませんが、この画像の内容は判読できません。');
  assert.strictEqual(await p.processFile(refuse, { manual: true }), 'fallback');
  const deco = add('att/IMG_7779.png');
  nextResponse = geminiOK('**UNREADABLE**');
  assert.strictEqual(await p.processFile(deco, { manual: true }), 'fallback');
  assert(!files.has('att/UNREADABLE.png'));

  // 7) 回数上限（429）→ 名前は変えず、自動なら1分止める（日時名にはしない）
  const lim = add('att/IMG_1111.png');
  editorState.text += '![[IMG_1111.png]]\n';
  paste(note);
  nextResponse = () => ({ status: 429, json: { error: { message: 'quota' } } });
  assert.strictEqual(await p.processFile(lim, { manual: false, source: note }), 'error');
  assert.strictEqual(lim.name, 'IMG_1111.png');
  assert(p.pausedUntil > Date.now());
  p.pausedUntil = 0;

  // 8) 意味のある名前で読めない（手動）→ 名前は変えない
  const zip = add('att/会計資料.zip');
  assert.strictEqual(await p.processFile(zip, { manual: true }), 'unreadable');
  assert.strictEqual(zip.name, '会計資料.zip');
  // スクリプトや ZIP など（画像・PDF・Office・音声・動画以外）は、意味のない名前でも日時名にしない
  requestLog = [];
  const zip2 = add('att/download.zip');
  assert.strictEqual(await p.processFile(zip2, { manual: true }), 'unreadable');
  assert.strictEqual(zip2.name, 'download.zip');
  const js = add('scripts/file (2).js');
  assert.strictEqual(await p.processFile(js, { manual: true }), 'unreadable');
  assert.strictEqual(js.name, 'file (2).js');
  assert.strictEqual(requestLog.length, 0);

  // 9) AI が意味のない名前を返した → 日時名
  const weird = add('att/IMG_2222.jpg');
  nextResponse = geminiOK('IMG_2222');
  assert.strictEqual(await p.processFile(weird, { manual: true }), 'fallback');

  // 10) Word → 中身の文字を送る
  requestLog = [];
  const doc = add('att/document (2).docx', { bin: fx('sample.docx') });
  nextResponse = geminiOK('2026年度 唐津くんち 出店者募集のご案内');
  assert.strictEqual(await p.processFile(doc, { manual: true }), 'renamed');
  assert.strictEqual(doc.name, '2026年度 唐津くんち 出店者募集のご案内.docx');
  assert(JSON.parse(requestLog[0].body).contents[0].parts[1].text.includes('出店者募集'));

  // 11) 大きすぎる PDF → 送らずに日時名
  requestLog = [];
  const big = add('att/scan001.pdf', { size: 40 * 1024 * 1024 });
  assert.strictEqual(await p.processFile(big, { manual: true }), 'fallback');
  assert.strictEqual(requestLog.length, 0);
  assert(big.basename.startsWith('PDF_'));

  // 12) テキスト系
  const csv = add('att/download (1).csv', { content: '日付,商品,数量\n2026-12-01,有田焼マグ,3\n' });
  nextResponse = geminiOK('有田焼マグの販売記録');
  assert.strictEqual(await p.processFile(csv, { manual: true }), 'renamed');
  assert.strictEqual(csv.name, '有田焼マグの販売記録.csv');

  // 13) Claude：PDF は document、音声は送らずに日時名
  p.settings.provider = 'claude';
  p.settings.claudeKeyName = 'cla';
  requestLog = [];
  const pdf = add('att/scan002.pdf', { bin: new ArrayBuffer(10) });
  nextResponse = () => ({ status: 200, json: { content: [{ type: 'text', text: '固定資産税の納税通知書' }], stop_reason: 'end_turn' } });
  assert.strictEqual(await p.processFile(pdf, { manual: true }), 'renamed');
  const cbody = JSON.parse(requestLog[0].body);
  assert.strictEqual(cbody.messages[0].content[1].type, 'document');
  assert.strictEqual(cbody.messages[0].content[1].source.media_type, 'application/pdf');
  requestLog = [];
  const voice = add('att/新規録音 3.m4a');
  assert.strictEqual(await p.processFile(voice, { manual: true }), 'fallback');
  assert.strictEqual(requestLog.length, 0);
  assert(voice.basename.startsWith('音声_'));
  // Claude で HEIC（縮小できない環境）→ 日時名
  const heic = add('att/IMG_3333.heic');
  assert.strictEqual(await p.processFile(heic, { manual: true }), 'fallback');

  // 14) Gemini なら音声も送る
  p.settings.provider = 'gemini';
  requestLog = [];
  const voice2 = add('att/Recording 5.m4a');
  nextResponse = geminiOK('工務店さんとの打ち合わせメモ');
  assert.strictEqual(await p.processFile(voice2, { manual: true }), 'renamed');
  assert.strictEqual(JSON.parse(requestLog[0].body).contents[0].parts[1].inlineData.mimeType, 'audio/mp4');

  // 15) 開いていないノートのリンク（マークダウン形式・エンコード済み）も直す
  const other = add('別ノート.md', { content: '資料: ![](att/Pasted%20image%2020261203140000.png)\n' });
  const pic = add('att/Pasted image 20261203140000.png');
  app.metadataCache.resolvedLinks = { '別ノート.md': { 'att/Pasted image 20261203140000.png': 1 } };
  nextResponse = geminiOK('会議室のホワイトボード');
  assert.strictEqual(await p.processFile(pic, { manual: true }), 'renamed');
  assert.strictEqual(files.get('別ノート.md').content, '資料: ![](att/' + encodeURI('会議室のホワイトボード.png') + ')\n');
  app.metadataCache.resolvedLinks = {};

  // 同じ名前の画像が別のフォルダにある：このファイルを指すリンクだけ直す
  const yImg = add('y/image.png');
  const xImg = add('x/image.png');
  add('別ノート2.md', { content: '![[x/image.png]] と ![[image.png]]\n' });
  app.metadataCache.resolvedLinks = { '別ノート2.md': { 'x/image.png': 1, 'y/image.png': 1 } };
  nextResponse = geminiOK('別の画像');
  assert.strictEqual(await p.processFile(xImg, { manual: true }), 'renamed');
  assert.strictEqual(files.get('別ノート2.md').content, '![[x/別の画像.png]] と ![[image.png]]\n', files.get('別ノート2.md').content);
  assert.strictEqual(yImg.name, 'image.png');
  app.metadataCache.resolvedLinks = {};

  // 16) 「付けない」設定なら、貼り付けても何もしない
  p.settings.attachMode = 'off';
  requestLog = [];
  const off = add('att/Pasted image 20261203150000.png', { ctime: Date.now() });
  editorState.text += '![[Pasted image 20261203150000.png]]\n';
  paste(note);
  p.onFileCreated(off);
  await sleep(50);
  await p.chain;
  assert.strictEqual(requestLog.length, 0);
  p.settings.attachMode = 'meaningless';

  // 17) この端末にキーが無い → 自動では送らず、お知らせ1回
  p.settings.geminiKeyName = '';
  p.missingKeyWarned = false;
  const before = notices.length;
  const nokey = add('att/Pasted image 20261203160000.png', { ctime: Date.now() });
  editorState.text += '![[Pasted image 20261203160000.png]]\n';
  paste(note);
  p.onFileCreated(nokey);
  await sleep(80);
  await p.chain;
  assert.strictEqual(nokey.name, 'Pasted image 20261203160000.png');
  assert.strictEqual(notices.slice(before).filter((n) => n.includes('端末ごとに必要')).length, 1);
  p.settings.geminiKeyName = 'gem';

  // 19) Codex の指摘：貼り付け1件に対して、同期で届いたもう1件は処理しない／種類が違うものも処理しない
  requestLog = [];
  const tokNote = note;
  const local1 = add('att/Pasted image 20261203170000.png', { ctime: Date.now() });
  const synced2 = add('att/Pasted image 20261203170001.png', { ctime: Date.now() });
  const syncedPdf = add('att/scan123.pdf', { ctime: Date.now() });
  editorState.text += '![[Pasted image 20261203170000.png]]\n![[Pasted image 20261203170001.png]]\n![[scan123.pdf]]\n';
  p.pasteTokens = [];
  paste(tokNote, 1, 'image/png');
  nextResponse = geminiOK('ホワイトボードの写真');
  p.onFileCreated(synced2.extension === 'png' ? local1 : local1);
  p.onFileCreated(synced2);
  p.onFileCreated(syncedPdf);
  await sleep(120);
  await p.chain;
  assert.strictEqual(requestLog.length, 1, '貼り付け1件 → 1件だけ');
  assert.strictEqual(local1.name, 'ホワイトボードの写真.png');
  assert.strictEqual(synced2.name, 'Pasted image 20261203170001.png');
  assert.strictEqual(syncedPdf.name, 'scan123.pdf');
  // 貼り付けより前にできていたファイル（同期で先に届いていたもの）は対象外
  requestLog = [];
  const old = add('att/Pasted image 20261203170002.png', { ctime: Date.now() - 60000 });
  editorState.text += '![[Pasted image 20261203170002.png]]\n';
  paste(tokNote, 1, 'image/png');
  p.onFileCreated(old);
  await sleep(80);
  await p.chain;
  assert.strictEqual(requestLog.length, 0);
  p.pasteTokens = [];

  // スマホで「添付」した（貼り付けの記録がない）→ 自動では送らず、名前を付けるか聞く
  mock.Platform.isMobile = true;
  requestLog = [];
  const mob = add('att/IMG_8888.jpg', { ctime: Date.now() });
  editorState.text += '![[IMG_8888.jpg]]\n';
  p.lastMobileInput = { time: Date.now(), file: note };
  const nBefore = notices.length;
  p.onFileCreated(mob);
  await sleep(80);
  await p.chain;
  assert.strictEqual(requestLog.length, 0, 'スマホの添付は自動では送らない');
  assert(notices.slice(nBefore).some((n) => String(n).includes('AIで名前を付けますか')), notices.slice(nBefore).join('|'));
  mock.Platform.isMobile = false;
  p.lastMobileInput = null;

  // 20) 画像だけのノート：添付ファイルの名前付けがオンなら、画像の中身からノートのタイトルを付ける
  requestLog = [];
  const imgOnly = add('att/Pasted image 20261212101010.png');
  const noteImg = add('無題のファイル 7.md', { content: '\n\n![[Pasted image 20261212101010.png]]こおう\n' });
  // この端末で貼り付けていない（同期で届いた・前からある）画像は、中身を送らない
  assert.strictEqual(await p.processFile(noteImg, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 0, '貼り付けていない画像は送らない');
  p.localAttachments.add(imgOnly); // この端末で貼り付けた画像
  nextResponse = geminiOK('キャプテン風の男性の写真まとめ');
  assert.strictEqual(await p.processFile(noteImg, { manual: false }), 'renamed');
  assert.strictEqual(noteImg.name, 'キャプテン風の男性の写真まとめ.md');
  let nb = JSON.parse(requestLog[0].body).contents[0].parts;
  assert(nb[0].text.includes('メモの文字: こおう'), nb[0].text);
  assert.strictEqual(nb[1].inlineData.mimeType, 'image/jpeg', '縮小した画像を送る');
  assert(!JSON.stringify(nb).includes('Pasted image'), 'ファイル名などの見出しは送らない');
  assert.strictEqual(imgOnly.name, 'Pasted image 20261212101010.png', '添付ファイル自体の名前はここでは変えない');
  // 貼ってある画像にすでに意味のある名前があれば、名前（文字）だけを送る
  requestLog = [];
  add('att/唐津城の夜景.jpg');
  const noteNamed = add('無題のファイル 8.md', { content: '![[唐津城の夜景.jpg]]' });
  nextResponse = geminiOK('唐津城の夜景の写真');
  assert.strictEqual(await p.processFile(noteNamed, { manual: false }), 'renamed');
  nb = JSON.parse(requestLog[0].body).contents[0].parts;
  assert(nb.every((x) => !x.inlineData), '中身は送らない');
  assert(nb[1].text.includes('唐津城の夜景.jpg'));
  // 読めない → タイトルは付けない（日時名にもしない）。同じ組み合わせは自動では送り直さない
  const img4040 = add('att/IMG_4040.png');
  p.localAttachments.add(img4040);
  const noteBad = add('無題のファイル 9.md', { content: '![[IMG_4040.png]]' });
  requestLog = [];
  nextResponse = geminiOK('UNREADABLE');
  assert.strictEqual(await p.processFile(noteBad, { manual: false }), 'short');
  assert.strictEqual(await p.processFile(noteBad, { manual: false }), 'short');
  assert.strictEqual(await p.processFile(noteBad, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 1, '失敗した画像を何度も送らない');
  assert.strictEqual(noteBad.name, '無題のファイル 9.md');
  // コメントの中の埋め込みは使わない
  requestLog = [];
  const noteCmt = add('無題のファイル 12.md', { content: '%% ![[IMG_4040.png]] %%\n<!-- ![[IMG_4040.png]] -->' });
  assert.strictEqual(await p.processFile(noteCmt, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 0);
  // 読めなかったときの日時名のファイルは手がかりにならないので、送らない
  add('att/画像_2026-12-03_120233 3.png');
  const noteFb = add('無題のファイル 13.md', { content: '![[画像_2026-12-03_120233 3.png]]' });
  assert.strictEqual(await p.processFile(noteFb, { manual: true }), 'short');
  assert.strictEqual(requestLog.length, 0);
  // 元に戻した（対象外にした）画像は使わない
  const undone = add('att/IMG_5050.png');
  p.localAttachments.add(undone);
  p.optedOut.add(undone);
  const noteUndone = add('無題のファイル 14.md', { content: '![[IMG_5050.png]]' });
  assert.strictEqual(await p.processFile(noteUndone, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 0);
  p.optedOut.delete(undone);
  // このノートに「名前を付ける」コマンドを実行したら、貼り付けていない画像でも送る（利用者の明示の操作）
  const oldImg = add('att/IMG_6060.png');
  const noteCmd = add('無題のファイル 15.md', { content: '![[IMG_6060.png]]' });
  nextResponse = geminiOK('古い写真のメモ');
  assert.strictEqual(await p.processFile(noteCmd, { manual: true }), 'renamed');
  assert.strictEqual(requestLog.length, 1);
  assert(JSON.parse(requestLog[0].body).contents[0].parts[1].inlineData);
  assert.strictEqual(oldImg.name, 'IMG_6060.png');
  // 添付ファイルの名前付けがオフなら、画像は送らない（今までどおり「短すぎる」）
  p.settings.attachMode = 'off';
  requestLog = [];
  const noteOff = add('無題のファイル 10.md', { content: '![[IMG_6060.png]]' });
  assert.strictEqual(await p.processFile(noteOff, { manual: true }), 'short');
  assert.strictEqual(requestLog.length, 0);
  assert(notices[notices.length - 1].includes('添付ファイルの名前付けをオン'));
  p.settings.attachMode = 'meaningless';
  // コードの中の埋め込みは使わない
  requestLog = [];
  const noteCode = add('無題のファイル 11.md', { content: '```\n![[IMG_4040.png]]\n```' });
  assert.strictEqual(await p.processFile(noteCode, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 0);

  // 18) まとめて名前付け（添付）：意味のない名前だけが対象、401 で止まる
  for (const [k, v] of [...files.entries()]) if (v.f.extension !== 'md') files.delete(k);
  add('att/IMG_0101.jpg');
  add('att/IMG_0102.jpg');
  add('att/IMG_0103.jpg');
  add('att/領収書_12月.pdf');
  add('scripts/file_utils.js');
  add('scripts/file (3).js');
  add('download.sh');
  add('att/download (4).csv');
  p.confirmBatch('attachments');
  assert(mock._lastModal.message.includes('3件'), mock._lastModal.message);
  requestLog = [];
  nextResponse = () => ({ status: 401, json: { error: { message: 'bad key' } } });
  await p.runBatch(p.batchTargets('attachments'), 'attachments');
  assert.strictEqual(requestLog.length, 1, '401 で止まる');
  assert(notices[notices.length - 1].includes('中止しました'));
  let n = 0;
  nextResponse = () => geminiOK(`写真その${++n}`)();
  await p.runBatch(p.batchTargets('attachments'), 'attachments');
  assert(notices[notices.length - 1].includes('3 / 3件'), notices[notices.length - 1]);
  assert(files.has('att/領収書_12月.pdf'));
  assert(files.has('scripts/file (3).js') && files.has('download.sh') && files.has('att/download (4).csv'), 'スクリプト・テキストは対象外');

  // まとめて実行：AI が3件続けてファイルを受け付けない → 止める
  for (let i = 1; i <= 6; i++) add(`att/IMG_50${i}.png`);
  requestLog = [];
  nextResponse = () => ({ status: 400, json: { error: { message: 'Unable to process input image', status: 'INVALID_ARGUMENT' } } });
  await p.runBatch(p.batchTargets('attachments'), 'attachments');
  assert.strictEqual(requestLog.length, 3, '3件で止まる');
  assert(notices[notices.length - 1].includes('3件続けて'), notices[notices.length - 1]);

  // 21) おかたづけ：ほかの端末から届いた・前からあるファイルにも名前を付ける（オンのときだけ）
  for (const k of [...files.keys()]) files.delete(k);
  editorState.file = null;
  p.scheduleSweep = () => {};
  p.settings.attachMode = 'meaningless';
  p.pausedUntil = 0;
  const store = {};
  app.loadLocalStorage = (k) => (k in store ? store[k] : null);
  app.saveLocalStorage = (k, v) => (v === null ? delete store[k] : (store[k] = v));
  const s1 = add('att/IMG_7001.png');
  const s2 = add('契約書_山田様.pdf');
  const s3 = add('scripts/file (9).js');
  const sNote = add('無題のファイル 21.md', { content: '![[IMG_7001.png]]' });
  let k2 = 0;
  nextResponse = () => geminiOK(`おかたづけの名前その${'一二三四五六七八九'[k2++]}`)();
  requestLog = [];
  assert.strictEqual(await p.sweep(), 0, 'オフなら何もしない');
  assert.strictEqual(requestLog.length, 0);
  p.setSweepOn(true);
  assert(!JSON.stringify(p.settings).includes('sweep'), '同期される設定には入れない');
  p.firstSeen.set(s1, Date.now());
  p.firstSeen.set(sNote, Date.now());
  assert.strictEqual(await p.sweep(), 0, '届いたばかりのファイルは待つ');
  p.firstSeen.clear();
  // 画像の名前が先に付き、ノートはその名前（文字）だけを手がかりにする
  app.metadataCache.resolvedLinks = { '無題のファイル 21.md': { 'att/IMG_7001.png': 1 } };
  assert.strictEqual(await p.sweep(), 2);
  assert.strictEqual(s1.name, 'おかたづけの名前その一.png');
  assert.strictEqual(sNote.name, 'おかたづけの名前その二.md');
  assert(JSON.parse(requestLog[1].body).contents[0].parts.every((x) => !x.inlineData));
  assert.strictEqual(s2.name, '契約書_山田様.pdf');
  assert.strictEqual(s3.name, 'file (9).js');
  app.metadataCache.resolvedLinks = {};
  // 元に戻したファイルは、開き直したあと（optedOut が空）も付け直さない
  assert(!p.lastRename || p.lastRename.file !== sNote, '手動の「元に戻す」を横取りしない');
  await p.undoSweep();
  assert.strictEqual(sNote.name, '無題のファイル 21.md');
  assert.strictEqual(s1.name, 'IMG_7001.png');
  // 別のフォルダへ移しても、戻した目印が付いていく
  await app.fileManager.renameFile(s1, 'b/IMG_7001.png');
  p.moveUndoMark(s1, 'att/IMG_7001.png');
  p.optedOut.clear();
  requestLog = [];
  assert.strictEqual(await p.sweep(), 0);
  assert.strictEqual(requestLog.length, 0);
  // 読めず日時名もオフ → 1回送ったら、送り直さない
  p.settings.attachFallback = false;
  add('att/IMG_7002.png');
  nextResponse = geminiOK('UNREADABLE');
  await p.sweep();
  await p.sweep();
  assert.strictEqual(requestLog.length, 1);
  p.settings.attachFallback = true;
  // 上限エラー → 1件で止まり、しばらく繰り返さない
  add('att/IMG_7003.png');
  add('att/IMG_7004.png');
  requestLog = [];
  nextResponse = () => ({ status: 429, json: { error: { message: 'quota' } } });
  await p.sweep();
  assert.strictEqual(p.pausedUntil <= Date.now(), true, '普段の自動名付けは止めない');
  await p.sweep();
  assert.strictEqual(requestLog.length, 1);
  assert(p.isSweepPaused());
  // 1件だけの問題（安全のためのブロック）→ 飛ばして次へ進み、送り直さない
  p.setSweepPause(0);
  p.sweepDeferred.clear();
  requestLog = [];
  nextResponse = () =>
    requestLog.length === 1
      ? { status: 200, json: { promptFeedback: { blockReason: 'SAFETY' } } }
      : geminiOK('次の写真')();
  assert.strictEqual(await p.sweep(), 1);
  assert.strictEqual(requestLog.length, 2);
  await p.sweep();
  assert.strictEqual(requestLog.length, 2);
  // 送っている間にオフにされた・書かれた → 名前を変えない
  const mid = add('att/IMG_7005.png');
  nextResponse = () => {
    p.setSweepOn(false);
    return geminiOK('途中でオフ')();
  };
  await p.sweep();
  assert.strictEqual(mid.name, 'IMG_7005.png');
  p.setSweepOn(true);
  const typing = add('無題のファイル 22.md', { content: '書きかけのメモです。まだ続きを書いているところなので待ってほしい。' });
  nextResponse = () => {
    typing.stat.mtime = Date.now();
    return geminiOK('書きかけ')();
  };
  mid.stat.mtime = Date.now();
  await p.sweep();
  assert.strictEqual(typing.name, '無題のファイル 22.md');
  // ファイルを読んでいる間にオフにされた → 送らない
  const slow = add('att/IMG_7006.png');
  const realRead = app.vault.readBinary;
  app.vault.readBinary = async (f) => {
    p.setSweepOn(false);
    return realRead(f);
  };
  requestLog = [];
  nextResponse = geminiOK('送られてはいけない');
  await p.sweep();
  assert.strictEqual(requestLog.length, 0, '読み込み中にオフ → 送らない');
  p.localAttachments.add(slow);
  app.vault.readBinary = async (f) => {
    p.settings.attachMode = 'off';
    return realRead(f);
  };
  await p.processFile(slow, { manual: false });
  assert.strictEqual(requestLog.length, 0);
  app.vault.readBinary = realRead;
  p.settings.attachMode = 'meaningless';
  p.setSweepOn(true);
  slow.stat.mtime = Date.now();
  // 意味のある名前は、「すべて」の設定でも見回りでは変えない
  p.settings.attachMode = 'all';
  add('att/契約書_佐藤様.png');
  requestLog = [];
  await p.sweep();
  assert.strictEqual(requestLog.length, 0);
  p.settings.attachMode = 'meaningless';
  // 対象外のフォルダ
  p.settings.excludedFolders = 'att';
  assert.strictEqual(p.findNameless().attachments.length, 0);
  p.settings.excludedFolders = '';
  p.setSweepOn(false);

  // キーが通知・設定ファイルに出ていない
  const allText = JSON.stringify(notices) + JSON.stringify(p._data);
  for (const k of ['AIzaTEST', 'sk-ant-TEST']) assert(!allText.includes(k), 'キー漏れ: ' + k);

  console.log('ATTACHMENT TESTS PASSED');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
