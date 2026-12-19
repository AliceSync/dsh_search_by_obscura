/**
 * engines.test.mjs — 引擎解析器离线单测（真实 HTML 夹具，不联网）。
 *
 * 夹具来源：
 * - 2026-12 本机经代理 `http://192.168.8.1:8889` 抓取的真实 SERP / 反爬页；
 *   被反爬（Google/Brave/Startpage/Mojeek/百度桌面）的“成功页”用 web.archive.org
 *   的原始快照（`id_` 模式）补齐 Google 2018/2020、Startpage 2025；
 * - 所有夹具都是真实页面，不是手写 HTML。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  ENGINES,
  ENGINE_IDS,
  getEngine,
  selectEngines,
  detectCommonChallenge,
} from '../src/engines.js';
import {
  absoluteUrl,
  attrOf,
  cleanText,
  decodeBaiduUrl,
  decodeBingUrl,
  decodeDuckDuckGoUrl,
  decodeGoogleUrl,
  decodeHtmlEntities,
  isEngineSelfUrl,
  parseJsonLoose,
  splitBlocks,
  stripTags,
} from '../src/html.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/**
 * 读取夹具（`.gz` 自动解压）。
 * @param {string} name
 * @returns {string}
 */
function fixture(name) {
  const file = path.join(FIXTURES, name);
  assert.ok(existsSync(file), `夹具不存在: ${name}`);
  const buf = readFileSync(file);
  return (name.endsWith('.gz') ? gunzipSync(buf) : buf).toString('utf8');
}

/**
 * 断言一组结果字段合法且互不重复。
 * @param {Array<{title:string,url:string,snippet?:string}>} results
 * @param {string} engineId
 */
function assertValidResults(results, engineId) {
  assert.ok(Array.isArray(results), 'results 必须是数组');
  const seen = new Set();
  for (const r of results) {
    assert.equal(typeof r.title, 'string');
    assert.ok(r.title.trim().length > 0, `${engineId}: 结果 title 不能为空`);
    assert.ok(/^https?:\/\//.test(r.url), `${engineId}: 结果 url 必须是 http(s): ${r.url}`);
    assert.ok(!isEngineSelfUrl(r.url, engineId), `${engineId}: 未解跳转的结果 URL: ${r.url}`);
    assert.ok(!seen.has(r.url), `${engineId}: 结果 URL 重复: ${r.url}`);
    seen.add(r.url);
    if (r.snippet !== undefined) assert.equal(typeof r.snippet, 'string');
  }
}

/* ------------------------------------------------------------------ */
/* 注册表                                                              */
/* ------------------------------------------------------------------ */

test('注册表：7 个引擎齐全且结构符合契约', () => {
  const required = ['duckduckgo', 'bing', 'google', 'brave', 'mojeek', 'startpage', 'baidu'];
  assert.deepEqual([...ENGINE_IDS].sort(), required.slice().sort());
  assert.deepEqual(
    ENGINES.map((e) => e.id),
    required,
    'ENGINES 顺序即默认轮询顺序',
  );
  for (const engine of ENGINES) {
    assert.equal(typeof engine.id, 'string');
    assert.equal(typeof engine.label.en, 'string');
    assert.equal(typeof engine.label.zh, 'string');
    assert.ok(/^https?:\/\//.test(engine.home));
    assert.equal(typeof engine.buildUrl, 'function');
    assert.equal(typeof engine.parse, 'function');
    assert.ok(engine.obscura && (typeof engine.obscura.evalExpr === 'string' || engine.obscura.dump === 'html'));
    if (engine.obscura.evalExpr) {
      assert.match(engine.obscura.evalExpr, /JSON\.stringify/, `${engine.id}: evalExpr 应返回 JSON 数组`);
    }
    // buildUrl 必须带 query 且做 URL 编码
    const url = engine.buildUrl('a b&c', 10);
    assert.ok(/^https?:\/\//.test(url));
    assert.ok(!url.includes('a b'), `${engine.id}: query 必须编码`);
  }
});

test('bing：只使用 www.bing.com 端点（不构造 cn.bing.com）', () => {
  const engine = getEngine('bing');
  assert.equal(engine.home, 'https://www.bing.com');
  const url = engine.buildUrl('deep seek', 8);
  assert.match(url, /^https:\/\/www\.bing\.com\/search\?/);
  assert.ok(!url.includes('cn.bing'), `不应构造 cn.bing 地址: ${url}`);
  assert.equal(new URL(url).searchParams.get('q'), 'deep seek');
});

test('selectEngines：默认关闭、保序去重、未知 id 抛 SEARCH_UNKNOWN_ENGINE', () => {
  assert.deepEqual(selectEngines(), []);
  assert.deepEqual(selectEngines([]), []);
  assert.deepEqual(
    selectEngines(['baidu', 'bing', 'baidu']).map((e) => e.id),
    ['baidu', 'bing'],
  );
  assert.throws(
    () => selectEngines(['bing', 'nope']),
    (err) => err.code === 'SEARCH_UNKNOWN_ENGINE',
  );
  assert.equal(getEngine('bing').id, 'bing');
  assert.equal(getEngine('nope'), null);
});

/* ------------------------------------------------------------------ */
/* URL / 文本工具                                                      */
/* ------------------------------------------------------------------ */

test('decodeHtmlEntities / stripTags / cleanText', () => {
  assert.equal(decodeHtmlEntities('a&amp;b&nbsp;c&#39;d&#x4e2d;'), 'a&b c\'d中');
  assert.equal(decodeHtmlEntities('&unknown;'), '&unknown;');
  assert.equal(stripTags('<b>hello</b> <i>world</i>'), 'hello world');
  assert.equal(cleanText('  a&nbsp;&nbsp; b\n\n c  '), 'a b c');
  assert.equal(cleanText('<script>alert(1)</script>ok'), 'ok');
});

test('absoluteUrl：相对路径 / 协议相对 / 非法协议', () => {
  assert.equal(absoluteUrl('/x/y', 'https://example.com/a/b'), 'https://example.com/x/y');
  assert.equal(absoluteUrl('//cdn.example.com/z'), 'https://cdn.example.com/z');
  assert.equal(absoluteUrl('javascript:alert(1)'), null);
  assert.equal(absoluteUrl('mailto:a@b.c'), null);
  assert.equal(absoluteUrl(''), null);
});

test('splitBlocks / attrOf / parseJsonLoose', () => {
  const html = '<div class="x" data-a=\'{"k":"v"}\'>A</div><div class="x">B</div>';
  const blocks = splitBlocks(html, /<div\s+class="x"/g);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /^<div /);
  assert.match(blocks[1], /B<\/div>$/);
  assert.equal(attrOf('<a href="/u" data-mdurl="https://real.example/p" linkurl=https://x.example/>', 'data-mdurl'), 'https://real.example/p');
  assert.equal(attrOf('<a href="/u" linkurl=https://x.example/>', 'linkurl'), 'https://x.example/');
  assert.equal(attrOf('<a href="/u">', 'nope'), null);
  assert.deepEqual(parseJsonLoose('&quot;x&quot;:{&quot;mu&quot;:&quot;https://a.b/&quot;}'), {
    mu: 'https://a.b/',
  });
  assert.deepEqual(parseJsonLoose('prefix {"a":1} suffix'), { a: 1 });
  assert.equal(parseJsonLoose('not json'), null);
});

test('跳转链接解码：DDG uddg / Bing ck/a / Google /url / 百度', () => {
  // DuckDuckGo
  const ddg = 'https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpath%3Fq%3D1%26x%3D2&rut=abc';
  assert.equal(decodeDuckDuckGoUrl(ddg), 'https://example.com/path?q=1&x=2');
  assert.equal(decodeDuckDuckGoUrl('/l/?uddg=https%3A%2F%2Fexample.com%2Fp', 'https://duckduckgo.com/'), 'https://example.com/p');
  assert.equal(decodeDuckDuckGoUrl('https://www.example.com/direct'), 'https://www.example.com/direct');

  // Bing：u=a1 + base64url
  const bingB64 = Buffer.from('https://example.com/path?q=1&x=2', 'utf8').toString('base64url');
  assert.equal(
    decodeBingUrl(`https://www.bing.com/ck/a?!&&p=abc&u=a1${bingB64}&ntb=1`),
    'https://example.com/path?q=1&x=2',
  );
  assert.equal(decodeBingUrl('https://www.bing.com/ck/a?u=' + encodeURIComponent('https://example.org/z')), 'https://example.org/z');
  assert.equal(decodeBingUrl('https://www.example.com/direct'), 'https://www.example.com/direct');

  // Google
  assert.equal(decodeGoogleUrl('/url?q=https%3A%2F%2Fexample.com%2Fx&sa=U'), 'https://example.com/x');
  assert.equal(decodeGoogleUrl('https://www.google.com/url?url=https%3A%2F%2Fexample.com%2Fy'), 'https://example.com/y');
  assert.equal(decodeGoogleUrl('https://www.google.com/search?q=x'), null);
  assert.equal(decodeGoogleUrl('https://example.com/keep'), 'https://example.com/keep');

  // 不透明跳转返回 null（真实 URL 靠 DOM 属性）
  assert.equal(decodeBaiduUrl('https://www.baidu.com/link?url=abc'), null);

  // 引擎自链识别
  assert.equal(isEngineSelfUrl('https://www.bing.com/ck/a?x', 'bing'), true);
  assert.equal(isEngineSelfUrl('https://www.deepseek.com/', 'bing'), false);
});

/* ------------------------------------------------------------------ */
/* 通用挑战页检测                                                      */
/* ------------------------------------------------------------------ */

test('detectCommonChallenge：429 / 403 / cloudflare / captcha / consent / 空页', () => {
  assert.equal(detectCommonChallenge('<html>captcha</html>', { status: 429 }), 'rate-limit');
  assert.equal(detectCommonChallenge('<html>x</html>', { status: 403 }), 'access-denied');
  assert.equal(detectCommonChallenge('<html>Just a moment...</html>'), 'cloudflare');
  assert.equal(detectCommonChallenge('<html>Please complete the following challenge</html>'), 'captcha');
  assert.equal(detectCommonChallenge('<html>enable javascript</html>'), 'js-required');
  assert.equal(detectCommonChallenge(''), 'empty-shell');
  assert.equal(detectCommonChallenge('<html><body>hello world</body></html>'), null);
});

/* ------------------------------------------------------------------ */
/* 各引擎 parser（真实夹具）                                            */
/* ------------------------------------------------------------------ */

test('duckduckgo：结果页解析 10 条并解 uddg；挑战页识别', () => {
  const engine = getEngine('duckduckgo');
  const results = engine.parse(fixture('duckduckgo-results.html'), { url: 'https://html.duckduckgo.com/html/?q=deepseek+harness' });
  assert.equal(results.challenge, false);
  assert.ok(results.results.length >= 8, `期望 >=8 条，实际 ${results.results.length}`);
  assertValidResults(results.results, 'duckduckgo');
  assert.ok(results.results.some((r) => r.url.startsWith('https://www.deepseek.com/')));
  assert.ok(results.results.every((r) => r.url.startsWith('http')));

  const challenge = engine.parse(fixture('duckduckgo-challenge.html'), { status: 202 });
  assert.equal(challenge.challenge, true);
  assert.equal(challenge.results.length, 0);
  assert.equal(challenge.reason, 'anomaly-detected');
});

test('bing：结果页解析 10 条且 URL 直链；相对/ck 链接已解', () => {
  const engine = getEngine('bing');
  const parsed = engine.parse(fixture('bing-results.html'), { url: 'https://www.bing.com/search?q=deepseek+harness' });
  assert.equal(parsed.challenge, false);
  assert.ok(parsed.results.length >= 8, `期望 >=8 条，实际 ${parsed.results.length}`);
  assertValidResults(parsed.results, 'bing');
  assert.ok(parsed.results.every((r) => !r.url.includes('/ck/a')));
  assert.ok(parsed.results.some((r) => r.url.includes('deepseek.com')));
});

test('duckduckgo/startpage：Obscura 等待策略为 networkidle0；DDG URL 不带 kl 参数', () => {
  const ddg = getEngine('duckduckgo');
  assert.equal(ddg.obscura.waitUntil, 'networkidle0');
  assert.ok(Number.isFinite(ddg.obscura.waitSeconds));
  const ddgUrl = ddg.buildUrl('deepseek harness', 10);
  assert.ok(!/[?&]kl=/.test(ddgUrl), `DDG 不应带 kl 参数（会触发 bot challenge）: ${ddgUrl}`);
  assert.equal(new URL(ddgUrl).searchParams.get('q'), 'deepseek harness');

  const sp = getEngine('startpage');
  assert.equal(sp.obscura.waitUntil, 'networkidle0');
  assert.ok(Number.isFinite(sp.obscura.waitSeconds));
});

test('google：2018/2020 真实 SERP 解析；JS 壳与 unusual traffic 识别', () => {
  const engine = getEngine('google');
  for (const [file, min] of [
    ['google-results-2018.html', 6],
    ['google-results-2020.html', 8],
  ]) {
    const parsed = engine.parse(fixture(file), { url: 'https://www.google.com/search?q=test' });
    assert.equal(parsed.challenge, false, file);
    assert.ok(parsed.results.length >= min, `${file}: 期望 >=${min} 条，实际 ${parsed.results.length}`);
    assertValidResults(parsed.results, 'google');
  }
  const shell = engine.parse(fixture('google-challenge.html'));
  assert.equal(shell.challenge, true);
  assert.equal(shell.reason, 'js-required');
  const unusual = engine.parse(fixture('google-unusual-traffic.html'));
  assert.equal(unusual.challenge, true);
  assert.equal(unusual.reason, 'unusual-traffic');
});

test('brave：429 captcha 挑战页识别', () => {
  const engine = getEngine('brave');
  const parsed = engine.parse(fixture('brave-challenge.html'), { status: 429 });
  assert.equal(parsed.challenge, true);
  assert.equal(parsed.reason, 'rate-limit');
  assert.equal(parsed.results.length, 0);
  // 200 状态但页面带 “flagged as suspicious” 也识别为挑战
  const flagged = engine.parse(fixture('brave-challenge.html'), { status: 200 });
  assert.equal(flagged.challenge, true);
  assert.equal(flagged.reason, 'captcha');
});

test('mojeek：ALTCHA captcha 挑战页识别、无结果时标记空壳', () => {
  const engine = getEngine('mojeek');
  const parsed = engine.parse(fixture('mojeek-challenge.html'), { status: 200 });
  assert.equal(parsed.challenge, true);
  assert.equal(parsed.reason, 'captcha');
  assert.equal(engine.parse('<html><body></body></html>').challenge, true);
});

test('startpage：真实归档结果页解析 10 条；Anubis 挑战识别', () => {
  const engine = getEngine('startpage');
  const parsed = engine.parse(fixture('startpage-results.html'), { url: 'https://www.startpage.com/sp/search?query=test' });
  assert.equal(parsed.challenge, false);
  assert.ok(parsed.results.length >= 8, `期望 >=8 条，实际 ${parsed.results.length}`);
  assertValidResults(parsed.results, 'startpage');
  assert.ok(parsed.results.some((r) => /wikipedia\.org/.test(r.url)));

  const challenge = engine.parse(fixture('startpage-challenge.html'));
  assert.equal(challenge.challenge, true);
  assert.equal(challenge.reason, 'anubis');
});

test('baidu：移动端点结果页解析（data-log.mu）；安全验证识别', () => {
  const engine = getEngine('baidu');
  const parsed = engine.parse(fixture('baidu-mobile-results.html.gz'), { url: 'https://m.baidu.com/s?word=deepseek+harness' });
  assert.equal(parsed.challenge, false);
  assert.ok(parsed.results.length >= 5, `期望 >=5 条，实际 ${parsed.results.length}`);
  assertValidResults(parsed.results, 'baidu');
  // 目标 URL 来自 data-log.mu，不是 m.baidu.com 中转
  assert.ok(parsed.results.every((r) => !r.url.includes('m.baidu.com')));
  assert.ok(parsed.results.some((r) => /qq\.com|163\.com|csdn\.net/.test(r.url)));

  const challenge = engine.parse(fixture('baidu-challenge.html'), { status: 200 });
  assert.equal(challenge.challenge, true);
  assert.equal(challenge.reason, 'captcha');
});

test('所有引擎：空输入不崩溃，返回 0 条', () => {
  for (const engine of ENGINES) {
    const parsed = engine.parse('', {});
    assert.equal(parsed.results.length, 0, `${engine.id} 空输入应有 0 条结果`);
    assert.equal(typeof parsed.challenge, 'boolean');
  }
});
