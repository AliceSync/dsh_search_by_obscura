/**
 * proxy-fetch.js — 零依赖的代理 HTTP 客户端。
 *
 * 职责：为 obscura-search / obscura-reader 两个独立插件提供同一份可整文件复制的
 * `fetchText` / `fetchBytes` 基础能力：HTTP/HTTPS/SOCKS5/SOCKS5H 代理、CONNECT 隧道、
 * gzip/deflate/br 解压、重定向、超时/AbortSignal、maxBytes 截断、字符集解码。
 *
 * 约束：
 * - 只使用 `node:` 内置模块；纯 ESM；模块 import 时无任何副作用（不建 socket / 不读文件）。
 * - 每个请求都可用 AbortSignal 与 timeoutMs 中断，结算一次后清理 socket / 定时器 / 监听器。
 * - 自签名证书默认不信任（走正常 TLS 校验）；仅接受调用方显式提供的 `ca`（私有 CA）而
 *   不会设置 rejectUnauthorized:false。
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { promises as dnsPromises } from 'node:dns';
import { Buffer } from 'node:buffer';

// ---------------------------------------------------------------------------
// 公开常量与错误码
// ---------------------------------------------------------------------------

/** 默认整次抓取（含重定向）超时，毫秒。 */
export const DEFAULT_TIMEOUT_MS = 15_000;
/** 默认原始响应字节上限（解压前），超出即截断。 */
export const DEFAULT_MAX_BYTES = 4_000_000;
/** 默认 User-Agent。 */
export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/** 默认 Accept-Language。 */
export const DEFAULT_ACCEPT_LANGUAGE = 'zh-CN,zh;q=0.9,en;q=0.8';

/**
 * 稳定的错误 code 集合（Error.code）。
 * 说明：TOO_LARGE 仅在显式 `strictMaxBytes: true` 时抛出；默认行为是截断并置 truncated。
 */
export const ERROR_CODES = Object.freeze([
  'PROXY_ERROR',
  'PROXY_AUTH_REQUIRED',
  'TIMEOUT',
  'ABORTED',
  'TLS_ERROR',
  'NETWORK_ERROR',
  'REDIRECT_ERROR',
  'TOO_LARGE',
  'BAD_URL',
]);

const DEFAULT_ACCEPT =
  'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EMPTY_BUFFER = Buffer.alloc(0);
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

const noop = () => {};

/**
 * @typedef {object} ProxyConfig
 * @property {'http'|'https'|'socks5'|'socks5h'} scheme
 * @property {string} host
 * @property {number} port
 * @property {{user: string, pass: string}} [auth]
 */

/**
 * @typedef {object} FetchBytesResult
 * @property {number} status                       HTTP 状态码
 * @property {string} url                          最终 URL（跟随重定向后）
 * @property {Record<string,string>} headers       响应头（小写 key）
 * @property {Buffer} body                         已解压的响应体字节
 * @property {number} bytes                        原始读取字节数（解压前）
 * @property {boolean} truncated                   是否因 maxBytes 截断
 * @property {number} elapsedMs                    总耗时（毫秒）
 */

/**
 * @typedef {object} FetchTextResult
 * @property {number} status                       HTTP 状态码
 * @property {string} url                          最终 URL（跟随重定向后）
 * @property {Record<string,string>} headers       响应头（小写 key）
 * @property {string} body                         已解压、按 charset 解码后的文本
 * @property {number} bytes                        原始读取字节数（解压前）
 * @property {boolean} truncated                   是否因 maxBytes 截断
 * @property {number} elapsedMs                    总耗时（毫秒）
 */

/**
 * @typedef {object} FetchOptions
 * @property {string|URL|null} [proxy]            代理 URL；空 = 直连
 * @property {'GET'|'POST'|string} [method]       HTTP 方法，默认 GET
 * @property {Record<string,string|string[]>} [headers]  自定义请求头（会覆盖默认值）
 * @property {string|Buffer|Uint8Array} [body]    请求体
 * @property {number} [timeoutMs]                 整次抓取超时，默认 15000
 * @property {number} [maxBytes]                  原始字节上限，默认 4_000_000
 * @property {AbortSignal} [signal]               中断信号
 * @property {'follow'|'manual'} [redirect]       默认 follow
 * @property {number} [maxRedirects]              默认 5
 * @property {string} [userAgent]                 覆盖默认 UA
 * @property {string} [acceptLanguage]            覆盖默认 Accept-Language
 * @property {string|Buffer|Array<string|Buffer>} [ca]  额外受信 CA（仅用于私有 CA，仍做正常校验）
 * @property {boolean} [strictMaxBytes]           超限时抛 TOO_LARGE 而非截断（默认 false）
 */

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/**
 * 构造带稳定 code 的 Error。
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {Error}
 */
function codedError(code, message, extra) {
  const err = new Error(message);
  err.name = 'ProxyFetchError';
  err.code = code;
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) err[key] = value;
    }
  }
  return err;
}

/** @param {string} host @returns {string} */
function stripBrackets(host) {
  if (typeof host !== 'string') return '';
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

/** @param {string} host @param {number} port @returns {string} */
function formatAuthority(host, port) {
  return net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
}

/** @param {URL} url @returns {number} */
function defaultPort(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

/** @param {string} user @param {string} pass @returns {string} */
function basicAuthHeader(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`;
}

/** @param {number} status @returns {boolean} */
function isRedirectStatus(status) {
  return REDIRECT_STATUSES.has(status);
}

/**
 * 是否为 TLS/证书类错误。
 * @param {any} err
 * @returns {boolean}
 */
function isTlsError(err) {
  const code = String((err && err.code) || '');
  if (!code) return false;
  if (
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'SELF_SIGNED_CERT_IN_CHAIN' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT' ||
    code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'CERT_NOT_YET_VALID' ||
    code === 'ERR_TLS_CERT_ALTNAME_INVALID' ||
    code === 'HOSTNAME_MISMATCH' ||
    code === 'ERR_TLS_HANDSHAKE_TIMEOUT'
  ) {
    return true;
  }
  return (
    /^(ERR_TLS_|ERR_SSL_|CERT_)/.test(code) ||
    /SELF_SIGNED|UNABLE_TO_|ALTNAME_INVALID/.test(code) ||
    (err && err.library === 'SSL routines')
  );
}

/**
 * @param {unknown} rawUrl
 * @returns {URL}
 */
function parseTargetUrl(rawUrl) {
  const text = rawUrl instanceof URL ? rawUrl.href : String(rawUrl ?? '').trim();
  let url;
  try {
    url = new URL(text);
  } catch {
    throw codedError('BAD_URL', `Invalid URL: ${String(rawUrl)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw codedError('BAD_URL', `Unsupported URL protocol "${url.protocol}" (only http/https): ${url.href}`);
  }
  if (!url.hostname) throw codedError('BAD_URL', `URL has no hostname: ${url.href}`);
  // URL userinfo 不做认证猜测，直接剥掉，避免泄漏进请求行。
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
  }
  url.hash = '';
  return url;
}

/**
 * @param {string|URL} proxy
 * @param {'http'|'https'|'socks5'|'socks5h'} scheme
 * @param {number} defaultPortValue
 * @returns {ProxyConfig}
 */
function buildProxyConfig(proxy, scheme, defaultPortValue) {
  const raw = typeof proxy === 'string' ? proxy.trim() : proxy.href;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw codedError('PROXY_ERROR', `Invalid proxy URL: ${raw}`);
  }
  const schemeName = scheme;
  if (!PROXY_SCHEMES.has(schemeName)) {
    throw codedError('PROXY_ERROR', `Unsupported proxy scheme "${schemeName}" in ${raw}`);
  }
  const host = stripBrackets(url.hostname);
  if (!host) throw codedError('PROXY_ERROR', `Proxy URL has no host: ${raw}`);
  const port = url.port ? Number(url.port) : defaultPortValue;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw codedError('PROXY_ERROR', `Invalid proxy port: ${raw}`);
  }
  /** @type {ProxyConfig} */
  const config = { scheme: schemeName, host, port };
  if (url.username || url.password) {
    config.auth = {
      user: decodeURIComponent(url.username),
      pass: decodeURIComponent(url.password),
    };
  }
  return config;
}

const PROXY_SCHEMES = new Set(['http', 'https', 'socks5', 'socks5h']);

// ---------------------------------------------------------------------------
// 选项归一化
// ---------------------------------------------------------------------------

/**
 * @param {FetchOptions|undefined|null} options
 */
function normalizeOptions(options) {
  const raw = options && typeof options === 'object' ? options : {};
  const timeoutMs =
    Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.floor(raw.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const maxBytes =
    raw.maxBytes === undefined || raw.maxBytes === null ? DEFAULT_MAX_BYTES : raw.maxBytes;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw codedError('TOO_LARGE', `options.maxBytes must be a positive number, got ${String(raw.maxBytes)}`);
  }
  const maxRedirects =
    Number.isFinite(raw.maxRedirects) && raw.maxRedirects >= 0
      ? Math.floor(raw.maxRedirects)
      : 5;
  return {
    proxy: raw.proxy ?? null,
    method: String(raw.method || 'GET').toUpperCase(),
    headers: raw.headers && typeof raw.headers === 'object' ? raw.headers : {},
    body: raw.body,
    timeoutMs,
    maxBytes: Math.floor(maxBytes),
    signal: raw.signal || null,
    redirect: raw.redirect === 'manual' ? 'manual' : 'follow',
    maxRedirects,
    userAgent: typeof raw.userAgent === 'string' && raw.userAgent ? raw.userAgent : DEFAULT_USER_AGENT,
    acceptLanguage:
      typeof raw.acceptLanguage === 'string' && raw.acceptLanguage
        ? raw.acceptLanguage
        : DEFAULT_ACCEPT_LANGUAGE,
    ca: raw.ca,
    strictMaxBytes: raw.strictMaxBytes === true,
  };
}

/**
 * @param {string|Buffer|Uint8Array|null|undefined} body
 * @returns {Buffer|null}
 */
function toBodyBuffer(body) {
  if (body === undefined || body === null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  throw new TypeError('options.body must be a string, Buffer, or Uint8Array');
}

/**
 * 构造基础请求头（小写 key）。
 * @param {ReturnType<typeof normalizeOptions>} opts
 * @returns {Record<string, string|string[]>}
 */
function buildBaseHeaders(opts) {
  /** @type {Record<string, string|string[]>} */
  const headers = {
    'user-agent': opts.userAgent,
    accept: DEFAULT_ACCEPT,
    'accept-language': opts.acceptLanguage,
    'accept-encoding': 'gzip, deflate, br',
    connection: 'close',
  };
  for (const [key, value] of Object.entries(opts.headers)) {
    if (value === undefined || value === null) continue;
    headers[key.toLowerCase()] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return headers;
}

/**
 * @param {Record<string, any>} rawHeaders
 * @returns {Record<string,string>}
 */
function normalizeResponseHeaders(rawHeaders) {
  /** @type {Record<string,string>} */
  const headers = {};
  for (const [key, value] of Object.entries(rawHeaders || {})) {
    if (value === undefined) continue;
    headers[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
  }
  return headers;
}

// ---------------------------------------------------------------------------
// 清理作用域：保证超时/abort 时能级联销毁 socket、请求与子资源
// ---------------------------------------------------------------------------

/**
 * @param {{cleanups: Array<() => void>}|null} parentState
 */
function createScope(parentState) {
  let disposed = false;
  /** @type {Array<() => void>} */
  const fns = [];
  /** @type {{add: (fn: (() => void) | undefined) => void, dispose: () => void, isDisposed: () => boolean}} */
  const scope = {
    add(fn) {
      if (typeof fn !== 'function') return;
      if (disposed) {
        try {
          fn();
        } catch {
          /* ignore */
        }
        return;
      }
      fns.push(fn);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      while (fns.length > 0) {
        const fn = fns.pop();
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
    },
    isDisposed() {
      return disposed;
    },
  };
  if (parentState) parentState.cleanups.push(() => scope.dispose());
  return scope;
}

// ---------------------------------------------------------------------------
// 代理归一化
// ---------------------------------------------------------------------------

/**
 * 归一化代理 URL。空值返回 null（表示直连）；非法值抛 PROXY_ERROR。
 *
 * 支持 `http://`、`https://`、`socks5://`、`socks5h://`（`socks://` 视为 socks5）。
 * socks5 在本地解析目标域名，socks5h 交给代理解析。
 *
 * @param {string|URL|null|undefined} proxy
 * @returns {ProxyConfig|null}
 */
export function normalizeProxy(proxy) {
  if (proxy === undefined || proxy === null) return null;
  if (typeof proxy !== 'string' && !(proxy instanceof URL)) {
    throw codedError('PROXY_ERROR', `Proxy must be a string or URL, got ${typeof proxy}`);
  }
  const raw = typeof proxy === 'string' ? proxy.trim() : proxy.href;
  if (!raw) return null;
  const match = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
  const schemeText = (match ? match[1] : 'http').toLowerCase();
  const scheme = schemeText === 'socks' ? 'socks5' : schemeText;
  const defaultPortValue = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080;
  return buildProxyConfig(proxy, scheme, defaultPortValue);
}

// ---------------------------------------------------------------------------
// socket 建立：CONNECT / SOCKS5 / TLS
// ---------------------------------------------------------------------------

/**
 * @param {net.Socket} socket
 * @returns {Promise<void>}
 */
function waitForConnect(socket) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    /** @param {Error} err */
    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(codedError('PROXY_ERROR', `Cannot connect to proxy ${socket.remoteAddress || ''}: ${err.message}`, { cause: err }));
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/**
 * 极简缓冲读取器：按需从 socket 精确读取 N 字节，供 CONNECT/SOCKS5 握手使用。
 */
class SocketReader {
  /** @param {net.Socket} socket */
  constructor(socket) {
    this.socket = socket;
    /** @type {Buffer} */
    this.buffer = EMPTY_BUFFER;
    /** @type {Array<{n: number, resolve: (b: Buffer) => void, reject: (e: Error) => void}>} */
    this.pending = [];
    this.ended = false;
    /** @type {Error|null} */
    this.error = null;
    this._onData = (/** @type {Buffer} */ chunk) => {
      this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;
      this._pump();
    };
    this._onEnd = () => {
      this.ended = true;
      this._pump();
    };
    /** @param {Error} err */
    this._onError = (err) => {
      this.error = err;
      this._pump();
    };
    this._onClose = () => {
      this.ended = true;
      this._pump();
    };
    socket.on('data', this._onData);
    socket.on('end', this._onEnd);
    socket.on('error', this._onError);
    socket.on('close', this._onClose);
  }

  /**
   * @param {number} n
   * @returns {Promise<Buffer>}
   */
  read(n) {
    return new Promise((resolve, reject) => {
      this.pending.push({ n, resolve, reject });
      this._pump();
    });
  }

  _pump() {
    while (this.pending.length > 0) {
      const waiter = this.pending[0];
      if (this.buffer.length >= waiter.n) {
        this.pending.shift();
        const out = this.buffer.subarray(0, waiter.n);
        this.buffer = this.buffer.subarray(waiter.n);
        waiter.resolve(out);
        continue;
      }
      if (this.error) {
        this.pending.shift();
        waiter.reject(
          codedError('PROXY_ERROR', `Proxy connection failed during handshake: ${this.error.message}`, {
            cause: this.error,
          })
        );
        continue;
      }
      if (this.ended) {
        this.pending.shift();
        waiter.reject(codedError('PROXY_ERROR', 'Proxy closed the connection during handshake'));
        continue;
      }
      break;
    }
  }

  /**
   * 摘除读取器并把残留字节退回 socket，以便后续 http/TLS 层接管。
   * @returns {Buffer}
   */
  detach() {
    this.socket.off('data', this._onData);
    this.socket.off('end', this._onEnd);
    this.socket.off('error', this._onError);
    this.socket.off('close', this._onClose);
    const leftover = this.buffer;
    this.buffer = EMPTY_BUFFER;
    if (leftover.length > 0) this.socket.unshift(leftover);
    return leftover;
  }
}

/**
 * 通过 HTTP(S) 代理建立 CONNECT 隧道。
 * @param {ProxyConfig} proxy
 * @param {URL} target
 * @param {{opts: ReturnType<typeof normalizeOptions>}} cfg
 * @param {ReturnType<typeof createScope>} scope
 * @returns {Promise<net.Socket>}
 */
function httpConnect(proxy, target, cfg, scope) {
  return new Promise((resolve, reject) => {
    const host = stripBrackets(target.hostname);
    const port = defaultPort(target);
    const authority = formatAuthority(host, port);
    /** @type {Record<string,string>} */
    const headers = { host: authority, connection: 'close' };
    if (proxy.auth) headers['proxy-authorization'] = basicAuthHeader(proxy.auth.user, proxy.auth.pass);

    const proxyModule = proxy.scheme === 'https' ? https : http;
    /** @type {Record<string, any>} */
    const options = {
      hostname: proxy.host,
      port: proxy.port,
      method: 'CONNECT',
      path: authority,
      headers,
      agent: false,
    };
    if (proxy.scheme === 'https') {
      options.servername = proxy.host;
      options.rejectUnauthorized = true;
      if (cfg.opts.ca !== undefined) options.ca = cfg.opts.ca;
    }

    let settled = false;
    let succeeded = false;
    /** @type {import('node:http').ClientRequest|null} */
    let req = null;
    /**
     * @param {Error|null} err
     * @param {net.Socket} [socket]
     */
    const done = (err, socket) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else {
        succeeded = true;
        resolve(/** @type {net.Socket} */ (socket));
      }
    };

    try {
      req = proxyModule.request(options);
    } catch (err) {
      return done(codedError('PROXY_ERROR', `Cannot create CONNECT request to proxy: ${err.message}`, { cause: err }));
    }
    scope.add(() => {
      if (!succeeded && req) {
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      }
    });

    req.on('connect', (res, socket, head) => {
      socket.on('error', noop);
      if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
      scope.add(() => {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      });
      const status = res.statusCode || 0;
      if (status !== 200) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
        done(
          status === 407
            ? codedError('PROXY_AUTH_REQUIRED', `Proxy requires authentication (HTTP ${status})`, { status })
            : codedError('PROXY_ERROR', `Proxy CONNECT to ${authority} failed with HTTP ${status}`, { status })
        );
        return;
      }
      if (head && head.length > 0) socket.unshift(head);
      done(null, socket);
    });

    req.on('response', (res) => {
      res.resume();
      const status = res.statusCode || 0;
      done(
        status === 407
          ? codedError('PROXY_AUTH_REQUIRED', `Proxy requires authentication (HTTP ${status})`, { status })
          : codedError('PROXY_ERROR', `Proxy CONNECT to ${authority} failed with HTTP ${status}`, { status })
      );
    });

    req.on('error', (err) => {
      if (isTlsError(err)) {
        done(codedError('TLS_ERROR', `TLS error connecting to proxy ${proxy.host}:${proxy.port}: ${err.message}`, { cause: err }));
      } else {
        done(
          codedError('PROXY_ERROR', `Cannot connect to proxy ${proxy.host}:${proxy.port}: ${err.message}`, {
            cause: err,
          })
        );
      }
    });

    req.end();
  });
}

/** @type {Record<number, string>} */
const SOCKS5_REPLY_MESSAGES = {
  0x01: 'general SOCKS server failure',
  0x02: 'connection not allowed by ruleset',
  0x03: 'network unreachable',
  0x04: 'host unreachable',
  0x05: 'connection refused',
  0x06: 'TTL expired',
  0x07: 'command not supported',
  0x08: 'address type not supported',
};

/**
 * 通过 SOCKS5/SOCKS5H 代理建立到目标的 TCP 隧道。
 * @param {ProxyConfig} proxy
 * @param {URL} target
 * @param {ReturnType<typeof createScope>} scope
 * @returns {Promise<net.Socket>}
 */
async function socks5Connect(proxy, target, scope) {
  const host = stripBrackets(target.hostname);
  const port = defaultPort(target);
  const socket = net.connect({ host: proxy.host, port: proxy.port });
  socket.on('error', noop);
  if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  scope.add(() => {
    try {
      socket.destroy();
    } catch {
      /* ignore */
    }
  });
  await waitForConnect(socket);

  const reader = new SocketReader(socket);
  scope.add(() => reader.detach());

  // 1) 方法协商
  const methods = proxy.auth ? Buffer.from([0x00, 0x02]) : Buffer.from([0x00]);
  socket.write(Buffer.concat([Buffer.from([0x05, methods.length]), methods]));
  const greeting = await reader.read(2);
  if (greeting[0] !== 0x05) {
    throw codedError('PROXY_ERROR', `SOCKS5 handshake failed: bad version ${greeting[0]}`);
  }
  const method = greeting[1];
  if (method === 0x02) {
    if (!proxy.auth) {
      throw codedError('PROXY_AUTH_REQUIRED', 'SOCKS5 proxy requested username/password authentication');
    }
    const user = Buffer.from(proxy.auth.user, 'utf8');
    const pass = Buffer.from(proxy.auth.pass, 'utf8');
    if (user.length > 255 || pass.length > 255) {
      throw codedError('PROXY_ERROR', 'SOCKS5 username/password must be at most 255 bytes');
    }
    socket.write(
      Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass])
    );
    const authReply = await reader.read(2);
    if (authReply[1] !== 0x00) {
      throw codedError('PROXY_AUTH_REQUIRED', 'SOCKS5 proxy rejected username/password authentication');
    }
  } else if (method === 0xff) {
    throw codedError(
      'PROXY_AUTH_REQUIRED',
      proxy.auth
        ? 'SOCKS5 proxy rejected all offered authentication methods'
        : 'SOCKS5 proxy requires authentication but no credentials were provided'
    );
  } else if (method !== 0x00) {
    throw codedError('PROXY_ERROR', `SOCKS5 proxy selected unsupported auth method: 0x${method.toString(16)}`);
  }

  // 2) CONNECT 请求
  /** @type {Buffer} */
  let addressField;
  if (proxy.scheme === 'socks5h') {
    const domain = Buffer.from(host, 'utf8');
    if (domain.length === 0 || domain.length > 255) {
      throw codedError('PROXY_ERROR', `SOCKS5H domain length invalid for ${host}`);
    }
    addressField = Buffer.concat([Buffer.from([0x03, domain.length]), domain]);
  } else if (net.isIPv4(host)) {
    addressField = Buffer.concat([Buffer.from([0x01]), Buffer.from(host.split('.').map(Number))]);
  } else if (net.isIPv6(host)) {
    addressField = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(host)]);
  } else {
    let resolved;
    try {
      // 双栈主机（例如 localhost）在部分容器/CI 环境中 IPv6 排在前面，而 SOCKS5
      // 代理通常只能连 IPv4 目标；优先 IPv4，只有 IPv6 时再使用 IPv6。
      const records = await dnsPromises.lookup(host, { all: true });
      resolved = records.find((record) => record.family === 4) || records[0];
    } catch (err) {
      throw codedError('NETWORK_ERROR', `DNS lookup failed for ${host}: ${err.message}`, { cause: err });
    }
    if (!resolved) {
      throw codedError('NETWORK_ERROR', `DNS lookup returned no address for ${host}`);
    }
    if (resolved.family === 6) {
      addressField = Buffer.concat([Buffer.from([0x04]), ipv6ToBuffer(resolved.address)]);
    } else {
      addressField = Buffer.concat([Buffer.from([0x01]), Buffer.from(resolved.address.split('.').map(Number))]);
    }
  }
  const portBuffer = Buffer.alloc(2);
  portBuffer.writeUInt16BE(port, 0);
  socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addressField, portBuffer]));

  // 3) 读取回复（ver/rep/rsv/atyp + 地址 + 端口）
  const replyHead = await reader.read(4);
  if (replyHead[0] !== 0x05) {
    throw codedError('PROXY_ERROR', `SOCKS5 reply had bad version ${replyHead[0]}`);
  }
  const replyCode = replyHead[1];
  if (replyCode !== 0x00) {
    throw codedError(
      'PROXY_ERROR',
      `SOCKS5 proxy could not connect to ${host}:${port}: ${SOCKS5_REPLY_MESSAGES[replyCode] || `reply code 0x${replyCode.toString(16)}`}`
    );
  }
  const atyp = replyHead[3];
  if (atyp === 0x01) {
    await reader.read(4);
  } else if (atyp === 0x03) {
    const length = (await reader.read(1))[0];
    await reader.read(length);
  } else if (atyp === 0x04) {
    await reader.read(16);
  } else {
    throw codedError('PROXY_ERROR', `SOCKS5 reply had unsupported address type 0x${atyp.toString(16)}`);
  }
  await reader.read(2); // 绑定端口

  reader.detach();
  return socket;
}

/**
 * @param {string} ip
 * @returns {Buffer}
 */
function ipv6ToBuffer(ip) {
  const normalized = ip.split('%')[0];
  const buffer = Buffer.alloc(16);
  // 支持形如 ::ffff:1.2.3.4 的尾部 IPv4
  let text = normalized;
  const lastColon = text.lastIndexOf(':');
  if (lastColon >= 0 && text.includes('.', lastColon)) {
    const v4 = text.slice(lastColon + 1).split('.').map(Number);
    const v4buf = Buffer.from(v4);
    text = text.slice(0, lastColon + 1) + '0:0';
    const parts = expandIpv6(text);
    for (let i = 0; i < 8; i += 1) buffer.writeUInt16BE(parts[i], i * 2);
    v4buf.copy(buffer, 12);
    return buffer;
  }
  const parts = expandIpv6(text);
  for (let i = 0; i < 8; i += 1) buffer.writeUInt16BE(parts[i], i * 2);
  return buffer;
}

/**
 * @param {string} ip
 * @returns {number[]}
 */
function expandIpv6(ip) {
  /** @type {string[]} */
  let head = [];
  /** @type {string[]} */
  let tail = [];
  if (ip.includes('::')) {
    const [left, right] = ip.split('::');
    head = left ? left.split(':') : [];
    tail = right ? right.split(':') : [];
  } else {
    head = ip.split(':');
  }
  const missing = 8 - head.length - tail.length;
  const parts = [...head, ...new Array(missing).fill('0'), ...tail];
  return parts.map((part) => parseInt(part || '0', 16));
}

/**
 * 在已建立的隧道 socket 上完成 TLS 握手（目标 https）。
 * @param {net.Socket} socket
 * @param {URL} target
 * @param {{opts: ReturnType<typeof normalizeOptions>}} cfg
 * @param {ReturnType<typeof createScope>} scope
 * @returns {Promise<tls.TLSSocket>}
 */
function tlsOverSocket(socket, target, cfg, scope) {
  return new Promise((resolve, reject) => {
    const host = stripBrackets(target.hostname);
    /** @type {Record<string, any>} */
    const options = { socket, rejectUnauthorized: true };
    if (!net.isIP(host)) options.servername = host;
    if (cfg.opts.ca !== undefined) options.ca = cfg.opts.ca;

    /** @type {tls.TLSSocket} */
    let tlsSocket;
    try {
      tlsSocket = tls.connect(options);
    } catch (err) {
      reject(codedError('TLS_ERROR', `TLS connection setup failed: ${err.message}`, { cause: err }));
      return;
    }
    tlsSocket.on('error', noop);
    scope.add(() => {
      try {
        tlsSocket.destroy();
      } catch {
        /* ignore */
      }
    });

    let settled = false;
    const done = (/** @type {Error|null} */ err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(tlsSocket);
    };
    tlsSocket.once('secureConnect', () => done(null));
    tlsSocket.once('error', (err) => {
      done(
        codedError('TLS_ERROR', `TLS handshake with ${host} failed: ${err.message}`, {
          cause: err,
          tlsCode: err && err.code,
        })
      );
    });
  });
}

// ---------------------------------------------------------------------------
// 路由与单次请求
// ---------------------------------------------------------------------------

/**
 * @param {URL} url
 * @returns {string}
 */
function absoluteFormUrl(url) {
  return `${url.protocol}//${url.host}${url.pathname}${url.search}`;
}

/**
 * 建立到目标的传输路由（直连 / 代理转发 / CONNECT 隧道 / SOCKS5）。
 * @param {URL} target
 * @param {{proxy: ProxyConfig|null, opts: ReturnType<typeof normalizeOptions>}} cfg
 * @param {ReturnType<typeof createScope>} scope
 */
async function prepareRoute(target, cfg, scope) {
  const proxy = cfg.proxy;
  const host = stripBrackets(target.hostname);
  const port = defaultPort(target);
  const path = `${target.pathname}${target.search}`;

  if (!proxy) {
    const isHttps = target.protocol === 'https:';
    /** @type {Record<string, any>} */
    const requestOptions = { hostname: host, port, path, agent: false };
    if (isHttps) {
      requestOptions.rejectUnauthorized = true;
      if (!net.isIP(host)) requestOptions.servername = host;
      if (cfg.opts.ca !== undefined) requestOptions.ca = cfg.opts.ca;
    }
    return { mode: 'direct', module: isHttps ? https : http, requestOptions, viaProxy: false };
  }

  if (proxy.scheme === 'socks5' || proxy.scheme === 'socks5h') {
    const rawSocket = await socks5Connect(proxy, target, scope);
    let socket = rawSocket;
    if (target.protocol === 'https:') socket = await tlsOverSocket(rawSocket, target, cfg, scope);
    return {
      mode: 'tunnel',
      module: http,
      requestOptions: { hostname: host, port, path },
      socket,
      viaProxy: false,
    };
  }

  if (target.protocol === 'http:') {
    const proxyModule = proxy.scheme === 'https' ? https : http;
    /** @type {Record<string, any>} */
    const requestOptions = {
      hostname: proxy.host,
      port: proxy.port,
      path: absoluteFormUrl(target),
      agent: false,
    };
    /** @type {Record<string,string>|undefined} */
    let extraHeaders;
    if (proxy.scheme === 'https') {
      requestOptions.rejectUnauthorized = true;
      requestOptions.servername = proxy.host;
      if (cfg.opts.ca !== undefined) requestOptions.ca = cfg.opts.ca;
    }
    if (proxy.auth) extraHeaders = { 'proxy-authorization': basicAuthHeader(proxy.auth.user, proxy.auth.pass) };
    return {
      mode: 'proxy-forward',
      module: proxyModule,
      requestOptions,
      hostHeader: target.host,
      extraHeaders,
      viaProxy: true,
    };
  }

  // https 目标经 HTTP(S) 代理：CONNECT + TLS
  const rawSocket = await httpConnect(proxy, target, cfg, scope);
  const tlsSocket = await tlsOverSocket(rawSocket, target, cfg, scope);
  return {
    mode: 'tunnel',
    module: http,
    requestOptions: { hostname: host, port, path },
    socket: tlsSocket,
    viaProxy: false,
  };
}

/**
 * @param {any} err
 * @param {{viaProxy: boolean, url: string}} route
 * @returns {Error}
 */
function mapRequestError(err, route) {
  if (err && typeof err.code === 'string' && ERROR_CODES.includes(err.code)) return err;
  const code = String((err && err.code) || '');
  if (isTlsError(err)) {
    return codedError('TLS_ERROR', `TLS error: ${err.message}`, { cause: err });
  }
  if (code === 'ETIMEDOUT') {
    return codedError('TIMEOUT', `Connection timed out: ${route.url}`, { cause: err });
  }
  if (route.viaProxy) {
    return codedError('PROXY_ERROR', `Proxy request failed: ${err.message}`, { cause: err });
  }
  return codedError('NETWORK_ERROR', `Network error for ${route.url}: ${err.message}`, { cause: err });
}

/**
 * 发送一次 HTTP 请求并读完响应体（含 maxBytes 截断逻辑）。
 * @param {URL} target
 * @param {{method: string, body: Buffer|null, headers: Record<string, any>}} request
 * @param {any} route
 * @param {ReturnType<typeof createScope>} scope
 * @returns {Promise<{status: number, headers: Record<string,string>, body: Buffer, bytes: number, truncated: boolean}>}
 */
function performRequest(target, request, route, scope) {
  return new Promise((resolve, reject) => {
    const maxBytes = route.maxBytes;
    const strictMaxBytes = route.strictMaxBytes === true;
    const redirectMode = route.redirect;
    const shouldDiscardRedirectBody =
      redirectMode === 'follow';

    let settled = false;
    /** @type {import('node:http').IncomingMessage|null} */
    let res = null;
    /** @type {import('node:http').ClientRequest|null} */
    let req = null;

    /**
     * @param {Error|null} err
     * @param {any} [value]
     */
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    scope.add(() => {
      if (res) {
        try {
          res.destroy();
        } catch {
          /* ignore */
        }
      }
      if (req) {
        try {
          req.destroy();
        } catch {
          /* ignore */
        }
      }
    });

    const module = route.module;
    /** @type {Record<string, any>} */
    const options = { ...route.requestOptions };
    options.method = request.method;
    options.headers = route.hostHeader
      ? { ...request.headers, host: route.hostHeader }
      : { ...request.headers };
    if (route.extraHeaders) Object.assign(options.headers, route.extraHeaders);
    if (route.socket) options.createConnection = () => route.socket;

    try {
      req = module.request(options);
    } catch (err) {
      done(mapRequestError(err, { viaProxy: route.viaProxy, url: target.href }));
      return;
    }

    req.on('error', (err) => {
      done(mapRequestError(err, { viaProxy: route.viaProxy, url: target.href }));
    });

    req.on('response', (incoming) => {
      res = incoming;
      const status = res.statusCode || 0;
      const headers = normalizeResponseHeaders(res.headers);

      // 重定向响应体直接丢弃（连接 close，销毁即可）。
      if (shouldDiscardRedirectBody && isRedirectStatus(status) && headers.location) {
        done(null, { status, headers, body: EMPTY_BUFFER, bytes: 0, truncated: false });
        return;
      }

      /** @type {Buffer[]} */
      const chunks = [];
      let total = 0;

      /** @param {Buffer} chunk */
      const onData = (chunk) => {
        if (settled) return;
        const remaining = maxBytes - total;
        if (chunk.length > remaining) {
          if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
          total = maxBytes;
          if (strictMaxBytes) {
            done(
              codedError('TOO_LARGE', `Response body exceeds maxBytes=${maxBytes} for ${target.href}`, {
                url: target.href,
                status,
              })
            );
            return;
          }
          done(null, {
            status,
            headers,
            body: Buffer.concat(chunks),
            bytes: total,
            truncated: true,
          });
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      };

      res.on('data', onData);
      res.on('end', () => {
        done(null, {
          status,
          headers,
          body: Buffer.concat(chunks),
          bytes: total,
          truncated: false,
        });
      });
      res.on('error', (err) => {
        done(mapRequestError(err, { viaProxy: route.viaProxy, url: target.href }));
      });
      res.on('aborted', () => {
        done(codedError('NETWORK_ERROR', `Response aborted for ${target.href}`));
      });
      res.on('close', () => {
        if (!res || res.complete) return;
        done(codedError('NETWORK_ERROR', `Response closed before completion for ${target.href}`));
      });
    });

    if (request.body) req.end(request.body);
    else req.end();
  });
}

/**
 * 请求一次（不处理重定向），完成后销毁该次请求的全部资源。
 * @param {URL} target
 * @param {{proxy: ProxyConfig|null, opts: ReturnType<typeof normalizeOptions>, method: string, body: Buffer|null, headers: Record<string, any>, maxBytes: number, strictMaxBytes: boolean, redirect: string}} cfg
 * @param {{cleanups: Array<() => void>}} state
 */
async function requestOnce(target, cfg, state) {
  const scope = createScope(state);
  try {
    const route = await prepareRoute(target, cfg, scope);
    return await performRequest(
      target,
      { method: cfg.method, body: cfg.body, headers: cfg.headers },
      { ...route, maxBytes: cfg.maxBytes, strictMaxBytes: cfg.strictMaxBytes, redirect: cfg.redirect },
      scope
    );
  } finally {
    scope.dispose();
  }
}

// ---------------------------------------------------------------------------
// 解压
// ---------------------------------------------------------------------------

/**
 * @param {string|undefined} header
 * @returns {string[]}
 */
function parseContentEncodings(header) {
  if (!header) return [];
  return String(header)
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part && part !== 'identity');
}

/**
 * @param {() => import('node:stream').Transform} factory
 * @param {Buffer} buffer
 * @param {boolean} tolerant 截断场景下容忍尾部损坏，返回已解出的部分
 * @returns {Promise<Buffer>}
 */
function runDecompressor(factory, buffer, tolerant) {
  return new Promise((resolve, reject) => {
    const stream = factory();
    /** @type {Buffer[]} */
    const chunks = [];
    let settled = false;
    let outputBytes = 0;
    /** @param {Error|null} err */
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err && !tolerant) {
        reject(codedError('NETWORK_ERROR', `Failed to decompress response body: ${err.message}`, { cause: err }));
      } else {
        resolve(Buffer.concat(chunks));
      }
    };
    stream.on('data', (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > MAX_DECOMPRESSED_BYTES) {
        try {
          stream.destroy();
        } catch {
          /* ignore */
        }
        finish(codedError('TOO_LARGE', `Decompressed body exceeds safety limit (${MAX_DECOMPRESSED_BYTES} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err) => finish(err));
    stream.on('end', () => finish(null));
    try {
      stream.end(buffer);
    } catch (err) {
      finish(err);
    }
  });
}

/**
 * @param {Buffer} buffer
 * @param {string} encoding
 * @param {boolean} tolerant
 * @returns {Promise<Buffer>}
 */
async function decompressOne(buffer, encoding, tolerant) {
  if (encoding === 'gzip' || encoding === 'x-gzip') {
    return runDecompressor(() => zlib.createGunzip(), buffer, tolerant);
  }
  if (encoding === 'deflate') {
    try {
      return await runDecompressor(() => zlib.createInflate(), buffer, tolerant);
    } catch (err) {
      if (tolerant) return runDecompressor(() => zlib.createInflateRaw(), buffer, true);
      return runDecompressor(() => zlib.createInflateRaw(), buffer, false);
    }
  }
  if (encoding === 'br') {
    return runDecompressor(() => zlib.createBrotliDecompress(), buffer, tolerant);
  }
  throw codedError('NETWORK_ERROR', `Unsupported content-encoding: ${encoding}`);
}

/**
 * 按 content-encoding 逐层解压（多个编码按相反顺序）。
 * @param {Buffer} buffer
 * @param {string|undefined} contentEncoding
 * @param {{truncated?: boolean}} [meta]
 * @returns {Promise<Buffer>}
 */
async function decompressBody(buffer, contentEncoding, meta = {}) {
  const encodings = parseContentEncodings(contentEncoding);
  if (encodings.length === 0 || buffer.length === 0) return buffer;
  const tolerant = meta.truncated === true;
  let data = buffer;
  for (let i = encodings.length - 1; i >= 0; i -= 1) {
    data = await decompressOne(data, encodings[i], tolerant);
  }
  return data;
}

// ---------------------------------------------------------------------------
// 字符集解码
// ---------------------------------------------------------------------------

/** @type {Record<string,string>} */
const CHARSET_ALIASES = {
  'utf-8': 'utf-8',
  utf8: 'utf-8',
  'unicode-1-1-utf-8': 'utf-8',
  gbk: 'gbk',
  gb2312: 'gbk',
  'gb_2312': 'gbk',
  'gb_2312-80': 'gbk',
  csgb2312: 'gbk',
  'x-gbk': 'gbk',
  gb18030: 'gb18030',
  'iso-8859-1': 'iso-8859-1',
  iso8859_1: 'iso-8859-1',
  iso88591: 'iso-8859-1',
  latin1: 'iso-8859-1',
  l1: 'iso-8859-1',
  'windows-1252': 'windows-1252',
  cp1252: 'windows-1252',
  'windows-1251': 'windows-1251',
  cp1251: 'windows-1251',
  'us-ascii': 'utf-8',
  ascii: 'utf-8',
  'ansi_x3.4-1968': 'utf-8',
  big5: 'big5',
  'big5-hkscs': 'big5',
  shift_jis: 'shift_jis',
  'shift-jis': 'shift_jis',
  sjis: 'shift_jis',
  'euc-jp': 'euc-jp',
  'euc-kr': 'euc-kr',
  'utf-16le': 'utf-16le',
  'utf-16be': 'utf-16be',
  'utf-16': 'utf-16le',
  unicode: 'utf-16le',
};

/**
 * 从 Content-Type 中取 charset。
 * @param {string|string[]|undefined|null} contentType
 * @returns {string|null}
 */
function getCharset(contentType) {
  if (!contentType) return null;
  const text = Array.isArray(contentType) ? contentType.join(';') : String(contentType);
  const match = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(text);
  if (!match) return null;
  return match[1].trim().toLowerCase();
}

/**
 * 从 HTML/XML 头部嗅探 charset（仅在响应头没有 charset 时使用）。
 * @param {Buffer} buffer
 * @returns {string|null}
 */
function sniffCharset(buffer) {
  if (buffer.length === 0) return null;
  const head = buffer.subarray(0, 4096).toString('latin1');
  const meta =
    /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_:.+-]+)/i.exec(head) ||
    /<\?xml[^>]+encoding\s*=\s*["']\s*([a-z0-9_:.+-]+)/i.exec(head);
  return meta ? meta[1].trim().toLowerCase() : null;
}

/**
 * @param {Buffer} buffer
 * @param {string} label
 * @returns {string}
 */
function decodeWithLabel(buffer, label) {
  try {
    return new TextDecoder(label, { fatal: false }).decode(buffer);
  } catch {
    if (label.startsWith('iso-8859') || label === 'latin1') return buffer.toString('latin1');
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
    } catch {
      return buffer.toString('utf8');
    }
  }
}

/**
 * 把响应字节按 Content-Type 的 charset 解码成字符串。
 * 支持 utf-8 / gbk / gb18030 / gb2312 / iso-8859-1(windows-1252) / big5 / shift_jis 等；
 * 无 charset 时按 BOM、HTML meta 嗅探，最后回退 UTF-8。返回文本会去掉 UTF-8 BOM。
 *
 * @param {Buffer|string} buffer 原始（已解压）响应体
 * @param {string|string[]|undefined|null} contentType Content-Type 响应头
 * @returns {string}
 */
export function decodeBody(buffer, contentType) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''), 'utf8');
  if (data.length === 0) return '';

  // BOM 优先级最高
  if (data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) {
    return stripBom(decodeWithLabel(data.subarray(3), 'utf-8'));
  }
  if (data.length >= 2 && data[0] === 0xff && data[1] === 0xfe) {
    return stripBom(decodeWithLabel(data, 'utf-16le'));
  }
  if (data.length >= 2 && data[0] === 0xfe && data[1] === 0xff) {
    return stripBom(decodeWithLabel(data, 'utf-16be'));
  }

  const declared = getCharset(contentType);
  const sniffed = declared ? null : sniffCharset(data);
  const label = CHARSET_ALIASES[declared || sniffed || 'utf-8'] || 'utf-8';
  return stripBom(decodeWithLabel(data, label));
}

/** @param {string} text @returns {string} */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 抓取 URL 并返回解压后的原始字节。
 *
 * @param {string|URL} url 目标 URL（仅 http/https）
 * @param {FetchOptions} [options]
 * @returns {Promise<FetchBytesResult>}
 * @throws {Error} code ∈ PROXY_ERROR | PROXY_AUTH_REQUIRED | TIMEOUT | ABORTED | TLS_ERROR |
 *                 NETWORK_ERROR | REDIRECT_ERROR | TOO_LARGE | BAD_URL
 */
export async function fetchBytes(url, options = {}) {
  const start = Date.now();
  const opts = normalizeOptions(options);
  const target = parseTargetUrl(url);
  const proxy = normalizeProxy(opts.proxy);
  const baseHeaders = buildBaseHeaders(opts);
  let method = opts.method;
  let body = toBodyBuffer(opts.body);
  if (body !== null && baseHeaders['content-length'] === undefined && baseHeaders['transfer-encoding'] === undefined) {
    baseHeaders['content-length'] = String(body.length);
  }

  return await new Promise((resolve, reject) => {
    const state = { cleanups: [] };
    let settled = false;
    let timer = null;
    /** @type {(() => void)|null} */
    let onAbort = null;
    const signal = opts.signal;

    /**
     * @param {Error|null} err
     * @param {any} [value]
     */
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch {
          /* ignore */
        }
      }
      while (state.cleanups.length > 0) {
        const fn = state.cleanups.pop();
        try {
          fn();
        } catch {
          /* ignore */
        }
      }
      if (err) reject(err);
      else resolve(value);
    };

    timer = setTimeout(() => {
      finish(
        codedError('TIMEOUT', `Request timed out after ${opts.timeoutMs}ms: ${target.href}`, {
          url: target.href,
          timeoutMs: opts.timeoutMs,
        })
      );
    }, opts.timeoutMs);

    if (signal) {
      if (signal.aborted) {
        finish(codedError('ABORTED', `Request aborted: ${target.href}`, { url: target.href }));
        return;
      }
      onAbort = () => finish(codedError('ABORTED', `Request aborted: ${target.href}`, { url: target.href }));
      signal.addEventListener('abort', onAbort, { once: true });
    }

    /** @returns {Promise<any>} */
    const run = async () => {
      let currentUrl = target;
      let currentMethod = method;
      let currentBody = body;
      let headers = { ...baseHeaders };
      let redirects = 0;

      for (;;) {
        const response = await requestOnce(
          currentUrl,
          {
            proxy,
            opts,
            method: currentMethod,
            body: currentBody,
            headers,
            maxBytes: opts.maxBytes,
            strictMaxBytes: opts.strictMaxBytes,
            redirect: opts.redirect,
          },
          state
        );

        const status = response.status;
        const location = response.headers.location;
        if (proxy && status === 407) {
          throw codedError('PROXY_AUTH_REQUIRED', `Proxy requires authentication (HTTP 407) for ${currentUrl.href}`, {
            url: currentUrl.href,
            status,
          });
        }
        if (opts.redirect === 'follow' && isRedirectStatus(status) && location) {
          if (redirects >= opts.maxRedirects) {
            throw codedError(
              'REDIRECT_ERROR',
              `Too many redirects (>${opts.maxRedirects}) while fetching ${target.href}`,
              { url: currentUrl.href, status }
            );
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, currentUrl);
          } catch {
            throw codedError('REDIRECT_ERROR', `Invalid redirect location "${location}" from ${currentUrl.href}`, {
              url: currentUrl.href,
              status,
            });
          }
          if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
            throw codedError(
              'REDIRECT_ERROR',
              `Redirect to unsupported protocol "${nextUrl.protocol}": ${nextUrl.href}`,
              { url: currentUrl.href, status }
            );
          }
          nextUrl.username = '';
          nextUrl.password = '';
          nextUrl.hash = '';
          const sameOrigin = nextUrl.origin === currentUrl.origin;
          const switchToGet =
            status === 303 || ((status === 301 || status === 302) && currentMethod !== 'GET' && currentMethod !== 'HEAD');
          if (switchToGet) {
            currentMethod = 'GET';
            currentBody = null;
            delete headers['content-type'];
            delete headers['content-length'];
            delete headers['transfer-encoding'];
          }
          if (!sameOrigin) {
            delete headers.authorization;
            delete headers.cookie;
          }
          redirects += 1;
          currentUrl = nextUrl;
          continue;
        }

        const decodedBody = await decompressBody(response.body, response.headers['content-encoding'], {
          truncated: response.truncated,
        });
        return {
          status,
          url: currentUrl.href,
          headers: response.headers,
          body: decodedBody,
          bytes: response.bytes,
          truncated: response.truncated,
          elapsedMs: Date.now() - start,
        };
      }
    };

    run().then(
      (value) => finish(null, value),
      (err) => finish(err)
    );
  });
}

/**
 * 抓取 URL 并返回按 charset 解码后的文本。
 *
 * @param {string|URL} url 目标 URL（仅 http/https）
 * @param {FetchOptions} [options]
 * @returns {Promise<FetchTextResult>}
 * @throws {Error} code 同 fetchBytes
 */
export async function fetchText(url, options = {}) {
  const start = Date.now();
  const response = await fetchBytes(url, options);
  const body = decodeBody(response.body, response.headers['content-type']);
  return {
    status: response.status,
    url: response.url,
    headers: response.headers,
    body,
    bytes: response.bytes,
    truncated: response.truncated,
    elapsedMs: Date.now() - start,
  };
}
