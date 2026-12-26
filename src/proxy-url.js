import { domainToASCII } from 'node:url'

/** Parse a proxy endpoint without letting URL parser errors echo credentials. */
export function parseProxyURL(value, legacy = false) {
  if (value == null) return null
  if (value instanceof URL) value = value.href
  if (typeof value !== 'string') throw invalidProxy()
  const raw = value.trim()
  if (!raw) return null

  // The low-level network API has historically accepted host:port and socks://.
  let endpoint = raw
  if (legacy && !raw.includes('://')) endpoint = 'http://' + raw
  if (legacy) endpoint = endpoint.replace(/^socks:\/\//i, 'socks5://')
  if (!/^(https?|socks5h?):\/\/[^\s\\/?#\x00-\x1f\x7f]+\/?$/i.test(endpoint) ||
      /:\/?$/.test(endpoint)) throw invalidProxy()
  // Percent escapes belong in credentials only. Check before URL decodes HTTP hosts.
  if (endpoint.slice(endpoint.lastIndexOf('@') + 1).includes('%')) throw invalidProxy()

  let url
  try {
    url = new URL(endpoint)
    // WHATWG treats SOCKS hosts as opaque and percent-encodes Unicode instead of using IDNA.
    const host = domainToASCII(decodeURIComponent(url.hostname))
    if (!host) throw invalidProxy()
    url.hostname = host
    // Validate percent escapes before either HTTP or the browser can use the value.
    for (const component of [url.username, url.password]) {
      if (/[\x00-\x1f\x7f]/.test(decodeURIComponent(component))) throw invalidProxy()
    }
  } catch {
    throw invalidProxy()
  }
  if (!url.hostname || url.port === '0') throw invalidProxy()
  return url
}

function invalidProxy() {
  const error = new Error('Invalid proxy URL. Use HTTP, HTTPS, SOCKS5 or SOCKS5H and a valid host with an optional port from 1 to 65535.')
  error.code = 'PROXY_ERROR'
  return error
}
