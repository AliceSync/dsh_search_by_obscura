/**
 * Configuration vocabulary and validation for the Obscura search provider.
 *
 * The plugin deliberately declares no Schemastery `Config` schema: the whole
 * configuration is edited through this module's validated object and persisted
 * through the profile's `configEditor`, which keeps the package dependency-free
 * and portable across Harness versions. Every consumer normalizes first.
 */

/** Ordered engine ids accepted by the provider. */
export const ENGINE_IDS = [
  'duckduckgo',
  'bing',
  'google',
  'brave',
  'mojeek',
  'startpage',
  'baidu',
]

/** Display labels for the control panel. */
export const ENGINE_LABELS = {
  duckduckgo: { en: 'DuckDuckGo', zh: 'DuckDuckGo' },
  bing: { en: 'Bing', zh: '必应' },
  google: { en: 'Google', zh: 'Google' },
  brave: { en: 'Brave Search', zh: 'Brave 搜索' },
  mojeek: { en: 'Mojeek', zh: 'Mojeek' },
  startpage: { en: 'Startpage', zh: 'Startpage' },
  baidu: { en: 'Baidu', zh: '百度' },
}

/** Modes: API first with Obscura fallback, API only, or Obscura only. */
export const SEARCH_MODES = ['auto', 'api-only', 'obscura-only']

/** Numeric bounds mirrored by the browser form. */
export const LIMITS = {
  maxResults: { min: 1, max: 50 },
  perEngineLimit: { min: 1, max: 20 },
  timeoutMs: { min: 1000, max: 60000 },
  concurrency: { min: 1, max: 6 },
  obscuraTimeoutSeconds: { min: 5, max: 120 },
  deadlineMs: { min: 5000, max: 60000 },
}

/** Default configuration. */
export const DEFAULTS = {
  proxy: '',
  engines: ['duckduckgo', 'bing', 'google', 'brave', 'mojeek'],
  maxResults: 10,
  perEngineLimit: 8,
  mode: 'auto',
  obscuraPath: '',
  stealth: true,
  obscuraTimeoutSeconds: 15,
  timeoutMs: 12000,
  concurrency: 4,
  deadlineMs: 25000,
  userAgent: '',
}

const INT_FIELDS = [
  ['maxResults', LIMITS.maxResults],
  ['perEngineLimit', LIMITS.perEngineLimit],
  ['timeoutMs', LIMITS.timeoutMs],
  ['concurrency', LIMITS.concurrency],
  ['obscuraTimeoutSeconds', LIMITS.obscuraTimeoutSeconds],
  ['deadlineMs', LIMITS.deadlineMs],
]

/** Clamp one integer option, returning `fallback` for non-numeric input. */
function intOf(value, range, fallback) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(range.max, Math.max(range.min, Math.trunc(parsed)))
}

/** Trim a scalar, returning `fallback` for non-strings. */
function textOf(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback
}

/** Keep only known engines, in canonical order, without duplicates. */
export function normalizeEngines(value) {
  const raw = Array.isArray(value) ? value : []
  const seen = new Set()
  const picked = []
  for (const id of raw) {
    if (typeof id !== 'string') continue
    if (!ENGINE_IDS.includes(id) || seen.has(id)) continue
    seen.add(id)
    picked.push(id)
  }
  return picked
}

/**
 * Coerce arbitrary persisted input into a complete, valid configuration.
 * Never throws.
 * @param {unknown} raw
 * @returns {typeof DEFAULTS}
 */
export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const config = {
    proxy: textOf(input.proxy),
    engines: normalizeEngines(input.engines),
    maxResults: intOf(input.maxResults, LIMITS.maxResults, DEFAULTS.maxResults),
    perEngineLimit: intOf(input.perEngineLimit, LIMITS.perEngineLimit, DEFAULTS.perEngineLimit),
    mode: SEARCH_MODES.includes(input.mode) ? input.mode : DEFAULTS.mode,
    obscuraPath: textOf(input.obscuraPath),
    stealth: typeof input.stealth === 'boolean' ? input.stealth : DEFAULTS.stealth,
    obscuraTimeoutSeconds: intOf(input.obscuraTimeoutSeconds, LIMITS.obscuraTimeoutSeconds, DEFAULTS.obscuraTimeoutSeconds),
    timeoutMs: intOf(input.timeoutMs, LIMITS.timeoutMs, DEFAULTS.timeoutMs),
    concurrency: intOf(input.concurrency, LIMITS.concurrency, DEFAULTS.concurrency),
    deadlineMs: intOf(input.deadlineMs, LIMITS.deadlineMs, DEFAULTS.deadlineMs),
    userAgent: textOf(input.userAgent).slice(0, 512),
  }
  if (config.engines.length === 0) config.engines = [...DEFAULTS.engines]
  if (config.perEngineLimit < config.maxResults) {
    config.perEngineLimit = Math.min(LIMITS.perEngineLimit.max, Math.max(config.perEngineLimit, Math.ceil(config.maxResults / Math.max(1, config.engines.length))))
  }
  return config
}

/** A proxy URL is either empty or one of the supported schemes. */
const PROXY_PATTERN = /^(https?|socks5h?):\/\/[^\s/]+/i

/**
 * Validate a candidate configuration; return normalized config plus messages.
 * @param {unknown} raw
 * @returns {{ ok: boolean, config: typeof DEFAULTS, errors: string[] }}
 */
export function validateConfig(raw) {
  const errors = []
  const input = raw && typeof raw === 'object' ? raw : {}
  const config = normalizeConfig(raw)

  if (input.proxy !== undefined && `${input.proxy ?? ''}`.trim() !== '' && !PROXY_PATTERN.test(String(input.proxy).trim())) {
    errors.push('proxy must be empty or an http://, https://, socks5:// or socks5h:// URL')
  }
  if (Array.isArray(input.engines)) {
    const unknown = input.engines.filter((id) => typeof id !== 'string' || !ENGINE_IDS.includes(id))
    if (unknown.length > 0) errors.push(`unknown engines: ${unknown.join(', ')}`)
  } else if (input.engines !== undefined) {
    errors.push('engines must be an array of engine ids')
  }
  if (config.engines.length === 0) errors.push('at least one engine must stay enabled')
  for (const [field, range] of INT_FIELDS) {
    if (input[field] === undefined) continue
    const numeric = input[field]
    if (typeof numeric !== 'number' || !Number.isFinite(numeric) || Math.trunc(numeric) !== numeric) {
      errors.push(`${field} must be an integer`)
    } else if (numeric < range.min || numeric > range.max) {
      errors.push(`${field} must be between ${range.min} and ${range.max}`)
    }
  }
  if (input.mode !== undefined && !SEARCH_MODES.includes(input.mode)) {
    errors.push(`mode must be one of ${SEARCH_MODES.join(', ')}`)
  }
  if (input.stealth !== undefined && typeof input.stealth !== 'boolean') {
    errors.push('stealth must be a boolean')
  }
  if (typeof config.userAgent === 'string' && config.userAgent.length > 512) {
    errors.push('userAgent is too long')
  }
  return { ok: errors.length === 0, config, errors }
}

/** Locale-aware catalogue for the control panel. */
export function engineCatalog(locale = 'zh') {
  const lang = locale === 'en' ? 'en' : 'zh'
  return ENGINE_IDS.map((id) => ({ id, label: ENGINE_LABELS[id][lang] }))
}

/**
 * Map the flat persisted configuration onto the search orchestrator's options.
 * The orchestrator groups Obscura settings under one nested object.
 * @param {typeof DEFAULTS} config
 * @returns {object}
 */
export function toSearchOptions(config) {
  return {
    engines: config.engines,
    maxResults: config.maxResults,
    perEngineLimit: config.perEngineLimit,
    mode: config.mode,
    concurrency: config.concurrency,
    deadlineMs: config.deadlineMs,
    proxy: config.proxy === '' ? null : config.proxy,
    timeoutMs: config.timeoutMs,
    userAgent: config.userAgent === '' ? undefined : config.userAgent,
    obscura: {
      path: config.obscuraPath || '',
      stealth: config.stealth,
      timeoutSeconds: config.obscuraTimeoutSeconds,
    },
  }
}
