# dsh-tools-limit

在 DeepSeek Harness（DSH）中按预设和会话管理工具面。界面名称为「Toolbox」。工具可以设为常驻、按需加载或禁用；插件也能托管官方 MCP 服务器的工具默认状态与加载。

默认策略：预设内工具常驻；`standard` 的 `plugin_manager` 默认按需；预设外工具跟随全局默认（全新安装为按需）；官方 Timeline 工具与 `dsh-live-compact` 的 `live_compact_context` 默认常驻；显式预设/会话覆盖优先。

## 兼容要求

- DeepSeek Harness `>=0.3.0-rc.5 <0.5.0`
- Node.js `^24.22.3 || >=26.13.1`（与宿主 DSH 的要求一致）
- Cordis `^4.0.5 || ^4.1.0 || ^4.2.2-alpha.3`、schemastery `^3.18.5 || ^3.20.2-alpha.3`（覆盖 DSH 0.4 预发布线；DSH 的加载门禁只由 `engines.dsh` 决定）
- 0.2.x 及更早的 DSH 不再支持

## 安装

**Desktop 版：** 通过 Desktop 自带的插件管理入口或自带命令管理。Desktop 的 `desktop` profile 不能通过 npm 版 `dsh plugin --profile desktop add ...` 管理，宿主会拒绝该操作；具体入口以当前 Desktop 版本为准。

**支持的 CLI profile：**

```sh
dsh plugin --profile <profile> add github:IThinkItsaName/dsh-tools-limit
```

安装或更新后完整重启一次 DSH。

## 使用

- **Toolbox 设置页**：在插件的设置卡或「设置 → 插件 → Toolbox」中打开，包含概览、策略、规则、MCP 和数据。设置卡顶部的「工具面管理」控制条可以暂停或恢复 Toolbox；它独立于宿主详情页的插件启停，暂停不会卸载插件。
- **会话顶部「工具管理」**：管理当前会话的工具面，包括待生效状态、建议和 MCP 服务器。

详细手册见 [docs/details.md](https://github.com/IThinkItsaName/dsh-tools-limit/blob/main/docs/details.md)。

### 默认值与现有会话

「策略」里的全局默认和预设覆盖是**新会话的默认值**。已有会话在创建时冻结自己的快照，此后由会话页「工具管理」和模型按会话分别调整，不会因为设置页默认值改变而被静默改写。

内置常驻规则（官方 Timeline 工具与 `live_compact_context`）不写入快照，对没有显式覆盖的已有会话同样生效；显式预设/会话覆盖仍然优先。

预设矩阵里的「应用到所有活动会话」会把你当前保存的预设覆盖写到每个活动会话可用的工具上：每个会话只接收它当前工具目录中实际存在且可管理的工具，不再按预设筛选。固定工具、其它预设专属工具和未管理会话不会被写入。

### PTC 预设

PTC 系预设（如 `ptc`、运行时注册的 `ops-ptc` 等）会像其他预设一样出现在预设列表中，并显示 binding 矩阵。PTC 不再有单独的实验开关：是否受管只取决于组合是否包含 PTC 根以及模型路由是否支持 `in-history`；路由满足条件时，PTC 预设与其他预设共用动态模式（全局默认或预设覆盖）和新会话快照。

只有 Agent 的组合包含 PTC 根，且当前模型路由的 `request/context` 声明 `systemPromptUpdate: "in-history"` 时，PTC 会话才受管。`run_code` 是固定根入口：不出现在矩阵、`tools_manager` 列表或 deny 集合中。其余 binding 的 guidance / 受保护 / 不可管理状态沿用 Toolbox 规则，其余项可设为常驻、按需或禁用。新 PTC 会话会快照预设默认，已有 PTC 会话保持自己的快照。

PTC 内部的 binding 调用也会按实际工具名计入调用请求统计；根入口 `run_code` 只负责派发 binding，其自身请求不计入统计。宿主对仍在 PTC 队列里就被放弃的 sub-call 不写事件，插件无法计入这类调用。

### 与 dsh-ops 协同

当前作用域同时可见 `tools_manager` 与 dsh-ops 的发现入口（`ops_discover_tools`、`ops_discover_tool`、`ops_tool_info`、`ops_load_sdk` 之一）时，Toolbox 会在系统提示词的工具区加入一条简短说明：`tools_manager` 管理宿主、插件与 MCP 工具，dsh-ops 自己的 `ops_*` 能力由 dsh-ops 的发现入口负责。dsh-ops 未安装、被禁用、当前预设未暴露其发现入口，或 `tools_manager` 被隐藏时，这段提示不会出现。它只说明分工，不改变任何工具策略、权限或会话快照。

### 缓存安全与待生效

新增和加载默认立即生效；移除默认等待下一次成功压缩。如果移除后的完整投影声明在同一工具系列、同一模型路由的本次进程生命周期内曾实际发出过，插件会自动改为立即应用；这只是 seen 启发式，不保证仍命中缓存。

安装、启用 Toolbox 或会话进入动态模式时，会先按该对话已有的工具列表对齐：缺少的工具补入，已在上下文里的目标隐藏工具留到下一次成功压缩；其中禁用工具在等待期间被调用会返回禁用错误。会话页的「立即应用」用于显式跳过等待，必须经过确认，并可能带来整段上下文的重新读取。

受托管 MCP 服务器隐藏、但仍留在最新请求头中的工具不会从页面消失：会话「工具」页会以只读的「MCP 受管残留」组列出，并标出「压缩后移除」或「下次发送移除」；未应用的残留同时进入待移除清单和「立即应用」流程。

### MCP 托管与清理

Toolbox 不接管 MCP 连接；连接、协议、instructions/resources 与 OAuth 仍由官方 manager 和客户端持有。Toolbox 只管理已显式托管的服务器默认状态、会话级加载和工具可见性。

从官方 MCP 管理器移除服务器后，它的残留配置会单独显示在 MCP 分区，并提供「清理已移除服务器」。清理按钮会先确认并列出将删除的服务器范围；它只删除服务器配置、会话加载记录与已移除工具的状态，历史调用统计保留。若官方 inventory 读取失败，插件会拒绝清理，避免把“读取失败”误当成“全部服务器已移除”。

### 始终不参与管理的预设与 PTC 未纳管

`chat` 与 `minimal` 始终不参与 Toolbox 管理：不读取预设/全局默认，不显示 `tools_manager`，规则也不生成建议。路由不支持 `in-history` 的 PTC 会话会显示只读的“未纳入管理”说明；PTC 预设本身仍可配置，供之后新建且路由满足条件的 PTC 会话使用。

### 状态与写入

状态按 profile 隔离在 `<DSH_HOME>/storages/dsh-tools-limit/<profile>/state.json`。写入使用锁与修订校验；若另一个 Host 已修改同一文件，本次不会覆盖对方，而是暂停写入并把本地状态另存为冲突副本。

Agent 自身作用域提供的工具不受 `tools.restrict` 影响。Toolbox 会把这类工具标为「不可管理」并始终按常驻显示；当前官方 CUA 的 `cua_run_code` 属于这一类。

界面控件、图标引用与布局由插件自带，只使用宿主主题 token 和图标 sprite，不加载宿主 Client 包。MCP 自动停服使用的运行时兼容层会在插件卸载时先释放暂停租约，再恢复官方 manager 的原始方法；若仍有其它调用方持有暂停租约，兼容层会保留而不是清空这些租约。

### 调用统计与重算

- 运行时按会话累加工具调用请求与按天计数：普通工具按 `tool/call` 计一次（PTC 根入口 `run_code` 除外），PTC 内部 binding 按 `tool/ptc-dispatch-start` 计一次（配对的 `tool/ptc-dispatch` 不重复计数）。统计口径是模型发起的**调用请求**，包含被拒绝或未真正执行的调用；只有发生调用的活动会话会增加，空闲会话不会被扫描。
- 设置页打开时从各会话记录合并出汇总，不再把 `stats.totals` / `stats.days` 这样的全局副本保存到状态文件。
- 已归档会话及其子代理后代不计入设置页汇总与手动重算；记录会保留，取消归档后恢复。
- 会话列表可用并确认单个会话已不存在时，它不计入汇总；打开设置页确认后会删除它的统计行，并一并清理该会话的 Toolbox 配置记录（工具策略、快照、MCP 目标等）与建议记录。仍在列表、已归档或 live 的会话保留。列表不可用或只覆盖 live 会话时不猜测删除。会话被删除或清理而真正不存在时（DSH 0.4 的持久化后端可提供删除能力），同样不计入并在确认后清理这些记录。
- 启动时不再自动扫描历史会话日志。需要补齐工具面管理暂停期间或安装之前的历史时，在设置页「数据」中点击「立即重算」；该操作会读取仍存在且未归档的会话日志，耗时随历史总量增长，结果会替换对应会话的统计行，不会与实时计数重复相加。重算通过 `sessionQuery.readSession` 读取时按 `inheritedEventCount` 跳过 fork/seed 继承前缀；文件回退从日志最后一个 `session/end-seed { inherited: true }` 标记之后开始计数（v0/v1 日志使用 header 的 `seedLength`），继承事件不会重复计入。会话列表只覆盖 live 会话或读取失败时保留旧统计，不据此删除离线历史。

## 升级注意：`tools_manager` 说明文字

本包修改了 `tools_manager` 的模型说明文字（移除始终拒绝的 `clear`，修正 `tools` 与 `immediate` 的说明）。同名工具定义文本变化会让带该定义的活动会话在**首次使用新版本请求模型时**重建一次工具历史缓存；每个受影响的旧会话最多一次，新会话不受影响。建议在上下文较短或已压缩的时点切换新版本，避免让长上下文承担这次重建。

## 测试

```sh
node tests/run.mjs
```

离线测试与运行版契约测试需要分开看待：`tests/real-contracts.mjs` 依赖真实 DSH 运行时；当前沙箱无法启动 Electron 时会跳过或失败，不能视为通过。真实 Desktop 页面、明暗主题、窄屏和安装态也需要单独验收。

## 许可

MIT，见 [LICENSE](LICENSE)。
