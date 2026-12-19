/**
 * Same-origin JSON control API for the search provider's Web panel.
 *
 * The routes are guarded by the Host connection trust fence (the same fence the
 * shipped open-in-app routes use), accept bounded JSON request bodies, and
 * persist configuration only through `ctx.configEditor` — never by editing the
 * profile patch by hand.
 */
import { ENGINE_LABELS, normalizeConfig, validateConfig, ENGINE_IDS, DEFAULTS } from './config.js'
import { resolveObscuraPath, obscuraVersion } from './obscura.js'

/** Path prefix owned by this plugin. */
export const CONTROL_BASE = '/api/obscura-search'

/** Response bodies above this size are refused before JSON parsing. */
const MAX_BODY_BYTES = 128 * 1024

/** Version probe cache lifetime. */
const STATUS_TTL_MS = 30_000

/** Write one JSON response. */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/** Read a bounded request body as UTF-8 text, or null when oversized. */
async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Parse a JSON object body; returns `{ ok, value }` or `{ ok:false, status, message }`. */
async function readJsonObject(req) {
  const type = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') return { ok: false, status: 415, message: 'content-type must be application/json' }
  let text
  try {
    text = await readBody(req)
  } catch {
    return { ok: false, status: 400, message: 'request body unreadable' }
  }
  if (text === null) return { ok: false, status: 413, message: 'request body too large' }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return { ok: false, status: 400, message: 'request body is not valid JSON' }
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, status: 400, message: 'request body must be a JSON object' }
  }
  return { ok: true, value }
}

/** Current servers always pass a third argument, even when the peer is missing.
 * Only an older two-argument server may use the legacy trust check.
 */
function authorized(connection, args) {
  const [req, res, peer] = args
  if (args.length === 2 && typeof connection?.requestRejection === 'function') {
    const rejection = connection.requestRejection(req)
    if (rejection == null || rejection === false) return true
    res.statusCode = Number.isInteger(rejection) && rejection >= 400 && rejection < 600 ? rejection : 403
    res.end()
    return false
  }
  if (peer?.principal?.kind === 'owner') return true
  sendJson(res, 403, { ok: false, message: 'owner access required' })
  return false
}

/**
 * Register every control route; returns one disposer for the whole set.
 * @param {object} deps
 * @param {import('@deepseek-ai/cordis').Context} deps.ctx
 * @param {object} deps.webServer
 * @param {object} [deps.connection] Older hosts only.
 * @param {object} deps.editor
 * @param {() => object} deps.getConfig
 * @param {(config: object) => void} deps.setConfig
 * @param {(query: string, overrides: object, signal: AbortSignal) => Promise<object>} deps.runProbe
 * @returns {() => void}
 */
export function registerControlRoutes({ ctx, webServer, connection, editor, getConfig, setConfig, runProbe }) {
  const disposers = []
  const selfEntry = () => ctx.fiber?.entry
  let statusCache = { at: 0, value: undefined }

  /** Resolve the Obscura binary and its version, cached briefly. */
  async function obscuraStatus(force = false) {
    if (!force && statusCache.value !== undefined && Date.now() - statusCache.at < STATUS_TTL_MS) return statusCache.value
    const path = resolveObscuraPath(getConfig().obscuraPath)
    let version
    let error
    if (path !== null) {
      try {
        version = await obscuraVersion(path, { timeoutMs: 8000 })
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause)
      }
    } else {
      error = 'obscura binary not found; set the path below or install Obscura from github.com/h4ckf0r0day/obscura'
    }
    const value = {
      found: path !== null,
      path,
      version: version ?? null,
      error: error ?? null,
    }
    statusCache = { value, at: Date.now() }
    return value
  }

  /** GET status: effective config, engine catalogue, binary state, pinned provider. */
  async function status(req, res) {
    if (req.method !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    const config = getConfig()
    sendJson(res, 200, {
      ok: true,
      config,
      defaults: DEFAULTS,
      engines: ENGINE_IDS.map((id) => ({ id, label: ENGINE_LABELS[id] })),
      obscura: await obscuraStatus(),
      writable: true,
    })
  }

  /** Locale hint used only for the engine catalogue labels (panel re-localizes anyway). */
  function localeOf() {
    return 'zh'
  }

  /** POST config: validate and persist the complete configuration. */
  async function saveConfig(req, res) {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    const parsed = await readJsonObject(req)
    if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, message: parsed.message })
    const candidate = parsed.value.config ?? parsed.value
    const check = validateConfig(candidate)
    if (!check.ok) return sendJson(res, 400, { ok: false, message: check.errors.join('; '), errors: check.errors })
    const entry = selfEntry()
    if (entry === undefined) return sendJson(res, 409, { ok: false, message: 'plugin entry unavailable; reload the plugin' })
    try {
      await editor.edit(entry, (current) => ({ ...normalizeConfig(current), ...check.config }))
    } catch (cause) {
      return sendJson(res, 409, {
        ok: false,
        message: `configuration was refused: ${cause instanceof Error ? cause.message : String(cause)}`,
      })
    }
    setConfig(check.config)
    sendJson(res, 200, { ok: true, config: check.config })
  }

  /** POST test: run one probe search with the current configuration. */
  async function testSearch(req, res) {
    if (req.method !== 'POST') {
      res.statusCode = 405
      res.setHeader('allow', 'POST')
      res.end()
      return
    }
    const parsed = await readJsonObject(req)
    if (!parsed.ok) return sendJson(res, parsed.status, { ok: false, message: parsed.message })
    const query = typeof parsed.value.query === 'string' ? parsed.value.query.trim() : ''
    if (query.length === 0) return sendJson(res, 400, { ok: false, message: 'query must be a non-empty string' })
    if (query.length > 400) return sendJson(res, 400, { ok: false, message: 'query is too long' })
    const selected = getConfig().engines
    if (!selected.length) return sendJson(res, 409, { ok: false, message: 'Select and save a search engine before testing.' })
    const overrides = {}
    if (parsed.value.engines !== undefined) {
      const requested = parsed.value.engines
      if (!Array.isArray(requested) || !requested.length || requested.some(id => !selected.includes(id))) {
        return sendJson(res, 400, { ok: false, message: 'Use only saved search engines.' })
      }
      overrides.engines = requested
    }
    if (Number.isFinite(parsed.value.maxResults)) overrides.maxResults = parsed.value.maxResults
    const startedAt = Date.now()
    try {
      const signal = AbortSignal.timeout(90_000)
      const result = await runProbe(query, overrides, signal)
      sendJson(res, 200, {
        ok: true,
        query,
        sources: result.sources ?? [],
        diagnostics: result.diagnostics ?? [],
        truncated: result.truncated === true,
        deadlineExceeded: result.deadlineExceeded === true,
        elapsedMs: Date.now() - startedAt,
      })
    } catch (cause) {
      sendJson(res, 200, { ok: false, error: cause instanceof Error ? cause.message : String(cause), elapsedMs: Date.now() - startedAt })
    }
  }

  /** GET obscura-status: force a fresh binary probe. */
  async function obscuraProbe(req, res) {
    if (req.method !== 'GET') {
      res.statusCode = 405
      res.setHeader('allow', 'GET')
      res.end()
      return
    }
    sendJson(res, 200, { ok: true, obscura: await obscuraStatus(true) })
  }

  const routes = [
    { kind: 'exact', auth: 'required', path: CONTROL_BASE, handler: status },
    { kind: 'exact', auth: 'required', path: `${CONTROL_BASE}/config`, handler: saveConfig },
    { kind: 'exact', auth: 'required', path: `${CONTROL_BASE}/test`, handler: testSearch },
    { kind: 'exact', auth: 'required', path: `${CONTROL_BASE}/obscura-status`, handler: obscuraProbe },
  ]
  for (const route of routes) {
    disposers.push(webServer.register({
      ...route,
      handler: (...args) => {
        if (authorized(connection, args)) return route.handler(args[0], args[1])
      },
    }))
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // The route table may already be gone during plugin teardown.
      }
    }
  }
}
