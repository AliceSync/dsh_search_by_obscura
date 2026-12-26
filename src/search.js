/**
 * @file search.js — 多引擎搜索编排。
 *
 * 策略（mode='auto'，默认）：
 * 1. 按 `concurrency` 并发跑启用引擎（默认 3，引擎之间不无限并发，礼貌限速）；
 * 2. 每个引擎先直连 `fetchText(buildUrl)` → `engine.parse`（API/直连路径）；
 * 3. 若挑战页 / 异常 / 0 结果，且 Obscura 可用 → `obscuraEval(引擎URL, evalExpr)`，
 *    失败再 `obscuraFetch(..., {dump:'html'})` + `parse`；
 * 4. 合并：按 `engines` 顺序轮询取结果，规范化 URL（去 utm_* 等跟踪参数）去重，
 *    截断到 `maxResults`；`truncated` 表示是否有结果被截；
 * 5. 单引擎失败不影响整体；全部失败且 0 结果 → 抛 `SEARCH_ALL_FAILED`。
 *
 * 依赖：dev 共享区的 `../../net/src/proxy-fetch.js`、`../../net/src/obscura.js`
 * （最终插件会各自内嵌同名副本；本文件不硬编码任何本机绝对路径）。
 * 测试可通过 `options._deps` 注入假实现（离线单测用）。
 *
 * 零依赖（只 import 上述本地模块与 node: 之外的相对模块）；无顶层副作用。
 */

import { withBrowserRoute } from './browser-route.js';
import { fetchText } from './proxy-fetch.js';
import { obscuraEval, obscuraFetch, resolveObscuraPath } from './obscura.js';
import { ENGINE_IDS, selectEngines } from './engines.js';
import { absoluteUrl, cleanText, isEngineSelfUrl } from './html.js';

/* ------------------------------------------------------------------ */
/* 常量与默认值                                                        */
/* ------------------------------------------------------------------ */

export const DEFAULT_MAX_RESULTS = 10;
export const DEFAULT_CONCURRENCY = 3;
export const DEFAULT_TIMEOUT_MS = 12_000;
export const DEFAULT_OBSCURA_TIMEOUT_SECONDS = 30;
/**
 * 总时长预算（默认 25s）。到点后：中止所有在飞请求（AbortSignal 会杀掉
 * fetch socket / Obscura 子进程），用已完成引擎的部分结果合并返回，
 * 并在结果里带 `deadlineExceeded: true`。`0` 表示不启用预算。
 */
export const DEFAULT_DEADLINE_MS = 25_000;

/** 偏好英文结果页的引擎（其余中文引擎用 zh-CN）。 */
const ENGLISH_PREFERRED = new Set(['duckduckgo', 'google', 'brave', 'mojeek', 'startpage']);

/** 跟踪参数：规范化 URL 时剔除。 */
const TRACKING_PARAMS = new Set([
  'gclid',
  'dclid',
  'gbraid',
  'wbraid',
  'fbclid',
  'msclkid',
  'yclid',
  'mc_cid',
  'mc_eid',
  'igshid',
  'spm',
  'scm',
  'ref_src',
  'ref_url',
  '_trkparms',
  'trk',
  'trk_info',
  'share_token',
  'share_source',
  'vd_source',
  'srcid',
  'sxsrf',
  'ei',
  'si',
]);

/** 默认实现（可被 options._deps 覆盖）。 */
const DEFAULT_DEPS = Object.freeze({
  fetchText,
  obscuraEval,
  obscuraFetch,
  resolveObscuraPath,
  now: () => Date.now(),
});

/* ------------------------------------------------------------------ */
/* 错误                                                                */
/* ------------------------------------------------------------------ */

/**
 * 创建带稳定 code 的 Error。
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [extra]
 * @returns {Error & {code: string}}
 */
function codedError(code, message, extra = {}) {
  const err = /** @type {Error & {code: string}} */ (new Error(message));
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * 判断是否为调用方主动 abort。
 * @param {any} err
 * @returns {boolean}
 */
function isAbortError(err) {
  return Boolean(err) && (err.code === 'ABORTED' || err.name === 'AbortError' || err.code === 'SEARCH_ABORTED');
}

/**
 * 提取错误的稳定 code / message（用于 diagnostics.error）。
 * @param {any} err
 * @returns {string}
 */
function errorLabel(err) {
  if (!err) return 'UNKNOWN';
  const code = typeof err.code === 'string' && err.code ? err.code : '';
  const message = typeof err.message === 'string' ? err.message : String(err);
  if (code && message && !message.startsWith(code)) return `${code}: ${message}`;
  return code || message || 'UNKNOWN';
}

/* ------------------------------------------------------------------ */
/* Obscura 并发闸门（Obscura 是重量级子进程，默认串行更稳/更礼貌）      */
/* ------------------------------------------------------------------ */

/**
 * 创建一个带排队的异步信号量。`acquire(signal)` 返回 release 函数；
 * 排队期间 abort 会以 code=ABORTED 拒绝（供 deadline 中止）。
 * @param {number} limit
 * @returns {{limit:number, acquire:(signal?:AbortSignal)=>Promise<() => void>}}
 */
function createSemaphore(limit) {
  const width = Math.max(1, Math.floor(limit) || 1);
  let active = 0;
  /** @type {Array<{resolve:(release:()=>void)=>void, reject:(err:Error)=>void, signal?:AbortSignal, onAbort?:()=>void}>} */
  const queue = [];

  const makeRelease = () => {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = queue.shift();
      if (next) {
        if (next.signal && next.onAbort) next.signal.removeEventListener('abort', next.onAbort);
        next.resolve(makeRelease()); // 槽位直接转交，active 数量不变
      } else {
        active -= 1;
      }
    };
  };

  return {
    limit: width,
    acquire(signal) {
      if (active < width) {
        active += 1;
        return Promise.resolve(makeRelease());
      }
      return new Promise((resolve, reject) => {
        /** @type {any} */
        const entry = { resolve, reject, signal };
        const remove = () => {
          const index = queue.indexOf(entry);
          if (index !== -1) queue.splice(index, 1);
          const err = new Error('aborted while waiting for obscura slot');
          err.code = 'ABORTED';
          reject(err);
        };
        if (signal) {
          if (signal.aborted) return remove();
          entry.onAbort = remove;
          signal.addEventListener('abort', remove, { once: true });
        }
        queue.push(entry);
      });
    },
  };
}

/* ------------------------------------------------------------------ */
/* 总时长预算（deadline）                                              */
/* ------------------------------------------------------------------ */

/**
 * 距离 deadline 还剩多少毫秒（未启用预算时返回 Infinity）。
 * @param {object} cfg
 * @returns {number}
 */
function remainingMs(cfg) {
  if (!Number.isFinite(cfg.deadlineAt)) return Infinity;
  return cfg.deadlineAt - cfg.deps.now();
}

/**
 * 构造一条 “到点未执行/被中止” 的诊断记录。
 * @param {import('./engines.js').Engine} engine
 * @param {'api'|'obscura'} pathName
 * @param {number} [elapsedMs]
 * @returns {AttemptRecord}
 */
function deadlineRecord(engine, pathName, elapsedMs = 0) {
  return {
    engine: engine.id,
    path: pathName,
    ok: false,
    count: 0,
    challenge: false,
    error: 'DEADLINE',
    elapsedMs,
    results: [],
  };
}

/**
 * 是否为“到点中止”（区别于调用方主动 abort）。
 * @param {any} err
 * @param {object} cfg
 * @returns {boolean}
 */
function isDeadlineAbort(err, cfg) {
  return Boolean(cfg.deadlineState && cfg.deadlineState.exceeded) && isAbortError(err);
}

/* ------------------------------------------------------------------ */
/* URL 规范化与去重                                                    */
/* ------------------------------------------------------------------ */

/**
 * 是否为跟踪参数。
 * @param {string} name
 * @returns {boolean}
 */
function isTrackingParam(name) {
  const lower = name.toLowerCase();
  if (lower.startsWith('utm_')) return true;
  return TRACKING_PARAMS.has(lower);
}

/**
 * 规范化结果 URL：补全相对路径、去 fragment、剔除 utm_* 等跟踪参数。
 * 无效 URL 返回 null。
 * @param {string} raw
 * @param {string} [base]
 * @returns {string|null}
 */
export function normalizeUrl(raw, base) {
  const abs = absoluteUrl(raw, base);
  if (!abs) return null;
  let url;
  try {
    url = new URL(abs);
  } catch {
    return null;
  }
  const params = new URLSearchParams();
  for (const [key, value] of url.searchParams) {
    if (!isTrackingParam(key)) params.append(key, value);
  }
  const search = params.toString();
  url.hash = '';
  url.search = search;
  // 去掉空 ? 
  let href = url.href;
  if (href.endsWith('?')) href = href.slice(0, -1);
  return href;
}

/**
 * 计算去重 key：忽略协议、`www.`、尾斜杠、fragment 与查询参数顺序。
 * @param {string} url
 * @returns {string}
 */
export function dedupeKey(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let path = u.pathname || '/';
    if (path.length > 1) path = path.replace(/\/+$/, '');
    const pairs = [...u.searchParams].sort((a, b) => (a[0] === b[0] ? 0 : a[0] < b[0] ? -1 : 1));
    const search = new URLSearchParams(pairs).toString();
    return `${host}${path}${search ? '?' + search : ''}`;
  } catch {
    return String(url).toLowerCase();
  }
}

/* ------------------------------------------------------------------ */
/* 合并                                                                */
/* ------------------------------------------------------------------ */

/**
 * 轮询合并多引擎结果（按 engines 顺序逐条取，天然按引擎顺序交错）。
 *
 * @param {Array<{engine: string, results: Array<{title:string,url:string,snippet?:string}>}>} perEngine 按期望顺序排列
 * @param {number} maxResults
 * @returns {{sources: Array<{title:string,url:string,snippet?:string,engine?:string}>, truncated: boolean, total: number}}
 */
export function mergeRoundRobin(perEngine, maxResults) {
  const lists = perEngine.map((entry) => ({
    engine: entry.engine,
    results: Array.isArray(entry.results) ? entry.results : [],
  }));
  /** @type {Array<{title:string,url:string,snippet?:string,engine?:string}>} */
  const unique = [];
  const seen = new Set();
  let more = true;
  let round = 0;
  // 先按轮询顺序收集全部唯一候选，再截断，便于准确判断是否发生截断
  while (more) {
    more = false;
    for (const list of lists) {
      const item = list.results[round];
      if (!item) continue;
      more = true;
      const url = normalizeUrl(item.url);
      if (!url) continue;
      const title = cleanText(item.title || '');
      if (!title) continue;
      if (isEngineSelfUrl(url, list.engine)) continue;
      const key = dedupeKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      const snippet = cleanText(item.snippet || '');
      unique.push({ title, url, ...(snippet ? { snippet } : {}), engine: list.engine });
    }
    round += 1;
  }
  const total = unique.length;
  const sources = unique.slice(0, Math.max(0, maxResults));
  return { sources, truncated: total > sources.length, total };
}

/* ------------------------------------------------------------------ */
/* 并发执行                                                            */
/* ------------------------------------------------------------------ */

/**
 * 简单并发池：最多 `concurrency` 个 worker 同时消费 tasks。
 * worker 内部抛错会终止整体（abort/致命错误场景由调用方控制）。
 *
 * @template T, R
 * @param {T[]} items
 * @param {(item: T, index: number) => Promise<R>} worker
 * @param {number} concurrency
 * @param {{shouldStop?: () => boolean}} [opts]
 * @returns {Promise<R[]>}
 */
async function runPool(items, worker, concurrency, opts = {}) {
  const results = new Array(items.length);
  let next = 0;
  const width = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = [];
  for (let w = 0; w < width; w += 1) {
    runners.push(
      (async () => {
        for (;;) {
          if (opts.shouldStop && opts.shouldStop()) return;
          const index = next;
          next += 1;
          if (index >= items.length) return;
          results[index] = await worker(items[index], index);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

/* ------------------------------------------------------------------ */
/* 单引擎尝试                                                          */
/* ------------------------------------------------------------------ */

/**
 * @typedef {object} AttemptRecord
 * @property {string} engine
 * @property {'api'|'obscura'} path
 * @property {boolean} ok
 * @property {number} count
 * @property {boolean} challenge
 * @property {string} [error]
 * @property {number} elapsedMs
 * @property {string} [reason]
 * @property {number} [status]
 * @property {Array<{title:string,url:string,snippet?:string}>} results
 */

/**
 * 直连（API/HTTP）路径。
 * @param {import('./engines.js').Engine} engine
 * @param {string} query
 * @param {number} limit
 * @param {object} cfg 已归一化的运行配置
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<AttemptRecord>}
 */
async function attemptDirect(engine, query, limit, cfg, signal) {
  const started = cfg.now();
  const remaining = remainingMs(cfg);
  if (remaining !== Infinity && remaining <= 0) return deadlineRecord(engine, 'api');
  const url = engine.buildUrl(query, limit);
  const acceptLanguage = ENGLISH_PREFERRED.has(engine.id)
    ? 'en-US,en;q=0.9,zh-CN;q=0.8'
    : 'zh-CN,zh;q=0.9,en;q=0.8';
  const timeoutMs = remaining === Infinity ? cfg.timeoutMs : Math.max(300, Math.min(cfg.timeoutMs, remaining));
  try {
    const response = await cfg.deps.fetchText(url, {
      proxy: cfg.proxy,
      timeoutMs,
      // 部分中文引擎（如 360 桌面端点）会 302 到自身并 Set-Cookie；多给几跳，
      // 避免在无 cookie jar 的客户端里被误报 REDIRECT_ERROR。
      maxRedirects: 10,
      userAgent: cfg.userAgent,
      acceptLanguage,
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
      signal,
    });
    const parsed = engine.parse(response.body, { url: response.url, status: response.status, headers: response.headers });
    const limited = parsed.results.slice(0, limit);
    return {
      engine: engine.id,
      path: 'api',
      ok: !parsed.challenge && limited.length > 0,
      count: limited.length,
      challenge: Boolean(parsed.challenge),
      blocked: Boolean(parsed.challenge),
      reason: parsed.reason,
      status: response.status,
      elapsedMs: cfg.now() - started,
      results: parsed.challenge ? [] : limited,
    };
  } catch (err) {
    if (isDeadlineAbort(err, cfg)) return deadlineRecord(engine, 'api', cfg.now() - started);
    if (isAbortError(err)) throw err;
    return {
      engine: engine.id,
      path: 'api',
      ok: false,
      count: 0,
      challenge: false,
      error: errorLabel(err),
      elapsedMs: cfg.now() - started,
      results: [],
    };
  }
}

/**
 * 校验并清洗 Obscura evalExpr 返回的结果数组。
 * @param {any} value
 * @param {string} engineId
 * @returns {Array<{title:string,url:string,snippet?:string}>}
 */
function sanitizeEvalResults(value, engineId) {
  const raw = Array.isArray(value) ? value : Array.isArray(value?.results) ? value.results : null;
  if (!raw) return [];
  /** @type {Array<{title:string,url:string,snippet?:string}>} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const title = cleanText(String(item.title || ''));
    const url = normalizeUrl(String(item.url || ''));
    if (!title || !url) continue;
    if (isEngineSelfUrl(url, engineId)) continue;
    const key = dedupeKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    const snippet = cleanText(String(item.snippet || ''));
    out.push({ title, url, ...(snippet ? { snippet } : {}) });
  }
  return out;
}

/**
 * Obscura 路径（带全局并发闸门）：同一时刻最多 `cfg.obscura.concurrency` 个
 * Obscura 子进程在跑；排队期间到点 abort 会被归类为 DEADLINE。
 * @param {import('./engines.js').Engine} engine
 * @param {string} query
 * @param {number} limit
 * @param {object} cfg
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<AttemptRecord>}
 */
async function attemptObscura(engine, query, limit, cfg, signal) {
  if (!cfg.obscuraAvailable) return attemptObscuraUnlocked(engine, query, limit, cfg, signal);
  let release = null;
  try {
    release = await cfg.obscuraSem.acquire(signal);
  } catch (err) {
    if (isDeadlineAbort(err, cfg)) return deadlineRecord(engine, 'obscura');
    if (isAbortError(err)) throw err;
    throw err;
  }
  try {
    return await attemptObscuraUnlocked(engine, query, limit, cfg, signal);
  } finally {
    if (release) release();
  }
}

/**
 * Obscura 路径：优先 `evalExpr`，失败再 `dump:'html'` + parse。
 * @param {import('./engines.js').Engine} engine
 * @param {string} query
 * @param {number} limit
 * @param {object} cfg
 * @param {AbortSignal|undefined} signal
 * @returns {Promise<AttemptRecord>}
 */
async function attemptObscuraUnlocked(engine, query, limit, cfg, signal) {
  const started = cfg.now();
  const url = engine.buildUrl(query, limit);
  if (!cfg.obscuraAvailable) {
    return {
      engine: engine.id,
      path: 'obscura',
      ok: false,
      count: 0,
      challenge: false,
      blocked: false,
      error: 'OBSCURA_NOT_FOUND',
      elapsedMs: 0,
      results: [],
    };
  }
  const remaining = remainingMs(cfg);
  if (remaining !== Infinity && remaining <= 0) return deadlineRecord(engine, 'obscura');
  const engineObscura = engine.obscura || {};
  // 预算内收紧 Obscura 超时；AbortSignal 到点会杀子进程，所以只需保证不超过剩余预算。
  const engineTimeoutRaw = Number.isFinite(engineObscura.timeoutSeconds) && engineObscura.timeoutSeconds > 0
    ? engineObscura.timeoutSeconds
    : cfg.obscura.timeoutSeconds;
  const timeoutSeconds =
    remaining === Infinity ? engineTimeoutRaw : Math.max(1, Math.min(engineTimeoutRaw, Math.floor(remaining / 1000)));
  // 引擎可覆盖全局的等待策略（例如 DDG/Startpage 需要 networkidle0 等 JS/挑战完成）。
  const waitUntil = engineObscura.waitUntil || cfg.obscura.waitUntil;
  const waitSecondsRaw = Number.isFinite(engineObscura.waitSeconds) ? engineObscura.waitSeconds : cfg.obscura.waitSeconds;
  const waitSeconds = Number.isFinite(waitSecondsRaw)
    ? Math.min(waitSecondsRaw, Math.max(0, timeoutSeconds))
    : undefined;
  const baseOptions = {
    path: cfg.obscura.path || undefined,
    stealth: cfg.obscura.stealth !== false,
    timeoutSeconds,
    waitUntil,
    waitSeconds,
    userAgent: cfg.userAgent,
    signal,
  };

  return withBrowserRoute(url, cfg.proxy, (transport) =>
    runBrowserAttempts(engine, url, limit, cfg, started, { ...baseOptions, ...transport }));
}

async function runBrowserAttempts(engine, url, limit, cfg, started, baseOptions) {
  const { signal, timeoutSeconds } = baseOptions;
  const errors = [];
  const evalExpr = engine.obscura?.evalExpr;
  if (evalExpr) {
    try {
      const evaluated = await cfg.deps.obscuraEval(url, evalExpr, baseOptions);
      if (cfg.deadlineState && cfg.deadlineState.exceeded) {
        return deadlineRecord(engine, 'obscura', cfg.now() - started);
      }
      if (evaluated && evaluated.ok && !evaluated.timedOut) {
        const results = sanitizeEvalResults(evaluated.value, engine.id).slice(0, limit);
        if (results.length > 0) {
          return {
            engine: engine.id,
            path: 'obscura',
            ok: true,
            count: results.length,
            challenge: false,
            blocked: false,
            elapsedMs: cfg.now() - started,
            results,
          };
        }
        errors.push('eval 返回 0 条');
      } else if (evaluated && evaluated.timedOut) {
        // 页面/挑战在超时内没完成：再 dump 一次同样会慢，直接按超时返回
        return {
          engine: engine.id,
          path: 'obscura',
          ok: false,
          count: 0,
          challenge: false,
          blocked: false,
          error: `OBSCURA_TIMEOUT: eval 超过 ${timeoutSeconds}s`,
          elapsedMs: cfg.now() - started,
          results: [],
        };
      } else {
        errors.push(evaluated && evaluated.stderr ? `eval 失败: ${evaluated.stderr}` : 'eval 失败');
      }
    } catch (err) {
      if (isDeadlineAbort(err, cfg)) return deadlineRecord(engine, 'obscura', cfg.now() - started);
      if (isAbortError(err)) throw err;
      errors.push(`eval 异常: ${errorLabel(err)}`);
    }
  }
  if (cfg.deadlineState && cfg.deadlineState.exceeded) {
    return deadlineRecord(engine, 'obscura', cfg.now() - started);
  }

  // 兜底：dump HTML 后用 parse 再解析一次（同时用于确认页面是否被反爬拦截）
  try {
    const dumped = await cfg.deps.obscuraFetch(url, { ...baseOptions, dump: 'html' });
    if (cfg.deadlineState && cfg.deadlineState.exceeded) {
      return deadlineRecord(engine, 'obscura', cfg.now() - started);
    }
    if (dumped && dumped.ok && dumped.output) {
      const parsed = engine.parse(dumped.output, { url, status: 200, headers: {} });
      const results = parsed.results.slice(0, limit);
      if (results.length > 0) {
        return {
          engine: engine.id,
          path: 'obscura',
          ok: true,
          count: results.length,
          challenge: false,
          blocked: false,
          error: errors.length ? errors.join('; ') : undefined,
          elapsedMs: cfg.now() - started,
          results,
        };
      }
      if (parsed.challenge) {
        // 明确归类为“被反爬拦截”，不要用 EVAL_EMPTY 这种误导性错误
        return {
          engine: engine.id,
          path: 'obscura',
          ok: false,
          count: 0,
          challenge: true,
          blocked: true,
          reason: parsed.reason || 'challenge',
          error: `OBSCURA_BLOCKED: ${parsed.reason || 'challenge'}${errors.length ? '; ' + errors.join('; ') : ''}`,
          elapsedMs: cfg.now() - started,
          results: [],
        };
      }
      return {
        engine: engine.id,
        path: 'obscura',
        ok: false,
        count: 0,
        challenge: false,
        blocked: false,
        error: `OBSCURA_EMPTY${errors.length ? '; ' + errors.join('; ') : ''}`,
        elapsedMs: cfg.now() - started,
        results: [],
      };
    }
    errors.push(dumped && dumped.stderr ? `dump 失败: ${dumped.stderr}` : 'dump 失败');
  } catch (err) {
    if (isDeadlineAbort(err, cfg)) return deadlineRecord(engine, 'obscura', cfg.now() - started);
    if (isAbortError(err)) throw err;
    errors.push(`dump 异常: ${errorLabel(err)}`);
  }

  return {
    engine: engine.id,
    path: 'obscura',
    ok: false,
    count: 0,
    challenge: false,
    blocked: false,
    error: `OBSCURA_FAILED: ${errors.join('; ') || 'unknown'}`,
    elapsedMs: cfg.now() - started,
    results: [],
  };
}

/* ------------------------------------------------------------------ */
/* 选项归一化                                                          */
/* ------------------------------------------------------------------ */

/**
 * 归一化 runSearch 的 options。
 * @param {Record<string, any>} options
 * @param {Record<string, any>} deps
 * @returns {object}
 */
function normalizeOptions(options, deps) {
  const raw = options && typeof options === 'object' ? options : {};
  const maxResults = Number.isFinite(raw.maxResults) && raw.maxResults > 0 ? Math.floor(raw.maxResults) : DEFAULT_MAX_RESULTS;
  const engines = selectEngines(raw.engines);
  if (engines.length === 0) {
    throw codedError('SEARCH_DISABLED', 'Select and save a search engine in the Obscura search plugin before searching.');
  }
  const perEngineLimit =
    Number.isFinite(raw.perEngineLimit) && raw.perEngineLimit > 0
      ? Math.floor(raw.perEngineLimit)
      : Math.max(5, Math.ceil(maxResults / Math.max(1, engines.length)));
  const mode = raw.mode || 'auto';
  if (mode !== 'auto' && mode !== 'api-only' && mode !== 'obscura-only') {
    throw codedError('SEARCH_BAD_MODE', `mode 必须是 auto | api-only | obscura-only，收到: ${mode}`);
  }
  const concurrency =
    Number.isFinite(raw.concurrency) && raw.concurrency > 0 ? Math.floor(raw.concurrency) : DEFAULT_CONCURRENCY;
  const obscuraRaw = raw.obscura && typeof raw.obscura === 'object' ? raw.obscura : {};
  return {
    engines,
    maxResults,
    perEngineLimit,
    mode,
    concurrency,
    proxy: typeof raw.proxy === 'string' && raw.proxy.trim() ? raw.proxy.trim() : raw.proxy ?? null,
    timeoutMs: Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? Math.floor(raw.timeoutMs) : DEFAULT_TIMEOUT_MS,
    deadlineMs:
      raw.deadlineMs === 0
        ? 0
        : Number.isFinite(raw.deadlineMs) && raw.deadlineMs > 0
          ? Math.floor(raw.deadlineMs)
          : DEFAULT_DEADLINE_MS,
    userAgent: typeof raw.userAgent === 'string' && raw.userAgent ? raw.userAgent : undefined,
    obscura: {
      path: typeof obscuraRaw.path === 'string' && obscuraRaw.path ? obscuraRaw.path : undefined,
      stealth: obscuraRaw.stealth !== false,
      enabled: obscuraRaw.enabled !== false,
      timeoutSeconds:
        Number.isFinite(obscuraRaw.timeoutSeconds) && obscuraRaw.timeoutSeconds > 0
          ? Math.floor(obscuraRaw.timeoutSeconds)
          : DEFAULT_OBSCURA_TIMEOUT_SECONDS,
      waitUntil: typeof obscuraRaw.waitUntil === 'string' && obscuraRaw.waitUntil ? obscuraRaw.waitUntil : undefined,
      waitSeconds: Number.isFinite(obscuraRaw.waitSeconds) && obscuraRaw.waitSeconds >= 0 ? obscuraRaw.waitSeconds : undefined,
      // Obscura 子进程并发数：默认 2。Obscura 是重量级浏览器进程，开太多会互相抢
      // CPU/带宽并更容易触发反爬；2 足以让 DDG 与 Startpage 在总预算内并行完成。
      concurrency:
        Number.isFinite(obscuraRaw.concurrency) && obscuraRaw.concurrency > 0 ? Math.floor(obscuraRaw.concurrency) : 2,
    },
    deps: {
      ...DEFAULT_DEPS,
      ...(deps && typeof deps === 'object' ? deps : {}),
    },
    now: () => (deps && typeof deps.now === 'function' ? deps.now() : Date.now()),
  };
}

/**
 * 检查 Obscura 是否可用。
 * @param {object} cfg
 * @returns {boolean}
 */
function detectObscuraAvailable(cfg) {
  if (cfg.mode === 'api-only' || cfg.obscura.enabled === false) return false;
  try {
    const resolved = cfg.deps.resolveObscuraPath(cfg.obscura.path);
    if (resolved) {
      cfg.obscura.path = resolved;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* 主入口                                                              */
/* ------------------------------------------------------------------ */

/**
 * 执行一次多引擎搜索。
 *
 * @param {string} query 搜索词（非空）
 * @param {object} [options]
 * @param {string[]} [options.engines] 启用的引擎 id（有序）。未选择时拒绝搜索。
 * @param {number} [options.maxResults=10] 最终返回条数上限
 * @param {number} [options.perEngineLimit] 每引擎抓取条数，默认 max(5, ceil(maxResults/引擎数))
 * @param {string|null} [options.proxy] HTTP 代理；空=直连
 * @param {'auto'|'api-only'|'obscura-only'} [options.mode='auto']
 * @param {{path?:string,stealth?:boolean,timeoutSeconds?:number,enabled?:boolean,waitUntil?:string,waitSeconds?:number}} [options.obscura]
 * @param {number} [options.timeoutMs=12000] 单引擎直连超时
 * @param {string} [options.userAgent]
 * @param {number} [options.concurrency=3]
 * @param {number} [options.deadlineMs=25000] 总时长预算；到点中止在飞请求并返回已完成引擎的部分结果
 * @param {Record<string, any>} [options._deps] 测试注入（fetchText/obscuraEval/obscuraFetch/resolveObscuraPath/now）
 * @param {AbortSignal} [signal]
 * @returns {Promise<{sources: Array<{title:string,url:string,snippet?:string,engine?:string}>, truncated: boolean, deadlineExceeded?: boolean, diagnostics: AttemptRecord[]}>}
 * @throws {Error & {code:string}} SEARCH_DISABLED / SEARCH_BAD_QUERY / SEARCH_UNKNOWN_ENGINE / SEARCH_BAD_MODE / SEARCH_ALL_FAILED / ABORTED
 */
export async function runSearch(query, options = {}, signal) {
  const text = typeof query === 'string' ? query.trim() : '';
  if (!text) {
    throw codedError('SEARCH_BAD_QUERY', 'query 不能为空');
  }
  if (signal && signal.aborted) {
    throw codedError('ABORTED', '搜索在开始前被取消');
  }
  const deps = options && typeof options === 'object' ? options._deps : undefined;
  const cfg = normalizeOptions(options, deps);
  cfg.obscuraAvailable = detectObscuraAvailable(cfg);
  cfg.deadlineAt = cfg.deadlineMs > 0 ? cfg.deps.now() + cfg.deadlineMs : Infinity;
  cfg.deadlineState = { exceeded: false };
  cfg.obscuraSem = createSemaphore(cfg.obscura.concurrency);

  // 内部 AbortController：统一“调用方取消”和“总时长预算到点”两条中止路径。
  const controller = new AbortController();
  const internalSignal = controller.signal;
  let callerAborted = false;
  let deadlineTimer = null;
  const onCallerAbort = () => {
    callerAborted = true;
    if (!internalSignal.aborted) controller.abort();
  };
  if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });
  if (cfg.deadlineMs > 0) {
    deadlineTimer = setTimeout(() => {
      cfg.deadlineState.exceeded = true;
      if (!internalSignal.aborted) controller.abort();
    }, cfg.deadlineMs);
    // 保持事件循环存活，直到搜索结束或 deadline 触发；finally 中会 clearTimeout。
    // （若 unref，Node 20/22 的测试运行器可能在裸 Promise 场景提前退出。）
  }

  try {
    return await runSearchInner(text, cfg, internalSignal, () => callerAborted);
  } catch (err) {
    if (isAbortError(err) && callerAborted) {
      throw codedError('ABORTED', '搜索被取消', { diagnostics: [] });
    }
    throw err;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * runSearch 的主体（已设置好 deadline/abort 基础设施）。
 * @param {string} text
 * @param {object} cfg
 * @param {AbortSignal} signal 内部 signal（含 deadline 中止）
 * @param {() => boolean} isCallerAborted
 */
async function runSearchInner(text, cfg, signal, isCallerAborted) {
  const engineIds = cfg.engines.map((e) => e.id);
  /** @type {Map<string, AttemptRecord[]>} */
  const attemptsByEngine = new Map(engineIds.map((id) => [id, []]));
  /** @type {Map<string, Array<{title:string,url:string,snippet?:string}>>} */
  const resultsByEngine = new Map(engineIds.map((id) => [id, []]));
  const diagnosticsOf = (id) => attemptsByEngine.get(id);

  // 执行顺序按引擎的 obscuraPriority 降序（稳定排序）：让 Obscura 有机会成功的引擎
  // （如 DDG/Startpage）尽早开始直连+兜底；合并顺序仍严格按 cfg.engines。
  const schedule = cfg.engines
    .map((engine, index) => ({ engine, index }))
    .sort((a, b) => {
      const pa = a.engine.obscura && Number.isFinite(a.engine.obscura.obscuraPriority) ? a.engine.obscura.obscuraPriority : 50;
      const pb = b.engine.obscura && Number.isFinite(b.engine.obscura.obscuraPriority) ? b.engine.obscura.obscuraPriority : 50;
      return pb - pa || a.index - b.index;
    })
    .map((entry) => entry.engine);

  // 两把独立的闸门：直连请求限制 `concurrency`，Obscura 子进程限制 `obscura.concurrency`。
  // 引擎级流水线：直连结束就立刻决定是否兜底，Obscura 排队不会占用直连槽位，
  // 避免“慢 Obscura 饿死其它引擎直连”的调度问题。
  const directSem = createSemaphore(cfg.concurrency);

  /**
   * 获取闸门；到点 abort 时返回 null（调用方记录 DEADLINE）。
   * @param {{acquire:(signal?:AbortSignal)=>Promise<() => void>}} sem
   * @param {string} engineId
   * @param {'api'|'obscura'} pathName
   * @returns {Promise<(() => void)|null>}
   */
  const acquireSlot = async (sem, engineId, pathName) => {
    try {
      return await sem.acquire(signal);
    } catch (err) {
      if (isDeadlineAbort(err, cfg)) {
        diagnosticsOf(engineId).push(deadlineRecord({ id: engineId }, pathName));
        return null;
      }
      if (isAbortError(err)) throw err;
      throw err;
    }
  };

  const engineTasks = schedule.map(async (engine) => {
    let directRecord = null;
    let fallbackRecord = null;
    if (cfg.mode !== 'obscura-only') {
      const release = await acquireSlot(directSem, engine.id, 'api');
      if (!release) {
        return { engine: engine.id, results: [] };
      }
      try {
        directRecord = await attemptDirect(engine, text, cfg.perEngineLimit, cfg, signal);
      } finally {
        release();
      }
      diagnosticsOf(engine.id).push(directRecord);
      if (directRecord.results.length > 0) resultsByEngine.set(engine.id, directRecord.results);
    }

    const needFallback =
      cfg.mode === 'obscura-only'
        ? true
        : cfg.mode === 'auto' &&
          directRecord !== null &&
          Boolean(directRecord.error || directRecord.challenge || directRecord.results.length === 0);
    const canAttemptObscura = cfg.obscuraAvailable || cfg.obscura.enabled !== false;
    if (needFallback && canAttemptObscura) {
      fallbackRecord = await attemptObscura(engine, text, cfg.perEngineLimit, cfg, signal);
      diagnosticsOf(engine.id).push(fallbackRecord);
      if (fallbackRecord.results.length > 0 && resultsByEngine.get(engine.id).length === 0) {
        resultsByEngine.set(engine.id, fallbackRecord.results);
      }
    }
    return { engine: engine.id, results: resultsByEngine.get(engine.id) };
  });

  const settled = await Promise.allSettled(engineTasks);
  const rejected = settled.find((entry) => entry.status === 'rejected');
  if (rejected) {
    const err = rejected.reason;
    if (isAbortError(err) && !(cfg.deadlineState.exceeded && !isCallerAborted())) {
      throw codedError('ABORTED', '搜索被取消', {
        diagnostics: flattenDiagnostics(attemptsByEngine, engineIds),
      });
    }
    if (!isAbortError(err)) throw err;
  }

  const diagnostics = flattenDiagnostics(attemptsByEngine, engineIds);
  const perEngine = cfg.engines.map((engine) => ({ engine: engine.id, results: resultsByEngine.get(engine.id) || [] }));
  const merged = mergeRoundRobin(perEngine, cfg.maxResults);
  const deadlineExceeded = Boolean(cfg.deadlineState.exceeded);

  if (merged.sources.length === 0) {
    const details = diagnostics
      .map((d) => `${d.engine}/${d.path}: ${d.error || (d.challenge ? `challenge(${d.reason || '?'})` : '0 results')}`)
      .join('; ');
    const hasAnySuccess = diagnostics.some((d) => d.ok);
    throw codedError(
      'SEARCH_ALL_FAILED',
      `所有搜索引擎均失败（0 结果）${deadlineExceeded ? '，且已到总时长预算' : ''}${hasAnySuccess ? '（成功引擎均为 0 条）' : ''}: ${details}`,
      { diagnostics, deadlineExceeded },
    );
  }

  return {
    sources: merged.sources,
    truncated: merged.truncated,
    diagnostics,
    deadlineExceeded,
  };
}

/**
 * 按 engines 顺序展开 diagnostics（去重同引擎多次尝试）。
 * @param {Map<string, AttemptRecord[]>} attemptsByEngine
 * @param {string[]} engineIds
 * @returns {AttemptRecord[]}
 */
function flattenDiagnostics(attemptsByEngine, engineIds) {
  const out = [];
  for (const id of engineIds) {
    const list = attemptsByEngine.get(id) || [];
    for (const record of list) {
      out.push({
        engine: record.engine,
        path: record.path,
        ok: record.ok,
        count: record.count,
        challenge: record.challenge,
        ...(record.blocked ? { blocked: true } : {}),
        ...(record.error ? { error: record.error } : {}),
        ...(record.reason ? { reason: record.reason } : {}),
        ...(Number.isFinite(record.status) ? { status: record.status } : {}),
        elapsedMs: record.elapsedMs,
      });
    }
  }
  return out;
}

/** 全部内置引擎 id（便于调用方做 UI 默认值）。 */
export { ENGINE_IDS };
