/**
 * search.test.mjs — 搜索编排离线单测（注入假 fetch/obscura，不联网）。
 *
 * 覆盖：URL 规范化去重、轮询合并截断、并发上限、API 优先、challenge/异常/0 结果
 * 时 Obscura 兜底、mode 三态、错误码（SEARCH_ALL_FAILED / SEARCH_BAD_QUERY /
 * SEARCH_UNKNOWN_ENGINE / SEARCH_BAD_MODE / ABORTED）与 diagnostics 形状。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { dedupeKey, mergeRoundRobin, normalizeUrl, runSearch } from '../src/search.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');

/**
 * @param {string} name
 * @returns {string}
 */
function fixture(name) {
  return readFileSync(path.join(FIXTURES, name)).toString('utf8');
}

const BING_HTML = fixture('bing-results.html');
const DDG_RESULTS_HTML = fixture('duckduckgo-results.html');
const DDG_CHALLENGE_HTML = fixture('duckduckgo-challenge.html');

/* ------------------------------------------------------------------ */
/* URL 规范化 / 去重 key                                               */
/* ------------------------------------------------------------------ */

test('normalizeUrl：去 utm_*/gclid/fbclid、去 fragment、相对路径补全', () => {
  assert.equal(
    normalizeUrl('https://example.com/a?utm_source=x&b=2&utm_medium=y&fbclid=z'),
    'https://example.com/a?b=2',
  );
  assert.equal(normalizeUrl('https://example.com/a?gclid=1&q=keep#frag'), 'https://example.com/a?q=keep');
  assert.equal(normalizeUrl('/p?utm_campaign=c', 'https://example.com/root/'), 'https://example.com/p');
  assert.equal(normalizeUrl('javascript:alert(1)'), null);
  assert.equal(normalizeUrl(''), null);
});

test('dedupeKey：忽略协议/www/尾斜杠/参数顺序/hash', () => {
  assert.equal(dedupeKey('https://www.Example.com/a/'), dedupeKey('http://example.com/a'));
  assert.equal(dedupeKey('https://example.com/a?x=1&y=2'), dedupeKey('https://example.com/a?y=2&x=1'));
  assert.notEqual(dedupeKey('https://example.com/a?x=1'), dedupeKey('https://example.com/a?x=2'));
});

/* ------------------------------------------------------------------ */
/* 轮询合并                                                            */
/* ------------------------------------------------------------------ */

test('mergeRoundRobin：按引擎顺序轮询、跨引擎去重、截断标记', () => {
  const perEngine = [
    {
      engine: 'bing',
      results: [
        { title: 'B1', url: 'https://a.example/1' },
        { title: 'B2', url: 'https://a.example/2' },
      ],
    },
    {
      engine: 'baidu',
      results: [
        { title: 'S1', url: 'https://b.example/1' },
        // 与 bing 第一条等价（www/utm 差异），应被去重
        { title: 'dup', url: 'https://www.a.example/1?utm_source=x' },
      ],
    },
  ];
  const merged = mergeRoundRobin(perEngine, 10);
  assert.deepEqual(
    merged.sources.map((s) => s.title),
    ['B1', 'S1', 'B2'],
  );
  assert.equal(merged.truncated, false);
  assert.deepEqual(
    merged.sources.map((s) => s.engine),
    ['bing', 'baidu', 'bing'],
  );

  const capped = mergeRoundRobin(perEngine, 2);
  assert.equal(capped.sources.length, 2);
  assert.equal(capped.truncated, true);
});

test('mergeRoundRobin：过滤无效标题/URL 与引擎自链', () => {
  const merged = mergeRoundRobin(
    [
      {
        engine: 'google',
        results: [
          { title: '', url: 'https://ok.example/' },
          { title: 'x', url: 'not-a-url' },
          { title: 'self', url: 'https://www.google.com/search?q=x' },
          { title: 'good', url: 'https://good.example/' },
        ],
      },
    ],
    10,
  );
  assert.deepEqual(
    merged.sources.map((s) => s.title),
    ['good'],
  );
});

/* ------------------------------------------------------------------ */
/* 假依赖                                                              */
/* ------------------------------------------------------------------ */

/**
 * 构造假 deps。默认 fetchText 按 URL 分流返回真实夹具。
 * @param {Record<string, any>} overrides
 */
function fakeDeps(overrides = {}) {
  const state = {
    fetchCalls: [],
    obscuraEvalCalls: [],
    obscuraFetchCalls: [],
  };
  const deps = {
    state,
    fetchText: async (url, options = {}) => {
      state.fetchCalls.push({ url, options });
      if (url.includes('bing.com')) {
        return { status: 200, url, headers: {}, body: BING_HTML, bytes: BING_HTML.length, truncated: false, elapsedMs: 1 };
      }
      if (url.includes('html.duckduckgo.com')) {
        return { status: 202, url, headers: {}, body: DDG_CHALLENGE_HTML, bytes: DDG_CHALLENGE_HTML.length, truncated: false, elapsedMs: 1 };
      }
      return { status: 200, url, headers: {}, body: '<html><body>no results</body></html>', bytes: 50, truncated: false, elapsedMs: 1 };
    },
    obscuraEval: async (url, expression, options = {}) => {
      state.obscuraEvalCalls.push({ url, expression, options });
      return {
        ok: true,
        value: [
          { title: 'DDG via Obscura', url: 'https://ddg.example/1', snippet: 'via eval' },
        ],
        raw: '[]',
        stderr: '',
        code: 0,
        elapsedMs: 1,
      };
    },
    obscuraFetch: async (url, options = {}) => {
      state.obscuraFetchCalls.push({ url, options });
      return { ok: true, code: 0, output: DDG_RESULTS_HTML, stderr: '', elapsedMs: 1, timedOut: false, truncated: false, aborted: false };
    },
    resolveObscuraPath: () => '/fake/obscura',
    now: () => Date.now(),
    ...overrides,
  };
  return deps;
}

/* ------------------------------------------------------------------ */
/* runSearch：API 优先                                                 */
/* ------------------------------------------------------------------ */

test('runSearch：直连可用时只走 api，返回合法 sources 与 diagnostics', async () => {
  const deps = fakeDeps();
  const result = await runSearch('deepseek harness', { engines: ['bing'], proxy: null, maxResults: 10, _deps: deps });
  assert.ok(result.sources.length >= 8);
  assert.ok(result.sources.every((s) => /^https?:\/\//.test(s.url) && s.title));
  assert.equal(result.truncated, false, '正好 maxResults 条时不应标记截断');
  assert.equal(deps.state.obscuraEvalCalls.length, 0, '直连成功不应调用 Obscura');
  assert.equal(deps.state.obscuraFetchCalls.length, 0);
  assert.equal(result.diagnostics.length, 1);
  const diag = result.diagnostics[0];
  assert.equal(diag.engine, 'bing');
  assert.equal(diag.path, 'api');
  assert.equal(diag.ok, true);
  assert.equal(diag.count, result.sources.length);
  assert.equal(diag.challenge, false);
  assert.equal(typeof diag.elapsedMs, 'number');
});

/* ------------------------------------------------------------------ */
/* runSearch：challenge / 0 结果 → Obscura 兜底                        */
/* ------------------------------------------------------------------ */

test('runSearch：DDG challenge → Obscura evalExpr 兜底并解跳转 URL', async () => {
  const deps = fakeDeps();
  const result = await runSearch('deepseek harness', {
    engines: ['duckduckgo'],
    proxy: 'http://127.0.0.1:1',
    maxResults: 5,
    _deps: deps,
  });
  assert.equal(deps.state.fetchCalls.length, 1);
  assert.equal(deps.state.obscuraEvalCalls.length, 1);
  assert.match(deps.state.obscuraEvalCalls[0].url, /html\.duckduckgo\.com/);
  // eval 返回的 uddg 跳转应被规范化成真实 URL 并保留
  assert.deepEqual(
    result.sources.map((s) => s.url),
    ['https://ddg.example/1'],
  );
  assert.equal(result.sources[0].engine, 'duckduckgo');
  assert.deepEqual(
    result.diagnostics.map((d) => `${d.engine}/${d.path}:${d.ok}`),
    ['duckduckgo/api:false', 'duckduckgo/obscura:true'],
  );
  assert.equal(result.diagnostics[0].challenge, true);
  assert.equal(result.diagnostics[1].count, 1);
});

test('runSearch：evalExpr 失败 → obscuraFetch dump html + parse 兜底', async () => {
  const deps = fakeDeps({
    obscuraEval: async () => ({ ok: false, value: null, raw: '', stderr: 'EVAL_CRASH', code: 1, elapsedMs: 1 }),
  });
  const result = await runSearch('deepseek harness', {
    engines: ['duckduckgo'],
    proxy: null,
    maxResults: 5,
    _deps: deps,
  });
  assert.equal(deps.state.obscuraFetchCalls.length, 1);
  assert.equal(deps.state.obscuraFetchCalls[0].options.dump, 'html');
  assert.ok(result.sources.length >= 5, 'dump html 后应解析出真实 DDG 结果');
  assert.equal(result.diagnostics.at(-1).path, 'obscura');
  assert.equal(result.diagnostics.at(-1).ok, true);
});

test('runSearch：obscura 关闭时不兜底，全部失败抛 SEARCH_ALL_FAILED', async () => {
  const deps = fakeDeps();
  await assert.rejects(
    runSearch('deepseek harness', {
      engines: ['duckduckgo'],
      obscura: { enabled: false },
      _deps: deps,
    }),
    (err) => {
      assert.equal(err.code, 'SEARCH_ALL_FAILED');
      assert.ok(Array.isArray(err.diagnostics));
      assert.equal(err.diagnostics.length, 1);
      assert.equal(err.diagnostics[0].challenge, true);
      return true;
    },
  );
  assert.equal(deps.state.obscuraEvalCalls.length, 0);
});

test('runSearch：Obscura 二进制不存在时诊断 OBSCURA_NOT_FOUND', async () => {
  const deps = fakeDeps({ resolveObscuraPath: () => null });
  await assert.rejects(
    runSearch('q', { engines: ['duckduckgo'], _deps: deps }),
    (err) => {
      assert.equal(err.code, 'SEARCH_ALL_FAILED');
      assert.equal(err.diagnostics[0].engine, 'duckduckgo');
      const obscuraDiag = err.diagnostics.find((d) => d.path === 'obscura');
      assert.ok(obscuraDiag, '应有一条 obscura 诊断');
      assert.equal(obscuraDiag.error, 'OBSCURA_NOT_FOUND');
      return true;
    },
  );
});

/* ------------------------------------------------------------------ */
/* mode                                                                */
/* ------------------------------------------------------------------ */

test("mode='api-only'：不调用 Obscura；mode='obscura-only'：不直连", async () => {
  const deps = fakeDeps();
  await assert.rejects(
    runSearch('deepseek harness', { engines: ['duckduckgo'], mode: 'api-only', _deps: deps }),
    (err) => err.code === 'SEARCH_ALL_FAILED',
  );
  assert.equal(deps.state.obscuraEvalCalls.length, 0);

  const deps2 = fakeDeps();
  const result = await runSearch('deepseek harness', { engines: ['bing'], mode: 'obscura-only', _deps: deps2 });
  assert.equal(deps2.state.fetchCalls.length, 0);
  assert.ok(deps2.state.obscuraEvalCalls.length === 1);
  assert.ok(result.sources.length >= 1);
  assert.ok(result.diagnostics.every((d) => d.path === 'obscura'));
});

/* ------------------------------------------------------------------ */
/* 参数与错误码                                                        */
/* ------------------------------------------------------------------ */

test('runSearch：空 query / 未知引擎 / 非法 mode 的稳定错误码', async () => {
  const deps = fakeDeps();
  await assert.rejects(runSearch('   ', { _deps: deps }), (err) => err.code === 'SEARCH_BAD_QUERY');
  await assert.rejects(
    runSearch('q', { engines: ['bing', 'nope'], _deps: deps }),
    (err) => err.code === 'SEARCH_UNKNOWN_ENGINE',
  );
  await assert.rejects(
    runSearch('q', { engines: ['bing'], mode: 'weird', _deps: deps }),
    (err) => err.code === 'SEARCH_BAD_MODE',
  );
});

test('runSearch：外部 abort → ABORTED', async () => {
  const deps = fakeDeps({
    fetchText: async () => {
      const err = new Error('aborted');
      err.code = 'ABORTED';
      throw err;
    },
  });
  await assert.rejects(
    runSearch('deepseek harness', { engines: ['bing'], _deps: deps }),
    (err) => err.code === 'ABORTED',
  );
});

/* ------------------------------------------------------------------ */
/* 并发 / 截断                                                         */
/* ------------------------------------------------------------------ */

test('runSearch：并发不超过 concurrency', async () => {
  let active = 0;
  let maxActive = 0;
  const deps = fakeDeps({
    fetchText: async (url) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 15));
      active -= 1;
      return { status: 200, url, headers: {}, body: '<html><body>none</body></html>', bytes: 10, truncated: false, elapsedMs: 15 };
    },
    // 都返回 1 条，避免 fallback 干扰并发上限
    obscuraEval: async () => ({ ok: true, value: [{ title: 'x', url: 'https://x.example/' }], raw: '', stderr: '', code: 0, elapsedMs: 1 }),
  });
  await assert.rejects(
    runSearch('q', {
      engines: ['bing', 'google', 'brave', 'mojeek', 'startpage'],
      mode: 'api-only',
      concurrency: 2,
      maxResults: 10,
      _deps: deps,
    }),
    (err) => err.code === 'SEARCH_ALL_FAILED',
  );
  assert.equal(maxActive, 2, '同时在飞的直连请求数应等于 concurrency');
});

test('runSearch：maxResults 截断与 truncated=true', async () => {
  const deps = fakeDeps({
    fetchText: async (url) => ({
      status: 200,
      url,
      headers: {},
      body: '<html><body>no results</body></html>',
      bytes: 10,
      truncated: false,
      elapsedMs: 1,
    }),
    obscuraEval: async (url) => ({
      ok: true,
      value: Array.from({ length: 6 }, (_, i) => ({ title: `R${i}`, url: `https://r${i}.example/` })),
      raw: '',
      stderr: '',
      code: 0,
      elapsedMs: 1,
    }),
  });
  const result = await runSearch('q', {
    engines: ['bing'],
    maxResults: 3,
    perEngineLimit: 6,
    _deps: deps,
  });
  assert.equal(result.sources.length, 3);
  assert.equal(result.truncated, true);
  assert.deepEqual(
    result.sources.map((s) => s.title),
    ['R0', 'R1', 'R2'],
  );
});

test('runSearch：eval 结果中的引擎自链/坏数据被过滤', async () => {
  const deps = fakeDeps({
    fetchText: async (url) => ({ status: 202, url, headers: {}, body: DDG_CHALLENGE_HTML, bytes: 1, truncated: false, elapsedMs: 1 }),
    obscuraEval: async () => ({
      ok: true,
      value: [
        { title: '', url: 'https://a.example/' },
        { title: 'self', url: 'https://html.duckduckgo.com/l/?uddg=x' },
        { title: 'ok', url: 'https://ok.example/z?utm_source=a' },
      ],
      raw: '',
      stderr: '',
      code: 0,
      elapsedMs: 1,
    }),
  });
  const result = await runSearch('q', { engines: ['duckduckgo'], maxResults: 5, _deps: deps });
  assert.deepEqual(
    result.sources.map((s) => s.title),
    ['ok'],
  );
  assert.equal(result.sources[0].url, 'https://ok.example/z');
});

test('runSearch：一个引擎失败不影响其他引擎结果', async () => {
  const deps = fakeDeps();
  const result = await runSearch('deepseek harness', {
    engines: ['google', 'bing'],
    maxResults: 10,
    _deps: deps,
  });
  assert.ok(result.sources.length >= 5, `期望 bing 至少 5 条，实际 ${result.sources.length}`);
  const googleDiag = result.diagnostics.filter((d) => d.engine === 'google');
  assert.ok(googleDiag.length >= 1);
  assert.ok(result.sources.some((s) => s.engine === 'bing'), 'bing 结果应保留');
  assert.ok(result.diagnostics.some((d) => d.engine === 'bing' && d.ok));
});

/* ------------------------------------------------------------------ */
/* deadline 总时长预算                                                 */
/* ------------------------------------------------------------------ */

/**
 * 构造“永远不返回、只在 abort 时 reject”的 Obscura 假实现。
 * @returns {(url: string, expression: string, options?: any) => Promise<any>}
 */
function hangingObscuraCall() {
  return (url, expression, options = {}) =>
    new Promise((resolve, reject) => {
      const signal = options.signal;
      if (!signal) return; // 无 signal 时故意挂起（由 deadline abort 结束）
      if (signal.aborted) {
        const err = new Error('aborted');
        err.code = 'ABORTED';
        reject(err);
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          const err = new Error('aborted');
          err.code = 'ABORTED';
          reject(err);
        },
        { once: true },
      );
    });
}

test('runSearch：deadline 到期返回部分结果并标记 deadlineExceeded', async () => {
  const deps = fakeDeps({
    fetchText: async (url) => {
      const isBing = url.includes('bing.com');
      return {
        status: isBing ? 200 : 202,
        url,
        headers: {},
        body: isBing ? BING_HTML : DDG_CHALLENGE_HTML,
        bytes: 100,
        truncated: false,
        elapsedMs: 1,
      };
    },
    obscuraEval: hangingObscuraCall(),
    obscuraFetch: async (url, options = {}) => {
      await hangingObscuraCall()(url, 'x', options);
      return { ok: false, output: '', stderr: 'x', code: null, elapsedMs: 1 };
    },
  });
  const started = Date.now();
  const result = await runSearch('deepseek harness', {
    engines: ['bing', 'duckduckgo'],
    maxResults: 10,
    deadlineMs: 200,
    concurrency: 2,
    _deps: deps,
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `deadline 应尽快返回，实际 ${elapsed}ms`);
  assert.equal(result.deadlineExceeded, true);
  assert.ok(result.sources.length >= 5, `应返回 bing 的部分结果，实际 ${result.sources.length}`);
  assert.ok(result.sources.every((s) => s.engine === 'bing'));
  const ddgObscura = result.diagnostics.find((d) => d.engine === 'duckduckgo' && d.path === 'obscura');
  assert.ok(ddgObscura);
  assert.equal(ddgObscura.error, 'DEADLINE');
});

test('runSearch：deadline 到期且 0 结果 → SEARCH_ALL_FAILED(deadlineExceeded)', async () => {
  const deps = fakeDeps({
    fetchText: async (url) => ({ status: 202, url, headers: {}, body: DDG_CHALLENGE_HTML, bytes: 10, truncated: false, elapsedMs: 1 }),
    obscuraEval: hangingObscuraCall(),
  });
  await assert.rejects(
    runSearch('deepseek harness', { engines: ['duckduckgo'], deadlineMs: 150, _deps: deps }),
    (err) => {
      assert.equal(err.code, 'SEARCH_ALL_FAILED');
      assert.equal(err.deadlineExceeded, true);
      assert.ok(err.diagnostics.some((d) => d.error === 'DEADLINE'));
      return true;
    },
  );
});

/* ------------------------------------------------------------------ */
/* Obscura blocked 归类 / 引擎级等待策略 / 重定向跳数                   */
/* ------------------------------------------------------------------ */

test('runSearch：Obscura 返回挑战页 → OBSCURA_BLOCKED 诊断（而非 EVAL_EMPTY）', async () => {
  const startpageChallenge = fixture('startpage-challenge.html');
  const deps = fakeDeps({
    fetchText: async (url) => ({ status: 200, url, headers: {}, body: '<html><body>no results</body></html>', bytes: 10, truncated: false, elapsedMs: 1 }),
    obscuraEval: async () => ({ ok: true, value: [], raw: '[]', stderr: '', code: 0, elapsedMs: 1 }),
    obscuraFetch: async () => ({
      ok: true,
      code: 0,
      output: startpageChallenge,
      stderr: '',
      elapsedMs: 1,
      timedOut: false,
      truncated: false,
      aborted: false,
    }),
  });
  await assert.rejects(
    runSearch('deepseek harness', { engines: ['startpage'], _deps: deps }),
    (err) => {
      assert.equal(err.code, 'SEARCH_ALL_FAILED');
      const diag = err.diagnostics.find((d) => d.path === 'obscura');
      assert.ok(diag, '应有 obscura 诊断');
      assert.match(diag.error, /^OBSCURA_BLOCKED: anubis/);
      assert.equal(diag.challenge, true);
      assert.equal(diag.blocked, true);
      return true;
    },
  );
});

test('runSearch：把引擎级 networkidle0 等待策略传给 Obscura', async () => {
  const deps = fakeDeps();
  await runSearch('deepseek harness', { engines: ['duckduckgo'], maxResults: 5, _deps: deps });
  assert.equal(deps.state.obscuraEvalCalls.length, 1);
  const options = deps.state.obscuraEvalCalls[0].options;
  assert.equal(options.waitUntil, 'networkidle0');
  assert.equal(options.waitSeconds, 1);
});

test('runSearch：直连请求带 maxRedirects=10（规避 cookie 重定向环）', async () => {
  const deps = fakeDeps();
  await runSearch('deepseek harness', { engines: ['bing'], _deps: deps });
  assert.equal(deps.state.fetchCalls[0].options.maxRedirects, 10);
});
