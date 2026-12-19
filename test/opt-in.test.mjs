import test from 'node:test'
import assert from 'node:assert/strict'
import { runSearch } from '../src/search.js'
import { normalizeConfig, toSearchOptions } from '../src/config.js'

test('search refuses missing and empty selections before any network or browser activity', async () => {
  const calls = []
  const _deps = {
    fetchText: async url => { calls.push(new URL(url).hostname); return { status: 200, body: '', url } },
    resolveObscuraPath: () => { calls.push('probe'); return null },
  }
  for (const engines of [undefined, [], null]) {
    await assert.rejects(runSearch('offline', { engines, _deps }), { code: 'SEARCH_DISABLED' })
  }
  assert.deepEqual(calls, [])
  const options = toSearchOptions(normalizeConfig({ engines: ['bing'], mode: 'api-only' }))
  await assert.rejects(runSearch('offline', { ...options, _deps }), { code: 'SEARCH_ALL_FAILED' })
  assert.deepEqual(calls.filter(host => host !== 'probe'), ['www.bing.com'])
})
