import { openBrowserRoute } from '#host-policy'
import { parseProxyURL } from './proxy-url.js'

// Always clear both casings. Obscura receives one explicit route via --proxy.
export const CLEAR_PROXY_ENV = Object.freeze({
  HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '',
  http_proxy: '', https_proxy: '', all_proxy: '', no_proxy: '',
})

/** Keep a host-provided route alive for all attempts, including retries. */
export async function withBrowserRoute(url, proxy, run, open = openBrowserRoute) {
  const explicit = parseProxyURL(proxy, true)
  if (explicit) {
    return run({ proxy: explicit.href.replace(/\/$/, ''), env: CLEAR_PROXY_ENV })
  }
  const route = await open(url)
  try {
    return await run({ proxy: route.proxy, env: CLEAR_PROXY_ENV })
  } finally {
    await route.close()
  }
}
