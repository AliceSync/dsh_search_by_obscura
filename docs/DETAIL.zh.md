# Obscura 搜索

默认不选择搜索引擎。勾选并保存后，每个选中的引擎都会收到搜索词。取消全部勾选并保存即可停用搜索。原有配置中已选中的引擎继续生效。

多引擎网页搜索；某个引擎要求人机验证时，自动回退到 [Obscura](https://github.com/h4ckf0r0day/obscura) 无头浏览器重试。优先通过 HTTP 请求页面，代理设置也适用于 Obscura。

- 为 `ctx.web` 注册 `obscura-search` 提供者；选中后内置 `web_search` 使用本插件。
- 在本页或该行的 **Configure** 页配置代理、启用的引擎、返回条数、策略与时间预算。
- 需要带 Web GUI 的 DeepSeek Harness 与 Node.js 20+。Obscura 可选，需从官方 Release 单独安装（Apache-2.0）。
- 许可证：MIT。不捆绑任何第三方代码；详见 `THIRD_PARTY_NOTICES.md` 与 `README.md`。
