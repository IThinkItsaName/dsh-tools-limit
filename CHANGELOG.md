# 变更记录

## 未发布

### 安全与稳定性

- 修复 Toolbox 名称映射的原型污染与键碰撞：`__proto__`、`constructor` 等与 `Object.prototype` 同名的预设、MCP 服务器和工具名在 `/settings`、`/mcp-settings`、`/mcp-apply` 等接口被拒绝（400），读取持久化状态时丢弃这类键；MCP 配置读取改为只认自有属性，避免命中 `Object.prototype`。
- 修复 MCP 自动停服在 MCP inventory 瞬时读取失败时把库存当成空的情况：失败时保留暂停句柄与空闲计时器，待 inventory 恢复可读后再按实际暂停状态核对，不再把自动停服暂停租约留在 manager 中直到重启。
- 修复新会话在宿主首次记录 `agent-preset/selected` 前无法识别预设的问题：优先读取会话记录，缺失时使用宿主当前的实时组合（`agentPresets.composedPreset()`）；聊天模式与极简模式不再在首轮前短暂被纳入管理。

- 规则值改为在 `/settings` 服务端校验并拒绝非法值（400），读取状态时把越界/缺省字段归一化为安全默认值；状态文件支持 UTF-8 BOM；损坏的 `snapshot`/`tools` 不再让会话视图抛错；宿主首轮记录同一预设时不再覆盖创建时快照；路由能力查询失败不再永久缓存 `null`。
- MCP 兼容层 inventory 纳入官方 `list()` 保留实例，manager 替换或租约消失时释放旧句柄，release 超过 5 秒记录超时；重算实时叠加按事件 `seq` 去重；zstd 解压按字节帧拼接后统一 UTF-8 解码并设 512 MiB 输出上限。
- 客户端写入序号生效：并发写只渲染最后一次响应，旧写不再覆盖界面；MCP 草稿仅在 inventory 成功读取时清理；暂停期间 `tools_manager` 的 `load`/`unload`/`set` 被拒绝；补全弹窗 `aria-describedby`/初始焦点、活动 tab 的 `aria-controls`、对象键自有属性判断与数值空串校验。
- MCP 清理补齐残留：`/mcp-cleanup` 同时删除已移除服务器的会话 `tools`/`pendingUndo`/`appliedDeny` 与 `state.sources` 条目；取消托管删除各会话 `mcp.<server>` 记录；已连接但 0 工具的服务器在等待超时后清除旧 `knownTools` 并继续加载，不再误报 `server-tools-pending`；兼容层安装失败后下次读取 manager 会重试。
- 写路由在状态未落盘时返回 409（修订冲突）或 503（写失败/写盘暂停），并带 `persistence`；recount 的瞬时写失败保留内存结果并定时重试。客户端把常见宿主错误映射为当前界面语言的提示，未识别的错误保留原文。
- `tools_manager` 的 `load` / `unload` / `set` 在状态写盘暂停时直接拒绝；若写盘瞬时失败，保留内存中的会话变更并在结果中返回 `persistence`（`persisted: false`、`error`、`writesBlocked`、`lastWriteError`）与 `warning`，不再静默返回成功。
- HTTP 写路由在状态写入已暂停时改为在执行前拒绝（修订冲突 409、写盘暂停/失败 503），不再先修改内存或应用到活动会话；首次保存时才发现冲突的请求仍会保留内存变更并返回 409，同时另存冲突副本。

### 默认策略

- 全新 PTC 会话的第一次请求现在直接采用预设工具面：`request/context` 尚未记录时先按预设应用（首次请求没有可失效的既有前缀）；路由记录后，`in-history` 继续动态受管，其它路由释放临时 mask 并回到未纳管。此前首次请求仍会带出全部工具，下一次请求才被收窄。
- `dsh-live-compact` 的 `live_compact_context` 默认常驻：它位于预设外，而该插件的提示要求模型调用它；动态模式下不再被全局“预设外工具按需”默认隐藏。显式预设/会话覆盖仍然优先，会话视图与设置页基线显示为常驻。

### dsh-ops 协同

- 新增可选的系统提示词提示段 `dsh-tools-limit:ops-coordination`：当前会话同时可见 `tools_manager` 与 dsh-ops 的发现入口时，向模型说明 `tools_manager` 管理宿主、插件与 MCP 工具，dsh-ops 自己的 `ops_*` 能力由 dsh-ops 的发现入口负责。dsh-ops 未安装、被禁用、当前预设未暴露发现入口或 `tools_manager` 被隐藏时不出现；不改工具策略、权限或会话快照。

### MCP 会话加载

- 修复 MCP 服务器「加载时包含的工具」为空时，本会话加载开关仍显示「已加载」、实际没有任何工具进入模型工具面的问题：现在关闭空选中服务器的开启请求并给出原因（需先在设置里勾选工具），新会话的自动加载会跳过空选中的服务器；旧状态中 `target: on` 且 `active: []` 的无效记录在读取时收敛为未加载。会话页 MCP 卡在未选中工具时禁用开启开关并显示提示，设置页选中 0 个工具时也会显示警告。
- 修复设置页修改 MCP「闲置后自动停止（分钟）」时整个设置页崩溃（`Cannot read properties of null (reading 'value')`）：此前在 `setDraft` 的 updater 里延迟读取 `event.currentTarget.value`，updater 在下次渲染执行时事件已结束；现在先取值再更新状态。
- `tools_manager` 的 `load` 失败项改为结构化原因（`reason` / `nextAction` / `retryable` / `serverState` / `toolCount` / `retryAfterMs`，服务器级失败含 `sessionTarget`），`load(names)` 逐项给出 `reason`/`retryable`；connecting/reconnecting 或工具尚未注册的服务器最多等待约 8 秒再判定，failed/closed 会先尝试重启；工具描述补充状态与重试说明。
- `tools_manager load` 的失败结果改为结构化：服务器条目带 `reason`、`error`、`nextAction`、`retryable`、`serverState`、`toolCount`、`selectedCount`（可重试时带 `retryAfterMs`，服务器级失败另带 `sessionTarget`），按 connecting / reconnecting / failed / closed / disabled / paused / waiting-* / 工具未注册 / 未选中工具 / 工具禁用等情况区分，不再把连接中的失败笼统归因到"没选工具"；`load(names)` 的每一项同样带 `reason` 与 `retryable`。模型发起的 `load` 遇到 connecting/reconnecting 或工具尚未注册时先最多等待约 8 秒再返回；`failed` / `closed` 服务器会尝试 `mcpManager.restart()`。`tools_manager` 描述补充状态机与重试说明。

### 界面整理

- 设置页与相关弹窗说明文字精简，去掉重复叙述；预设矩阵与预设页的固定工具改为共用同一会话页组件和文案的可展开「固定 N 个（guidance / 受保护 / 不可管理）」折叠行，展开后显示同一条分类说明与工具列表（含「Agent 自有 · 无法隐藏」标记、预设内/预设外标签）；预设内/预设外的默认说明改为标签悬浮提示，固定工具列表跟随当前排序。
- 会话页保留独立 hero；设置页不再重复宿主插件详情页的标题、简介和状态，改用紧凑的「工具面管理」控制条（运行中/已暂停、刷新、暂停/恢复），并明确它独立于宿主详情页的插件启停。会话页 MCP 卡片移除与顶栏重复的“刷新状态”按钮，统一使用顶栏刷新；只读的 MCP 残留行使用统一的弱化样式。
- 全圆控件（Switch、Pill、Tag、状态点、条形轨等）补齐 `corner-shape: round`，避免被宿主全局 superellipse 变形；粗指针下输入框使用 16px，spinner 遵循 `prefers-reduced-motion`。
- 会话页：动态模式关闭时禁用「允许模型修改工具状态」并说明原因；MCP 卡片对未托管服务器显示“自动加载、自动停止与工具默认在托管并保存前不生效”；全局活跃会话数改用独立标签；建议行不再显示内部 `hot` / `idle` 规则 ID。
- 确认与提示文案：恢复弹窗在勾选「立即应用到现有会话」时改用即时应用说明；按需 MCP 服务器的确认框改为说明“保存时转换、仍需保存”，不再承诺点击确认即转换；重置预设时说明会丢弃当前未保存草稿。
- MCP 自动停止分钟数在客户端补 0–10080 校验与 `max` 属性，与宿主限制一致。
- 移除设置页「策略 → 全局默认」中的 **PTC 动态工具** 开关：PTC 系预设不再需要单独启用，与其它预设共用动态模式、全局默认和预设覆盖，只保留 PTC 根与 `in-history` 路由条件。旧状态里的 `ptc` 字段会在读取时清理，旧客户端发送的 `ptcExperimental` 会被忽略。
- 数据页移除“保存重算设置”按钮：重算设置开关与其他开关一样切换即保存；同步移除不再使用的文案键与 CSS 规则；描边继续使用随设备像素比更新的 `--dsh-hairline-width` token。
- 暂停状态不再整页锁死设置：默认策略、规则、重算设置与 MCP 残留清理仍可保存或执行；MCP 服务器配置与“应用到所有活动会话”等会立即影响活动会话的操作保持禁用，并配有相应说明。
- 确认弹窗限制高度并让内容区滚动；长说明、长路径与长服务器名可换行。会话“重置为预设”改用预设图标与危险确认样式；“只看有调用”与行内显示的当前窗口调用数使用同一口径。
- 文档同步：数据页与全局默认的说明、启动重算的旧描述、会话删除处理与 DSH 0.4 兼容备注。
- 界面与文档对齐 DSH 0.4.1-alpha.2：预设下拉、会话页「预设 {preset}」与模式提示改用宿主当前的本地化名称（智能体模式 `ptc`、传统模式 `standard`、聊天模式 `chat`、极简模式 `minimal`；英文为 Agent Mode / Legacy mode / Chat mode / Minimal mode），并在括号中保留稳定的预设 id；自定义预设优先显示宿主提供的 `name`；DSH 关闭「传统模式」时仍保留 `standard` 并标注需在「设置 → 会话模式」中启用（宿主提供 `offered()` 时）；预设下拉保留宿主声明顺序。README 的入口说明改为侧栏「插件」→ Toolbox 详情页「设置」标签；`docs/details.md` 的运行基线升到 DSH 0.4.1-alpha.2 / Cordis 4.3.1-alpha.3，补充 id 与界面名称对照表及 CUA 工具名（智能体模式 `cua`、传统模式 `cua_run_code`）；`fixed.note` 的示例同步。

### 来源分组

- 设置页与会话页的「来源」排序改为 5 个大类：DSH 官方、DSH 官方实验性、第三方插件、MCP、未知来源。官方稳定工具合并为一组；官方实验性按 Bundle / 插件分组（组头「DSH 实验性 · <插件标题>」），第三方按 Bundle / 插件分组（组头为插件标题或包名），MCP 按服务器分组（组头「MCP · <server>」），没有可识别名称时分别退回包名 / 来源名 / 「MCP」；同类内的插件组与 MCP 服务器组按 Bundle 包名、来源包名或服务器名排序，组内按工具名排序，「统一设置」作用于每个组。组头文案与提示同步更新（`source.officialExperimentalGroup`、`source.thirdParty`、`source.mcpServerGroup`、`source.mcpHint` 等）。

### 统计口径

- 调用统计明确为**调用请求**口径：`tool/call` 与 PTC 内部的 `tool/ptc-dispatch-start` 都计入，包含被拒绝或未真正执行的调用；配对的 `tool/ptc-dispatch` 不重复计数。界面标签、规则说明与文档同步标注，PTC 内部调用按实际 binding 名统计；`run_code` 只是派发 binding 的根入口，其自身请求不计入。
- 修复 PTC 预设下内部 binding 调用（如 `read`、`web_search`、`pwsh`）从未计入调用统计的问题；实时统计、重算、按天趋势、规则建议和设置页汇总都使用同一口径。
- 读取旧状态时清理历史 `run_code` 统计行与按天桶，升级后无需再次重算即可去掉旧根入口计数。

### 工具来源识别

- 修复多个插件同时包装 `tools.register` 时的来源误判（例如 `dsh-context` 0.103.0 与 Toolbox 同时监控注册）：来源归属仍以调用栈上的最近外部包名为主，但当自己的包装器之上还有一层外部包装时（检测 `service.register` 已不是自己的函数也不是原始 register），会跳过最外层的那一层包装包帧，取真正注册调用方的包名再写 `state.sources`；只有调用栈取不到来源时才回退到 Cordis 调用方（`cordis.caller` 或 Context 的 `fiber`）。此前按栈优先会把外层包装帧当成注册者，当前环境 45 个工具中有 42 个被误记为 `dsh-context`；自注册工具与原始服务提供者接收者的行为保持不变。

### DSH 0.4 兼容

- 为 DSH 0.4.1-alpha.2 预核：MCP 暂停兼容层改用 `fiber.id` 判断根 fiber，不再读取已弃用的 `fiber.uid`（行为不变；Cordis 4.3.1-alpha.3 仍保留 `uid`，但它将在后续破坏性版本移除）。
- 适配 DSH 0.4.1-alpha.1：内置 `cordis` 预设已移除，静态官方工具表把 `cua` / `cua_run_code` 的来源包改为 `@deepseek-ai/dsh-tool-cua`；读取旧状态时清理已移除 `cordis` 预设的旧预设/动态覆盖（自定义 `cordis` 预设从当前默认值开始）；同步更新相关注释与文档。
- 会话页的 `conversation.view` 迁移到 DSH 0.4.0-alpha.2 起的滚动区新布局：移除宿主已不再读取的 `data-conversation-composer-overlay` 标记，改用升级指南给出的 `flex: 1 1 0` / `min-height: 0` / `z-index: 1` / `margin-block` 声明并保留自身滚动；隐藏宿主 composer 所用 `data-conversation-content` 与 `data-conversation-region="composer"` 属性在 0.4.0-rc.1 仍存在，本轮运行验证基线为 0.4.0-rc.1。
- 修复 PTC 目录把“按 Agent 注册但未添加给该 Agent”的工具（如 office 技能加载前的 `document_*`、`exit_plan_mode`、`team_task_*`）误列为 binding 的问题：PTC 目录与预设矩阵改用 `tools.visible(scope)` 解析出的真实 binding 集合（Toolbox 自己隐藏的 binding 仍从缓存保留），这些条目不再以空描述出现在工具列表里，也不再写入会话 `knownTools` 与 deny 集合；没有 `visible()` 的旧宿主保留原来的 `names()` 回退。
- 适配 DSH 0.4 的工具定义查询 API：0.4 把 `tools.registered(name, scope)` 改名为公开的 `tools.getRegistration(name, scope)`（返回同一 `ToolDefinition`）。之前 PTC 绑定定义查询会静默取不到定义，导致 PTC 预设矩阵与活动 PTC 会话里的 binding 丢失 `guidance` 标记和描述，guidance 受保护项可能被当成普通可调项。现在优先调用 `getRegistration`，旧宿主仍回退到 `registered`。
- 放宽支持声明到 DSH 0.4 线：`engines.dsh` 与三个 DSH peer 改为 `>=0.3.0-rc.5 <0.5.0`，避免 0.4.0 正式版因旧上界 `<0.4.0` 被拒；本轮运行验证仍基于 0.4.0-alpha.1。
- 补齐 Cordis 与 schemastery 的 peer 范围：追加 `^4.2.2-alpha.3` / `^3.20.2-alpha.3`，覆盖 DSH 0.4.0-alpha.1 / alpha.2 随附的预发布版本，避免标准 semver 下声明不匹配；DSH 的加载门禁仍只由 `engines.dsh` 决定。代码未变，运行基线为 0.4.0-alpha.2。

### 运行与数据修复

- 暂停工具面管理时，`/apply`、`/model-state`、`/apply-all`、`/mcp-settings`、`/mcp-apply` 现在直接返回 400；此前只有 UI 禁用，直接调用仍可改会话或官方 MCP 配置。`/settings`、`/recount`、`/mcp-cleanup`、`/suggest` 保持可用。
- 重算三条读取路径都会跳过 fork/seed 继承前缀：`sessionQuery.readSession` 使用 `inheritedEventCount`，`sessionPersistence` 文件回退与目录回退使用日志最后一个 `session/end-seed { inherited: true }` 标记（v0/v1 日志使用 header 的 `seedLength`）；父会话的 `tool/call`、轮次和压缩不再在子会话中重复计数。
- 会话列表只覆盖 live 会话（持久化未绑定）时不再被当作权威列表：`/overview` 不剪除离线统计，`/recount` 保留旧统计作为基底。
- `/overview` 的删除会话核对现在同时清理已确认不存在会话的 `sessions` 配置记录、`suggestions` 与进程内基线，避免状态文件长期只增不减；仍在列表、已归档与 live 的会话保留，live-only（不完整）列表下不清理离线记录。
- 修复工具来源归因的 Cordis 调用方识别：`internal/get` 传入的 Context 读取 `fiber.name`，经 `ctx.tools` 的注册优先读取 `cordis.caller`；服务提供者自身的 ctx 不再被误记为注册来源。

## 0.8.1（2026-12-24）

### 性能与统计

- 调用统计改为会话内运行时增量：只有活动会话的 `tool/call` 会增加计数，启动时不再自动扫描全部历史会话日志；移除 `recount.onStart` 和启动后的 1.5s/5s/15s 自动重试。
- 设置页汇总只在进入设置页或点击相关按钮时从各会话行合并，不再把 `stats.totals` / `stats.days` 写入状态文件，保存时也不再重复折叠。
- 数据页移除“启动时自动重算”开关；保留“立即重算”，并把说明改为“只在点击时执行、耗时随历史总量增长”。
- 旧状态里的 `onStart` 会被忽略并在下次保存时移除；已有统计保留，需要补历史时手动重算。
- 设置页汇总与手动重算排除已归档会话及其子代理后代（与 DSH 的归档门禁一致）；已归档行保留，取消归档后恢复，直接归档会话不再新增实时 `tool/call` 计数。
- 设置页加载时会核对会话是否存在；确认真正不存在的会话不计入汇总，并在确认后清理其统计行。列表服务不可用时不会猜测删除。当前 DSH 0.3.0-rc.5 只提供归档，没有删除会话的接口。

## 0.8.0（2026-12-24）

### 安全与正确性

- MCP 清理现在区分“inventory 读取失败”和“服务器确实为空”。读取失败时路由拒绝删除；客户端清理按钮要求确认并列出将删除的服务器范围，避免一次点击清空全部 Toolbox MCP 配置。
- 重置预设时同时清除当前工具目录之外的历史覆盖，避免已卸载/改名的工具留下无法在矩阵中看到的隐式状态；工具重新出现时不会继承旧覆盖。
- 设置页写请求与后台刷新/读请求分离：正在进行或已完成的保存不会因为刷新产生新的读序号而被丢弃。读取仍可被后续读取取消。
- 服务器/工具从会话目录消失时，会清除失效的 MCP 草稿，避免虚假的“未保存”提示和旧草稿复活。
- 停用状态下设置页仍可保存默认策略；会话页在启用前保持只读并提示重新启用后再调整。会立即影响当前工具面的设置与操作保持禁用（0.8.1 起设置页仅放开默认策略与清理类操作）。
- 会话调用次数标签改用当前的 `rules.windowDays`，不再固定显示“7 天”。
- 设置分区补齐 `tabpanel`/`aria-controls` 关系，并让方向键切换时焦点跟随；长耗时重算显示忙碌状态。

### 语义调整

- 策略页的全局默认和预设覆盖只作为**新会话**的默认值；已有会话继续由会话页和模型按各自的冻结快照管理。
- “应用到所有活动会话”不再按预设筛选。每个活动会话只接收它当前工具目录中实际存在且可管理的工具；未管理会话、固定工具和其它预设专属工具不会被写入。
- PTC 系预设现在与其他预设一样出现在预设列表中，并显示 binding 矩阵。全局默认中提供 PTC 动态工具开关；只有开关开启且模型路由支持 `in-history` 系统更新时，PTC 会话才受管。
- PTC 的 `run_code` 固定为根入口：不出现在 binding 矩阵、`tools_manager` 搜索结果或 deny 集合中。其余 binding 的 guidance / 受保护 / 不可管理状态沿用现有规则，其余项可单独设为常驻 / 按需 / 禁用。新 PTC 会话会快照预设默认，已有会话的快照不变。
- `chat` 与 `minimal` 仍是始终不参与管理的特殊预设；PTC 预设不再属于这一类别。

### `tools_manager` schema（一次性缓存成本）

- 模型侧 schema 与实现对齐：移除始终拒绝的 `clear` 动作；`tools` 只声明 `resident` / `on-demand`；`immediate` 说明覆盖 `load` / `unload` / `set`；`search` 说明结果最多 5 条。
- 同名工具定义文本变化会让带该定义的活动会话在下一次模型请求时发生一次工具历史重建（宿主在同一工具系列内检测到同名 redeclared）。这是原计划中的一次**每会话一次**成本；新会话和重建后的系列使用新定义。建议在受控的短上下文/压缩后时点启用新版本，避免让长上下文承担这次重建。
- 本次切换到运行版时，应在上下文较短或刚压缩后激活，避免让长上下文承担这一次重建。

### 兼容性

- 支持基线更新为运行中的 DeepSeek Harness `0.3.0-rc.5`：`engines.dsh` 与三个 DSH peer 改为 `>=0.3.0-rc.5 <0.4.0`；Node 要求对齐宿主为 `^24.22.3 || >=26.13.1`。
- 安装说明补充 Desktop 场景：Desktop 的 `desktop` profile 不能通过 npm CLI 的 `dsh plugin` 管理，应使用 Desktop 自带的插件管理入口/命令。
- 文档同步：README 重写为插件页落地页；`docs/details.md` 更新 PTC 预设、跨预设 apply-all、MCP 首次托管按请求头延迟、`tools_manager` schema、调用统计窗口与兼容基线说明。

### 测试

- 新增 MCP inventory 失败、历史预设覆盖清理、跨预设按会话应用、PTC 预设 binding 列表与 PTC 预设默认值快照等回归。
- 发布前在隔离副本中运行离线套件通过；`tests/real-contracts.mjs` 在当前沙箱因无法启动 Electron runtime 而未执行，不视为通过。真实 Desktop 页面、明暗主题、窄屏与安装态仍未验证。
