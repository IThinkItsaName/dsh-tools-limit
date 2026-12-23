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

- **设置 → 插件 → Toolbox**：全局默认、预设（含 PTC 动态工具）、规则、MCP 和调用统计。
- **会话顶部「工具管理」**：当前会话的工具设置。

从官方 MCP 管理器移除服务器后，Toolbox 不会继续把它当作正常服务器；它的残留配置会单独显示在 MCP 分区，并提供「清理已移除服务器」按钮。清理只删除服务器配置、会话加载记录与已移除工具的状态，历史调用统计保留。

加载立即生效。移除默认等下一次成功压缩；如果移除后的完整投影声明在同一工具系列、同一模型路由的本次进程生命周期内曾实际发出过，0.7.10 会自动改为立即应用（只凭 seen 启发式，不保证仍命中缓存）。安装、启用或会话进入动态模式时，会先按该对话已有的工具列表对齐：缺的工具补入，已在上下文里的目标隐藏工具留到下一次成功压缩；其中禁用工具在等待期间被调用会返回禁用错误。完整说明见 [docs/details.md](docs/details.md)。

受托管 MCP 服务器隐藏、但仍留在最新请求头中的工具不会从页面消失：会话「工具」页会以只读的「MCP 受管残留」组列出，并标出「压缩后移除」或「下次发送移除」；未应用的残留同时进入待移除清单和「立即应用」流程。

### PTC 动态工具

在「设置 → 策略」的预设下拉中选择 **PTC 动态工具** 并打开开关后，Toolbox 按组合识别所有带 PTC 根的预设（官方 `ptc`、运行时注册的 `ops-ptc` 等），而不是按预设 id 判断。这个下拉选项不是某个具体预设：选中后只显示 PTC 开关（不显示预设矩阵），开关会立即重新应用到活动 PTC 会话。只有当前模型路由的 `request/context` 声明 `systemPromptUpdate: "in-history"` 时才会启用；否则这些预设继续按静态工具面运行。

启用后，Toolbox 管理的是 PTC binding 的常驻 / 按需 / 禁用状态，通过 `tools.restrict` 表达；`run_code` 是 PTC 根入口，永远不会进入 allow / deny。变更在下一模型步骤重新生成 `tools:sdk`，宿主可把它作为后续 system 消息追加，因此无需重写请求开头；旧 SDK 会留在历史里，直到压缩或重建。直接调用 `run_code` 时，SDK 里的 binding 仍按当前步骤声明执行。该模式是实验性的：guidance 工具仍维持原有的常驻策略，MCP 服务器层、禁用后的即时门禁以及旧版 PTC registry 尚未逐一验证。

状态按 profile 隔离在 `storages/dsh-tools-limit/<profile>/state.json`（优先使用 launcher 的 profile 信息）。写入使用锁与修订校验；若另一个 Host 已修改同一文件，本次不会覆盖对方，而是暂停写入并把本地状态另存为冲突副本。

Agent 自身作用域提供的工具不受 `tools.restrict` 影响。Toolbox 会把这类工具标为「不可管理」并始终按常驻显示（不会尝试隐藏，也不会留下 pending 状态）；当前官方 CUA 的 `cua_run_code` 属于这一类。

界面的控件、图标引用与布局由插件自带，只使用宿主主题 token 和图标 sprite，不加载任何宿主 Client 包；MCP 自动停服使用的运行时兼容层会在插件卸载时先释放暂停租约，再恢复官方 manager 的原始方法。若卸载时仍有其它调用方持有暂停租约，兼容层会保留而不清空这些租约。

## 测试

```sh
node tests/run.mjs
```

## License

MIT，见 [LICENSE](LICENSE)。
