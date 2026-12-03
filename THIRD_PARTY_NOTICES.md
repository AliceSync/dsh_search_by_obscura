# Third-party notices

The plugin source in this repository is licensed under the MIT License (see `LICENSE`). It does not bundle or redistribute the projects below.

## Obscura

- Project: Obscura — the open-source headless browser for AI agents and web scraping
- Source: <https://github.com/h4ckf0r0day/obscura>
- License: Apache License 2.0 (<https://www.apache.org/licenses/LICENSE-2.0>)
- Use here: an optional **external executable** invoked through its command-line interface (`obscura fetch`). The user installs it from the project's official GitHub Releases; the binary and its source are unmodified and are not included in this package. Tested with version 0.2.8.

## DeepSeek Harness

- Project: DeepSeek Harness (dsh), <https://github.com/deepseek-ai/deepseek-harness>
- License: MIT
- Use here: this package is a plugin for DeepSeek Harness and uses only its documented plugin, web-provider, settings and Web-slot APIs. No DeepSeek Harness source code is copied or redistributed.

## React (browser runtime)

- License: MIT
- Use here: the browser half obtains `react` from the Harness Web client's runtime module table. React is not bundled with this package.

## Node.js

- License: MIT
- Use here: runtime only; the plugin uses Node.js built-in modules and does not bundle Node.js.
