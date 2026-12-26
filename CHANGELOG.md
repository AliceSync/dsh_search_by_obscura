# Changelog

## 0.1.3

- Use `http://127.0.0.1:8889` as the default proxy for the manual search diagnostics. The plugin still uses the configured host policy when its proxy field is blank.

## 0.1.2

- Read panel capabilities and host routing through the package's private host policy adapter. Standard DSH keeps its owner checks, older host support and provider restore action.
- Give an explicit plugin proxy priority for HTTP and Obscura. A blank field uses direct access on standard DSH and the host's routing policy on distributions that provide one.
- Validate proxy endpoints before saving. Clear inherited browser proxy variables and keep proxy credentials out of error messages.

## 0.1.1

- Load the Plugins panel and the web configuration service before registering controls.
- Require owner access for the control panel and preserve the legacy connection check on older Harness versions.
- Resolve UI requests relative to the page so the panel also works under a gateway subpath.
- Start with no search engines selected. Saving an empty list disables search and live tests. Existing nonempty selections still work.

## 0.1.0 — 2026-12-02

- First public release.
- SOCKS5 local DNS prefers IPv4 for dual-stack hosts such as `localhost`, so tests and proxies work in IPv6-first containers/CI.
- Fixed the manual packaging workflow on Node 22: run tests with `node --test` discovery and keep the search deadline timer referenced during offline tests.
- Packaging is manual through the `Package plugin` workflow (`workflow_dispatch`); it packages an existing tag or creates it from the selected code, publishes a GitHub Release, runs no tests, and no automatic CI runs on push or pull request.
- Concise bilingual README and bundle detail document; third-party notices for Obscura (Apache-2.0), DeepSeek Harness (MIT) and React (MIT).
- Seven engines (DuckDuckGo, Bing, Google, Brave, Mojeek, Startpage, Baidu); Bing is queried through `www.bing.com` only.
- Control panel moved to the bundle's own page and the row's Configure page (`plugins.bundle.config` / `plugins.row.config`); provider switching uses the Harness `web` settings form like the official Web search page.
- Registers a `ctx.web` provider (`obscura-search` / `obscura-reader`) for the DeepSeek Harness.
- Dependency-free direct HTTP path: proxy (HTTP/HTTPS/SOCKS5/SOCKS5H), redirects, compression, charset handling.
- Obscura headless-browser fallback for captcha/consent/JS-only responses (official v0.2.8 verified).
- Web control panel (Settings → Built-in plugins and bundle row Configure): proxy, engines/limits, strategy, timeouts, provider pinning, live test.
- Zero runtime dependencies; Node.js ≥ 20.
