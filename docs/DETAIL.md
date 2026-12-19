# Obscura search

No engine is selected by default. Select engines and save to enable search. Each selected engine receives the search query. Clear all selections and save to disable search. Existing saved selections are retained.

Searches the web with multiple engines and falls back to the [Obscura](https://github.com/h4ckf0r0day/obscura) headless browser when an engine asks for human verification. Direct HTTP runs first, through your configured proxy.

- Registers the `obscura-search` provider for `ctx.web`; `web_search` uses it once selected.
- Configure the proxy, enabled engines, result counts, strategy and time budget on this page or the row's **Configure** page.
- Requires DeepSeek Harness with the Web GUI and Node.js 20+. Obscura is optional and installed separately from its official releases (Apache-2.0).
- License: MIT. No third-party code is bundled; see `THIRD_PARTY_NOTICES.md` and `README.md`.
