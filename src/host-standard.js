/** Standard DSH behavior. Distributions can select another adapter via package imports. */
export function authorizeControl(ctx, args) {
  // A modern server always supplies a third argument, even when the peer is missing.
  if (args.length !== 2) return args[2]?.principal?.kind === 'owner' ? true : 403
  const connection = ctx.get?.('connection')
  if (typeof connection?.requestRejection !== 'function') return 403
  const rejection = connection.requestRejection(args[0])
  if (rejection == null || rejection === false) return true
  return Number.isInteger(rejection) && rejection >= 400 && rejection < 600 ? rejection : 403
}

export function panelPolicy(kind) {
  const restoreProvider = kind === 'search' ? 'deepseek-search-api' : 'deepseek-fetch-api'
  return { restoreProvider, globalProxy: false }
}

// A blank plugin proxy means direct access on a standard DSH host.
export async function resolveProxy(url) {
  return null
}

export async function openBrowserRoute(url) {
  return { proxy: null, async close() {} }
}
