# dsh-tools-limit

在 DeepSeek Harness 中按预设和会话管理工具。界面名称为「Toolbox」。

工具可以设为常驻、按需加载或禁用。插件也能管理 MCP 服务器的工具和默认状态。

默认策略：预设内工具常驻；`standard` 的 `plugin_manager` 默认按需（DSH 官方把 `cordis`/Creator 作为 DSH 定制预设、`standard` 作为通用编码预设），预设外工具跟随全局默认，官方 Timeline 工具默认常驻；显式预设/会话覆盖优先。细节见 [docs/details.md](docs/details.md)。

## 安装

支持 DSH 0.2.2 至 0.3.x，Node 22 或更高版本。

```sh
dsh plugin --profile <profile> add github:IThinkItsaName/dsh-tools-limit
```

安装或更新后，完整重启一次 DSH。

## 使用

- **设置 → 插件 → Toolbox**：全局默认、预设、规则、MCP 和调用统计。
- **会话顶部「工具管理」**：当前会话的工具设置。

加载立即生效。移除默认等下一次成功压缩。安装、启用或会话进入动态模式时，会先按该对话已有的工具列表对齐：缺的工具补入，已在上下文里的目标隐藏工具留到下一次成功压缩；其中禁用工具在等待期间被调用会返回禁用错误。完整说明见 [docs/details.md](docs/details.md)。

## 测试

```sh
node tests/run.mjs
```

## License

MIT，见 [LICENSE](LICENSE)。
