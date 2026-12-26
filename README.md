# dsh-obscura-search

English | [中文](README.zh.md)

A DeepSeek Harness plugin that searches the web with seven engines and falls back to the [Obscura](https://github.com/h4ckf0r0day/obscura) headless browser when an engine asks for human verification. The HTTP client and Obscura share the proxy setting.

## Features

- **Seven engines**: DuckDuckGo, Bing, Google, Brave, Mojeek, Startpage and Baidu.
- **API first, Obscura fallback**: a challenged engine is retried through Obscura with real JavaScript and an in-page extractor.
- **Proxy aware**: HTTP/HTTPS/SOCKS5/SOCKS5H for direct requests and for the Obscura subprocess.
- **Zero runtime dependencies**: Node.js built-in modules only; no build step, no install scripts.
- **Control panel** on the Plugins page: the bundle's own section and its row's **Configure** page.

## Requirements

- DeepSeek Harness with the Web GUI (uses the documented `ctx.web`, `ctx.webServer`, `ctx.configEditor` APIs).
- Node.js 20 or newer.
- Optional: the official Obscura binary, Apache-2.0, installed separately (see below).

## Install Obscura

Use only the official releases at <https://github.com/h4ckf0r0day/obscura/releases> and verify them against `SHA256SUMS`:

```bash
VERSION=v0.2.8   # latest release
curl -LO "https://github.com/h4ckf0r0day/obscura/releases/download/${VERSION}/obscura-x86_64-linux.tar.gz"
curl -LO "https://github.com/h4ckf0r0day/obscura/releases/download/${VERSION}/SHA256SUMS"
sha256sum -c <(grep 'obscura-x86_64-linux.tar.gz' SHA256SUMS)
tar xzf obscura-x86_64-linux.tar.gz
install -m 755 obscura obscura-worker ~/.local/bin/
```

Use the `aarch64-linux` archive on ARM64, the `macos` archives on Apple hardware, and the `-stealth` variants for anti-detection. The plugin resolves the binary from the panel's **Binary path**, then `OBSCURA_PATH`/`OBSCURA_BIN`, `PATH`, and common locations such as `~/.local/bin/obscura`.

## Install the plugin

**Web UI**: **Plugins → Add plugin**, enter this checkout's absolute path (or a Git URL), install, then **Enable now**.

**CLI**:

```bash
dsh plugin add /absolute/path/to/dsh-obscura-search
```

**Discover** (optional): add `https://raw.githubusercontent.com/AliceSync/dsh_search_by_obscura/main/plugin-index.json` under **Plugins → Discover → Add index source** to list both Obscura plugins.


## Packaging and releases

Packaging is manual and always publishes a GitHub Release; no workflow runs on push or pull request, and it does not run tests.

1. Bump `version` in `package.json` for a new release.
2. **Actions → Package plugin → Run workflow**:
   - leave `tag` empty to use `v<version>`; an existing tag is packaged as-is, otherwise it is created from the selected branch/commit;
   - or enter a tag: an existing tag is packaged as-is, a missing tag is created from the selected code.
3. The run uploads `dsh-obscura-*.tgz` + `SHA256SUMS.txt` as artifacts and creates or updates the matching GitHub Release with the same files.
4. Install the Release asset in DSH with **Plugins → Add plugin** (tarball URL or downloaded `.tgz`).

The tarball is the `npm pack` package, not a source ZIP; the workflow verifies it contains `dsh.bundle.patch`, the web client half, locales and the icon before publishing.

## Control panel

Open **Plugins → dsh-obscura-search** for the configuration section on the bundle page, or the row's **Configure** page. A plugin's own configuration belongs on the Plugins page, not in Settings.

The panel configures the proxy, enabled engines, result counts, strategy and time budget, checks the Obscura binary, and runs a live **Test search**. **Use Obscura search** writes `web.searchProvider` through the Harness `web` settings form (the same control the official Web search page uses). When the host offers the official provider, **Restore DeepSeek search** writes `deepseek-search-api` back.

No engine is selected by default. Select engines and save to enable search. Each selected engine receives the search query. Clear all selections and save to disable search. Existing saved selections are retained.

## Configuration

Leave the proxy blank for direct access on standard DSH. On distributions with a global proxy, a blank field follows the host proxy and bypass list. An explicit plugin proxy overrides both for HTTP and Obscura, including redirects.

For example, enter `http://127.0.0.1:7890` or `socks5h://127.0.0.1:1080`. Ports must be in the range 1–65535. Omit paths, queries and fragments. Obscura receives an explicit proxy via `--proxy` and starts with cleared proxy environment variables. Users who can inspect process arguments may see credentials in the URL.

| Field | Default | Meaning |
| --- | --- | --- |
| `proxy` | *(empty)* | Optional HTTP, HTTPS, SOCKS5 or SOCKS5H endpoint. |
| `engines` | `[]` | Enabled engines, in merge order. |
| `maxResults` | `10` | Results returned per search (1–50). |
| `perEngineLimit` | `8` | Results requested from each engine (1–20). |
| `mode` | `auto` | `auto`, `api-only`, or `obscura-only`. |
| `obscuraPath` | *(empty)* | Explicit Obscura binary path. |
| `stealth` | `true` | Run Obscura with `--stealth`. |
| `obscuraTimeoutSeconds` | `15` | Obscura page timeout (5–120 s). |
| `timeoutMs` | `12000` | Direct request timeout (1–60 s). |
| `concurrency` | `4` | Engines queried in parallel (1–6). |
| `deadlineMs` | `25000` | Total search budget; partial results are returned when it elapses (5–60 s). |
| `userAgent` | *(empty)* | Custom User-Agent; empty uses a desktop Chrome UA. |

## How a search runs

1. Enabled engines are queried in parallel; each one is fetched directly and parsed.
2. An engine that returns a captcha, consent page or no results is retried through Obscura.
3. Results are merged round-robin, deduplicated by URL and capped at `maxResults`.
4. At `deadlineMs`, the search returns the results collected so far with `deadlineExceeded`.

Bing is queried at `www.bing.com` only; the adapter never builds `cn.bing.com` URLs and follows regional redirects normally.

## Verification

Live run with the official Obscura v0.2.8 binary through an HTTP proxy (2026-12-02, Node 26):

| Engine | Direct | Obscura | Result |
| --- | --- | --- | --- |
| DuckDuckGo | 202 challenge | **8 results** | needs Obscura on this network |
| Bing (`www.bing.com`) | 200, **8–10 results** | not needed | fastest direct path |
| Startpage | Anubis proof-of-work | **8 results** | works through Obscura |
| Google / Brave / Mojeek | captcha / 429 / ALTCHA | blocked from this IP | site and IP dependent |
| Baidu | captcha after repeated tests | — | IP rate-limit dependent |

A full run returned 10 deduplicated sources within the configured budget. The offline suite has 128 unit tests (`node --test`).

## Limitations

- Engine availability depends on your network and the engines' anti-bot policies; the test diagnostics show which path each engine took.
- Search engine terms of service may restrict automated queries; use this in compliance with them, `robots.txt` and local law.
- Obscura does not expose an HTTP status code; pure-Obscura attempts report `status=-`.

## Attribution and license

- **Obscura** — <https://github.com/h4ckf0r0day/obscura>, licensed Apache-2.0. It is an optional external executable installed by the user; this package neither bundles nor modifies it, and provides no Obscura code.
- **DeepSeek Harness** — <https://github.com/deepseek-ai/deepseek-harness>, MIT. This plugin targets its documented extension points and copies none of its source.
- **React** — MIT, supplied by the Harness Web client at runtime; not bundled here.
- **Node.js** — runtime only; the plugin uses built-in modules.

This package is MIT licensed (see [LICENSE](LICENSE)). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full notices.

## Development

```bash
node --check index.js client.js src/*.js
node --test                 # offline unit tests
node scripts/live-search.mjs     # live probe; reads OBSCURA_PROXY / OBSCURA_PATH
```

`index.js` registers the host plugin and routes; `client.js` is the browser panel; `src/` holds the dependency-free proxy client, Obscura wrapper, engine adapters, search orchestration, config and control routes.
