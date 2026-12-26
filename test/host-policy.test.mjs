import test from 'node:test'
import assert from 'node:assert/strict'
import { panelPolicy, resolveProxy, openBrowserRoute } from '#host-policy'
import { withBrowserRoute } from '../src/browser-route.js'
import { validateConfig } from '../src/config.js'
import { normalizeProxy } from '../src/proxy-fetch.js'

const page = 'https://example.invalid/'
const fields = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']
function checkEnvironment(env) {
  for (const key of fields) {
    assert.equal(env[key], '')
    assert.equal(env[key.toUpperCase()], '')
  }
}

test('ordinary DSH restores the standard provider and defaults to a direct connection', async () => {
  assert.deepEqual(panelPolicy('search'), { restoreProvider: 'deepseek-search-api', globalProxy: false })
  assert.deepEqual(panelPolicy('reader'), { restoreProvider: 'deepseek-fetch-api', globalProxy: false })
  assert.equal(await resolveProxy(new URL(page)), null)
  const route = await openBrowserRoute(page)
  assert.equal(route.proxy, null)
  await route.close()
})

test('an explicit plugin proxy takes precedence over the browser host route', async () => {
  for (const proxy of ['http://proxy.invalid:80', 'socks5h://[::1]:1080']) {
    await withBrowserRoute(page, proxy, async options => {
      assert.deepEqual(normalizeProxy(options.proxy), normalizeProxy(proxy))
      checkEnvironment(options.env)
    }, () => assert.fail('explicit proxy must not open a host route'))
  }
})

test('browser and HTTP clients use the same IDNA host and escaped credentials', async () => {
  for (const scheme of ['http', 'https', 'socks5', 'socks5h']) {
    const proxy = `${scheme}://a%40b:p%25%3Ass@中.example:1080`
    assert.equal(validateConfig({proxy}).ok, true)
    assert.deepEqual(normalizeProxy(proxy), {
      scheme, host: 'xn--fiq.example', port: 1080, auth: { user: 'a@b', pass: 'p%:ss' },
    })
    await withBrowserRoute(page, proxy, async options => {
      assert.equal(options.proxy, `${scheme}://a%40b:p%25%3Ass@xn--fiq.example:1080`)
    })
  }
})

test('an empty proxy borrows one host route and closes it after success or failure', async () => {
  for (const failed of [true, false]) {
    const events = []
    const proxy = 'http://127.0.0.1:1234'
    const run = async ({proxy: selected, env}) => {
      assert.equal(selected, proxy)
      checkEnvironment(env)
      await Promise.resolve()
      events.push('done')
      if (failed) throw new Error('browser failed')
      return 'success'
    }
    const result = withBrowserRoute(page, '  ', run, async url => {
      assert.equal(url, page)
      events.push('open')
      return { proxy, async close() { await Promise.resolve(); events.push('closed') } }
    })
    if (failed) await assert.rejects(result, /browser failed/)
    else assert.equal(await result, 'success')
    assert.deepEqual(events, ['open', 'done', 'closed'])
  }
})

test('invalid proxy endpoints and invalid userinfo fail without disclosing the URL', async () => {
  for (const proxy of [
    'http://private:secret@host.invalid:99999', 'https://private:secret@host.invalid:0',
    'http://private:secret@host.invalid:', 'socks5://private:secret@host.invalid:bad',
    'https://private:secret%zz@host.invalid', 'http://private:secret@host.invalid/path',
    'http://private:secret@host.invalid#fragment', 'http://private:secret@host.invalid?query',
    'http://private:secret@', 'socks5h://private:secret%0a@host.invalid:1080',
    'socks5://localhost%00:123', 'socks5h://x%zz:123',
    'http://private:secret@%68ost.invalid:123', 'socks5://private:secret@%68ost.invalid:123',
  ]) {
    const result = validateConfig({proxy})
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.errors.join(' '), /private|secret|host\.invalid/)
    const invalid = error => error.code === 'PROXY_ERROR' && !/private|secret|host\.invalid/.test(error.message)
    assert.throws(() => normalizeProxy(proxy), invalid)
    await assert.rejects(withBrowserRoute(page, proxy, () => assert.fail('unexpected route')), invalid)
  }
})
