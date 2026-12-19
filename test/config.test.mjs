import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULTS,
  ENGINE_IDS,
  normalizeConfig,
  normalizeEngines,
  validateConfig,
} from '../src/config.js'

test('defaults are complete and valid', () => {
  const config = normalizeConfig(undefined)
  assert.deepEqual(config, DEFAULTS)
  assert.equal(validateConfig(config).ok, true)
})

test('unknown engines are dropped and the caller order is kept', () => {
  const config = normalizeConfig({ engines: ['google', 'nope', 'bing', 'google'] })
  assert.deepEqual(config.engines, ['google', 'bing'])
  assert.equal(validateConfig({ engines: ['google', 'nope'] }).ok, false)
})

test('empty, missing and invalid selections never enable a search engine', () => {
  assert.deepEqual(DEFAULTS.engines, [])
  assert.deepEqual(normalizeConfig({ engines: [] }).engines, [])
  assert.deepEqual(normalizeConfig({ engines: ['unknown'] }).engines, [])
  assert.equal(validateConfig({ engines: [] }).ok, true)
})

test('numeric bounds are clamped', () => {
  const config = normalizeConfig({ maxResults: 999, timeoutMs: 1, concurrency: 0 })
  assert.equal(config.maxResults, 50)
  assert.equal(config.timeoutMs, 1000)
  assert.equal(config.concurrency, 1)
})

test('proxy schemes are validated but empty stays direct', () => {
  assert.equal(validateConfig({ proxy: '' }).ok, true)
  assert.equal(validateConfig({ proxy: 'http://127.0.0.1:7890' }).ok, true)
  assert.equal(validateConfig({ proxy: 'socks5h://127.0.0.1:1080' }).ok, true)
  assert.equal(validateConfig({ proxy: 'ftp://example.com:21' }).ok, false)
  assert.equal(validateConfig({ proxy: 'not a url' }).ok, false)
})

test('mode and stealth are validated', () => {
  assert.equal(validateConfig({ mode: 'obscura-only' }).ok, true)
  assert.equal(validateConfig({ mode: 'bogus' }).ok, false)
  assert.equal(validateConfig({ stealth: false }).ok, true)
  assert.equal(validateConfig({ stealth: 'yes' }).ok, false)
})

test('engine ids match the shipped catalogue', () => {
  assert.deepEqual(ENGINE_IDS, [
    'duckduckgo',
    'bing',
    'google',
    'brave',
    'mojeek',
    'startpage',
    'baidu',
  ])
})

test('normalizeEngines tolerates garbage', () => {
  assert.deepEqual(normalizeEngines(null), [])
  assert.deepEqual(normalizeEngines([1, 'bing', null, 'mojeek']), ['bing', 'mojeek'])
})

test('per-engine limit is raised to cover the requested total', () => {
  const config = normalizeConfig({ maxResults: 50, engines: ['bing'], perEngineLimit: 2 })
  assert.equal(config.perEngineLimit, 20)
})
