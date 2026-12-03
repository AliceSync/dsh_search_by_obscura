/**
 * Host half of `dsh-obscura-search`.
 *
 * Registers the `obscura-search` provider with the Harness `ctx.web` service and
 * mounts a small same-origin JSON API used by the Web control panel:
 *   GET  /api/obscura-search                    status + effective config
 *   POST /api/obscura-search/config             persist a full config object
 *   POST /api/obscura-search/test               run one probe search
 *   POST /api/obscura-search/obscura-status     re-check the Obscura binary
 *
 * Everything persists through the profile `configEditor`; the plugin keeps no
 * private settings file. The package has no runtime dependencies.
 */
import { normalizeConfig, toSearchOptions } from './src/config.js'
import { runSearch } from './src/search.js'
import { registerControlRoutes } from './src/routes.js'

export const inject = ['web']

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx, rawConfig) {
  const state = { config: normalizeConfig(rawConfig) }

  const provider = {
    id: 'obscura-search',
    available() {
      return state.config.engines.length > 0
    },
    async search(request, signal) {
      const config = {
        ...state.config,
        maxResults: typeof request.maxResults === 'number' ? request.maxResults : state.config.maxResults,
      }
      const result = await runSearch(request.query, toSearchOptions(config), signal)
      return { sources: result.sources, truncated: result.truncated }
    },
  }
  ctx.effect(() => ctx.web.registerSearchProvider(provider), 'obscura-search: provider')

  const webServer = ctx.get('webServer')
  const connection = ctx.get('connection')
  const editor = ctx.get('configEditor')
  if (webServer === undefined || connection === undefined || editor === undefined) {
    ctx.logger?.warn?.('[obscura-search] control panel disabled: webServer/connection/configEditor unavailable')
    return
  }

  ctx.effect(
    () =>
      registerControlRoutes({
        ctx,
        webServer,
        connection,
        editor,
        getConfig: () => state.config,
        setConfig: (next) => {
          state.config = next
        },
        runProbe: (query, overrides, signal) =>
          runSearch(query, toSearchOptions({ ...state.config, ...overrides }), signal),
      }),
    'obscura-search: control routes',
  )
}
