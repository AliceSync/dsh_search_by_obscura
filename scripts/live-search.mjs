#!/usr/bin/env node
/**
 * live-search.mjs — 9 引擎「直连 / 代理 / Obscura」三路径联网实测矩阵。
 *
 * 用法：
 *   node scripts/live-search.mjs
 *   node scripts/live-search.mjs --query="deepseek harness" --proxy=http://192.168.8.1:8889
 *   node scripts/live-search.mjs --engines=bing,so360,sogou --skip-runsearch
 *
 * 环境变量：SEARCH_QUERY / SEARCH_PROXY / OBSCURA_PATH / SEARCH_TIMEOUT_MS
 *
 * 输出：
 *   - 每个引擎每条路径的 status / count / challenge / error / elapsedMs 矩阵；
 *   - runSearch 端到端结果（合并条数、诊断、前几条 title/url/snippet 校验）；
 *   - 对前 3 条结果做真实可达性验证（HTTP GET，跟随重定向）；
 *   - 若传 `--save`，矩阵写入 scripts/live-matrix.json。
 *
 * 注意：本脚本会真实联网；离线单测不要调用它。
 */

import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { ENGINES, getEngine, selectEngines } from '../src/engines.js';
import { runSearch } from '../src/search.js';
import { fetchText } from '../src/proxy-fetch.js';
import { obscuraEval, obscuraFetch, resolveObscuraPath } from '../src/obscura.js';
import { absoluteUrl, cleanText, isEngineSelfUrl } from '../src/html.js';

const DEFAULT_PROXY = 'http://192.168.8.1:8889';
const DEFAULT_QUERY = 'deepseek harness';
const DEFAULT_TIMEOUT_MS = 15_000;
const OBSCURA_TIMEOUT_SECONDS = 30;

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------

/**
 * 解析 `--key=value` 形式参数。
 * @param {string[]} argv
 * @returns {Record<string, string|boolean>}
 */
function parseArgs(argv) {
  /** @type {Record<string, string|boolean>} */
  const out = {};
  for (const arg of argv) {
    const m = /^--([^=]+)(?:=(.*))?$/.exec(arg);
    if (!m) continue;
    out[m[1]] = m[2] === undefined ? true : m[2];
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const query = typeof args.query === 'string' ? args.query : process.env.SEARCH_QUERY || DEFAULT_QUERY;
const proxy = typeof args.proxy === 'string' ? args.proxy : process.env.SEARCH_PROXY ?? DEFAULT_PROXY;
const timeoutMs = Number(args.timeout) > 0 ? Number(args.timeout) : Number(process.env.SEARCH_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
const save = Boolean(args.save);
const skipRunSearch = Boolean(args['skip-runsearch']);
const obscuraPathArg = typeof args.obscura === 'string' ? args.obscura : process.env.OBSCURA_PATH;
const obscuraPath = resolveObscuraPath(obscuraPathArg);
const selected = selectEngines(Array.isArray(args.engines) ? args.engines : typeof args.engines === 'string' ? args.engines.split(',') : undefined);

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/**
 * @param {string} s
 * @param {number} width
 * @returns {string}
 */
function pad(s, width) {
  const text = String(s ?? '');
  // 中文按 2 列粗算
  let visible = 0;
  for (const ch of text) visible += /[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch) ? 2 : 1;
  return text + ' '.repeat(Math.max(0, width - visible));
}

/**
 * @param {Array<{title?:string,url?:string,snippet?:string}>} results
 * @param {string} engineId
 * @returns {{count:number, sample:Array<{title:string,url:string,snippet:string}>}}
 */
function validateResults(results, engineId) {
  const sample = [];
  for (const item of Array.isArray(results) ? results : []) {
    const title = cleanText(String(item && item.title ? item.title : ''));
    const url = absoluteUrl(String(item && item.url ? item.url : ''));
    const snippet = cleanText(String(item && item.snippet ? item.snippet : ''));
    if (!title || !url) continue;
    if (engineId && isEngineSelfUrl(url, engineId)) continue;
    sample.push({ title, url, snippet });
  }
  return { count: sample.length, sample };
}

/**
 * 单条矩阵行。
 * @param {string} engine
 * @param {string} pathName
 * @param {{status?:number, count:number, challenge:boolean|string, error?:string, elapsedMs:number, note?:string}} row
 */
function record(engine, pathName, row) {
  return {
    engine,
    path: pathName,
    status: Number.isFinite(row.status) ? row.status : null,
    count: row.count,
    challenge: row.challenge,
    error: row.error || '',
    elapsedMs: row.elapsedMs,
    ...(row.note ? { note: row.note } : {}),
  };
}

/**
 * 直连 / 代理路径：fetchText + parse。
 * @param {import('../src/engines.js').Engine} engine
 * @param {string|null} proxyUrl
 * @param {string} pathName
 */
async function runFetchPath(engine, proxyUrl, pathName) {
  const started = Date.now();
  const url = engine.buildUrl(query, 10);
  try {
    const response = await fetchText(url, {
      proxy: proxyUrl,
      timeoutMs,
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
    });
    const parsed = engine.parse(response.body, { url: response.url, status: response.status, headers: response.headers });
    const { count, sample } = validateResults(parsed.results, engine.id);
    return {
      row: record(engine.id, pathName, {
        status: response.status,
        count,
        challenge: parsed.challenge ? `yes(${parsed.reason || '?'})` : 'no',
        elapsedMs: Date.now() - started,
        note: response.url !== url ? `final=${response.url}` : '',
      }),
      sample,
    };
  } catch (err) {
    return {
      row: record(engine.id, pathName, {
        count: 0,
        challenge: '?',
        error: err && err.code ? `${err.code}: ${err.message}` : String(err && err.message ? err.message : err),
        elapsedMs: Date.now() - started,
      }),
      sample: [],
    };
  }
}

/**
 * Obscura 路径：优先 evalExpr，失败/为空再 dump html + parse。
 * @param {import('../src/engines.js').Engine} engine
 */
async function runObscuraPath(engine) {
  const started = Date.now();
  const url = engine.buildUrl(query, 10);
  const engineObscura = engine.obscura || {};
  const opts = {
    path: obscuraPath || undefined,
    proxy: proxy || undefined,
    stealth: true,
    timeoutSeconds: OBSCURA_TIMEOUT_SECONDS,
    // DDG/Startpage 需要等 JS 挑战完成（networkidle0），否则拿到的是 challenge 壳
    waitUntil: engineObscura.waitUntil || 'networkidle0',
    ...(Number.isFinite(engineObscura.waitSeconds) ? { waitSeconds: engineObscura.waitSeconds } : {}),
  };
  const errors = [];
  if (engine.obscura && engine.obscura.evalExpr) {
    try {
      const evaluated = await obscuraEval(url, engine.obscura.evalExpr, opts);
      if (evaluated.ok && Array.isArray(evaluated.value)) {
        const { count, sample } = validateResults(evaluated.value, engine.id);
        if (count > 0) {
          return {
            row: record(engine.id, 'obscura', {
              count,
              challenge: 'no',
              elapsedMs: Date.now() - started,
              note: 'evalExpr',
            }),
            sample,
          };
        }
        errors.push('evalExpr 返回 0 条');
      } else if (!evaluated.ok) {
        errors.push(evaluated.stderr ? `eval: ${evaluated.stderr.slice(0, 200)}` : 'eval 失败');
      }
    } catch (err) {
      errors.push(`eval 异常: ${err && err.message ? err.message : err}`);
    }
  }
  // 兜底：dump html + parse
  try {
    const dumped = await obscuraFetch(url, { ...opts, dump: 'html' });
    if (!dumped.ok) {
      return {
        row: record(engine.id, 'obscura', {
          count: 0,
          challenge: '?',
          error: `${errors.join('; ')}; dump: ${dumped.stderr || 'failed'}`.slice(0, 400),
          elapsedMs: Date.now() - started,
        }),
        sample: [],
      };
    }
    const parsed = engine.parse(dumped.output, { url, status: 200, headers: {} });
    const { count, sample } = validateResults(parsed.results, engine.id);
    return {
      row: record(engine.id, 'obscura', {
        count,
        challenge: parsed.challenge ? `yes(${parsed.reason || '?'})` : 'no',
        error: errors.join('; ').slice(0, 300),
        elapsedMs: Date.now() - started,
        note: 'dump+parse',
      }),
      sample,
    };
  } catch (err) {
    return {
      row: record(engine.id, 'obscura', {
        count: 0,
        challenge: '?',
        error: `${errors.join('; ')}; dump 异常: ${err && err.message ? err.message : err}`.slice(0, 400),
        elapsedMs: Date.now() - started,
      }),
      sample: [],
    };
  }
}

/**
 * 验证结果 URL 可跳转（GET，仅取前 200KB）。
 * @param {string} url
 * @returns {Promise<{url:string,status:number|null,ok:boolean,error?:string,elapsedMs:number}>}
 */
async function checkReachable(url) {
  const started = Date.now();
  try {
    const response = await fetchText(url, {
      proxy,
      timeoutMs: 15_000,
      maxBytes: 200_000,
      acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
    });
    return {
      url,
      status: response.status,
      ok: response.status >= 200 && response.status < 400,
      elapsedMs: Date.now() - started,
    };
  } catch (err) {
    return {
      url,
      status: null,
      ok: false,
      error: err && err.code ? `${err.code}: ${err.message}` : String(err && err.message ? err.message : err),
      elapsedMs: Date.now() - started,
    };
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function hr(title) {
  console.log('\n' + '='.repeat(100));
  console.log(title);
  console.log('='.repeat(100));
}

async function main() {
  hr('obscura-search live matrix');
  console.log(`query=${JSON.stringify(query)}  proxy=${proxy || '(direct)'}  timeoutMs=${timeoutMs}`);
  console.log(`obscura=${obscuraPath || '(NOT FOUND)'}  engines=${selected.map((e) => e.id).join(',')}`);

  /** @type {Array<Record<string, any>>} */
  const matrix = [];
  /** @type {Record<string, {direct?: any, proxy?: any, obscura?: any}>} */
  const samples = {};

  for (const engine of selected) {
    console.log(`\n--- ${engine.id} (${engine.label.zh}) ---`);
    const direct = await runFetchPath(engine, null, 'direct');
    matrix.push(direct.row);
    const proxied = await runFetchPath(engine, proxy || null, 'proxy');
    matrix.push(proxied.row);
    const ob = await runObscuraPath(engine);
    matrix.push(ob.row);
    samples[engine.id] = {
      direct: direct.sample.slice(0, 3),
      proxy: proxied.sample.slice(0, 3),
      obscura: ob.sample.slice(0, 3),
    };
    for (const row of [direct.row, proxied.row, ob.row]) {
      console.log(
        `  ${pad(row.path, 8)} status=${pad(row.status ?? '-', 5)} count=${pad(row.count, 3)} challenge=${pad(row.challenge, 12)} ${pad(row.elapsedMs + 'ms', 8)} ${row.error || ''} ${row.note || ''}`,
      );
    }
  }

  hr('矩阵（Markdown 用）');
  console.log('| engine | path | status | count | challenge | error | elapsedMs |');
  console.log('| --- | --- | --- | --- | --- | --- | --- |');
  for (const row of matrix) {
    console.log(
      `| ${row.engine} | ${row.path} | ${row.status ?? '-'} | ${row.count} | ${row.challenge} | ${(row.error || '').replace(/\|/g, '\\|') || '-'} | ${row.elapsedMs} |`,
    );
  }

  // 采样校验（title/url/snippet 非空）
  hr('结果样例与字段校验（非空 title/url；snippet 允许为空，统计非空率）');
  for (const engine of selected) {
    for (const pathName of ['direct', 'proxy', 'obscura']) {
      const list = samples[engine.id][pathName];
      if (!list || list.length === 0) continue;
      const snippetRate = list.filter((s) => s.snippet).length + '/' + list.length;
      console.log(`  ${engine.id}/${pathName}: n=${list.length} snippet=${snippetRate}`);
      for (const s of list.slice(0, 2)) console.log(`    - ${s.title.slice(0, 70)} | ${s.url.slice(0, 100)}`);
    }
  }

  // runSearch 端到端
  /** @type {any} */
  let searchResult = null;
  let searchError = null;
  if (!skipRunSearch) {
    hr('runSearch 端到端（mode=auto）');
    const started = Date.now();
    try {
      searchResult = await runSearch(query, {
        engines: selected.map((e) => e.id),
        maxResults: 10,
        proxy: proxy || null,
        mode: 'auto',
        concurrency: 3,
        timeoutMs: 12_000,
        deadlineMs: Number(args.deadline) > 0 ? Number(args.deadline) : 25_000,
        obscura: { path: obscuraPath || undefined, stealth: true, timeoutSeconds: OBSCURA_TIMEOUT_SECONDS },
      });
      console.log(
        `sources=${searchResult.sources.length} truncated=${searchResult.truncated} deadlineExceeded=${Boolean(searchResult.deadlineExceeded)} elapsedMs=${Date.now() - started}`,
      );
      console.log('diagnostics:');
      for (const d of searchResult.diagnostics) {
        console.log(
          `  ${pad(d.engine, 14)} ${pad(d.path, 8)} ok=${pad(String(d.ok), 5)} count=${pad(d.count, 3)} challenge=${pad(String(d.challenge), 5)} ${pad(d.elapsedMs + 'ms', 8)} ${d.error || ''}`,
        );
      }
      console.log('\nsources（前 10 条）:');
      for (const s of searchResult.sources) {
        const snippetOk = s.snippet ? 'snippet✓' : 'snippet✗';
        console.log(`  - [${s.engine}] ${s.title.slice(0, 70)} | ${snippetOk} | ${s.url.slice(0, 110)}`);
      }
      const invalid = searchResult.sources.filter((s) => !cleanText(s.title || '') || !absoluteUrl(s.url || ''));
      console.log(`字段校验: ${searchResult.sources.length - invalid.length}/${searchResult.sources.length} 条 title+url 有效`);
    } catch (err) {
      searchError = err;
      console.log(`runSearch 失败: ${err && err.code ? err.code : ''} ${err && err.message ? err.message : err}`);
      if (err && Array.isArray(err.diagnostics)) {
        for (const d of err.diagnostics) console.log(`  ${d.engine}/${d.path}: ${d.error || (d.challenge ? 'challenge' : '0 results')}`);
      }
    }
  }

  // 可达性验证
  hr('URL 可达性验证（runSearch 前 3 条，跟随重定向，取前 200KB）');
  const reachable = [];
  if (searchResult && searchResult.sources.length) {
    for (const source of searchResult.sources.slice(0, 3)) {
      const check = await checkReachable(source.url);
      reachable.push(check);
      console.log(`  ${check.ok ? 'OK ' : 'FAIL'} status=${check.status ?? '-'} ${check.elapsedMs}ms ${check.url.slice(0, 110)} ${check.error || ''}`);
    }
  } else {
    console.log('  （无 runSearch 结果，跳过）');
  }

  // 结论摘要
  hr('结论摘要');
  const byEngine = new Map(selected.map((e) => [e.id, { direct: null, proxy: null, obscura: null }]));
  for (const row of matrix) {
    const entry = byEngine.get(row.engine);
    if (!entry) continue;
    entry[row.path] = row;
  }
  const needObscura = [];
  const allFailed = [];
  const okDirect = [];
  const okProxy = [];
  for (const [id, entry] of byEngine) {
    const directOk = entry.direct && entry.direct.count > 0;
    const proxyOk = entry.proxy && entry.proxy.count > 0;
    const obOk = entry.obscura && entry.obscura.count > 0;
    if (entry.direct && entry.direct.count > 0) okDirect.push(id);
    if (entry.proxy && entry.proxy.count > 0) okProxy.push(id);
    if (!directOk && !proxyOk && obOk) needObscura.push(id);
    if (!directOk && !proxyOk && !obOk) allFailed.push(id);
  }
  console.log(`直连可用: ${okDirect.join(', ') || '(none)'}`);
  console.log(`代理可用: ${okProxy.join(', ') || '(none)'}`);
  console.log(`必须/只能走 Obscura: ${needObscura.join(', ') || '(none)'}`);
  console.log(`三路径全部失败: ${allFailed.join(', ') || '(none)'}`);
  if (searchError) console.log(`runSearch: FAIL ${searchError.code || ''} ${searchError.message || ''}`);
  else if (searchResult) console.log(`runSearch: OK sources=${searchResult.sources.length} truncated=${searchResult.truncated}`);

  if (save) {
    const outPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'live-matrix.json');
    writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          query,
          proxy,
          obscuraPath: obscuraPath || null,
          matrix,
          samples,
          summary: { okDirect, okProxy, needObscura, allFailed },
          runSearch: searchResult
            ? {
                sources: searchResult.sources,
                truncated: searchResult.truncated,
                deadlineExceeded: Boolean(searchResult.deadlineExceeded),
                diagnostics: searchResult.diagnostics,
              }
            : { error: searchError ? { code: searchError.code, message: searchError.message } : null },
          reachability: reachable,
        },
        null,
        2,
      ),
      'utf8',
    );
    console.log(`\n矩阵已保存: ${outPath}`);
  }
}

main().catch((err) => {
  console.error('live-search 未捕获错误:', err);
  process.exitCode = 1;
});
