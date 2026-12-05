'use strict';
// obsidian モジュールをモックしてプラグインを動かすテスト
const Module = require('module');
const assert = require('assert');

let requestLog = [];
let nextResponse = null;
const notices = [];
const secrets = { gem: 'AIzaTEST', cla: 'sk-ant-TEST' };

class TAbstractFile {}
class TFile extends TAbstractFile {
  constructor(path) {
    super();
    this.setPath(path);
  }
  setPath(path) {
    this.path = path;
    this.name = path.split('/').pop();
    this.extension = this.name.includes('.') ? this.name.split('.').pop() : '';
    this.basename = this.name.replace(/\.[^.]+$/, '');
    const folder = path.split('/').slice(0, -1).join('/');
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
    addCommand(c) {
      (this.commands = this.commands || []).push(c);
    }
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
  SecretComponent: class {},
  MarkdownView: class {},
  arrayBufferToBase64: (b) => Buffer.from(b).toString('base64'),
};

const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'obsidian') return mock;
  return origLoad.call(this, req, ...rest);
};
global.document = {};
global.window = { setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 5)), clearTimeout };

const Plugin = require(require('path').join(__dirname, '..', 'main.js'));
const I = Plugin._internal;

// ---- 純粋関数 ----
const ph = ['無題のファイル', 'Untitled'];
assert(I.isPlaceholderName('無題のファイル', ph));
assert(I.isPlaceholderName('無題のファイル 3', ph));
assert(I.isPlaceholderName('Untitled-2', ph));
assert(I.isPlaceholderName('untitled', ph));
assert(!I.isPlaceholderName('無題のファイルについて', ph));
assert(!I.isPlaceholderName('会議メモ', ph));

assert.strictEqual(I.stripFrontmatter('---\na: 1\n---\n本文'), '本文');
assert.strictEqual(I.stripFrontmatter('本文\n---\nx'), '本文\n---\nx');

const S = (x, n = 30) => I.sanitizeTitle(x, n);
assert.strictEqual(S('「工務店向けLINE相談会」'), '工務店向けLINE相談会');
assert.strictEqual(S('「工務店向け」の相談会'), '「工務店向け」の相談会');
assert.strictEqual(S('「A」と「B」'), '「A」と「B」');
assert.strictEqual(S('**太字タイトル**'), '太字タイトル');
assert.strictEqual(S('タイトル：A/B テスト: 結果?'), 'A B テスト 結果');
assert.strictEqual(S('\n\n# 見出し\n説明文'), '見出し');
assert.strictEqual(S('..隠し.md'), '隠し');
assert.strictEqual(S('あいうえおかきくけこさしすせそ', 5), 'あいうえお');
assert.strictEqual(S('😀絵文字テスト', 3), '😀絵文');
assert.strictEqual(S('[[リンク]]'), 'リンク');
assert.strictEqual(S('タイトル：CON'), 'CON_');
const big = S('あ'.repeat(200), 100);
assert(Buffer.byteLength(big + ' 99.md') <= 255, 'バイト上限');
assert(Array.from(big).length <= 60);

assert.strictEqual(I.countMeaningfulChars('あ い、う。！ abc'), 6);
assert(I.isExcludedPath('.trash/無題のファイル.md', []));
assert(I.isExcludedPath('Daily/無題のファイル.md', ['Daily']));
assert(I.isExcludedPath('Daily/sub/x.md', ['/Daily/']));
assert(!I.isExcludedPath('DailyX/x.md', ['Daily']));
assert(!I.isExcludedPath('メモ/x.md', ['']));
assert.strictEqual(I.joinPath('/', 'a.md'), 'a.md');
assert.strictEqual(I.joinPath('メモ', 'a.md'), 'メモ/a.md');

const prepped = I.prepareBody('あ'.repeat(20000));
assert(prepped.length < 8100 && prepped.includes('中略'));
assert.strictEqual(I.prepareBody('本文 ![[img.png]] %%secret%% <!-- c -->').trim(), '本文');

const geminiOK = (text) => () => ({
  status: 200,
  json: { candidates: [{ content: { parts: [{ text: '考え中', thought: true }, { text }] }, finishReason: 'STOP' }] },
});

// ---- プラグイン統合 ----
(async () => {
  const files = new Map();
  const add = (path, content) => {
    const f = new TFile(path);
    files.set(path, { f, content, fm: null });
    return f;
  };
  const app = {
    secretStorage: { getSecret: (n) => secrets[n] || null, setSecret: (n, v) => (secrets[n] = v) },
    vault: {
      on: () => ({}),
      getAbstractFileByPath: (p) => (files.get(p) || {}).f || null,
      cachedRead: async (f) => {
        if (!files.has(f.path)) throw new Error('ENOENT');
        return files.get(f.path).content;
      },
      getMarkdownFiles: () => [...files.values()].map((x) => x.f).filter((f) => f.extension === 'md'),
    },
    metadataCache: {
      getFileCache: (f) => ({ frontmatter: (files.get(f.path) || {}).fm }),
      resolvedLinks: {},
      getFirstLinkpathDest: () => null,
    },
    fileManager: {
      renameFile: async (f, newPath) => {
        if (files.has(newPath)) throw new Error('Destination file already exists!');
        const rec = files.get(f.path);
        files.delete(f.path);
        f.setPath(newPath);
        files.set(newPath, rec);
      },
    },
    workspace: { getActiveFile: () => null, on: () => ({}), onLayoutReady: (cb) => cb(), getLeavesOfType: () => [] },
    _ls: {},
    loadLocalStorage(k) { return this._ls[k] ?? null; },
    saveLocalStorage(k, v) { if (v == null) delete this._ls[k]; else this._ls[k] = v; },
  };

  // 平文キーの移行
  const p = new Plugin(app);
  p._data = { geminiKeyPlain: 'AIzaMIGRATED' };
  await p.onload();
  assert.strictEqual(p.settings.geminiKeyPlain, '');
  assert.strictEqual(p.settings.geminiKeyName, 'ja-auto-title-gemini');
  assert.strictEqual(secrets['ja-auto-title-gemini'], 'AIzaMIGRATED');
  assert(!JSON.stringify(p._data).includes('AIzaMIGRATED'), 'data.json にキーが残らない');
  p.settings.geminiKeyName = 'gem';

  // Gemini 正常系 + 衝突回避
  const memo = add('メモ/無題のファイル.md', '---\ntags: x\n---\n来週の火曜に厳木駅で工務店向けのLINE運用相談会をやる。参加は5社。');
  add('メモ/工務店向けLINE運用相談会.md', '既存');
  nextResponse = geminiOK('「工務店向けLINE運用相談会」\n');
  assert.strictEqual(await p.processFile(memo, { manual: false }), 'renamed');
  assert.strictEqual(memo.path, 'メモ/工務店向けLINE運用相談会 2.md', memo.path);
  const req = requestLog[0];
  assert(req.url.includes('/models/gemini-flash-lite-latest:generateContent'));
  assert.strictEqual(req.headers['x-goog-api-key'], 'AIzaTEST');
  assert(!req.url.includes('AIza'), 'キーがURLに入っていない');
  const body = JSON.parse(req.body);
  assert(!body.contents[0].parts[0].text.includes('tags: x'), 'frontmatterは送らない');
  assert(body.systemInstruction.parts[0].text.includes('日本語'));
  assert(!('temperature' in body.generationConfig));

  // 元に戻すと、そのノートは自動対象外（全体は止めない）
  await p.undoLast();
  assert.strictEqual(memo.path, 'メモ/無題のファイル.md');
  assert.strictEqual(p.pausedUntil, 0);
  requestLog = [];
  assert.strictEqual(await p.processFile(memo, { manual: false }), 'skipped');
  assert.strictEqual(requestLog.length, 0);
  p.optedOut.clear();

  // auto-title: false
  files.get(memo.path).fm = { 'auto-title': false };
  await p.processFile(memo, { manual: false });
  assert.strictEqual(requestLog.length, 0);
  files.get(memo.path).fm = null;

  // 短い本文はスキップ
  const short = add('無題のファイル 2.md', '短い');
  assert.strictEqual(await p.processFile(short, { manual: false }), 'short');
  assert.strictEqual(requestLog.length, 0);

  // 名前付きノートは自動では対象外
  const named = add('会議.md', 'これは十分な長さのある会議のメモです。内容がたくさんあります。');
  await p.processFile(named, { manual: false });
  assert.strictEqual(requestLog.length, 0);

  // 削除済みファイルはエラーにしない
  const gone = add('無題のファイル 9.md', '消される予定の十分に長いメモの本文です。あいうえおかきくけこ。');
  files.delete(gone.path);
  assert.strictEqual(await p.processFile(gone, { manual: false }), 'skipped');
  assert.strictEqual(p.pausedUntil, 0);

  // AI がまた「無題」系の名前を返したら採用しない
  nextResponse = geminiOK('Untitled 3');
  assert.strictEqual(await p.processFile(memo, { manual: false }), 'error');
  assert.strictEqual(memo.path, 'メモ/無題のファイル.md');
  p.pausedUntil = 0;

  // 途中で切れた応答は採用しない
  nextResponse = () => ({ status: 200, json: { candidates: [{ content: { parts: [{ text: '工務店向けL' }] }, finishReason: 'MAX_TOKENS' }] } });
  assert.strictEqual(await p.processFile(memo, { manual: false }), 'error');
  assert.strictEqual(memo.path, 'メモ/無題のファイル.md');
  p.pausedUntil = 0;

  // エラー時は1分停止
  nextResponse = () => ({ status: 429, json: { error: { message: 'quota' } } });
  await p.processFile(memo, { manual: false });
  assert(p.pausedUntil > Date.now());
  assert(notices.some((n) => n.includes('利用上限')));
  p.pausedUntil = 0;

  // 待っている間にユーザーが手動で名前を変えたら上書きしない
  nextResponse = async () => {
    await app.fileManager.renameFile(memo, 'メモ/自分で付けた名前.md');
    return geminiOK('AIの名前')();
  };
  assert.strictEqual(await p.processFile(memo, { manual: false }), 'skipped');
  assert.strictEqual(memo.path, 'メモ/自分で付けた名前.md');

  // 同時に来ても1件ずつ処理され、同じ名前でも衝突しない
  const a = add('無題のファイル 11.md', '同じタイトルになるメモその1。十分に長い本文があります。');
  const b = add('無題のファイル 12.md', '同じタイトルになるメモその2。十分に長い本文があります。');
  let concurrent = 0;
  let maxConcurrent = 0;
  nextResponse = async () => {
    concurrent++;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((r) => setTimeout(r, 10));
    concurrent--;
    return geminiOK('同じタイトル')();
  };
  const [ra, rb] = await Promise.all([p.processFile(a, { manual: false }), p.processFile(b, { manual: false })]);
  assert.strictEqual(maxConcurrent, 1, '同時通信は1本');
  assert.deepStrictEqual([ra, rb], ['renamed', 'renamed']);
  assert.deepStrictEqual([a.path, b.path].sort(), ['同じタイトル 2.md', '同じタイトル.md']);

  // 同じファイルの重複呼び出しは1回にまとめる
  const c = add('無題のファイル 13.md', '重複呼び出しのテスト用メモ。十分に長い本文があります。');
  requestLog = [];
  nextResponse = geminiOK('重複テスト');
  await Promise.all([p.processFile(c, { manual: false }), p.processFile(c, { manual: false })]);
  assert.strictEqual(requestLog.length, 1);

  // 大文字小文字だけ違う既存ファイルとも衝突させない
  const d = add('dir/無題のファイル.md', 'Lineの運用について書いた十分に長いメモの本文です。');
  const existing = add('dir/line運用.md', 'x');
  d.parent.children = [d, existing];
  nextResponse = geminiOK('LINE運用');
  await p.processFile(d, { manual: false });
  assert.strictEqual(d.path, 'dir/LINE運用 2.md');

  // Claude: 思考オフで送り、拒否されたら外して再送
  p.settings.provider = 'claude';
  p.settings.claudeKeyName = 'cla';
  const memo2 = add('Untitled.md', 'Meeting notes about the new membership CMS login flow and payment integration plan.');
  requestLog = [];
  nextResponse = (r) => {
    const bd = JSON.parse(r.body);
    if (bd.thinking) return { status: 400, json: { error: { message: 'thinking.type disabled is not supported for this model' } } };
    return { status: 200, json: { content: [{ type: 'thinking', thinking: '...' }, { type: 'text', text: '会員CMSのログインと決済連携の計画' }], stop_reason: 'end_turn' } };
  };
  await p.processFile(memo2, { manual: false });
  assert.strictEqual(memo2.path, '会員CMSのログインと決済連携の計画.md');
  assert.strictEqual(requestLog.length, 2);
  assert.strictEqual(requestLog[0].headers['x-api-key'], 'sk-ant-TEST');
  assert.deepStrictEqual(JSON.parse(requestLog[0].body).thinking, { type: 'disabled' });
  assert.strictEqual(JSON.parse(requestLog[0].body).model, 'claude-haiku-5-5');
  assert.strictEqual(JSON.parse(requestLog[0].body).max_tokens, 1024);

  // Claude: 途中で切れた応答は採用しない
  const memo4 = add('無題のファイル 20.md', '途中で切れる応答のテスト用メモです。十分に長い本文。');
  nextResponse = () => ({ status: 200, json: { content: [{ type: 'text', text: '途中で' }], stop_reason: 'max_tokens' } });
  assert.strictEqual(await p.processFile(memo4, { manual: true }), 'error');
  assert.strictEqual(memo4.path, '無題のファイル 20.md');

  // キー未設定（手動実行で通知）
  p.settings.claudeKeyName = '';
  await p.processFile(memo4, { manual: true });
  assert(notices.some((n) => n.includes('この端末ではAPIキーが未設定')));

  // 自動実行でキーが無い端末：通信せず、止めず、お知らせは1回だけ
  const before = notices.length;
  p.missingKeyWarned = false;
  requestLog = [];
  const memo5 = add('無題のファイル 21.md', 'キーが無い端末で自動実行したときのテスト用メモ。十分に長い本文。');
  assert.strictEqual(await p.processFile(memo5, { manual: false }), 'skipped');
  assert.strictEqual(await p.processFile(memo5, { manual: false }), 'skipped');
  assert.strictEqual(requestLog.length, 0);
  assert.strictEqual(p.pausedUntil, 0);
  const added = notices.slice(before);
  assert.strictEqual(added.filter((n) => n.includes('端末ごとに必要')).length, 1, added.join('|'));

  // 「この端末では使わない」ならお知らせも出さない（端末ごとの保存）
  p.missingKeyWarned = false;
  p.setReminderMuted(true);
  assert.strictEqual(app._ls['ja-auto-title-mute-missing-key'], '1');
  const before2 = notices.length;
  await p.processFile(memo5, { manual: false });
  assert.strictEqual(notices.length, before2);
  p.setReminderMuted(false);
  assert.strictEqual(app._ls['ja-auto-title-mute-missing-key'], undefined);

  // まとめて実行：致命的エラーで中止する
  p.settings.provider = 'gemini';
  for (const f of [...files.values()].map((x) => x.f)) if (I.isPlaceholderName(f.basename, ph)) files.delete(f.path);
  for (let i = 30; i < 40; i++) add(`無題のファイル ${i}.md`, `まとめて処理するテスト用のメモ ${i}。十分に長い本文があります。`);
  requestLog = [];
  nextResponse = () => ({ status: 401, json: { error: { message: 'bad key' } } });
  p.confirmBatch();
  assert(mock._lastModal && mock._lastModal.message.includes('10件'));
  await p.runBatch(p.app.vault.getMarkdownFiles().filter((f) => p.isEligible(f)));
  assert.strictEqual(requestLog.length, 1, '1件目の401で止まる');
  assert(notices[notices.length - 1].includes('中止しました'));

  // まとめて実行：正常
  requestLog = [];
  let n = 0;
  nextResponse = () => geminiOK(`まとめタイトル${++n}`)();
  await p.runBatch(p.app.vault.getMarkdownFiles().filter((f) => p.isEligible(f)));
  assert.strictEqual(requestLog.length, 10);
  assert(notices[notices.length - 1].includes('10 / 10件'));

  // 停止後は名前を変えない
  const late = add('無題のファイル 50.md', '停止直前に処理されるメモ。十分に長い本文があります。');
  nextResponse = async () => {
    p.onunload();
    return geminiOK('停止後の名前')();
  };
  assert.strictEqual(await p.processFile(late, { manual: false }), 'skipped');
  assert.strictEqual(late.path, '無題のファイル 50.md');

  // キーがどこにも漏れていない
  const allText = JSON.stringify(notices) + JSON.stringify(p._data);
  for (const k of ['AIzaTEST', 'sk-ant-TEST', 'AIzaMIGRATED']) assert(!allText.includes(k), 'キー漏れ: ' + k);

  console.log('ALL TESTS PASSED');
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
