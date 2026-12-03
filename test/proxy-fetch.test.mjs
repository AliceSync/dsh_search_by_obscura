/**
 * proxy-fetch.test.mjs — 离线单元测试（不联网）。
 *
 * 覆盖：直连 GET/POST、重定向、gzip/deflate/br、timeout、abort、maxBytes 截断、
 * 非法 URL、charset 解码、HTTP 代理普通转发、CONNECT + TLS、代理认证、SOCKS5/SOCKS5H。
 */

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { fetchText, fetchBytes, normalizeProxy, decodeBody } from '../src/proxy-fetch.js';
import {
  startHttpServer,
  startHttpsServer,
  startHttpProxy,
  startSocks5Proxy,
} from './helpers.mjs';

// ---------------------------------------------------------------------------
// 测试夹具：本地 HTTP / HTTPS 服务 + 自建代理
// ---------------------------------------------------------------------------

/** @type {Awaited<ReturnType<typeof startHttpServer>>} */
let main;
/** @type {Awaited<ReturnType<typeof startHttpsServer>>} */
let secure;
/** @type {Awaited<ReturnType<typeof startHttpProxy>>} */
let proxy;
/** @type {Awaited<ReturnType<typeof startHttpProxy>>} */
let authProxy;
/** @type {Awaited<ReturnType<typeof startHttpProxy>>} */
let brokenConnectProxy;
/** @type {Awaited<ReturnType<typeof startSocks5Proxy>>} */
let socks;
/** @type {Awaited<ReturnType<typeof startSocks5Proxy>>} */
let authSocks;
/** @type {Awaited<ReturnType<typeof startSocks5Proxy>>} */
let failingSocks;

const GBK_ZHONGWEN_CESHI = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4]); // 中文测试
const LATIN1_CAFE = Buffer.from([0x63, 0x61, 0x66, 0xe9]); // café
const LARGE_TEXT = 'x'.repeat(100_000);
const EXACT_TEXT = 'y'.repeat(1_000);

/** @param {import('node:http').ServerResponse} res @param {number} status @param {Record<string,string>} headers @param {Buffer|string} body */
function send(res, status, headers, body) {
  res.writeHead(status, headers);
  res.end(body);
}

/** @type {Set<import('node:http').ServerResponse>} */
const openResponses = new Set();

function mainHandler(req, res, body) {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;
  switch (pathname) {
    case '/hello':
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, 'Hello, world!');
    case '/echo':
      return send(
        res,
        200,
        { 'content-type': 'application/json; charset=utf-8' },
        JSON.stringify({ method: req.method, headers: req.headers, body: body.toString('utf8') })
      );
    case '/redirect':
      return send(res, 302, { location: '/hello' }, '');
    case '/redirect-303':
      return send(res, 303, { location: '/echo' }, '');
    case '/redirect-chain':
      return send(res, 301, { location: '/redirect-chain-2' }, '');
    case '/redirect-chain-2':
      return send(res, 307, { location: '/hello' }, '');
    case '/redirect-loop':
      return send(res, 302, { location: '/redirect-loop' }, '');
    case '/redirect-ftp':
      return send(res, 302, { location: 'ftp://example.com/file' }, '');
    case '/gzip': {
      const compressed = zlib.gzipSync(Buffer.from('gzip body ✓', 'utf8'));
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' }, compressed);
    }
    case '/deflate': {
      const compressed = zlib.deflateSync(Buffer.from('deflate body', 'utf8'));
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'deflate' }, compressed);
    }
    case '/br': {
      const compressed = zlib.brotliCompressSync(Buffer.from('brotli body', 'utf8'));
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'br' }, compressed);
    }
    case '/large':
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, LARGE_TEXT);
    case '/exact':
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, EXACT_TEXT);
    case '/gzip-large': {
      // 不可压缩数据，保证压缩后字节数远大于测试用的 maxBytes
      const compressed = zlib.gzipSync(randomBytes(200_000));
      return send(res, 200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' }, compressed);
    }
    case '/slow':
      openResponses.add(res);
      res.on('close', () => openResponses.delete(res));
      return undefined; // 故意不响应
    case '/gbk':
      return send(res, 200, { 'content-type': 'text/html; charset=gbk' }, GBK_ZHONGWEN_CESHI);
    case '/latin1':
      return send(res, 200, { 'content-type': 'text/plain; charset=iso-8859-1' }, LATIN1_CAFE);
    case '/bom':
      return send(
        res,
        200,
        { 'content-type': 'text/plain' },
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('bom text', 'utf8')])
      );
    case '/meta-gbk':
      return send(
        res,
        200,
        { 'content-type': 'text/html' },
        Buffer.concat([Buffer.from('<html><head><meta charset="gbk"></head><body>'), GBK_ZHONGWEN_CESHI, Buffer.from('</body></html>')])
      );
    case '/ua-echo': {
      const data = JSON.stringify({ ua: req.headers['user-agent'], al: req.headers['accept-language'], host: req.headers.host });
      return send(res, 200, { 'content-type': 'application/json' }, data);
    }
    case '/close-without-end':
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('partial');
      setTimeout(() => res.destroy(), 20);
      return undefined;
    default:
      return send(res, 404, { 'content-type': 'text/plain' }, 'not found');
  }
}

function secureHandler(req, res) {
  send(res, 200, { 'content-type': 'text/plain; charset=utf-8' }, `secure hello ${req.url}`);
}

before(async () => {
  main = await startHttpServer(mainHandler);
  secure = await startHttpsServer(secureHandler);
  proxy = await startHttpProxy();
  authProxy = await startHttpProxy({ auth: { user: 'alice', pass: 's3cret' } });
  brokenConnectProxy = await startHttpProxy({ connectStatus: 502 });
  socks = await startSocks5Proxy();
  authSocks = await startSocks5Proxy({ auth: { user: 'bob', pass: 'hunter2' } });
  failingSocks = await startSocks5Proxy({ failReply: 0x05 });
});

after(async () => {
  for (const res of openResponses) {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  }
  await Promise.all([
    main.close(),
    secure.close(),
    proxy.close(),
    authProxy.close(),
    brokenConnectProxy.close(),
    socks.close(),
    authSocks.close(),
    failingSocks.close(),
  ]);
});

/**
 * @param {Promise<any>} promise
 * @param {string} code
 * @returns {Promise<Error>}
 */
async function assertRejectsWithCode(promise, code) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = /** @type {Error & {code?: string}} */ (err);
  }
  assert.ok(caught, `expected rejection with code ${code}, but promise resolved`);
  assert.equal(caught.code, code, `expected code ${code}, got ${caught.code}: ${caught.message}`);
  return caught;
}

// ---------------------------------------------------------------------------
// 直连基础
// ---------------------------------------------------------------------------

test('直连 GET：状态/URL/头/文本/字节数/耗时', async () => {
  const result = await fetchText(`${main.origin}/hello`);
  assert.equal(result.status, 200);
  assert.equal(result.url, `${main.origin}/hello`);
  assert.equal(result.body, 'Hello, world!');
  assert.equal(result.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(result.bytes, Buffer.byteLength('Hello, world!'));
  assert.equal(result.truncated, false);
  assert.ok(result.elapsedMs >= 0);
  assert.ok(result.headers['content-length'] || result.headers['transfer-encoding']);
});

test('直连 POST：body 与 content-length 正确传递', async () => {
  const result = await fetchText(`${main.origin}/echo`, {
    method: 'POST',
    body: 'payload=42',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  const data = JSON.parse(result.body);
  assert.equal(data.method, 'POST');
  assert.equal(data.body, 'payload=42');
  assert.equal(data.headers['content-length'], '10');
  assert.equal(data.headers['content-type'], 'application/x-www-form-urlencoded');
});

test('自定义 User-Agent / Accept-Language 覆盖默认值', async () => {
  const result = await fetchText(`${main.origin}/ua-echo`, {
    userAgent: 'TestAgent/1.0',
    acceptLanguage: 'en-US,en;q=0.5',
  });
  const data = JSON.parse(result.body);
  assert.equal(data.ua, 'TestAgent/1.0');
  assert.equal(data.al, 'en-US,en;q=0.5');
  assert.equal(data.host, `127.0.0.1:${main.port}`);
});

test('fetchBytes 返回解压后的 Buffer 且 bytes 为原始读取量', async () => {
  const result = await fetchBytes(`${main.origin}/gzip`);
  assert.ok(Buffer.isBuffer(result.body));
  assert.equal(result.body.toString('utf8'), 'gzip body ✓');
  assert.equal(result.headers['content-encoding'], 'gzip');
  assert.ok(result.bytes > 0);
  assert.ok(result.bytes < result.body.length + 30);
  assert.equal(result.truncated, false);
});

// ---------------------------------------------------------------------------
// 重定向
// ---------------------------------------------------------------------------

test('301/302/307 重定向跟随并返回最终 URL', async () => {
  const result = await fetchText(`${main.origin}/redirect-chain`);
  assert.equal(result.status, 200);
  assert.equal(result.url, `${main.origin}/hello`);
  assert.equal(result.body, 'Hello, world!');
});

test('303 重定向把 POST 降级为 GET 并丢弃 body', async () => {
  const result = await fetchText(`${main.origin}/redirect-303`, { method: 'POST', body: 'should-be-dropped' });
  const data = JSON.parse(result.body);
  assert.equal(data.method, 'GET');
  assert.equal(data.body, '');
  assert.equal(result.url, `${main.origin}/echo`);
});

test('redirect: manual 不跟随，返回 3xx', async () => {
  const result = await fetchText(`${main.origin}/redirect`, { redirect: 'manual' });
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, '/hello');
  assert.equal(result.url, `${main.origin}/redirect`);
});

test('重定向循环超过 maxRedirects 抛 REDIRECT_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/redirect-loop`, { maxRedirects: 3 }), 'REDIRECT_ERROR');
});

test('重定向到非 http(s) 协议抛 REDIRECT_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/redirect-ftp`), 'REDIRECT_ERROR');
});

// ---------------------------------------------------------------------------
// 解压 / 截断 / 超时 / abort / 非法 URL
// ---------------------------------------------------------------------------

test('gzip 自动解压', async () => {
  const result = await fetchText(`${main.origin}/gzip`);
  assert.equal(result.body, 'gzip body ✓');
});

test('deflate 自动解压', async () => {
  const result = await fetchText(`${main.origin}/deflate`);
  assert.equal(result.body, 'deflate body');
});

test('brotli 自动解压', async () => {
  const result = await fetchText(`${main.origin}/br`);
  assert.equal(result.body, 'brotli body');
});

test('maxBytes 截断：truncated=true 且 bytes=maxBytes', async () => {
  const result = await fetchText(`${main.origin}/large`, { maxBytes: 1_000 });
  assert.equal(result.truncated, true);
  assert.equal(result.bytes, 1_000);
  assert.equal(result.body.length, 1_000);
});

test('maxBytes 恰好等于 body 长度时不算截断', async () => {
  const result = await fetchBytes(`${main.origin}/exact`, { maxBytes: 1_000 });
  assert.equal(result.truncated, false);
  assert.equal(result.bytes, 1_000);
  assert.equal(result.body.length, 1_000);
});

test('strictMaxBytes=true 时超限抛 TOO_LARGE', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/large`, { maxBytes: 1_000, strictMaxBytes: true }), 'TOO_LARGE');
});

test('截断的 gzip 响应仍返回可用文本（容忍尾部损坏）', async () => {
  const result = await fetchText(`${main.origin}/gzip-large`, { maxBytes: 2_000 });
  assert.equal(result.truncated, true);
  assert.equal(typeof result.body, 'string');
  assert.equal(result.bytes, 2_000);
});

test('timeoutMs 超时抛 TIMEOUT 并清理连接', async () => {
  const started = Date.now();
  await assertRejectsWithCode(fetchText(`${main.origin}/slow`, { timeoutMs: 150 }), 'TIMEOUT');
  assert.ok(Date.now() - started < 2_000, 'timeout should fire promptly');
});

test('AbortSignal 中断抛 ABORTED', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assertRejectsWithCode(fetchText(`${main.origin}/slow`, { signal: controller.signal, timeoutMs: 5_000 }), 'ABORTED');
});

test('已 abort 的 signal 立即抛 ABORTED', async () => {
  const controller = new AbortController();
  controller.abort();
  await assertRejectsWithCode(fetchText(`${main.origin}/hello`, { signal: controller.signal }), 'ABORTED');
});

test('非法 URL 抛 BAD_URL', async () => {
  await assertRejectsWithCode(fetchText('not a url'), 'BAD_URL');
  await assertRejectsWithCode(fetchText('ftp://example.com/file'), 'BAD_URL');
  await assertRejectsWithCode(fetchText(''), 'BAD_URL');
});

// ---------------------------------------------------------------------------
// charset
// ---------------------------------------------------------------------------

test('charset=gbk 正确解码', async () => {
  const result = await fetchText(`${main.origin}/gbk`);
  assert.equal(result.body, '中文测试');
});

test('charset=iso-8859-1 正确解码', async () => {
  const result = await fetchText(`${main.origin}/latin1`);
  assert.equal(result.body, 'café');
});

test('UTF-8 BOM 被剥离', async () => {
  const result = await fetchText(`${main.origin}/bom`);
  assert.equal(result.body, 'bom text');
});

test('Content-Type 无 charset 时按 HTML meta 嗅探 gbk', async () => {
  const result = await fetchText(`${main.origin}/meta-gbk`);
  assert.match(result.body, /中文测试/);
});

test('decodeBody 支持 gbk/gb18030/iso-8859-1 与未知 charset 回退', () => {
  assert.equal(decodeBody(GBK_ZHONGWEN_CESHI, 'text/html; charset=gbk'), '中文测试');
  assert.equal(decodeBody(GBK_ZHONGWEN_CESHI, 'text/html; charset="GB2312"'), '中文测试');
  assert.equal(decodeBody(GBK_ZHONGWEN_CESHI, 'text/plain; charset=gb18030'), '中文测试');
  assert.equal(decodeBody(LATIN1_CAFE, 'text/plain; charset=iso-8859-1'), 'café');
  assert.equal(decodeBody(Buffer.from('plain', 'utf8'), 'text/plain'), 'plain');
  assert.equal(decodeBody(Buffer.from('plain', 'utf8'), 'text/plain; charset=made-up'), 'plain');
  // gb18030（GBK 超集）也走 TextDecoder
  assert.equal(decodeBody(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), 'text/html; charset=gb18030'), '你好');
});

// ---------------------------------------------------------------------------
// normalizeProxy
// ---------------------------------------------------------------------------

test('normalizeProxy：空值返回 null', () => {
  assert.equal(normalizeProxy(undefined), null);
  assert.equal(normalizeProxy(null), null);
  assert.equal(normalizeProxy(''), null);
  assert.equal(normalizeProxy('   '), null);
});

test('normalizeProxy：解析四种 scheme、默认端口与认证', () => {
  assert.deepEqual(normalizeProxy('http://127.0.0.1:8080'), { scheme: 'http', host: '127.0.0.1', port: 8080 });
  assert.deepEqual(normalizeProxy('https://proxy.example'), { scheme: 'https', host: 'proxy.example', port: 443 });
  assert.deepEqual(normalizeProxy('socks5://127.0.0.1'), { scheme: 'socks5', host: '127.0.0.1', port: 1080 });
  assert.deepEqual(normalizeProxy('socks5h://127.0.0.1:1080'), { scheme: 'socks5h', host: '127.0.0.1', port: 1080 });
  assert.deepEqual(normalizeProxy('127.0.0.1:3128'), { scheme: 'http', host: '127.0.0.1', port: 3128 });
  assert.deepEqual(normalizeProxy(new URL('http://127.0.0.1:9000')), { scheme: 'http', host: '127.0.0.1', port: 9000 });
  assert.deepEqual(normalizeProxy('http://a%40b:p%3Ass@127.0.0.1:8080'), {
    scheme: 'http',
    host: '127.0.0.1',
    port: 8080,
    auth: { user: 'a@b', pass: 'p:ss' },
  });
});

test('normalizeProxy：非法代理抛 PROXY_ERROR', () => {
  assert.throws(() => normalizeProxy('ftp://proxy:21'), (err) => err.code === 'PROXY_ERROR');
  assert.throws(() => normalizeProxy('http://'), (err) => err.code === 'PROXY_ERROR');
  assert.throws(() => normalizeProxy(42), (err) => err.code === 'PROXY_ERROR');
});

// ---------------------------------------------------------------------------
// HTTP 代理（普通转发 + CONNECT）
// ---------------------------------------------------------------------------

test('HTTP 代理普通转发：GET http 目标', async () => {
  const result = await fetchText(`${main.origin}/hello`, { proxy: proxy.url });
  assert.equal(result.status, 200);
  assert.equal(result.body, 'Hello, world!');
  assert.ok(proxy.stats.requests.length >= 1);
  const last = proxy.stats.requests[proxy.stats.requests.length - 1];
  assert.equal(last.url, `${main.origin}/hello`);
  assert.equal(last.method, 'GET');
});

test('直连 https + 指定 CA 成功；不指定 CA 抛 TLS_ERROR', async () => {
  const result = await fetchText(`${secure.origin}/secure`, { ca: secure.cert });
  assert.equal(result.status, 200);
  assert.match(result.body, /secure hello/);

  await assertRejectsWithCode(fetchText(`${secure.origin}/secure`), 'TLS_ERROR');
});

test('HTTP 代理 CONNECT + TLS：https 目标成功', async () => {
  const result = await fetchText(`${secure.origin}/tunnel`, { proxy: proxy.url, ca: secure.cert });
  assert.equal(result.status, 200);
  assert.match(result.body, /secure hello \/tunnel/);
  assert.ok(proxy.stats.connects.length >= 1);
  assert.match(proxy.stats.connects[proxy.stats.connects.length - 1].authority, /^localhost:\d+$/);
});

test('HTTP 代理 CONNECT 且不信任自签证书时抛 TLS_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`${secure.origin}/tunnel`, { proxy: proxy.url }), 'TLS_ERROR');
});

test('HTTP 代理 Basic 认证：普通转发缺少凭据抛 PROXY_AUTH_REQUIRED', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/hello`, { proxy: authProxy.url }), 'PROXY_AUTH_REQUIRED');
});

test('HTTP 代理 Basic 认证：普通转发带凭据成功', async () => {
  const authedUrl = authProxy.url.replace('http://', 'http://alice:s3cret@');
  const result = await fetchText(`${main.origin}/hello`, { proxy: authedUrl });
  assert.equal(result.body, 'Hello, world!');
  assert.ok(authProxy.stats.requests.length >= 1);
});

test('HTTP 代理 Basic 认证：CONNECT 带凭据成功', async () => {
  const authedUrl = authProxy.url.replace('http://', 'http://alice:s3cret@');
  const result = await fetchText(`${secure.origin}/tunnel-auth`, { proxy: authedUrl, ca: secure.cert });
  assert.match(result.body, /secure hello \/tunnel-auth/);
});

test('HTTP 代理 Basic 认证：CONNECT 缺少凭据抛 PROXY_AUTH_REQUIRED', async () => {
  await assertRejectsWithCode(fetchText(`${secure.origin}/tunnel`, { proxy: authProxy.url, ca: secure.cert }), 'PROXY_AUTH_REQUIRED');
});

test('HTTP 代理不可达抛 PROXY_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/hello`, { proxy: 'http://127.0.0.1:1' }), 'PROXY_ERROR');
});

test('HTTP 代理 CONNECT 返回 502 时抛 PROXY_ERROR', async () => {
  await assertRejectsWithCode(
    fetchText(`${secure.origin}/tunnel`, { proxy: brokenConnectProxy.url, ca: secure.cert }),
    'PROXY_ERROR'
  );
});

// ---------------------------------------------------------------------------
// SOCKS5 / SOCKS5H
// ---------------------------------------------------------------------------

test('SOCKS5 代理：本地解析域名访问 http 目标', async () => {
  const result = await fetchText(`http://localhost:${main.port}/hello`, { proxy: socks.url });
  assert.equal(result.body, 'Hello, world!');
  assert.ok(socks.stats.connects.some((c) => c.port === main.port));
});

test('SOCKS5H 代理：远端解析域名访问 http 目标', async () => {
  const result = await fetchText(`http://localhost:${main.port}/hello`, { proxy: socks.urlRemoteDns });
  assert.equal(result.body, 'Hello, world!');
  assert.ok(socks.stats.connects.some((c) => c.host === 'localhost'));
});

test('SOCKS5 代理：https 目标（SOCKS 隧道 + TLS）', async () => {
  const result = await fetchText(`${secure.origin}/via-socks`, { proxy: socks.url, ca: secure.cert });
  assert.match(result.body, /secure hello \/via-socks/);
});

test('SOCKS5 认证：凭据正确时成功', async () => {
  const authedUrl = authSocks.url.replace('socks5://', 'socks5://bob:hunter2@');
  const result = await fetchText(`http://127.0.0.1:${main.port}/hello`, { proxy: authedUrl });
  assert.equal(result.body, 'Hello, world!');
  assert.ok(authSocks.stats.authAttempts.some((a) => a.user === 'bob'));
});

test('SOCKS5 认证：凭据错误抛 PROXY_AUTH_REQUIRED', async () => {
  const badUrl = authSocks.url.replace('socks5://', 'socks5://bob:wrong@');
  await assertRejectsWithCode(fetchText(`http://127.0.0.1:${main.port}/hello`, { proxy: badUrl }), 'PROXY_AUTH_REQUIRED');
});

test('SOCKS5 认证：未提供凭据抛 PROXY_AUTH_REQUIRED', async () => {
  await assertRejectsWithCode(fetchText(`http://127.0.0.1:${main.port}/hello`, { proxy: authSocks.url }), 'PROXY_AUTH_REQUIRED');
});

test('SOCKS5 目标不可达时抛 PROXY_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`http://127.0.0.1:${main.port}/hello`, { proxy: failingSocks.url }), 'PROXY_ERROR');
});

test('SOCKS5 代理不可达抛 PROXY_ERROR', async () => {
  await assertRejectsWithCode(fetchText(`${main.origin}/hello`, { proxy: 'socks5://127.0.0.1:1' }), 'PROXY_ERROR');
});
