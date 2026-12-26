/**
 * obscura.js — Obscura 官方 CLI（v0.2.8）的零依赖封装。
 *
 * 职责：为 obscura-search / obscura-reader 提供“找二进制 → 跑子进程 → 结构化结果”的
 * 统一能力：resolveObscuraPath / obscuraVersion / obscuraFetch / obscuraEval。
 *
 * 安全与约束：
 * - 只使用 `node:` 内置模块；纯 ESM；import 时无副作用（不 spawn / 不读文件）。
 * - 一律用 child_process.spawn 的**数组参数**，绝不拼接 shell 字符串、绝不 `shell: true`。
 * - 超时/abort 时先 SIGTERM，1s 后仍未退出则 SIGKILL；Promise 只结算一次并清理 timer/监听器。
 * - stdout 超过 maxBytes 后停止累积但继续 drain，避免子进程写满管道死锁。
 * - 找不到二进制返回结构化失败（ok:false, stderr:'OBSCURA_NOT_FOUND'），不抛错。
 */

import { CLEAR_PROXY_ENV } from './browser-route.js';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';

// ---------------------------------------------------------------------------
// 公开常量
// ---------------------------------------------------------------------------

/**
 * 默认候选路径（只读）。`~` 会展开为当前用户 HOME。
 * 解析顺序为：显式 path → OBSCURA_PATH → OBSCURA_BIN → PATH → 这些候选 →
 * 最后再尝试 `$HOME/.local/bin/obscura`。
 */
export const DEFAULT_OBSCURA_CANDIDATES = Object.freeze([
  '~/.local/bin/obscura',
  '/usr/local/bin/obscura',
  '/usr/bin/obscura',
  '/opt/obscura/obscura',
  '/opt/obscura/bin/obscura',
]);

/** 找不到二进制时写入 stderr 的哨兵字符串。 */
export const OBSCURA_NOT_FOUND = 'OBSCURA_NOT_FOUND';

const DEFAULT_VERSION_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_BYTES = 4_000_000;
const STDERR_LIMIT_BYTES = 256 * 1024;
/** SIGTERM 之后等待多少毫秒再 SIGKILL。 */
const KILL_GRACE_MS = 1_000;

// ---------------------------------------------------------------------------
// 路径解析
// ---------------------------------------------------------------------------

/**
 * 展开 `~` / `~/...`。
 * @param {string} input
 * @returns {string}
 */
function expandHome(input) {
  if (input === '~') return os.homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

/**
 * 判断给定路径是否是可执行普通文件。
 * @param {string} candidate
 * @returns {string|null} 绝对路径或 null
 */
function isExecutableFile(candidate) {
  if (!candidate) return null;
  const resolved = path.resolve(candidate);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return null;
    fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    return null;
  }
}

/**
 * 在 PATH 中查找可执行文件（零依赖，按 path.delimiter 拆分）。
 * @param {string} name
 * @returns {string|null}
 */
function findOnPath(name) {
  const pathValue = process.env.PATH || '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : [''];
  for (const dir of dirs) {
    for (const ext of extensions) {
      const found = isExecutableFile(path.join(dir, name + ext));
      if (found) return found;
    }
  }
  return null;
}

/**
 * 解析 Obscura 可执行文件路径。返回绝对路径，找不到或不可执行时返回 null。
 *
 * 顺序：explicitPath（去空白，支持 `~`、相对路径、纯命令名走 PATH）→
 *       env.OBSCURA_PATH → env.OBSCURA_BIN → PATH 中的 obscura →
 *       DEFAULT_OBSCURA_CANDIDATES → 最后 $HOME/.local/bin/obscura。
 *
 * @param {string|undefined|null} [explicitPath]
 * @returns {string|null}
 */
export function resolveObscuraPath(explicitPath) {
  /** @type {Array<string|undefined|null>} */
  const directCandidates = [explicitPath, process.env.OBSCURA_PATH, process.env.OBSCURA_BIN];
  for (const raw of directCandidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes('/') || trimmed.includes('\\')) {
      const found = isExecutableFile(expandHome(trimmed));
      if (found) return found;
    } else {
      // 纯命令名：先按 PATH 查找，再尝试当前目录（显式相对路径的常见写法）
      const onPath = findOnPath(trimmed);
      if (onPath) return onPath;
      const local = isExecutableFile(trimmed);
      if (local) return local;
    }
  }

  const onPath = findOnPath('obscura');
  if (onPath) return onPath;

  for (const template of DEFAULT_OBSCURA_CANDIDATES) {
    const found = isExecutableFile(expandHome(template));
    if (found) return found;
  }

  return isExecutableFile(path.join(os.homedir(), '.local', 'bin', 'obscura'));
}

// ---------------------------------------------------------------------------
// 子进程执行
// ---------------------------------------------------------------------------

/**
 * @typedef {object} ProcessResult
 * @property {number|null} code      退出码
 * @property {string|null} signal    终止信号
 * @property {string} stdout         标准输出（已按 maxBytes 截断）
 * @property {string} stderr         标准错误（最多 256KiB）
 * @property {number} elapsedMs
 * @property {boolean} timedOut      是否因超时被强杀
 * @property {boolean} aborted       是否因 AbortSignal 被强杀
 * @property {boolean} truncated     stdout 是否因超过 maxBytes 被截断
 * @property {Error|null} spawnError spawn 阶段错误（ENOENT/EACCES 等）
 */

/**
 * 安全运行一个子进程：数组参数、无 shell、超时与 abort 的 SIGTERM→SIGKILL 升级。
 *
 * @param {string} command 可执行文件绝对路径
 * @param {string[]} args 参数数组（原样传给 spawn）
 * @param {{timeoutMs?: number, signal?: AbortSignal|null, maxBytes?: number, env?: Record<string,string>|null, cwd?: string}} [options]
 * @returns {Promise<ProcessResult>}
 */
function runProcess(command, args, options = {}) {
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : 0;
  const maxBytes =
    Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_MAX_BYTES;
  const signal = options.signal || null;
  const env = { ...process.env, ...options.env, ...CLEAR_PROXY_ENV };
  const cwd = options.cwd;

  return new Promise((resolve) => {
    const start = Date.now();
    /** @type {import('node:child_process').ChildProcessWithoutNullStreams|null} */
    let child = null;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    /** @type {Buffer[]} */
    const stdoutChunks = [];
    /** @type {Buffer[]} */
    const stderrChunks = [];

    /** @type {NodeJS.Timeout|null} */
    let hardKillTimer = null;
    /** @type {NodeJS.Timeout|null} */
    let mainTimer = null;

    /** 先 SIGTERM，1s 后仍存活则 SIGKILL。 */
    const terminate = () => {
      if (!child || child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      hardKillTimer = setTimeout(() => {
        if (!child || settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          /* ignore */
        }
      }, KILL_GRACE_MS);
      if (typeof hardKillTimer.unref === 'function') hardKillTimer.unref();
    };

    /** @param {ProcessResult} result */
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* ignore */
        }
      }
      resolve(result);
    };

    const onAbort = () => {
      aborted = true;
      terminate();
    };

    const baseResult = () => ({
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      elapsedMs: Date.now() - start,
      timedOut,
      aborted,
      truncated,
      spawnError: null,
    });

    try {
      child = spawn(command, args, {
        shell: false,
        env,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      finish({
        ...baseResult(),
        timedOut,
        aborted,
        truncated,
        spawnError: /** @type {Error} */ (err),
        elapsedMs: Date.now() - start,
      });
      return;
    }

    child.stdout.on('data', (chunk) => {
      const buf = /** @type {Buffer} */ (chunk);
      if (truncated) return; // 继续 drain，不再累积
      const remaining = maxBytes - stdoutBytes;
      if (buf.length > remaining) {
        if (remaining > 0) stdoutChunks.push(buf.subarray(0, remaining));
        stdoutBytes = maxBytes;
        truncated = true;
        return;
      }
      stdoutChunks.push(buf);
      stdoutBytes += buf.length;
    });

    child.stderr.on('data', (chunk) => {
      const buf = /** @type {Buffer} */ (chunk);
      if (stderrBytes >= STDERR_LIMIT_BYTES) return;
      const remaining = STDERR_LIMIT_BYTES - stderrBytes;
      stderrChunks.push(remaining >= buf.length ? buf : buf.subarray(0, remaining));
      stderrBytes += Math.min(buf.length, remaining);
    });

    child.on('error', (err) => {
      // ENOENT / EACCES / EMFILE 等 spawn 失败：不会有 close 事件
      finish({
        ...baseResult(),
        timedOut,
        aborted,
        truncated,
        spawnError: /** @type {Error} */ (err),
        elapsedMs: Date.now() - start,
      });
    });

    child.on('close', (code, closeSignal) => {
      finish({
        code: code === undefined ? null : code,
        signal: closeSignal || null,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        elapsedMs: Date.now() - start,
        timedOut,
        aborted,
        truncated,
        spawnError: null,
      });
    });

    if (signal) {
      if (signal.aborted) {
        aborted = true;
        terminate();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    if (timeoutMs > 0) {
      mainTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      if (typeof mainTimer.unref === 'function') mainTimer.unref();
    }
  });
}

/**
 * 把 ProcessResult 转成 obscuraFetch 的结构化结果。
 * @param {ProcessResult} result
 * @param {string|null} [proxy]
 * @returns {{ok: boolean, code: number|null, output: string, stderr: string, elapsedMs: number, timedOut: boolean, truncated: boolean, aborted: boolean}}
 */
function toFetchResult(result, proxy) {
  // CLI diagnostics may contain the full proxy argument, including credentials.
  if (proxy && result.stderr) result.stderr = 'Obscura diagnostics suppressed for a proxied request';

  if (result.spawnError) {
    const code = result.spawnError.code;
    const stderr =
      code === 'ENOENT'
        ? OBSCURA_NOT_FOUND
        : 'SPAWN_ERROR: unable to start Obscura';
    return {
      ok: false,
      code: null,
      output: result.stdout,
      stderr,
      elapsedMs: result.elapsedMs,
      timedOut: result.timedOut,
      truncated: result.truncated,
      aborted: result.aborted,
    };
  }
  if (result.aborted) {
    return {
      ok: false,
      code: result.code,
      output: result.stdout,
      stderr: result.stderr || 'ABORTED',
      elapsedMs: result.elapsedMs,
      timedOut: result.timedOut,
      truncated: result.truncated,
      aborted: true,
    };
  }
  return {
    ok: result.code === 0 && !result.timedOut,
    code: result.code,
    output: result.stdout,
    stderr: result.timedOut ? result.stderr || 'TIMEOUT' : result.stderr,
    elapsedMs: result.elapsedMs,
    timedOut: result.timedOut,
    truncated: result.truncated,
    aborted: false,
  };
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 读取 Obscura 版本（执行 `--version`）。
 *
 * @param {string|undefined|null} [obscuraPath] 可执行文件路径；省略时自动解析
 * @param {{timeoutMs?: number, signal?: AbortSignal, env?: Record<string,string>}} [options]
 * @returns {Promise<string|null>} 第一行非空版本字符串（如 "obscura 0.2.8"）；失败返回 null
 */
export async function obscuraVersion(obscuraPath, options = {}) {
  const bin = typeof obscuraPath === 'string' && obscuraPath.trim() ? obscuraPath.trim() : resolveObscuraPath();
  if (!bin) return null;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_VERSION_TIMEOUT_MS;
  const result = await runProcess(bin, ['--version'], {
    timeoutMs,
    signal: options.signal,
    env: options.env,
    maxBytes: 64 * 1024,
  });
  if (result.spawnError || result.timedOut || result.aborted || result.code !== 0) return null;
  const line = result.stdout
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line || null;
}

/**
 * 构造 >fetch 子命令的 argv。全局参数（--proxy/--stealth）必须位于子命令之前。
 * @param {string} url
 * @param {any} options
 * @returns {string[]}
 */
function buildFetchArgs(url, options) {
  const args = [];
  if (typeof options.proxy === 'string' && options.proxy.trim()) {
    args.push('--proxy', options.proxy.trim());
  }
  if (options.stealth !== false) args.push('--stealth');
  args.push('fetch', String(url));
  if (options.dump) args.push('--dump', String(options.dump));
  if (typeof options.evalExpr === 'string' && options.evalExpr) args.push('--eval', options.evalExpr);
  if (typeof options.waitUntil === 'string' && options.waitUntil) args.push('--wait-until', options.waitUntil);
  if (Number.isFinite(options.waitSeconds) && options.waitSeconds >= 0) {
    args.push('--wait', String(options.waitSeconds));
  }
  if (typeof options.userAgent === 'string' && options.userAgent) {
    args.push('--user-agent', options.userAgent);
  }
  if (Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0) {
    args.push('--timeout', String(options.timeoutSeconds));
  }
  args.push('--quiet');
  return args;
}

/**
 * 用 Obscura 抓取页面。
 *
 * options:
 * - path: 显式二进制路径（否则自动解析）
 * - proxy: 代理 URL（放在 fetch 子命令之前）
 * - stealth: 默认 true
 * - dump: 'html' | 'text' | 'markdown' | 'links' | 'original' | 'cookies' | 'assets'，默认 'html'
 * - timeoutSeconds: 传给 CLI 的 --timeout，默认 30
 * - waitUntil: 传给 --wait-until（可选）
 * - waitSeconds: 传给 --wait（可选）
 * - evalExpr: 传给 --eval（与 dump 同时使用时 CLI 以 dump 输出为准，见 obscuraEval）
 * - maxBytes: stdout 上限，默认 4_000_000
 * - killAfterMs: 硬超时（默认 timeoutSeconds*1000 + 2000，至少 2000）
 * - signal: AbortSignal
 * - env: 覆盖环境变量（默认继承 process.env）
 *
 * @param {string} url 目标 URL
 * @param {any} [options]
 * @returns {Promise<{ok: boolean, code: number|null, output: string, stderr: string, elapsedMs: number, timedOut: boolean, truncated: boolean, aborted: boolean}>}
 */
export async function obscuraFetch(url, options = {}) {
  const bin = options.path ? resolveObscuraPath(options.path) : resolveObscuraPath();
  if (!bin) {
    return {
      ok: false,
      code: null,
      output: '',
      stderr: OBSCURA_NOT_FOUND,
      elapsedMs: 0,
      timedOut: false,
      truncated: false,
      aborted: false,
    };
  }
  const timeoutSeconds =
    Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
      ? options.timeoutSeconds
      : 30;
  const killAfterMs =
    Number.isFinite(options.killAfterMs) && options.killAfterMs > 0
      ? Math.floor(options.killAfterMs)
      : Math.max(2_000, Math.ceil(timeoutSeconds * 1000) + 2_000);
  const args = buildFetchArgs(url, {
    proxy: options.proxy,
    stealth: options.stealth !== false,
    dump: options.dump === undefined ? 'html' : options.dump,
    evalExpr: options.evalExpr,
    waitUntil: options.waitUntil,
    waitSeconds: options.waitSeconds,
    userAgent: options.userAgent,
    timeoutSeconds,
  });
  const result = await runProcess(bin, args, {
    timeoutMs: killAfterMs,
    signal: options.signal,
    maxBytes:
      Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.floor(options.maxBytes) : DEFAULT_MAX_BYTES,
    env: options.env,
  });
  return toFetchResult(result, options.proxy);
}

/**
 * 在页面上下文执行 JS 表达式，并把 stdout 当 JSON 解析。
 *
 * 注意：带 `--eval` 时 CLI 的 stdout 就是表达式结果（不再叠加 dump 输出），
 * 因此本函数不传 --dump。
 *
 * @param {string} url 目标 URL
 * @param {string} expression 页面上下文中的 JS 表达式（最好返回 JSON 可序列化值）
 * @param {{path?: string, proxy?: string|null, stealth?: boolean, timeoutSeconds?: number, waitUntil?: string, waitSeconds?: number, userAgent?: string, maxBytes?: number, killAfterMs?: number, signal?: AbortSignal, env?: Record<string,string>}} [options]
 * @returns {Promise<{ok: boolean, value: any, raw: string, stderr: string, code: number|null, elapsedMs: number, timedOut: boolean, truncated: boolean, aborted: boolean}>}
 */
export async function obscuraEval(url, expression, options = {}) {
  const bin = options.path ? resolveObscuraPath(options.path) : resolveObscuraPath();
  const empty = {
    ok: false,
    value: null,
    raw: '',
    stderr: OBSCURA_NOT_FOUND,
    code: null,
    elapsedMs: 0,
    timedOut: false,
    truncated: false,
    aborted: false,
  };
  if (!bin) return empty;
  if (typeof expression !== 'string' || !expression) {
    return { ...empty, stderr: 'EVAL_EXPRESSION_REQUIRED' };
  }
  const timeoutSeconds =
    Number.isFinite(options.timeoutSeconds) && options.timeoutSeconds > 0
      ? options.timeoutSeconds
      : 30;
  const killAfterMs =
    Number.isFinite(options.killAfterMs) && options.killAfterMs > 0
      ? Math.floor(options.killAfterMs)
      : Math.max(2_000, Math.ceil(timeoutSeconds * 1000) + 2_000);
  const args = buildFetchArgs(url, {
    proxy: options.proxy,
    stealth: options.stealth !== false,
    dump: null,
    evalExpr: expression,
    waitUntil: options.waitUntil,
    waitSeconds: options.waitSeconds,
    userAgent: options.userAgent,
    timeoutSeconds,
  });
  const result = await runProcess(bin, args, {
    timeoutMs: killAfterMs,
    signal: options.signal,
    maxBytes:
      Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? Math.floor(options.maxBytes) : DEFAULT_MAX_BYTES,
    env: options.env,
  });
  const raw = result.stdout;
  const fetchResult = toFetchResult(result, options.proxy);
  if (!fetchResult.ok) {
    return {
      ok: false,
      value: null,
      raw,
      stderr: fetchResult.stderr,
      code: fetchResult.code,
      elapsedMs: fetchResult.elapsedMs,
      timedOut: fetchResult.timedOut,
      truncated: fetchResult.truncated,
      aborted: fetchResult.aborted,
    };
  }
  let value = null;
  let parseError = null;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    // CLI 可能混入少量噪声：尝试截取最外层 {...} 或 [...]
    const extracted = extractJson(raw);
    if (extracted !== null) {
      try {
        value = JSON.parse(extracted);
      } catch {
        parseError = /** @type {Error} */ (err);
      }
    } else {
      parseError = /** @type {Error} */ (err);
    }
  }
  return {
    ok: parseError === null && !fetchResult.timedOut,
    value,
    raw,
    stderr: parseError ? `${fetchResult.stderr}\nEVAL_JSON_PARSE_ERROR`.trim() : fetchResult.stderr,
    code: fetchResult.code,
    elapsedMs: fetchResult.elapsedMs,
    timedOut: fetchResult.timedOut,
    truncated: fetchResult.truncated,
    aborted: fetchResult.aborted,
  };
}

/**
 * 从任意文本中截取最外层 JSON 对象/数组字符串。
 * @param {string} text
 * @returns {string|null}
 */
function extractJson(text) {
  if (typeof text !== 'string' || !text) return null;
  const firstObj = text.indexOf('{');
  const firstArr = text.indexOf('[');
  /** @type {number} */
  let start;
  /** @type {string} */
  let open;
  /** @type {string} */
  let close;
  if (firstObj === -1 && firstArr === -1) return null;
  if (firstObj === -1) {
    start = firstArr;
    open = '[';
    close = ']';
  } else if (firstArr === -1) {
    start = firstObj;
    open = '{';
    close = '}';
  } else if (firstObj < firstArr) {
    start = firstObj;
    open = '{';
    close = '}';
  } else {
    start = firstArr;
    open = '[';
    close = ']';
  }
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
