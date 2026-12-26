import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { marketInstallTarget, parseMarketIndex } from '@deepseek-ai/dsh-plugin-market-index'
import semver from 'semver'

const search = 'dsh-obscura-search'
const reader = 'dsh-obscura-reader'
const repositories = new Map([
  [search, 'https://github.com/AliceSync/dsh_search_by_obscura'],
  [reader, 'https://github.com/AliceSync/dsh_reader_by_obscura'],
])
const indexUrl = 'https://raw.githubusercontent.com/AliceSync/dsh_search_by_obscura/main/plugin-index.json'
const fullSha = /^[0-9a-f]{40}$/

function validateIndex(index) {
  const { plugins } = parseMarketIndex(index, indexUrl)
  assert.equal(plugins.length, repositories.size, 'Expected the Search and Reader catalog')
  for (const [name, url] of repositories) {
    const plugin = plugins.find(p => p.name === name)
    assert.ok(plugin, 'Missing ' + name)
    assert.equal(plugin.repository?.url, url)
    for (const row of plugin.versions) {
      assert.equal(row.source.type, 'git')
      assert.equal(row.source.url, url)
      assert.match(row.source.commit, fullSha)
      assert.equal(marketInstallTarget(name, row).spec, 'git+' + url + '.git#' + row.source.commit)
    }
  }
}

export function updateIndex(original, releases) {
  validateIndex(original)
  const updated = structuredClone(original)
  const pending = new Map(repositories)
  for (const { manifest, url, commit, timestamp } of releases) {
    const { name, version, engines } = manifest
    assert.ok(pending.has(name), 'Missing, duplicate or unknown plugin name')
    assert.equal(url, pending.get(name))
    pending.delete(name)
    assert.ok(!manifest.private, 'Cannot list a private package')
    assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml')
    assert.ok(typeof version === 'string' && semver.valid(version) && /^[0-9]/.test(version)
      && version === version.trim(), 'Invalid version')
    assert.match(commit, fullSha)
    assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0, 'Invalid publish time')
    assert.ok(engines === undefined || (engines && typeof engines === 'object' && !Array.isArray(engines)))
    if (engines?.dsh !== undefined) {
      assert.ok(typeof engines.dsh === 'string' && engines.dsh.trim() && semver.validRange(engines.dsh),
        'Invalid DSH engine range')
    }
    const { versions } = updated.plugins.find(p => p.name === name)
    // An index-only commit also moves Search main. Never repoint a published version.
    if (versions.some(row => row.version === version)) continue
    assert.ok(versions.every(row => semver.gt(version, row.version)),
      name + ' must have a higher version than every existing entry')
    versions.unshift({
      version,
      publishTimestamp: timestamp,
      source: { type: 'git', url, commit },
      engines: engines?.dsh === undefined ? {} : { dsh: engines.dsh },
    })
    versions.sort((a, b) => semver.rcompare(a.version, b.version))
  }
  assert.equal(pending.size, 0, 'Both manifests are required')
  validateIndex(updated)
  return updated
}

// Read only committed objects. Do not import or execute plugin code.
function readRelease(directory, name) {
  const git = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8' }).trim()
  const url = repositories.get(name)
  const origin = git('remote', 'get-url', 'origin').replace(/\.git$/, '').replace(/^git@github\.com:/, 'https://github.com/')
  assert.equal(origin, url)
  const commit = git('rev-parse', 'HEAD')
  const manifest = JSON.parse(git('show', commit + ':package.json'))
  assert.equal(manifest.name, name)
  assert.equal(manifest.dsh?.client?.platform, 'web')
  for (const file of ['cordis.patch.yml', 'index.js', 'client.js', 'locale/en.json', 'locale/zh.json', 'icon.svg']) {
    assert.match(git('ls-tree', commit, '--', file), /^100(644|755) blob /, 'Missing or invalid ' + file)
    assert.ok(Number(git('cat-file', '-s', commit + ':' + file)) > 0, 'Empty ' + file)
  }
  return { manifest, url, commit, timestamp: Number(git('show', '-s', '--format=%ct', commit)) }
}

function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const args = process.argv.slice(2)
  assert.ok(args.length === 1 || (args.length === 2 && args[1] === '--write'),
    'Usage: node .github/scripts/update-plugin-index.mjs READER_DIR [--write]')
  const file = join(root, 'plugin-index.json')
  const original = JSON.parse(readFileSync(file, 'utf8'))
  const sources = [readRelease(root, search), readRelease(args[0], reader)]
  const updated = updateIndex(original, sources)
  for (const { manifest: { name, version }, commit } of sources) {
    const old = original.plugins.find(p => p.name === name).versions.find(v => v.version === version)
    console.log(name, version, old ? 'keep ' + old.source.commit : 'add ' + commit)
    if (old && old.source.commit !== commit) {
      console.log('The branch has moved. Bump the package version to publish new plugin code.')
    }
  }
  if (isDeepStrictEqual(original, updated)) return
  if (args[1] !== '--write') return console.log('Preview only. Pass --write to update the index.')
  const temp = file + '.' + process.pid + '.tmp'
  writeFileSync(temp, JSON.stringify(updated, null, 2) + '\n', { flag: 'wx' })
  renameSync(temp, file)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
