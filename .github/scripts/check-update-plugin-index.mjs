import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import semver from 'semver'
import { updateIndex } from './update-plugin-index.mjs'

const current = JSON.parse(readFileSync(new URL('../../plugin-index.json', import.meta.url), 'utf8'))
const search = 'dsh-obscura-search'
const reader = 'dsh-obscura-reader'

function versions(index, name) {
  return index.plugins.find(plugin => plugin.name === name).versions
}

function release(name, version) {
  const isSearch = name === search
  return {
    manifest: {
      name, version,
      engines: { node: '>=20' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    },
    commit: (isSearch ? 'ab' : 'cd').repeat(20),
    timestamp: isSearch ? 1798501000 : 1798502000,
    url: 'https://github.com/AliceSync/' + (isSearch ? 'dsh_search_by_obscura' : 'dsh_reader_by_obscura'),
  }
}

function newReleases() {
  return [search, reader].map(name => {
    const { major, minor, patch } = semver.parse(versions(current, name)[0].version)
    return release(name, [major, minor, patch + 1].join('.'))
  })
}

function checkUpdate(original, releases, expected) {
  const before = structuredClone({ original, releases })
  if (expected === null) {
    assert.throws(() => updateIndex(original, releases))
  } else {
    assert.deepEqual(updateIndex(original, releases), expected)
  }
  assert.deepEqual({ original, releases }, before)
}

function withRelease(index, { manifest, timestamp, commit, url }, engines = {}) {
  const expected = structuredClone(index)
  versions(expected, manifest.name).unshift({
    version: manifest.version,
    publishTimestamp: timestamp,
    source: { type: 'git', url, commit },
    engines,
  })
  return expected
}

test('both packages update by name, retaining history, metadata and only the DSH engine range', () => {
  const [s, r] = newReleases()
  s.manifest.engines.dsh = '>=0.2.0'
  const expected = withRelease(withRelease(current, s, { dsh: '>=0.2.0' }), r)
  checkUpdate(current, [r, s], expected)
  checkUpdate(expected, [s, r], expected)
})

for (const name of [search, reader]) {
  test(`only ${name} updates when the other package is already pinned`, () => {
    const releases = newReleases()
    const added = releases.find(item => item.manifest.name === name)
    delete added.manifest.engines
    const other = releases.find(item => item !== added)
    other.manifest.version = versions(current, other.manifest.name)[0].version
    checkUpdate(current, releases, withRelease(current, added))
  })
}

test('existing latest and older versions keep their original pins even with different commits', () => {
  const latest = release(search, versions(current, search)[0].version)
  const older = release(reader, versions(current, reader).at(-1).version)
  checkUpdate(current, [latest, older], current)
})

test('versions sort numerically and an unlisted rollback rejects the entire update', () => {
  const [s, r] = newReleases()
  const major = Number(s.manifest.version.split('.')[0]) + 1
  const nine = release(search, `${major}.0.9`)
  const ten = release(search, `${major}.0.10`)
  const base = withRelease(current, nine)
  const next = withRelease(base, ten)
  checkUpdate(base, [ten, r], withRelease(next, r))
  checkUpdate(next, [r, release(search, `${major}.0.8`)], null)
})

for (const [label, invalid] of [
  ['no releases', () => []],
  ['missing reader', ([s]) => [s]],
  ['missing search', ([, r]) => [r]],
  ['duplicate package', ([s, r]) => [s, r, structuredClone(s)]],
  ['two copies of the same package', ([s]) => [s, structuredClone(s)]],
]) {
  test(`rejects ${label}`, () => checkUpdate(current, invalid(newReleases()), null))
}

for (const [label, change] of [
  ['missing manifest', r => { delete r.manifest }],
  ['empty manifest', r => { r.manifest = {} }],
  ['unexpected name', r => { r.manifest.name = 'dsh-unknown' }],
  ['empty version', r => { r.manifest.version = '' }],
  ['malformed version', r => { r.manifest.version = 'latest' }],
  ['private package', r => { r.manifest.private = true }],
  ['invalid DSH range', r => { r.manifest.engines.dsh = 'not-a-range' }],
  ['workspace range', r => { r.manifest.engines.dsh = 'workspace:*' }],
  ['zero timestamp', r => { r.timestamp = 0 }],
  ['missing bundle', r => { delete r.manifest.dsh.bundle }],
  ['incorrect patch', r => { r.manifest.dsh.bundle.patch = '../cordis.patch.yml' }],
  ['short commit', r => { r.commit = 'a'.repeat(39) }],
  ['long commit', r => { r.commit = 'a'.repeat(41) }],
  ['non-hex commit', r => { r.commit = 'g'.repeat(40) }],
  ['uppercase commit', r => { r.commit = 'A'.repeat(40) }],
  ['fractional timestamp', r => { r.timestamp += 0.5 }],
  ['string timestamp', r => { r.timestamp = String(r.timestamp) }],
  ['other repository owner', r => { r.url = r.url.replace('/AliceSync/', '/other/') }],
  ['lookalike GitHub hostname', r => { r.url = r.url.replace('github.com', 'github.com.example.org') }],
  ['wrong repository for the package', (r, s) => { r.url = s.url }],
  ['non-HTTPS repository', r => { r.url = r.url.replace('https:', 'http:') }],
]) {
  test(`rejects ${label} without a partial update`, () => {
    const [s, r] = newReleases()
    change(r, s)
    checkUpdate(current, [s, r], null)
  })
}

test('an invalid manifest cannot hide behind an existing version', () => {
  const [s, r] = newReleases()
  r.manifest.version = versions(current, reader)[0].version
  r.manifest.engines.dsh = null
  checkUpdate(current, [s, r], null)
})

test('prerelease and build metadata never allow overwriting published entries', () => {
  const [s, r] = newReleases()
  const prerelease = release(search, s.manifest.version + '-alpha.1')
  const promoted = release(search, s.manifest.version + '+build.1')
  const next = withRelease(withRelease(current, prerelease), r)
  const stable = withRelease(next, promoted)
  checkUpdate(current, [prerelease, r], next)
  checkUpdate(next, [promoted, r], stable)
  checkUpdate(stable, [s, r], null)
})

test('rejects unexpected history without touching either package', () => {
  const corrupt = structuredClone(current)
  versions(corrupt, reader)[0].source.url = release(search, '1.0.0').url
  checkUpdate(corrupt, newReleases(), null)
})
