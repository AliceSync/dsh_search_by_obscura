# dsh-obscura-search（中文）

[English](README.md) | 中文

DeepSeek Harness 插件：用 7 个搜索引擎搜索网页，某个引擎要求人机验证时回退到 [Obscura](https://github.com/h4ckf0r0day/obscura) 无头浏览器。优先通过 HTTP 请求页面，代理设置也适用于 Obscura。

## 功能

- **7 个引擎**：DuckDuckGo、Bing、Google、Brave、Mojeek、Startpage、百度。
- **API 优先，Obscura 兜底**：被挑战的引擎会用真实 JavaScript 与页面内提取器重试。
- **代理**：直连请求与 Obscura 子进程都支持 HTTP/HTTPS/SOCKS5/SOCKS5H。
- **零运行时依赖**：只用 Node.js 内置模块，无构建步骤、无安装脚本。
- **控制界面**：Plugins 页面上的 bundle 配置区与该行的 **Configure** 页。

## 环境要求

- 带 Web GUI 的 DeepSeek Harness（使用官方 `ctx.web`、`ctx.webServer`、`ctx.configEditor` API）。
- Node.js 20 或更高版本。
- 可选：官方 Obscura 二进制，Apache-2.0，需单独安装（见下）。

## 安装 Obscura

只使用官方发布：<https://github.com/h4ckf0r0day/obscura/releases>，并用 `SHA256SUMS` 校验：

```bash
VERSION=v0.2.8   # 最新版本
curl -LO "https://github.com/h4ckf0r0day/obscura/releases/download/${VERSION}/obscura-x86_64-linux.tar.gz"
curl -LO "https://github.com/h4ckf0r0day/obscura/releases/download/${VERSION}/SHA256SUMS"
sha256sum -c <(grep 'obscura-x86_64-linux.tar.gz' SHA256SUMS)
tar xzf obscura-x86_64-linux.tar.gz
install -m 755 obscura obscura-worker ~/.local/bin/
```

ARM64 用 `aarch64-linux` 包，macOS 用 `macos` 包；需要反检测时用 `-stealth` 变体。插件查找顺序：面板 **Binary path** → `OBSCURA_PATH`/`OBSCURA_BIN` → `PATH` → `~/.local/bin/obscura` 等常见位置。

## 安装插件

**Web 界面**：**Plugins → Add plugin**，填写本目录的绝对路径（或 Git 地址），安装后 **Enable now**。

**命令行**：

```bash
dsh plugin add /absolute/path/to/dsh-obscura-search
```

**Discover（可选）**：在 **Plugins → Discover → Add index source** 添加 `https://raw.githubusercontent.com/AliceSync/dsh_search_by_obscura/main/plugin-index.json`，即可同时列出两个 Obscura 插件。


## 打包与发布

打包是手动执行的，且一定发布 GitHub Release；不会在 push 或 pull request 时触发，也不会运行测试。

1. 发布新版本前先在 `package.json` 改好 `version`。
2. **Actions → Package plugin → Run workflow**：
   - `tag` 留空则使用 `v<version>`；该 tag 已存在就直接按该 tag 打包，不存在就用所选分支/提交的最新代码创建它；
   - 或填写 tag：已存在就按该 tag 打包，不存在就用所选的最新代码创建它。
3. 运行结束后上传 `dsh-obscura-*.tgz` 与 `SHA256SUMS.txt` 作为 artifact，并创建/更新同名 GitHub Release，附上同样文件。
4. DSH 中用 **Plugins → Add plugin** 填 Release 附件 URL 或下载后的 `.tgz` 路径即可安装。

该 tarball 是 `npm pack` 包，不是源码 ZIP；工作流发布前会检查其中包含 `dsh.bundle.patch`、Web 客户端、locale 与图标。

## 控制界面

打开 **Plugins → dsh-obscura-search** 查看 bundle 页面上的配置区，或该行的 **Configure** 页。插件自身配置按约定位于 Plugins 页面，而不是 Settings。

面板可配置代理、启用引擎、返回条数、策略与时间预算，检测 Obscura 二进制，并运行 **测试搜索**。**Use Obscura search** 通过 Harness 的 `web` 设置表单写入 `web.searchProvider`（与官方 Web search 页面同一机制）。宿主提供官方服务时，**Restore DeepSeek search** 写回 `deepseek-search-api`。

默认不选择搜索引擎。勾选并保存后，每个选中的引擎都会收到搜索词。取消全部勾选并保存即可停用搜索。原有配置中已选中的引擎继续生效。

## 配置项

标准 DSH 上，代理留空时插件直连。在提供全局代理的发行版中，留空时遵循宿主代理和直连列表。填写插件代理后，HTTP 请求和 Obscura 都使用该代理，包括重定向时的请求，忽略宿主直连列表。

代理地址示例为 `http://127.0.0.1:7890` 或 `socks5h://127.0.0.1:1080`。端口范围为 1–65535，不支持路径、查询串或片段。Obscura 子进程会清空代理环境变量。显式代理通过 `--proxy` 传入，含凭据的地址可能被有权查看进程参数的用户看到。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `proxy` | 空 | 可选的 HTTP、HTTPS、SOCKS5 或 SOCKS5H 代理地址。 |
| `engines` | `[]` | 启用的引擎及合并顺序。 |
| `maxResults` | `10` | 每次搜索返回条数（1–50）。 |
| `perEngineLimit` | `8` | 每个引擎请求条数（1–20）。 |
| `mode` | `auto` | `auto` / `api-only` / `obscura-only`。 |
| `obscuraPath` | 空 | 显式指定 Obscura 二进制路径。 |
| `stealth` | `true` | Obscura 使用 `--stealth`。 |
| `obscuraTimeoutSeconds` | `15` | Obscura 单页超时（5–120 秒）。 |
| `timeoutMs` | `12000` | 直连请求超时（1–60 秒）。 |
| `concurrency` | `4` | 并行查询的引擎数（1–6）。 |
| `deadlineMs` | `25000` | 搜索总时长预算，到达后返回部分结果（5–60 秒）。 |
| `userAgent` | 空 | 自定义 User-Agent；空=桌面 Chrome UA。 |

## 搜索流程

1. 并行直连已启用引擎并解析结果。
2. 返回验证码、同意页或空结果的引擎改用 Obscura 重试。
3. 结果按引擎顺序轮询合并、URL 去重，并截断到 `maxResults`。
4. 到达 `deadlineMs` 时返回已获得的结果，并标记 `deadlineExceeded`。

Bing 只请求 `www.bing.com`，适配器不会构造 `cn.bing.com` 地址；遇到区域性服务端跳转会正常跟随。

## 实测

官方 Obscura v0.2.8 + HTTP 代理（2026-12-02，Node 26）：

| 引擎 | 直连 | Obscura | 结果 |
| --- | --- | --- | --- |
| DuckDuckGo | 202 挑战页 | **8 条** | 本网络下必须走 Obscura |
| Bing（`www.bing.com`） | 200，**8–10 条** | 不需要 | 直连最快 |
| Startpage | Anubis 工作量证明 | **8 条** | 经 Obscura 可用 |
| Google / Brave / Mojeek | 验证码 / 429 / ALTCHA | 本出口 IP 被拦 | 取决于站点与 IP |
| 百度 | 多次测试后出现验证码 | — | 取决于 IP 风控 |

完整一轮在预算内返回 10 条去重结果。离线单测 128 个（`node --test`）。

## 限制

- 引擎可用性取决于网络与站点反爬策略；测试诊断会显示每个引擎实际走的路径。
- 搜索引擎服务条款可能限制自动化查询；请遵守条款、`robots.txt` 与当地法律。
- Obscura 不暴露 HTTP 状态码；纯 Obscura 尝试报告 `status=-`。

## 开源标注与许可证

- **Obscura** — <https://github.com/h4ckf0r0day/obscura>，Apache-2.0。它是可选的外部可执行文件，由用户安装；本包既不分发也不修改它，不包含其代码。
- **DeepSeek Harness** — <https://github.com/deepseek-ai/deepseek-harness>，MIT。本插件只使用其文档化的扩展点，未复制其源码。
- **React** — MIT，由 Harness Web 客户端在运行时提供，本包不分发。
- **Node.js** — 仅作为运行时使用；插件只使用内置模块。

本包采用 MIT 许可证（见 [LICENSE](LICENSE)）；完整声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 开发

```bash
node --check index.js client.js src/*.js
node --test                 # 离线单测
node scripts/live-search.mjs     # 联网探测；读取 OBSCURA_PROXY / OBSCURA_PATH
```

`index.js` 注册宿主插件与路由；`client.js` 是浏览器面板；`src/` 包含零依赖代理客户端、Obscura 封装、引擎适配器、搜索编排、配置与控制路由。
