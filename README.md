# dsh-tools-limit

在 DeepSeek Harness 中按预设和会话管理工具。界面名称为「Toolbox」。

工具可以设为常驻、按需加载或禁用。插件也能管理 MCP 服务器的工具和默认状态。

默认策略：预设内工具常驻；`standard` 的 `plugin_manager` 默认按需（DSH 官方把 `cordis`/Creator 作为 DSH 定制预设、`standard` 作为通用编码预设），预设外工具跟随全局默认，官方 Timeline 工具默认常驻；显式预设/会话覆盖优先。细节见 [docs/details.md](docs/details.md)。

## 安装

需要 DSH 0.3.0-rc.4 或更高（`engines.dsh`: `>=0.3.0-rc.4 <0.4.0`；0.2.x 已不再支持），Node 22 或更高版本。

```sh
dsh plugin --profile <profile> add github:IThinkItsaName/dsh-tools-limit
```

安装或更新后，完整重启一次 DSH。

## 使用

- **设置 → 插件 → Toolbox**：全局默认、预设、规则、MCP 和调用统计。
- **会话顶部「工具管理」**：当前会话的工具设置。

加载立即生效。移除默认等下一次成功压缩；如果移除后的完整投影声明在同一工具系列、同一模型路由的本次进程生命周期内曾实际发出过，0.7.10 会自动改为立即应用（只凭 seen 启发式，不保证仍命中缓存）。安装、启用或会话进入动态模式时，会先按该对话已有的工具列表对齐：缺的工具补入，已在上下文里的目标隐藏工具留到下一次成功压缩；其中禁用工具在等待期间被调用会返回禁用错误。完整说明见 [docs/details.md](docs/details.md)。

状态按 profile 隔离在 `storages/dsh-tools-limit/<profile>/state.json`（优先使用 launcher 的 profile 信息）。写入使用锁与修订校验；若另一个 Host 已修改同一文件，本次不会覆盖对方，而是暂停写入并把本地状态另存为冲突副本。

Agent 自身作用域提供的工具不受 `tools.restrict` 影响。Toolbox 会把这类工具标为「不可管理」并始终按常驻显示（不会尝试隐藏，也不会留下 pending 状态）；当前官方 CUA 的 `cua_run_code` 属于这一类。

界面的控件、图标引用与布局由插件自带，只使用宿主主题 token 和图标 sprite，不加载任何宿主 Client 包；MCP 自动停服使用的运行时兼容层会在插件卸载时先释放暂停租约，再恢复官方 manager 的原始方法。若卸载时仍有其它调用方持有暂停租约，兼容层会保留而不清空这些租约。

## 测试

```sh
node tests/run.mjs
```

## License

MIT，见 [LICENSE](LICENSE)。
