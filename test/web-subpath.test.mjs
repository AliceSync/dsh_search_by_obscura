import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('插件控制接口沿用 DSH 页面前缀', () => {
  const src = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const api = src.match(/const API = '([^']+)'/)[1]
  for (const prefix of ['/', '/dsh/']) {
    for (const action of ['', '/test', '/config', '/obscura-status']) {
      const dest = new URL(api + action, 'https://example.invalid' + prefix + '#settings')
      assert.equal(dest.origin, 'https://example.invalid')
      assert.equal(dest.pathname, prefix + 'api/obscura-search' + action)
    }
  }
})
