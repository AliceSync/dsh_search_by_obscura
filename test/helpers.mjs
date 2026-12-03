/**
 * test/helpers.mjs — 离线测试辅助：本地 HTTP/HTTPS 服务、自建 HTTP 代理、自建 SOCKS5 代理、
 * 假 obscura 脚本、环境变量隔离工具。
 *
 * 仅用于 `node --test dev/net/test`；不会联网。
 */

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Buffer } from 'node:buffer';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

export const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

const noop = () => {};

/** @param {net.Server} server */
export async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { port: address.port, host };
}

/** 创建临时目录并在测试结束时删除。 */
export function makeTempDir(prefix = 'obscura-net-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * 启动本地 HTTP 服务。
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void} handler
 */
export async function startHttpServer(handler) {
  const server = http.createServer((req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        handler(req, res, Buffer.concat(chunks));
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  const { port } = await listen(server);
  return {
    server,
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * 启动本地 HTTPS 服务（自签名证书，测试里通过 options.ca 信任）。
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, body: Buffer) => void} handler
 */
export async function startHttpsServer(handler) {
  const key = fs.readFileSync(path.join(FIXTURES_DIR, 'localhost-key.pem'));
  const cert = fs.readFileSync(path.join(FIXTURES_DIR, 'localhost-cert.pem'));
  const server = https.createServer({ key, cert }, (req, res) => {
    /** @type {Buffer[]} */
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        handler(req, res, Buffer.concat(chunks));
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });
  });
  const { port } = await listen(server);
  return {
    server,
    port,
    origin: `https://localhost:${port}`,
    key,
    cert,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * @param {string} authority 形如 host:port 或 [::1]:port
 * @returns {{host: string, port: number}}
 */
function splitAuthority(authority) {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    const host = authority.slice(1, end);
    const port = Number(authority.slice(end + 1).replace(/^:/, '')) || 443;
    return { host, port };
  }
  const idx = authority.lastIndexOf(':');
  if (idx === -1) return { host: authority, port: 443 };
  return { host: authority.slice(0, idx), port: Number(authority.slice(idx + 1)) || 443 };
}

/**
 * 启动一个自建 HTTP 代理：支持普通转发（absolute-form）与 CONNECT 隧道，可选 Basic 认证。
 *
 * @param {{auth?: {user: string, pass: string}|null, connectStatus?: number, rejectConnect?: boolean}} [options]
 */
export async function startHttpProxy(options = {}) {
  const auth = options.auth || null;
  /** @type {{user: string, pass: string}|null} */
  const expected = auth;
  const stats = {
    /** @type {Array<{method: string, url: string, headers: Record<string, any>}>} */
    requests: [],
    /** @type {Array<{authority: string, auth: string|undefined}>} */
    connects: [],
  };

  /** @param {Record<string, any>} headers */
  const authOk = (headers) => {
    if (!expected) return true;
    const value = headers['proxy-authorization'];
    const want = `Basic ${Buffer.from(`${expected.user}:${expected.pass}`).toString('base64')}`;
    return value === want;
  };

  const server = http.createServer((req, res) => {
    stats.requests.push({ method: req.method || '', url: req.url || '', headers: req.headers });
    if (!authOk(req.headers)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="test"' });
      res.end('proxy auth required');
      return;
    }
    /** @type {URL} */
    let target;
    try {
      target = new URL(req.url || '');
    } catch {
      res.writeHead(400);
      res.end('bad proxy request');
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400);
      res.end('forward mode only supports http targets');
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    delete headers['proxy-connection'];
    const proxyReq = http.request(
      {
        hostname: target.hostname.replace(/^\[|\]$/g, ''),
        port: target.port || 80,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', () => {
      res.writeHead(502);
      res.end('proxy upstream error');
    });
    req.pipe(proxyReq);
  });

  server.on('connect', (req, clientSocket, head) => {
    clientSocket.on('error', noop);
    stats.connects.push({ authority: req.url || '', auth: req.headers['proxy-authorization'] });
    if (!authOk(req.headers)) {
      clientSocket.write(
        'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\nContent-Length: 0\r\n\r\n'
      );
      clientSocket.destroy();
      return;
    }
    if (options.connectStatus && options.connectStatus !== 200) {
      clientSocket.write(
        `HTTP/1.1 ${options.connectStatus} Connect Failed\r\nContent-Length: 0\r\n\r\n`
      );
      clientSocket.destroy();
      return;
    }
    const { host, port } = splitAuthority(req.url || '');
    const targetSocket = net.connect({ host, port }, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });
    targetSocket.on('error', () => {
      try {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      } catch {
        /* ignore */
      }
      clientSocket.destroy();
    });
    clientSocket.on('close', () => targetSocket.destroy());
  });

  const { port } = await listen(server);
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * 极简 socket 读取器（测试辅助）。
 * @param {net.Socket} socket
 */
function attachReader(socket) {
  /** @type {Buffer} */
  let buffer = Buffer.alloc(0);
  let ended = false;
  /** @type {Error|null} */
  let error = null;
  /** @type {Array<{n: number, resolve: (b: Buffer) => void, reject: (e: Error) => void}>} */
  const pending = [];

  const pump = () => {
    while (pending.length > 0) {
      const waiter = pending[0];
      if (buffer.length >= waiter.n) {
        pending.shift();
        const out = buffer.subarray(0, waiter.n);
        buffer = buffer.subarray(waiter.n);
        waiter.resolve(out);
        continue;
      }
      if (error) {
        pending.shift();
        waiter.reject(error);
        continue;
      }
      if (ended) {
        pending.shift();
        waiter.reject(new Error('socket closed'));
        continue;
      }
      break;
    }
  };
  const onData = (/** @type {Buffer} */ chunk) => {
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
    pump();
  };
  const onEnd = () => {
    ended = true;
    pump();
  };
  const onError = (/** @type {Error} */ err) => {
    error = err;
    pump();
  };
  socket.on('data', onData);
  socket.on('end', onEnd);
  socket.on('error', onError);

  return {
    read(n) {
      return new Promise((resolve, reject) => {
        pending.push({ n, resolve, reject });
        pump();
      });
    },
    detach() {
      socket.off('data', onData);
      socket.off('end', onEnd);
      socket.off('error', onError);
      const leftover = buffer;
      buffer = Buffer.alloc(0);
      if (leftover.length > 0) socket.unshift(leftover);
      return leftover;
    },
  };
}

/**
 * 启动自建 SOCKS5 代理（无认证 / 用户名密码认证 / 可模拟连接失败）。
 *
 * @param {{auth?: {user: string, pass: string}|null, failReply?: number|null}} [options]
 */
export async function startSocks5Proxy(options = {}) {
  const auth = options.auth || null;
  const failReply = options.failReply ?? null;
  const stats = {
    connections: 0,
    /** @type {Array<{host: string, port: number, auth: boolean}>} */
    connects: [],
    /** @type {Array<{user: string, pass: string}>} */
    authAttempts: [],
  };

  const server = net.createServer(async (socket) => {
    stats.connections += 1;
    socket.on('error', noop);
    const reader = attachReader(socket);
    try {
      const greeting = await reader.read(2);
      if (greeting[0] !== 0x05) {
        socket.destroy();
        return;
      }
      const methodCount = greeting[1];
      const methods = await reader.read(methodCount);
      const supportsUserPass = Array.from(methods).includes(0x02);
      if (auth) {
        if (!supportsUserPass) {
          socket.write(Buffer.from([0x05, 0xff]));
          socket.end();
          return;
        }
        socket.write(Buffer.from([0x05, 0x02]));
        const authHead = await reader.read(2);
        if (authHead[0] !== 0x01) {
          socket.destroy();
          return;
        }
        const username = (await reader.read(authHead[1])).toString('utf8');
        const plen = (await reader.read(1))[0];
        const password = (await reader.read(plen)).toString('utf8');
        stats.authAttempts.push({ user: username, pass: password });
        if (username !== auth.user || password !== auth.pass) {
          socket.write(Buffer.from([0x01, 0x01]));
          socket.end();
          return;
        }
        socket.write(Buffer.from([0x01, 0x00]));
      } else {
        socket.write(Buffer.from([0x05, 0x00]));
      }

      const requestHead = await reader.read(4);
      if (requestHead[0] !== 0x05 || requestHead[1] !== 0x01) {
        socket.destroy();
        return;
      }
      const atyp = requestHead[3];
      let host;
      if (atyp === 0x01) {
        host = Array.from(await reader.read(4)).join('.');
      } else if (atyp === 0x03) {
        const length = (await reader.read(1))[0];
        host = (await reader.read(length)).toString('utf8');
      } else if (atyp === 0x04) {
        const raw = await reader.read(16);
        const parts = [];
        for (let i = 0; i < 16; i += 2) parts.push(raw.readUInt16BE(i).toString(16));
        host = parts.join(':');
      } else {
        socket.destroy();
        return;
      }
      const port = (await reader.read(2)).readUInt16BE(0);
      stats.connects.push({ host, port, auth: Boolean(auth) });

      if (failReply !== null) {
        socket.write(Buffer.from([0x05, failReply, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        socket.end();
        return;
      }

      const targetSocket = net.connect({ host, port }, () => {
        reader.detach();
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        targetSocket.pipe(socket);
        socket.pipe(targetSocket);
      });
      targetSocket.on('error', () => {
        try {
          socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        } catch {
          /* ignore */
        }
        socket.destroy();
      });
      socket.on('close', () => targetSocket.destroy());
    } catch {
      socket.destroy();
    }
  });

  const { port } = await listen(server);
  return {
    server,
    port,
    url: `socks5://127.0.0.1:${port}`,
    urlRemoteDns: `socks5h://127.0.0.1:${port}`,
    stats,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * 写一个假 obscura 可执行脚本（node shebang 指向当前 node，避免依赖 PATH）。
 * @param {string} dir
 * @param {string} source JS 源码（会被原样包在脚本里）
 * @param {string} [name]
 * @returns {string} 可执行文件绝对路径
 */
export function createFakeObscura(dir, source, name = 'obscura') {
  const file = path.join(dir, name);
  const shebang = `#!${process.execPath}\n`;
  fs.writeFileSync(file, shebang + source + '\n', { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

/**
 * 在受控环境变量下执行回调，结束后恢复。
 * @param {Record<string, string|undefined>} vars 值为 undefined 表示删除该变量
 * @param {() => any} fn
 */
export async function withEnv(vars, fn) {
  const saved = new Map();
  for (const key of Object.keys(vars)) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(vars)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return await fn();
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

export { noop };
