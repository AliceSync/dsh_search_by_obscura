import assert from 'node:assert/strict'
import test from 'node:test'
import { Readable } from 'node:stream'
import { registerControlRoutes, CONTROL_BASE } from '../src/routes.js'
import { apply, inject } from '../index.js'

const owner = { principal: { kind: 'owner' } }

function setup(connection) {
  const handlers = new Map()
  const server = { register(route) {
    assert.equal(route.auth, 'required')
    handlers.set(route.path, route.handler)
    return () => handlers.delete(route.path)
  } }
  const services = { connection, webServer: server, configEditor: { edit() {} } }
  const ctx = {
    fiber: { entry: {} },
    effect: fn => fn(),
    get: name => services[name],
    web: { registerSearchProvider() {}, registerFetchProvider() {} },
  }
  return { server, handlers, ctx }
}

async function call(handler, body, ...peers) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  Object.assign(req, { method: 'POST', headers: { 'content-type': 'application/json' } })
  const res = { setHeader() {}, end() {} }
  await handler(req, res, ...peers)
  return res.statusCode
}

test('modern control routes require an owner with no reliance on a connection service', async () => {
  const { ctx, handlers } = setup()
  assert.ok(inject.includes('webServer') && inject.includes('configEditor'))
  apply(ctx, {})
  assert.equal(handlers.size, 4)
  for (const handler of handlers.values()) {
    assert.equal(await call(handler, {}), 403)
    assert.equal(await call(handler, {}, undefined), 403)
    assert.equal(await call(handler, {}, {}), 403)
    assert.equal(await call(handler, {}, { principal: { kind: 'guest' } }), 403)
  }
  assert.equal(await call(handlers.get(CONTROL_BASE), {}, owner), 405)
  assert.equal(await call(handlers.get(CONTROL_BASE + '/config'), {}, owner), 200)
})

test('legacy two-argument handlers consult the host trust check, never override a peer decision', async () => {
  let rejection = 401
  const { ctx, handlers } = setup({ requestRejection: () => rejection })
  apply(ctx, {})
  const config = handlers.get(CONTROL_BASE + '/config')
  assert.equal(await call(config, {}), 401)
  rejection = undefined
  assert.equal(await call(config, {}), 200)
  assert.equal(await call(config, {}, undefined), 403)
  assert.equal(await call(config, {}, { principal: { kind: 'guest' } }), 403)
})

test('search test endpoint cannot send a query to an engine outside the saved selection', async () => {
  const { ctx, server, handlers } = setup()
  const engines = []
  const probes = []
  registerControlRoutes({
    ctx, webServer: server, getConfig: () => ({ engines }),
    runProbe: async (_query, overrides) => { probes.push(overrides.engines); return {} },
  })
  const probe = handlers.get(CONTROL_BASE + '/test')
  const query = 'offline'
  assert.equal(await call(probe, { query, engines: ['bing'] }, owner), 409)
  engines.push('bing')
  for (const requested of [[], ['google'], ['bing', 'google']]) {
    assert.equal(await call(probe, { query, engines: requested }, owner), 400)
  }
  assert.deepEqual(probes, [])
  assert.equal(await call(probe, { query, engines: ['bing'] }, owner), 200)
  assert.deepEqual(probes, [['bing']])
})

test('status exposes panel capabilities and validates a proxy before saving it', async () => {
  const { ctx, handlers } = setup()
  // A deterministic local --version probe, even on systems with Obscura installed.
  apply(ctx, { obscuraPath: process.execPath })
  const res = { setHeader() {}, end(value) { this.body = JSON.parse(value) } }
  await handlers.get(CONTROL_BASE)({ method: 'GET' }, res, owner)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.body.policy, { restoreProvider: 'deepseek-search-api', globalProxy: false })
  const config = handlers.get(CONTROL_BASE + '/config')
  assert.equal(await call(config, { proxy: 'http://user:secret@proxy.invalid:99999' }, owner), 400)
})
