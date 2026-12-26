/**
 * obscura.test.mjs — Obscura CLI 封装的离线单元测试（不联网）。
 *
 * 用临时目录里的假 obscura 脚本验证：路径解析优先级、版本读取、argv 拼装顺序、
 * 超时 SIGTERM→SIGKILL、abort、stdout 截断、结构化失败、eval JSON 解析。
 */

import test, { before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_OBSCURA_CANDIDATES,
  OBSCURA_NOT_FOUND,
  obscuraEval,
  obscuraFetch,
  obscuraVersion,
  resolveObscuraPath,
} from '../src/obscura.js';
import { createFakeObscura, makeTempDir, withEnv } from './helpers.mjs';

/** @type {string} */
let tmpRoot;
/** @type {string} */
let binDir;
/** @type {string} */
let emptyDir;
/** @type {string} */
let emptyHome;
/** @type {string} */
let pathDir;

/** @type {Record<string, string>} */
const fake = {};

const CLEAN_ENV = () => ({
  OBSCURA_PATH: undefined,
  OBSCURA_BIN: undefined,
  PATH: emptyDir,
  HOME: emptyHome,
});

before(() => {
  // A real system installation must never run during a missing-binary test.
  const stat = fs.statSync;
  const systemPaths = DEFAULT_OBSCURA_CANDIDATES.filter(path.isAbsolute).map(name => path.resolve(name));
  mock.method(fs, 'statSync', (file, ...args) => {
    if (systemPaths.includes(file)) throw Object.assign(new Error('missing in test'), { code: 'ENOENT' });
    return stat(file, ...args);
  });
  tmpRoot = makeTempDir('obscura-cli-test-');
  binDir = path.join(tmpRoot, 'bin');
  emptyDir = path.join(tmpRoot, 'empty');
  emptyHome = path.join(tmpRoot, 'home');
  pathDir = path.join(tmpRoot, 'pathdir');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.mkdirSync(emptyHome, { recursive: true });
  fs.mkdirSync(pathDir, { recursive: true });

  fake.version = createFakeObscura(binDir, `process.stdout.write('obscura 9.9.9\\n');`, 'fake-version');
  fake.args = createFakeObscura(
    binDir,
    `process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), myVar: process.env.MY_TEST_VAR || null }));`,
    'fake-args'
  );
  fake.sleep = createFakeObscura(binDir, `setTimeout(() => {}, 60000);`, 'fake-sleep');
  fake.stubborn = createFakeObscura(
    binDir,
    `process.on('SIGTERM', () => { process.stdout.write('GOT_SIGTERM'); }); setInterval(() => {}, 1000);`,
    'fake-stubborn'
  );
  fake.large = createFakeObscura(binDir, `process.stdout.write('A'.repeat(200000));`, 'fake-large');
  fake.json = createFakeObscura(binDir, `process.stdout.write(JSON.stringify({ok: true, items: [1, 2, 3]}));`, 'fake-json');
  fake.jsonNoise = createFakeObscura(
    binDir,
    `process.stdout.write('log line\\n{"value":42}\\n');`,
    'fake-json-noise'
  );
  fake.badJson = createFakeObscura(binDir, `process.stdout.write('not json at all');`, 'fake-bad-json');
  fake.exit3 = createFakeObscura(binDir, `process.stderr.write('boom'); process.exit(3);`, 'fake-exit3');
  fake.env = createFakeObscura(binDir, `process.stdout.write(process.env.MY_TEST_VAR || 'unset');`, 'fake-env');

  // 可执行但没有合法 shebang：spawn 会报 ENOEXEC
  fake.badShebang = path.join(binDir, 'fake-bad-shebang');
  fs.writeFileSync(fake.badShebang, 'this is not a valid executable\n', { mode: 0o755 });
  fs.chmodSync(fake.badShebang, 0o755);

  // 明确不可执行
  fake.notExecutable = path.join(binDir, 'fake-not-executable');
  fs.writeFileSync(fake.notExecutable, `#!${process.execPath}\n`, { mode: 0o644 });
  fs.chmodSync(fake.notExecutable, 0o644);

  // 只含一个名为 obscura 的目录，供 PATH 查找测试
  createFakeObscura(pathDir, `process.stdout.write('from-path');`, 'obscura');
});

after(() => {
  mock.restoreAll();
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

// ---------------------------------------------------------------------------
// resolveObscuraPath
// ---------------------------------------------------------------------------

test('resolveObscuraPath：显式路径优先，返回绝对路径', async () => {
  const resolved = resolveObscuraPath(`  ${fake.version}  `);
  assert.equal(resolved, path.resolve(fake.version));
});

test('resolveObscuraPath：显式路径优先于环境变量', async () => {
  const other = createFakeObscura(binDir, `process.stdout.write('other');`, 'fake-other');
  await withEnv({ OBSCURA_PATH: other }, async () => {
    assert.equal(resolveObscuraPath(fake.version), path.resolve(fake.version));
  });
});

test('resolveObscuraPath：使用 OBSCURA_PATH', async () => {
  await withEnv({ ...CLEAN_ENV(), OBSCURA_PATH: fake.version }, async () => {
    assert.equal(resolveObscuraPath(), path.resolve(fake.version));
  });
});

test('resolveObscuraPath：使用 OBSCURA_BIN', async () => {
  await withEnv({ ...CLEAN_ENV(), OBSCURA_BIN: fake.version }, async () => {
    assert.equal(resolveObscuraPath(), path.resolve(fake.version));
  });
});

test('resolveObscuraPath：在 PATH 中查找 obscura', async () => {
  await withEnv({ ...CLEAN_ENV(), PATH: pathDir }, async () => {
    assert.equal(resolveObscuraPath(), path.join(pathDir, 'obscura'));
  });
});

test('resolveObscuraPath：支持 ~ 展开', async () => {
  const homeFake = path.join(emptyHome, 'obscura-home');
  fs.copyFileSync(fake.version, homeFake);
  fs.chmodSync(homeFake, 0o755);
  await withEnv({ ...CLEAN_ENV(), HOME: emptyHome }, async () => {
    assert.equal(resolveObscuraPath('~/obscura-home'), homeFake);
  });
});

test('resolveObscuraPath：纯命令名走 PATH 查找', async () => {
  await withEnv({ ...CLEAN_ENV(), PATH: pathDir }, async () => {
    assert.equal(resolveObscuraPath('obscura'), path.join(pathDir, 'obscura'));
  });
});

test('resolveObscuraPath：找不到/不可执行时返回 null', async () => {
  await withEnv(CLEAN_ENV(), async () => {
    assert.equal(resolveObscuraPath(), null);
    assert.equal(resolveObscuraPath('/definitely/not/here/obscura'), null);
    assert.equal(resolveObscuraPath(fake.notExecutable), null);
    assert.equal(resolveObscuraPath(''), null);
  });
});

test('DEFAULT_OBSCURA_CANDIDATES 是只读数组', () => {
  assert.ok(Array.isArray(DEFAULT_OBSCURA_CANDIDATES));
  assert.ok(DEFAULT_OBSCURA_CANDIDATES.length > 0);
  assert.ok(Object.isFrozen(DEFAULT_OBSCURA_CANDIDATES));
});

// ---------------------------------------------------------------------------
// obscuraVersion
// ---------------------------------------------------------------------------

test('obscuraVersion：解析 --version 输出', async () => {
  assert.equal(await obscuraVersion(fake.version), 'obscura 9.9.9');
});

test('obscuraVersion：自动解析路径', async () => {
  await withEnv({ ...CLEAN_ENV(), OBSCURA_PATH: fake.version }, async () => {
    assert.equal(await obscuraVersion(), 'obscura 9.9.9');
  });
});

test('obscuraVersion：二进制不存在返回 null', async () => {
  await withEnv(CLEAN_ENV(), async () => {
    assert.equal(await obscuraVersion('/definitely/not/here/obscura'), null);
  });
});

test('obscuraVersion：超时返回 null', async () => {
  const started = Date.now();
  const value = await obscuraVersion(fake.sleep, { timeoutMs: 300 });
  assert.equal(value, null);
  assert.ok(Date.now() - started < 3_000);
});

test('obscuraVersion：spawn 失败（非法 shebang）返回 null', async () => {
  assert.equal(await obscuraVersion(fake.badShebang), null);
});

// ---------------------------------------------------------------------------
// obscuraFetch：argv 拼装
// ---------------------------------------------------------------------------

test('obscuraFetch：严格按 全局参数→fetch→子命令参数 顺序拼装 argv', async () => {
  const result = await obscuraFetch('https://example.com/', {
    path: fake.args,
    proxy: 'http://192.168.8.1:8889',
    dump: 'markdown',
    timeoutSeconds: 30,
  });
  assert.equal(result.ok, true);
  const data = JSON.parse(result.output);
  assert.deepEqual(data.argv, [
    '--proxy',
    'http://192.168.8.1:8889',
    '--stealth',
    'fetch',
    'https://example.com/',
    '--dump',
    'markdown',
    '--timeout',
    '30',
    '--quiet',
  ]);
  assert.equal(data.myVar, null);
});

test('obscuraFetch：stealth=false 不传 --stealth，默认 dump=html', async () => {
  const result = await obscuraFetch('https://example.com/', { path: fake.args, stealth: false });
  const argv = JSON.parse(result.output).argv;
  assert.ok(!argv.includes('--stealth'));
  assert.deepEqual(argv, ['fetch', 'https://example.com/', '--dump', 'html', '--timeout', '30', '--quiet']);
});

test('obscuraFetch：waitUntil / userAgent 透传', async () => {
  const result = await obscuraFetch('https://example.com/', {
    path: fake.args,
    dump: 'text',
    waitUntil: 'networkidle2',
    userAgent: 'ObscuraTest/1.0',
  });
  const argv = JSON.parse(result.output).argv;
  assert.ok(argv.includes('--wait-until'));
  assert.equal(argv[argv.indexOf('--wait-until') + 1], 'networkidle2');
  assert.ok(argv.includes('--user-agent'));
  assert.equal(argv[argv.indexOf('--user-agent') + 1], 'ObscuraTest/1.0');
});

test('obscuraFetch：URL 中的 shell 元字符作为单个 argv 元素原样传递（无 shell）', async () => {
  const tricky = 'https://example.com/search?q=a;b%26c$(whoami)&x=`id`';
  const result = await obscuraFetch(tricky, { path: fake.args, dump: 'text' });
  const argv = JSON.parse(result.output).argv;
  assert.equal(argv[argv.indexOf('fetch') + 1], tricky);
});

// ---------------------------------------------------------------------------
// obscuraFetch：失败/超时/abort/截断
// ---------------------------------------------------------------------------

test('obscuraFetch：超时被强杀并返回 timedOut', async () => {
  const started = Date.now();
  const result = await obscuraFetch('https://example.com/', {
    path: fake.sleep,
    killAfterMs: 300,
    timeoutSeconds: 30,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.code, null);
  assert.ok(result.elapsedMs < 3_000);
  assert.ok(Date.now() - started < 3_000);
});

test('obscuraFetch：忽略 SIGTERM 的子进程在 1s 后被 SIGKILL', async () => {
  const result = await obscuraFetch('https://example.com/', {
    path: fake.stubborn,
    killAfterMs: 200,
    timeoutSeconds: 30,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.ok(result.output.includes('GOT_SIGTERM'), 'child should have received SIGTERM first');
  assert.ok(result.elapsedMs >= 900, `SIGKILL escalation should take >=1s, got ${result.elapsedMs}ms`);
});

test('obscuraFetch：AbortSignal 中断返回 aborted', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const result = await obscuraFetch('https://example.com/', {
    path: fake.sleep,
    signal: controller.signal,
    killAfterMs: 10_000,
  });
  assert.equal(result.ok, false);
  assert.equal(result.aborted, true);
  assert.equal(result.stderr, 'ABORTED');
  assert.ok(result.elapsedMs < 3_000);
});

test('obscuraFetch：stdout 超过 maxBytes 截断但继续 drain 到进程结束', async () => {
  const result = await obscuraFetch('https://example.com/', {
    path: fake.large,
    maxBytes: 1_000,
    dump: 'text',
  });
  assert.equal(result.ok, true);
  assert.equal(result.code, 0);
  assert.equal(result.truncated, true);
  assert.equal(result.output.length, 1_000);
});

test('obscuraFetch：二进制不存在返回结构化 OBSCURA_NOT_FOUND', async () => {
  await withEnv(CLEAN_ENV(), async () => {
    const result = await obscuraFetch('https://example.com/');
    assert.equal(result.ok, false);
    assert.equal(result.code, null);
    assert.equal(result.stderr, OBSCURA_NOT_FOUND);
    assert.equal(result.output, '');
  });
});

test('obscuraFetch：子进程无法正常执行时也不抛错，返回结构化结果', async () => {
  // 可执行但没有合法 shebang：Linux 下 execvp 会回退 /bin/sh 执行，最终非零退出
  const result = await obscuraFetch('https://example.com/', { path: fake.badShebang });
  assert.equal(result.ok, false);
  assert.ok(result.code !== 0);
  assert.equal(typeof result.stderr, 'string');
});

test('obscuraFetch：shebang 解释器不存在时 spawn 失败也返回结构化结果（ENOENT→NOT_FOUND）', async () => {
  const broken = path.join(binDir, 'fake-broken-interp');
  fs.writeFileSync(broken, '#!/definitely/not/a/real/interpreter\necho nope\n', { mode: 0o755 });
  fs.chmodSync(broken, 0o755);
  const result = await obscuraFetch('https://example.com/', { path: broken });
  assert.equal(result.ok, false);
  assert.equal(result.code, null);
  assert.equal(result.stderr, OBSCURA_NOT_FOUND);
});

test('obscuraFetch：非零退出码透传 code 与 stderr', async () => {
  const result = await obscuraFetch('https://example.com/', { path: fake.exit3 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 3);
  assert.equal(result.stderr, 'boom');
});

test('obscuraFetch：env 覆盖默认继承的 process.env', async () => {
  const result = await obscuraFetch('https://example.com/', {
    path: fake.env,
    env: { MY_TEST_VAR: 'hello-env' },
  });
  assert.equal(result.ok, true);
  assert.equal(result.output, 'hello-env');
});

// ---------------------------------------------------------------------------
// obscuraEval
// ---------------------------------------------------------------------------

test('obscuraEval：stdout 按 JSON 解析', async () => {
  const result = await obscuraEval('https://example.com/', 'document.title', { path: fake.json });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { ok: true, items: [1, 2, 3] });
  assert.equal(typeof result.raw, 'string');
  assert.equal(result.code, 0);
});

test('obscuraEval：argv 使用 --eval 且不传 --dump', async () => {
  const result = await obscuraEval('https://example.com/', '({a: 1})', {
    path: fake.args,
    proxy: 'http://127.0.0.1:8889',
  });
  const argv = JSON.parse(result.raw).argv;
  assert.deepEqual(argv, [
    '--proxy',
    'http://127.0.0.1:8889',
    '--stealth',
    'fetch',
    'https://example.com/',
    '--eval',
    '({a: 1})',
    '--timeout',
    '30',
    '--quiet',
  ]);
  assert.ok(!argv.includes('--dump'));
});

test('obscuraEval：从混合噪声中提取 JSON', async () => {
  const result = await obscuraEval('https://example.com/', 'expr', { path: fake.jsonNoise });
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { value: 42 });
});

test('obscuraEval：非法 JSON 返回 ok=false 且保留 raw', async () => {
  const result = await obscuraEval('https://example.com/', 'expr', { path: fake.badJson });
  assert.equal(result.ok, false);
  assert.equal(result.value, null);
  assert.equal(result.raw, 'not json at all');
  assert.match(result.stderr, /EVAL_JSON_PARSE_ERROR/);
});

test('obscuraEval：非零退出码返回 ok=false', async () => {
  const result = await obscuraEval('https://example.com/', 'expr', { path: fake.exit3 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 3);
  assert.equal(result.stderr, 'boom');
});

test('obscuraEval：二进制不存在返回 OBSCURA_NOT_FOUND', async () => {
  await withEnv(CLEAN_ENV(), async () => {
    const result = await obscuraEval('https://example.com/', 'expr');
    assert.equal(result.ok, false);
    assert.equal(result.stderr, OBSCURA_NOT_FOUND);
    assert.equal(result.value, null);
  });
});

test('obscuraEval：空表达式返回结构化错误', async () => {
  const result = await obscuraEval('https://example.com/', '', { path: fake.json });
  assert.equal(result.ok, false);
  assert.equal(result.stderr, 'EVAL_EXPRESSION_REQUIRED');
});

test('obscuraEval：超时返回 timedOut 且不解析 JSON', async () => {
  const result = await obscuraEval('https://example.com/', 'expr', {
    path: fake.sleep,
    killAfterMs: 300,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
});

test('browser cannot inherit proxy environment or expose credentials in stderr', async () => {
  const proxy = 'http://private:secret@host.invalid:8000';
  const path = createFakeObscura(binDir, [
    "const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'];",
    "process.stdout.write(JSON.stringify(names.flatMap(k => [process.env[k], process.env[k.toLowerCase()]])));",
    "process.stderr.write(process.argv.join(' '));",
    "process.exitCode = 1;",
  ].join('\n'), 'echo-proxy');
  const result = await obscuraFetch('https://test.invalid', { path, proxy, env: { http_proxy: 'other', NO_PROXY: '*' } });
  assert.deepEqual(JSON.parse(result.output), Array(8).fill(''));
  assert.doesNotMatch(result.stderr, /private|secret|host\.invalid/);
});
