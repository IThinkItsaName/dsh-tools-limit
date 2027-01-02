# dsh-tools-limit（Toolbox / 工具管理）

按会话与预设管理 DeepSeek Harness 的**工具面**：哪些工具常驻、哪些按需加载、哪些禁用；对显式交给 Toolbox 托管的官方 MCP 服务器，另管理会话级服务器加载、默认工具集合与切换，但连接、协议、instructions/resources 与 OAuth 仍由官方 manager/客户端持有。
本包包含 **host 半边**（`lib/index.js`：策略、快照、统计、HTTP 路由、`tools_manager`）与 **客户端半边**（`lib/client.js`：插件详情页设置卡 + 会话顶部 `Toolbox` 标签页，无需构建，经 `package.json` 的 `dsh.client` 声明）。

插件详情页只显示根目录 `README.md` 的简短介绍；完整说明（本文件）不会自动展开。

## 界面（客户端半边）

客户端自带 Button / Switch / SegmentedControl / Pill / Tag / Modal / Input / Checkbox / DisclosureRow 等控件与一份布局 CSS，只使用宿主主题 token（`--dsw-*`）和图标 sprite，不 `require` 任何宿主 Client 包，也不通过 JS 查询或修改宿主拥有的 DOM；唯一例外是会话页用一条 CSS 规则隐藏宿主 composer（见下）。没有独立状态，读写都走下面的 HTTP 路由。插件详情页的标题与简介来自 `locale/zh.json` 与 `locale/en.json`。

- **设置卡**（侧栏「插件」→ Toolbox 详情页的「设置」标签，`plugins.bundle.config` 槽）：
- 顶部工具面管理控制条：宿主详情页已经显示插件标题、简介和插件启停，因此设置卡不再重复绘制 hero，只用紧凑控制条显示「工具面管理」、运行状态、刷新与暂停/恢复。暂停对应 `enabled: false`，会立即释放所有 deny，不卸载插件；恢复默认让活动会话的移除等下次压缩，弹窗里可勾「立即应用到现有会话」。暂停期间设置页仍可保存默认策略、规则、重算设置与清理 MCP 残留；MCP 服务器配置和“应用到所有活动会话”等会立即影响活动会话的操作保持禁用，会话页保持只读；对应 POST 路由也会拒绝这些操作。
- 五个分区（`SegmentedControl`，顺序为概览 / 策略 / 规则 / MCP / 数据）：**概览**（工具数 / 总调用 / 上次重算 / 规则摘要，以及各设置分区的导航提示；只读）、**策略**（**全局默认**：预设外工具默认状态、动态模式默认、新会话是否允许模型修改工具状态（这三项只影响新会话，整组说明位于它们之后）；预设下拉列出可用预设（显示 DSH 的本地化模式名并在括号中保留 id；智能体模式类 PTC 预设也在其中，仅排除聊天模式 `chat`/极简模式 `minimal`；DSH 关闭传统模式时仍保留 `standard`，并在模式名后标注需在 DSH「设置 → 会话模式」中启用），每个预设可改 dynamic 覆盖与 binding/工具矩阵：三态 Pills、还原为默认（图标）、草稿保存、重置该预设、把该预设已保存的覆盖应用到所有活动会话（逐会话只写实际拥有且可管理的工具，不按预设筛选））、**规则**（`mode` 与五个整数；字段按「评估时机」与「建议阈值」分组，保存）、**MCP**（各官方 MCP 服务器的 Toolbox 托管开关、自动加载、自动停止分钟数、新会话加载时包含的工具与逐工具默认状态；托管 on-demand 服务器前先确认并转换为 eager；已从官方管理器移除但 Toolbox 仍保留配置的服务器会单独列为「已移除的 MCP 服务器」并显示服务器名，提供「清理已移除服务器」按钮；点击后先确认并列出将清理的服务器范围，inventory 读取失败时宿主拒绝清理）、**数据**（Top 12 调用条形图、重算设置（是否用日志重建压缩次数与轮数，切换即保存）、立即全量重算、上次结果；重算入口只在这里）。
  - MCP 服务器卡片按行组织「由 Toolbox 管理 / 自动加载 / 自动停止」，开关都有可见标签；服务器名旁用带语义色的标签显示本地化连接状态（已连接 / 连接中 / 连接失败等）与暂停、禁用状态，transport / 加载方式 / 工具数 / 活跃会话数作为元数据标签。修改任意字段后卡片显示「待保存」，`保存服务器` 在没有改动时禁用。工具区标题显示已选数量，超过 4 个工具时默认折叠，展开后提供全选 / 全不选；每行左侧的复选框只控制「加载此服务器时是否包含该工具」（`selected` 集合，仅对 Toolbox 托管的服务器生效），右侧三态 Pills 控制加载后的默认状态（未配置为常驻）。工具描述默认折叠，点击工具名或箭头展开/收起。
  - 没有服务器时显示带图标、说明与「暂无服务器」标记的引导式空态；只剩已移除服务器的残留配置时显示清理卡片而不是正常服务器卡；宿主没有可用 MCP 管理器时只显示明确告警，不展示会误导人的空列表。
  - 数据页不再显示 `recount.scope`（页面按钮始终全量重算）；API 仍接受 `scope`。
- 矩阵为草稿模型：`保存预设` 才写入 `/settings`；`还原为默认`（图标）写 `null` 删除该预设的单工具覆盖；`重置该预设` 批量写 `null`（包括已不在当前目录中的历史覆盖，避免工具卸载后残留）。策略页的全局默认、预设覆盖与矩阵只影响之后新建的会话；`应用到所有活动会话` 是单独确认的现会话操作。切换预设或切换到其它设置分区时若仍有未保存修改会先确认（规则页的未保存改动也纳入同一机制；数据页的重算设置开关与其它开关一样切换即保存）；MCP 卡片的未保存修改不会被后台刷新覆盖，页面关闭前的未保存修改会触发浏览器提示。站内切换到其它插件页导致设置槽位卸载时，草稿保留在客户端内存，返回设置页后可继续编辑；即使设置槽位已经卸载，只要内存中仍有草稿，完整刷新或关闭都会先提示。
- 聊天模式（`chat`）与极简模式（`minimal`）始终不参与管理，不出现在预设下拉；智能体模式类预设（PTC 系，`ptc` 以及运行时注册的 `ops-ptc` 等）与其他预设一样出现在下拉和矩阵中，`run_code` 固定不可动、不列入矩阵。PTC 系会话在模型路由支持 `in-history` 时与其他预设一样受管，否则保持未纳管；全新 PTC 会话在首次请求记录路由前会先按预设应用工具面，记录到非 `in-history` 路由后再释放并保持未纳管。
- 矩阵只列出当前预设作用域内可见、且属于本预设（或不属于任何预设）的工具，并逐行标注「预设内 / 预设外」：预设内工具默认常驻（传统模式 `standard` 的 `plugin_manager` 默认按需），预设外工具跟随全局「预设外工具默认」（全新安装为按需）；官方 Timeline（`@deepseek-ai/dsh-timeline`）的 5 个工具默认常驻，不受该默认影响。某个工具只要在其它预设的声明里出现，就不计入本预设的可见列表。PTC 系预设的矩阵来自该预设作用域解析后的 binding 名称（`tools.visible(scope)`，`run_code` 除外），并按预设归属过滤；guidance / 受保护 / 不可管理项仍按固定组处理，在矩阵上方收成一条可展开的「固定 N 个（guidance / 受保护 / 不可管理）」折叠行，展开后显示分类说明、预设内/预设外默认说明与工具列表。只有组合包含 PTC 根且模型路由支持 in-history 的会话才持续按这些预设默认管理；全新 PTC 会话在首次请求记录路由前会先按预设应用一次。
  - 工具描述默认隐藏，列表保持紧凑；点击工具名称可展开/收起完整描述。默认按名称排序，工具栏提供排序（名称 / 来源 / 调用次数 / 已修改优先）。选择「来源」时按 5 个大类分栏：DSH 官方（全部官方稳定工具合并为一组）、DSH 官方实验性（按插件 / Bundle 分组，组头「DSH 实验性 · <插件标题>」）、第三方插件（按插件 / Bundle 分组，组头为插件标题或包名）、MCP（按服务器分组，组头「MCP · <server>」）、未知来源（排在最后）。官方实验性与第三方插件没有 Bundle 标题时退回包名 / 来源名，MCP 没有服务器名时退回「MCP」；这三类之外不再细分。每组以带底色表头与左侧色条的次级卡片呈现，工具行缩进在卡片内，组头可收起/展开，并提供「统一设置」三态控件，把本组当前筛选出的可编辑工具统一设为常驻 / 按需 / 禁用（进入草稿）。组内状态一致时对应按钮选中，不一致时三个按钮都不选中。
- **会话页**（会话顶部「工具管理」标签，`conversation.view` 槽，id `toolbox`，order 50）：
- 这是整页视图，布局由宿主的会话视图槽位负责；按 DSH 0.4.0-alpha.2 的「会话滚动标记」迁移，根元素不再使用宿主已移除的 `data-conversation-composer-overlay` 标记，改用指南给出的声明（`flex: 1 1 0`、`min-height: 0`、`z-index: 1`、`margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px))`）占满可视区并置于列宽拖拽柄之上，自身承担滚动，CSS 仍保留 `--dsh-composer-height` 底部预留作为回退。当前 DSH 0.4.0-rc.1 的 `conversation.view` 注册契约没有“隐藏 composer”的选项；为保持工具管理页干净，客户端在 `.dts-page` 挂载于会话内容内时用一条 CSS 规则隐藏宿主的 composer seat（含输入框、任务条与底部状态行），不改宿主文件、不用 JS 查询或移除宿主节点。该规则依赖宿主的 `data-conversation-content` 与 `data-conversation-region="composer"` 属性（见当前宿主 `ConversationContent.tsx`，0.4.0-rc.1 仍存在）；若未来宿主改这些属性或提供正式的隐藏选项，需要同步更新或移除这条规则。页面内容列最宽 920 px 并居中（与设置卡一致），滚动与页面背景仍由整页容器承担。
  - 顶栏显示预设、动态模式开关、自定义/跟随、压缩次数；每次打开重新拉 `/state.json?session=`。动态模式开关只改本会话的快照，不动其它策略。
- 托管会话的标题「工具管理」旁有视图下拉，选项为「工具」与「MCP」，默认「工具」视图。切到「工具」时只显示模型权限、工具栏、建议、固定组与工具列表；切到「MCP」时只显示 MCP 服务器卡片，工具视图内容（包括待移除横幅与建议）全部隐藏。未纳入管理的会话（聊天模式 `chat`/极简模式 `minimal`，或路由记录为非 in-history 的 PTC 系会话）不显示该下拉，保持只读标题。插件内所有下拉（预设选择、排序、会话视图）统一使用插件自带的菜单（随浅色/深色主题、选中项带对勾），不使用原生 `<select>`。
  - 工具卡片顶部有会话级开关「允许模型修改工具状态」：新会话的默认值由设置页「策略」的「全局默认 → 新会话允许模型修改工具状态」决定（默认关闭），本会话可单独覆盖；开启后模型可通过 `tools_manager` 把本会话未禁用的可配置工具在常驻 / 按需之间切换，只对本会话生效；详情见下文「模型修改工具状态权限」。
  - 「MCP」视图显示「MCP 服务器」卡片：逐服务器列出 Toolbox 托管状态、本地化后的官方状态、会话目标（未加载 / 已加载 / 待压缩后移除 / 已移除）、使用中 / 已加载 / 工具数量与全局活跃会话数，并用开关切换本会话的服务器 `on/off`（开关旁有可见的「本会话加载」标签）；服务器在设置里未选中任何工具（`selected: []`）时，开启开关被禁用并提示先在设置里勾选工具，设置页选中 0 个工具时也显示警告。刷新统一使用会话页顶栏按钮，不在卡片内重复放置。未托管或没有 MCP manager 时卡片不冒充服务器控制。
  - 当前会话没有托管服务器时，MCP 视图的卡片隐藏长 on/off 说明，改为紧凑空态（说明在设置页 MCP 分区开启托管后服务器会出现）。
- 聊天模式（`chat`）/ 极简模式（`minimal`），以及路由记录为非 `in-history` 的 PTC 系会话（全新 PTC 会话在首次请求记录路由前仍按预设受管），只显示「此预设不参与工具管理」的只读说明，不出配置控件；路由支持 `in-history` 的 PTC 系会话按普通受管会话显示工具配置。智能体模式类预设本身仍可在设置页配置 binding 默认，供之后新建且受管的 PTC 会话使用。
  - 会话页**没有草稿与应用按钮**：每次点选三态 Pills、组头「统一设置」或建议的「应用」都会立即写入本会话（`/apply`）。设置是目标，模型的实际加载以**最新请求头**为准：不在请求头中的目标可见工具显示「下次发送加载」，下一次发送进入；目标隐藏且仍在请求头中的工具显示「压缩后移除」，默认等下一次成功压缩（「立即应用」除外）；移除已应用但旧请求头仍含该工具时显示「下次发送移除」，下一次发送后消失。目标与实际已一致时不显示待生效标签；重新点回即可撤销，`重置为预设` 仍在顶部。受托管 MCP 隐藏但仍在请求头中的工具不在下方可调列表里，而是在顶部只读的「MCP 受管残留」组展示。会话页把实际加载过的**常驻**工具切到按需时，会把它保留为**按需已加载**（下一次请求仍可见，下一次成功压缩后卸载），不会立即变成「未加载」；最近一次请求头里没有实际加载过的工具（例如按需未加载时点常驻再点回按需，且期间没有请求）才立即成为按需未加载。只有「禁用」、卸载和模型 `tools_manager set` 走移除判断。测试或刷新页面时以服务端状态为准。
  - `pendingRemovals` 警示横幅列出「目标已隐藏、但最新请求头仍包含」的工具（只有这类工具的移除需要等压缩；包括受托管 MCP 隐藏但仍在请求头中的工具）；「立即应用」必须经过确认弹窗。目标为 `off` 且仍在请求头中的工具，在等待压缩期间调用会先由 `tools/pre-execute` 门禁（带 `prepend`，位于审批之前）拒绝，`tools.guard()` 作为单调兜底，均返回“当前已禁用”的 tool error；按需待隐藏工具仍可调用，审批不会先于这一拒绝出现。请求头来源缺失时回退到旧的已应用 deny 规则。
  - 建议卡片（可直接「应用」或仅在当前页面忽略；已满足的建议不再显示）；固定组（guidance / 受保护 / 不可管理工具）用 `DisclosureRow` 折叠；工具行在名称与状态标签之后显示本会话按规则窗口（`windowDays`，默认 7 天）统计的调用数，行尾保留三态 Pills；标签包含预设内/预设外、已加载/未加载/压缩后移除/下次发送加载/下次发送移除。待生效行另有「撤销」按钮（`/apply` 的 `undo`）恢复该工具进入待生效前的设置目标。`已加载` 对应按需工具的 `loaded` 设置（成功压缩后、下一请求头产生前仍保持该标签），`未加载` 是按需未加载且没有待生效提示；`下次发送加载/移除`、`压缩后移除` 才按最新请求头对比显示。
  - 与设置卡一致：工具描述默认隐藏，点击工具名称展开/收起（固定组同样适用）；默认按名称排序，工具栏与固定组按所选排序（名称 / 来源 / 调用次数 / 状态）排列。按来源排序时，可编辑工具按 5 个大类分栏（带底色表头、左侧色条与缩进的次级卡片）：DSH 官方（全部官方稳定工具合并）、DSH 官方实验性（按插件 / Bundle 分组）、第三方插件（按插件 / Bundle 分组）、MCP（按服务器分组）、未知来源；官方实验性与第三方插件无 Bundle 标题时退回包名 / 来源名，MCP 无服务器名时退回「MCP」；其余两类不细分。每组可收起/展开并带组头「统一设置」；组内状态不一致时三个按钮都不选中，点击任一状态会把本组当前筛选出的工具统一设为该状态（立即写入本会话）。固定的 guidance / 受保护 / 不可管理工具仍单独一组，不参与统一设置。
  - `重置为预设` 弹窗里的「立即应用移除」仍需确认并提示可能整段重读。
  - 规则只生成建议，可在建议区「应用」或「忽略」（忽略只存在于当前页面会话，不落盘）。

## 默认行为：预设内常驻（传统模式 standard 的 plugin_manager 默认按需）、预设外按需（官方 Timeline 工具默认常驻）

DSH 的每个预设在安装包 `@deepseek-ai/dsh-web-app/presets/*.patch.yml` 里由自己的插件清单构成（当前 0.4.1-alpha.2 有 `ptc`、`standard`、`chat`、`minimal`；内置 `cordis` 已移除）。这些插件在该预设的作用域里注册的工具算「预设内」；从全局层继承的工具算「预设外」，例如 profile 里的全局插件（worklog、relay、blender、workspace dependencies 等）与本插件的 `tools_manager`。`@deepseek-ai/dsh-timeline` 的 5 个工具也在全局层，但由一条内置规则默认常驻。

DSH 0.4.1-alpha.2 的界面名称与预设 id 对应如下（Toolbox 在设置页下拉与模式提示中使用这些名称，配置与状态仍以 id 为键）：

| 预设 id | DSH 中文界面名 | DSH 英文界面名 | 说明 |
|---|---|---|---|
| `ptc` | 智能体模式 | Agent Mode | 当前默认预设；PTC 根入口 `run_code` |
| `standard` | 传统模式（原标准模式） | Legacy mode | 由「启用传统模式」开关控制；关闭时新任务不可选，Toolbox 仍保留其配置并标注 |
| `chat` | 聊天模式 | Chat mode | 始终不参与 Toolbox 管理 |
| `minimal` | 极简模式 | Minimal mode | 始终不参与 Toolbox 管理；DSH 的会话模式选择器中隐藏 |

**传统模式 `standard` 的 `plugin_manager` 例外**：DSH 0.4.1-alpha.2 把 `ptc`（智能体模式）作为默认预设，`standard`（传统模式，原标准模式）改为默认关闭的传统（legacy）通用编码预设，内置 `cordis`（Creator）已移除；`ptc` 与 `standard` 在 profile 可编辑时都会启用 `plugin_manager`。因此 Toolbox 内置一条**代码级默认**：`standard`（传统模式）的 `plugin_manager` 默认按需，其它预设保持原生常驻默认；显式预设/会话覆盖优先，没有显式覆盖的已有 `standard`（传统模式）会话也按此默认（工具仍在最新请求头时按缓存规则等待成功压缩）。这条默认不写入 `state`，`/overview.presetToolDefaults` 暴露给设置页计算“还原为默认”的基线。

**预设声明的工具边界**（state v10 起）：插件从所有已声明的预设（包含聊天模式 `chat` / 极简模式 `minimal` 等始终不参与管理的预设）收集各自作用域自有的工具名。对某个受管预设 P，任何「在其它预设中自有、但不在 P 的自有工具中」的名字都会从 P 的目录、`tools_manager` 的 search / list / load 和设置矩阵里移除；即使它因继承层注册而对 P 可见，也会主动 deny（包括 `guidance` 工具）。不属于任何预设的全局工具（profile 插件、Timeline、MCP、`tools_manager`）仍按原有「预设外」规则处理。判断以预设声明及其实际装配结果为准，不按工具名猜测：当前 DSH 0.4.1-alpha.2 的 `ptc`（智能体模式）与 `standard`（传统模式）声明文件都列出 `tool-plugin-manager`，因此 `plugin_manager` 仍在两者中可用（`standard` 默认按需、`ptc` 沿用原生常驻）；内置 `cordis` 已移除，旧状态里的 `cordis` 预设/动态覆盖在读取时丢弃（之后自行声明的自定义 `cordis` 预设从当前默认值开始）。新会话创建时立即应用这条边界；已有会话中原本可见的**既有工具**被判为其它预设专属，仍按缓存规则等下一次成功压缩后移除。空白会话在首轮前切换预设时，会重新快照新预设的默认值并立即重算。

- 全新状态（state v13）：`dynamic.default = true`、`defaults.unlisted = "on-demand"`、`defaults.allowModelState = false`、`presets = {}`、`dynamic.presets = {}`、`sources = {}`、`mcp.servers = {}`。新会话里，**预设内工具默认常驻**（传统模式 `standard` 的 `plugin_manager` 默认按需）；**预设外工具默认按需**（动态模式开时才生效）；**官方 Timeline 工具默认常驻**，不受 `defaults.unlisted` 影响。带 `guidance` 的工具与 `tools_manager` 仍固定常驻，不受这些默认影响。每个会话还会维护 `knownTools`（当前仍存在、已处理过的工具名），用来识别之后新出现或重新出现的工具。
- 官方 Timeline 工具指 `timeline_tree` / `timeline_tasks` / `timeline_pull` / `timeline_read` / `timeline_reply`（与 `@deepseek-ai/dsh-timeline` 0.3.x 一致）。它们在插件启用期间会周期性地注入计划、提醒和讨论信息，因此默认常驻使这些消息始终有对应的工具可用。显式的预设或会话覆盖仍然优先，可把它们改为 `on-demand` / `off`。
- 这条时间线默认是**代码级内置规则**，不是可快照的设置：没有显式覆盖的会话（包括已有会话）都会直接按常驻生效，无需「重置为预设」。其它设置（预设覆盖、`defaults.unlisted`、动态模式）仍按会话快照，只影响之后新建的会话；想套用那些新默认，在会话页点「重置为预设」。重置自身仍遵守缓存规则：移除等成功压缩。
- v4 → v5：删除 `minimal` / `chat` 的预设与动态覆盖（PTC 配置保留）；其它预设、统计、规则与 recount 设置保留。v5 → v6：`dynamic.default` 设为 `true`、`defaults.unlisted` 设为 `"on-demand"`；已有会话的 `snapshot` 保持不变。v6 → v7：从预设覆盖里删除仅重复新 Timeline 默认的 `resident` 条目（新增内置规则后它们不再需要），保留 `on-demand` / `off`；会话覆盖、`loaded` 与快照不改。v7 → v8：移除逐工具的 `unloadOnCompact` 选项，预设、会话与快照里的旧对象策略统一转为状态字符串；已加载的 on-demand 工具固定在下一次成功压缩后卸载。v8 → v9：新增 `rules.turnN` 与每会话 `turnCount`。v9 → v10：新增学习到的工具来源映射 `sources`；只做增量补齐。v10 → v11：新增每会话 `knownTools`；受管 v10 会话先置为空集，使下一次 apply 按当时的最新请求头重新核对（仍在请求头中的工具等成功压缩，不在其中的按目标策略应用；之后的工具状态仍按现行两层对比判断）。v11 → v12：新增 `defaults.loadLimit = 5`、顶层 `mcp.servers` 与每会话 `mcp` / 可选 `loadLimit`；已有会话的 `mcp` 一律置空（不回填服务器默认、不自动加载），旧工具策略、快照和统计保持不变。v12 → v13：移除 `defaults.loadLimit` 与每会话 `loadLimit`（旧值直接丢弃），并清理已废弃的 `ptc` 实验开关字段；`load` / `unload` 的 `names` 不再有单次数量上限，其余状态不变。

### 始终不参与管理的预设与 PTC 未纳管

聊天模式（`chat`）、极简模式（`minimal`）的工具构成是刻意设计的，始终不参与管理：

- `chat` / `minimal` 不出现在设置卡预设下拉；`/settings` 对它们的预设/动态写入直接忽略；`/overview.availablePresets` 会过滤它们（`excludedPresets` 列出两者）。`/overview` 仍会读取它们的工具集合，用于其它预设的归属边界。
- `chat` / `minimal` 的会话始终按「未管理」处理：不读取预设/全局 `unlisted` 与 dynamic 快照，不显示 `tools_manager`（新会话创建时即 deny；老会话若曾显示过，则在下次成功压缩后移除），规则也不生成建议。

智能体模式类预设（PTC 系，`ptc` 以及运行时注册的 `ops-ptc` 等）不再被当作“特殊预设”隐藏：

- 它们与其他预设一样出现在设置卡下拉与 `/overview.availablePresets`，并显示 binding 矩阵。矩阵来自该作用域的 binding 名称（`run_code` 除外），本预设之外的工具仍按归属边界过滤；guidance / 受保护 / 不可管理项仍按固定组处理，不可编辑。
- 这类预设不再有独立的实验开关，与其他预设共用 `dynamic` 配置；全新 PTC 会话在首次请求记录路由前先按预设应用，路由满足 `in-history` 后是否继续显示 `tools_manager`、可动态调整工具，仍由常规动态模式决定。
- PTC 系会话由 Agent 组合包含 `@deepseek-ai/dsh-tool-registry-ptc`（或旧版 `@deepseek-ai/dsh-tool-executor-ptc`）识别，按组合而不是预设 id。全新会话在首次请求、`request/context` 记录之前会先按预设应用工具面；记录到 `systemPromptUpdate: "in-history"` 后继续动态受管，记录到其它路由时释放临时 mask 并显示只读的未纳入说明。预设本身仍可配置，供之后新建且路由满足条件的 PTC 会话使用。`inspectCompositions()` 是宿主的公开入口。
- PTC 会话把 binding 的常驻 / 按需 / 禁用状态表达为 `tools.restrict` 的 deny 集合，binding 目录来自 `tools.visible(scope)`（PTC 根实际包含的注册；Toolbox 自己隐藏的 binding 从缓存保留，否则无法重新启用），定义来自 `tools.getRegistration(name, scope)`（DSH 0.3 为 `tools.registered(name, scope)`，插件优先用 0.4 的公开方法并保留旧宿主回退）。`tools.names(scope).known` 会额外列出按 Agent 注册但尚未添加给该 Agent 的工具（如 `document_*`、`exit_plan_mode`、`team_task_*`），它们不是 binding，因此只在宿主没有 `visible()` 时作为回退，且不再写入 `knownTools` 或 deny 集合。PTC 根只暴露 `run_code`。`run_code` 永远是固定根入口：不进入 allow/deny，不出现在矩阵、`tools_manager` 搜索、列表或设置里。
- 该模式下移除不等待压缩：变更在下一模型步骤重新生成 `tools:sdk`，宿主把新的 system 提示段作为 in-history 更新追加；正在执行的步骤仍使用它已固定的 binding 集合。旧的 SDK 文本会留在历史里，直到压缩或重建。
- 实现覆盖了 PTC 的 binding 动态加载 / 卸载 / 常驻以及 guidance / 受保护 / 不可管理的固定分类；真实 PTC 场景仍需在运行环境验收。MCP 服务器层与禁用工具的即时门禁没有针对 PTC 做专门验证；路由记录为非 `in-history` 后，PTC 会话释放临时 mask 并保持静态，不会启用这套按需切换。
- 对未受管的聊天模式 `chat` / 极简模式 `minimal` 以及路由记录为非 `in-history` 的 PTC 系会话：`/apply` 不修改会话策略，只重新同步插件自身的待隐藏项并返回当前视图；`/apply-all` 跳过该会话；`tools_manager` 的 `set` 会被拒绝（`clear` 不在模型 schema 中，内部仍拒绝）。全新 PTC 会话在首次请求记录路由前按预设应用，记录到 `in-history` 后继续受管。

### Toolbox 托管的 MCP 服务器（state v13）

Toolbox 不接管 MCP 连接。官方 `mcpManager` 仍拥有服务器 entry、连接、工具注册、instructions/resources 与 OAuth；客户端继续按官方方式连接。Toolbox 只对 `mcp__<server>__*` 工具增加会话级可见性层，并为模型提供服务器搜索与整组加载。首版不隐藏 instructions/resources；会话关闭某服务器时，官方连接和提示段不变。Toolbox 停用或卸载也不会删除或修改官方 MCP 配置。

- 服务器策略（`state.mcp.servers.<server>`）包括 `managed`、`selected`（`null` 表示全部，或显式工具名数组）、逐工具默认 `tools`（未配置为 `resident`）、`autoLoad`、`autoStopMinutes`（默认 0）与学习到的 `knownTools`。
- 只有用户显式打开「由 Toolbox 管理」时才 `managed = true`。管理器条目仍为 `on-demand` 时，设置页在打开开关时先确认，真正的 `configEditor` 转换发生在点击「保存服务器」之后；`dsh-mcp-manager` 的 `servers` 配置和 `dsh-mcp-manager/server` 行两条来源都支持。未托管服务器仍可预填自动加载、自动停止与工具默认，但卡片会明确提示这些设置在托管并保存前不生效。由插件通过 `mcpManager.register` 直接注册的 on-demand 服务器没有可编辑的官方配置，Toolbox 会拒绝转换并回宿主原因；已 eager 的注册型服务器可以托管。取消托管不会把 eager 改回 on-demand。
- 服务器被托管后，每个受管会话记录 `session.mcp[server] = { target: "on" | "off", active: null | string[], offApplied: boolean }`；`active` 记录本会话已经加载的工具子集。只有会话记录 `target` 为 `on` 时该服务器才参与本会话工具面；没有记录或 `target` 为 `off` 都视为未加载，其工具不会进入模型工具面。0.6.7 起不再对受管服务器沿用 v11 通用工具策略，因此升级前没有记录的旧会话也不会显示这些工具（`instructions/resources` 仍由官方连接决定）。如果服务器是在会话已经通过通用策略看到工具之后才被托管，这些工具的首次隐藏与普通工具一样按最新请求头判断：不在请求头中的立即隐藏，仍在其中的等下一次成功压缩（不是无条件立即应用）。
- 新会话创建时，`autoLoad` 为真的受管服务器会得到 `target:"on"` 和默认选中集合；其中状态为 `on-demand` 的选中工具会加入 `loaded`，即使服务器当前处于暂停状态也会记住这些名字，恢复后立即生效。已有会话显式整组加载服务器（会话页、`tools_manager load servers`、`/plugins/dsh-tools-limit/mcp-apply`）时也按同一规则回填 `loaded`，暂停或重连中的服务器恢复后同样生效；按名称加载仍只接受当前已注册的工具。`重置为预设` 会按当前 MCP 默认重建本会话的服务器记录；旧会话只有显式加载、修改或重置时才写入记录。
- 服务器加载后，本会话每个受管 MCP 工具若没有显式工具策略，就使用服务器的逐工具默认，未配置默认**常驻**；预设或会话里该工具已有的显式策略仍优先。会话页开关与模型 `tools_manager load servers` 按服务器 `selected` 集合加载；可以按工具名只加载子集。`active` 是已加载的子集，选中的工具未必都已加载。`selected` 为空数组时加载会被拒绝（先勾选工具），新会话的 `autoLoad` 也会跳过该服务器；读取到 `target: on` 且 `active: []` 的旧无工具记录时归一为未加载，避免页面宣称已加载却没有工具可见。
- 会话「工具」列表与 `/state.json` 的 `tools` 不再返回被受管服务器 gate 隐藏的工具（未加载、`target:"off"` 或不在 `active` 子集）；但仍在最新请求头中的这类工具会另以只读的 `residualTools` 返回，并保留在 `pendingRemovals` 中，避免页面过滤后连待移除提示也消失。MCP 视图服务器卡片与 `mcpServers` 的全量工具计数保留。未加载的服务器不会在会话工具页显示成可调的常驻工具；需要先在 MCP 视图或由模型 `load servers` 加载它。
- 会话级 `off` 立即把 `target` 置为 `off`：不在最新请求头中的工具有效隐藏；仍在请求头中的工具等下一次成功压缩隐藏。服务器 `offApplied` 边界也默认在成功压缩时完成，清空该服务器的 `active`、置真 `offApplied`，并移除该组 `loaded`。压缩前重新 `on` 可取消移除。`on` 跨成功压缩保留；`resident` 工具保持；通过 `loaded` 加载的 `on-demand` 工具仍按既有规则在成功压缩后清空。
- `tools_manager` 的 `search` 默认 `scope: "all"`：当前已注册且未禁用的工具（包括固定 guidance / 受保护 / Agent 自有的不可管理工具）；还支持 `scope: "mcp" | "general" | "loadable"`、`state: "resident" | "on-demand" | "loaded"` 与 `server` 过滤。它只返回当前工具注册层仍存在的定义，不返回已卸载服务器留下的缓存。返回结果最多 5 条（含非 MCP 工具），并附 `total` / `truncated`；同时以 `servers` 元数据给出服务器名称、官方状态、transport、`toolLoading`、工具数、活跃会话数（`consumerCount`）、选中的工具与对应工具摘要；首版不返回 instructions/resources 全文。结果项带 `unmanageable`（无法由 Toolbox 隐藏的 Agent 自有工具）。
- `load` / `unload` 的 `names` 没有单次数量上限：传入的所有工具名都会处理（空字符串与重复名仍会忽略）。`load servers` 整组加载选中工具。`unload servers` 是会话级卸载，模型调用时还要求本会话开启「允许模型修改工具状态」；`load servers`、`load names` 和 `unload names` 不需要该权限。模型不能修改服务器长期默认、转换 eager 或启停进程。

#### 自动停服与生命周期

- `autoStopMinutes` 默认 0（保持运行，D6），客户端与服务端都限制为 0–10080 的整数。启用后，在没有任何活会话需要该服务器时等待指定分钟数，再通过宿主 `mcpManager.pause` 撤销服务器运行时；下一次会话加载或自动加载时释放暂停，并按官方当前 entry 恢复。暂停只存在当前 Host 内存，不写入 profile、Config 或官方 `enabled` 字段；Host 重启后服务器按官方配置启动。
- 判定「需要」的来源是：活着的受管会话的显式 `on` 租约、`off` 待压缩租约，以及任何活 Agent（包括 `chat`/`minimal`、PTC 会话、未托管会话和旧会话）仍能在当前工具注册层看到该服务器的任一工具（含官方 on-demand loader）。只依赖 instructions/resources、没有工具也没有显式租约的服务器不在这套计数内；自动停服是逐服务器显式 opt-in，设置页提示暂停会全局移除 instructions/resources。后台任务只通过仍然活着的 Agent 计入，没有独立的持久任务登记表。
- 默认没有服务器开启自动停服。Toolbox 监听 `mcp-manager/status` 以重新计算计时器；管理器被替换时会丢弃旧句柄并重新取得暂停租约。暂停句柄通过 Cordis 服务代理调用，由 Toolbox 插件生命周期持有；Toolbox 停用、卸载或失效时，管理器自动释放租约并恢复服务器；manager 或 Host 卸载时只清租约，不反向 remount。manager 自身重载后旧句柄失效，Toolbox 会重新观察并在空闲时重新 acquire。
- 宿主暂停 API 优先使用官方 manager 自带的 `pause(name)`（返回 `{ ready, release }`，另有脱敏的 `inventory()` / `isPaused()`；不提供无 owner 的 `resume(name)`）。官方 manager 尚未提供时，Toolbox 0.6.3 起在首次读取 manager 时（包括设置页、会话页和 `tools_manager` 的读取路径）于运行时安装兼容层 `lib/mcp-pause-compat.js`，在 live 实例上补齐同一组方法和 mount/reconcile/restart 门控；不再修改 `app.asar`。兼容层先校验 manager 的方法与字段（`entries`、`enqueue`、`unmount`、`remount`、`mount`、`restart`、`stop`、`entriesChanged`、`instances`、`registrations`、`ownerContext` 等），不匹配就不安装并保留降级；官方已有 `pause` 时直接跳过。宿主仍通过 `typeof ctx.get("mcpManager")?.pause === "function"` 做特性检测，缺失时 MCP 设置页提示自动停服不可用。安装时保存每个被改写方法的原始属性描述符；插件卸载时在释放所有暂停租约后恢复这些描述符并移除安装标记。由更早版本留下、没有保存原始描述符的兼容层不会在热重载中被强行剥离，需重启 Host 后才会启用完整的卸载回滚。安装失败或抛错不会记入已检查集合，后续读取 manager 时会重试；同一失败只记录一次日志。
- `comfy` 这类由第三方 Bundle 自己提供 MCP 桥接、不是官方管理器 entry 的服务器不会被自动纳入托管或 eager 转换；它们仍按普通工具来源与策略出现。

自动停服所需的暂停能力在 Toolbox 首次读取 manager 时由运行时兼容层安装，Host 插件重载即可生效；不再要求为了 DSH 更新重新打 `app.asar` 补丁。此前 `host-patch/dsh-mcp-manager` 的补丁方案已被 0.3.0-rc.3 更新覆盖，现仅保留为历史实现与测试夹具。客户端 UI 的 bundle 更新仍遵循桌面端模块图缓存：修改 `client.js` 后需要整体重启。

## 为什么这样设计

缓存只认请求前缀：

| 变更 | 缓存代价 | 本插件的处理 |
|---|---|---|
| 追加工具（`tool-addition`）、加载按需工具 | 便宜，只追加 | **立即生效** |
| 移除工具（`tool-removal`） | `addition-only` 路由会 rebase 声明基线，50–72 万上下文实测命中 0.6–2% | **仅最新请求头仍包含的工具默认等下一次成功压缩**（压缩替换 surface，下一次请求就是新系列；代价只剩前缀，实测 15,950 里 12,032 仍命中），除非命中下面的「曾见签名自动立即移除」；不在请求头中的工具立即移除 |
| 改同名工具定义/描述 | 触发 redeclared → 基线重置 | 不要中途改；工具描述不写动态内容 |
| 系统提示词 / `guidance` 段 | deepseek-flash 是 `in-history` 路由：追加/替换/退役走历史内追加（实测 guidance 增删 99.9%） | guidance 工具仍固定常驻（避免移除工具 schema 触发 rebase） |

因此：**设置目标（会话策略 + `loaded`）立刻记录；模型实际加载的工具集以最新 `requestHeader().tools` 为准**。两层对比决定下一次动作：

- 目标可见、请求头缺失：新增/加载立即解除 deny，下一次发送进入上下文；进入前显示「下次发送加载」。
- 目标隐藏、请求头仍包含：新 deny 默认等 `compaction/end` 成功后再应用，显示「压缩后移除」（`pendingRemovals`）。
- 目标隐藏、请求头不包含：立即隐藏，不产生 `pendingRemovals`（例如按需未加载时点常驻再点回按需，或成功压缩后的旧系列工具）。
- 移除已经应用（`immediate` 或新工具隐藏），但旧请求头仍包含该工具：显示「下次发送移除」（`pendingNextRemovals`），下一次请求头更新后消失。
- 会话页的**常驻 → 按需**会先看最近一次请求头（包括刚成功压缩、下一次请求头还没产生的窗口）：该工具实际加载过就转为按需已加载并继续进入下一次请求，下一次成功压缩时再卸载；从未实际加载过则立即成为按需未加载。模型 `tools_manager set` 和批量应用预设不做这条保留转换，仍按移除判断。
- 设置目标已经等于实际加载：不产生任何待生效状态。

`Session.toolHistory()` 的基线工具与历史 `tool-addition` 会为提供方投影保留已移除的定义，不能作为「当前实际加载」的判断依据：只有在 `requestHeader()` 不可用时才回退到它。`immediate: true` 仍保留为**显式逃生口**，会让当前请求最坏多付一次整段非缓存输入，界面必须给出警告。

### 曾见签名的自动立即移除（0.7.10）

0.7.10 起，原本要等压缩的移除若会回到**同一工具系列里曾实际发出过的工具声明**，会自动改为立即应用，不需要显式 `immediate: true`。这是「seen」的启发式捷径，不是缓存命中保证：没有 TTL 或逐签名热度可查。

- **记录**：监听 `llm/stream` 的 agent-loop 请求（`isAgentLoopRequest`），用 `ctx.llm.resolveModelInfo(provider, model)` 的 `toolUpdate` 模式和官方 `projectToolUpdates(messages, tools, toolUpdate, toolHistory)` 得到真实投影后的完整声明，再存其 SHA-256。未走 agent loop 的辅助调用、未知路由模式、缺 `toolHistory` 的调用不记。
- **比对**：在 `applyTo` 的普通延迟移除分支里，如果当前请求头仍包含待移除工具，且目标只是从当前声明集合中**再缩小**，用 `session.deriveMessages()`、`session.toolHistory()` 加上一条合成 `tool-removal` developer 消息调用官方 `projectToolUpdates`，算出下一份声明的哈希，再与同会话、同 `baselineSeq`、同 `provider/model`+`toolUpdate` 路由的 seen 集合比。命中就把本次 `applied` 直接设为完整目标（等同 immediate），并完成 MCP `off` 的前置边界。
- **必须安全回退的边界**：有工具正从 `appliedDeny` 释放（待加入）、当前可见工具集与请求头不一致、同名定义被重新声明、路由模式未知、工具顺序不是 DSH 默认的按名字典序、或缺 `requestHeader` / `toolHistory` / `deriveMessages` 时，不算/不自动。`baselineSeq` 一变（压缩、series 重置、同名定义变化）旧系列的 seen 自然失效。判据不能只看工具名的无序集合：顺序、完整定义（含参数 schema）与 `deferLoading` 都参与投影。
- **只存哈希且只在内存**：每个会话保留当前系列、按路由分桶的 seen 哈希（每桶最多 128 个）；不写 state、不跨插件 reload/宿主重启保留。下一次真正发出的请求在响应前会重新记录自己的签名；重启前的历史签名不会回填。默认即启用，没有独立开关；这正是 0.7.10 按用户要求的行为。
- **缓存风险**：改 `tools_manager` 等常驻工具的描述/参数 schema 会触发 `redeclared` 并重置基线，可能直接掉缓存；不要在热加载时做这种改动。自动立即移除仍可能因远端缓存过期或其它消息前缀变化而未命中，`seen` 的统计高命中不是保证。

**进入动态模式时的基线**：安装 / 加载 / 启用 Toolbox（从停用切回启用、内部 `enabled` 关→开）以及某个会话的有效动态模式从关到开（会话页开关、重置为预设等）时，宿主先把该会话最新 `requestHeader().tools` 当作现状基线：目标可见但缺失的工具直接补入；目标隐藏但仍在请求头的工具不加入 deny，显示为待压缩移除；其中目标 `off` 的工具注册 `tools.guard()`，并由带 `prepend` 的 `tools/pre-execute` 门禁在审批前直接拒绝调用。目标隐藏且不在请求头的工具照常立即 deny。成功压缩后（`allowRemovals`）再统一应用移除并撤掉 guard/前置门禁集合。DSH 宿主重启期间没有新的对话请求、工具面不变，因此不为它另设触发；插件每次加载时仍按同一基线路径核对一次，结果应与不额外处理一致。

首次被某个会话见到且不在最新请求头中的工具（例如刚启用的插件注册的工具）没有可移除的旧可见面，宿主按当前目标策略直接应用隐藏；仍在请求头中的工具即使首次被当前管理路径见到，也按上文等下一次成功压缩。之后对同一工具的状态变更按上文的两层对比判断。state v11 用每会话 `knownTools` 区分「新工具」与「已处理工具」，并监听 `tools/change`（防抖后重算活动会话），因此目标隐藏的新工具只要不在请求头中，注册后不需要等界面刷新或手动点“立即应用”。每次 apply 会先从 `knownTools` 剔除当前已不存在的工具；重新出现的工具按当前请求头判定：不在请求头中立即隐藏，仍在请求头中的等下一次成功压缩（重新进入管理时同样以请求头为基线）。成功压缩后会话记录 `contextReset`，并记录当时的最近请求头序号；下一次构造请求前所有旧系列工具都视为不在实际请求头中，`request/header` 事件清除这两个标记并换用新的实际工具集。插件加载/启用或会话再次进入管理时，若会话日志中已有比记录序号更新的 `request/header`，会先清除已过期的 `contextReset`，避免把离线期间产生的新请求当作旧系列。常驻→按需的“保留为按需已加载”转换会读取重置前的最近一次请求头来判断是否实际加载过。`Session.requestHeader()` 不可用时才回退到 `Session.toolHistory()` 作为保守的声明集；两者都无法取得时按旧的「已应用 deny」规则（移除仍延迟，且不做上下文提示）。

会话页的待生效行可以撤销：`POST /apply { session, undo: [name] }` 会恢复点击前与实际加载一致的目标（例如把按需未加载工具点成常驻并显示「下次发送加载」再撤销，恢复为按需未加载；把工具禁用并显示「压缩后移除」再撤销，恢复禁用前的可见目标）。撤销记录存于会话可选的 `pendingUndo`；当目标与实际重新一致、或不再对应任何待生效状态时，会话视图会清理这条过期基线。由模型或 MCP 路径产生、没有记录时按当前状态类型保留 on-demand 或 resident 并匹配实际可见性。

**实测约束**（2026-12-14，deepseek-flash、`deepseek-official` 官方 Messages 端点）：把模型临时声明为 `toolUpdate: in-history` 后，服务端以 `unknown variant tool_removal` 拒绝了带移除的请求（接受列表里只有 `tool_addition`）。`addition-only` 是这条路由唯一可用的模式，移除的 rebase 无法靠改模型声明规避。

## 策略模型

每个工具的策略是四态之一：

| 值 | 含义 |
|---|---|
| `resident` | 常驻，模型始终可见可调 |
| `on-demand` | 按需：未加载时对模型不可见，模型可用 `tools_manager` 的 `load` 拉取 |
| `off` | 禁用：对模型不可见也不可调 |
| 未写 | 跟随：预设内工具 → 常驻；官方 Timeline 工具 → 常驻；其它预设外工具 → 会话快照的 `unlisted`（没有快照时用全局 `defaults.unlisted`，全新安装默认 `on-demand`） |
| 属于其它预设 | 只在其声明的预设中可用；当前预设不列出、不能通过 `tools_manager` 加载，并主动 deny |

带 `guidance` 的工具恒为 `resident`，界面与规则都不处理它们。

### 官方 Timeline 工具

`@deepseek-ai/dsh-timeline` 注册的 5 个工具（`timeline_tree`、`timeline_tasks`、`timeline_pull`、`timeline_read`、`timeline_reply`）在全局层，不算预设内；但插件只要开着就会周期性注入信息，因此宿主内置“没有显式覆盖时默认 `resident`”的规则。`defaults.unlisted` 不作用于它们；显式的预设或会话策略（`resident` / `on-demand` / `off`）仍然优先。宿主在会话视图和 `/overview` 的工具项上返回 `residentByDefault: true`，设置页据此把它们未覆盖时的基线显示为常驻／还原图标置灰。

### dsh-live-compact 的工具

`dsh-live-compact` 的 `live_compact_context` 同样在全局层、不属于任何预设；该插件的提示要求模型调用这个工具，因此宿主内置“没有显式覆盖时默认 `resident`”的规则，不受 `defaults.unlisted` 影响。显式的预设或会话策略（`resident` / `on-demand` / `off`）仍然优先。会话视图与 `/overview` 对它返回 `residentByDefault: true`，设置页基线显示为常驻。

### 会话快照（预设只影响新会话）

会话第一次出现时，把当时的预设策略、预设外工具的 `defaults.unlisted` 与动态模式一起**快照**进会话记录。之后改设置、改预设、改默认、改全局动态模式都只影响之后新建的会话，已有会话（包括重启恢复的）保持不变。会话页的**动态模式开关**只改本会话快照里的 `dynamic`，不改预设、默认、`unlisted` 或工具策略；它从关到开时按「进入动态模式」处理。会话页的「重置为预设」会重新快照当前设置（默认也要等压缩才移除）。官方 Timeline 与 `live_compact_context` 的内置常驻规则不写入快照、对所有没有显式覆盖的会话生效；如果快照里已经冻结了这些工具的显式策略，仍按快照执行。

「预设内 / 预设外」按会话当前绑定的预设作用域实时判断：`agentPresets.acquireScope(preset)` 给出预设 generation 的 scope key；对预设作用域调用 tools 服务的 `names(scope)`，自有工具名 = `known - restrictable`；会话侧用 `scopeParentOf(scopeOf(agent.ctx))` 取得同一 scope。这样与 DSH 实际装配的预设插件保持一致，而不是硬编码工具名单。无法判断时保守回退为常驻，避免意外隐藏工具。

预设归属（v10 起）：宿主对 `agentPresets.list()` 里的**每一个**已声明预设（包括 `chat` / `minimal` 等始终不参与管理的预设）调用 `acquireScope + names(scope)`，汇总所有自有工具名。某工具若在其它预设中自有、但不在当前预设的自有集合里，就从当前会话的目录里移除，并在 `targetDeny` 里显式 deny（包括 guidance 工具）；它也不会出现在 `/overview.presetVisible` 的当前预设列表中。全新会话立即应用这条边界；已有会话中**既有工具**的新 deny 仍遵守「等下一次成功压缩」的缓存规则。会话预设在首轮前切换时（`agent-preset/selected`），宿主重新快照新预设的默认值并立即重算。预设归属缓存 10 秒；`/overview` 每次请求强制刷新；预设归属变化时会对活动会话重新应用限制。

宿主在会话第一次进入 running 轮次时才把 `agent-preset/selected` 写入会话日志；Toolbox 在该记录缺失时使用宿主的实时组合（`agentPresets.composedPreset(agent.ctx)`）识别预设，因此聊天模式与极简模式不会在首轮前短暂被纳入管理。

### 工具来源与插件分组

宿主为设置页工具全集与会话视图的每个工具返回 `source`、`official`、`experimental` 与 `bundle`：

- 设置页工具全集与来源列表以**当前仍存在的工具贡献**为准：托管预设作用域的可见工具、活会话作用域当前贡献的工具，以及 Toolbox 规则隐藏但仍注册着的工具。Toolbox 的 `known` 定义缓存只提供名称与描述，不会让已停用插件遗留的工具继续计入。停用或启用插件后，`tools/change` 触发重算；下一次 `/overview` 或 `/state.json` 读取会反映新集合。会话目录同样按当前贡献过滤，因此被 Toolbox 自身的 deny 隐藏的工具仍可管理，但已不再注册的工具不再出现。
- **会话目录**还要求工具当前对该 Agent 可见，或属于 Toolbox 自己已应用的 deny：被其它插件 `tools.restrict`/mask 而不可见、且不在 Toolbox `session.appliedDeny` 中的工具（例如 Timeline 在 `allowTodo: false` 时 mask 的 `todo_write`）不会列出，也不计入 `pendingLoads` / `pendingRemovals`；Toolbox 自己隐藏的工具仍保留在目录中供管理。此过滤是**会话级**的；设置页全集仍可按预设声明列出该工具，外部插件解除限制后它会重新出现在会话目录中。
- 内置表以 DSH 0.3.0-rc.2 的官方工具目录为兜底，另补官方 Timeline 与 CUA 工具（`cua` / `cua_run_code` 在 0.4.1-alpha.2 归到 `@deepseek-ai/dsh-tool-cua`）；运行时来源学习覆盖当前版本新增的工具，任何 `@deepseek-ai/` 包来源也算官方。官方稳定工具统一归入「DSH 官方」；官方实验性插件设 `experimental: true`，并按各自 Bundle 分组，组头显示「DSH 实验性 · <插件标题>」。识别依据是 `@deepseek-ai/dsh-experimental-*` 前缀，以及 DSH 0.3.0-rc.2 中位于 `packages/experimental/` 且会贡献工具的包（如 `dsh-timeline`、`dsh-tool-ralph` 等）和由官方实验性 bundle 提供的工具包（如 `dsh-plugin-market`）。
- 第三方来源在运行时学习：宿主包装各上下文解析到的 tools 服务 `register()`，在真正注册前把调用栈对应到最近的 `package.json` 包名并写入 `state.sources`（只保留字符串来源）；如果自己的包装器之上还有其它插件对 `register()` 的包装层（如 `dsh-context` 0.103.0），会跳过最外层的那一层包装包帧，取真正注册调用方的包名；只有调用栈取不到来源时，才回退到 Cordis 调用方（Context 直接读 `fiber.name`，经 `ctx.tools` 的调用读取 `cordis.caller`）。服务提供者自己的 ctx 不会被当成注册者，自己注册的工具不记为第三方来源；`mcp__<server>__<tool>` 直接归为 `mcp:<server>`；`tools_manager` 归为 `dsh-tools-limit`。静态官方表与已学习来源都没覆盖到的工具显示「未知来源」。
- `bundle` 是宿主按插件管理器（`pluginManager.listBundles()`）的当前 profile 元数据解析的归属：取每个已启用 Bundle 的 `rows[].moduleName` 包名以及 Bundle 自身包名，映射到 `{ name, title }`；`title` 取 Bundle 的本地化标题（`meta.title`）。官方实验性来源只匹配官方实验性 Bundle，第三方来源只匹配已安装的 `profile` Bundle；找不到时 `bundle` 为 `null`。索引缓存 5 秒，`/overview` 请求强制刷新，`/state.json` 与 `tools_manager` 执行时按 TTL 检查，`plugin-manager/changed` 事件会让缓存失效并后台刷新。没有 `pluginManager` 服务时保留旧行为：按 `source` 包名分组。
- 这是**尽力识别**：本插件加载之前就已注册、且既不在静态官方表也没有历史学习记录的工具，在重新注册/重启补齐前可能显示「未知来源」。运行时新注册的工具会被持续记录；Bundle 归属以当前的 profile 激活状态为准。
- 设置页与会话页的「来源」排序：默认排序仍为名称；选择「来源」时按 5 个大类分栏，顺序为 DSH 官方（全部官方稳定工具合并，组头「DSH 官方」）、DSH 官方实验性（按 Bundle / 插件分组，组头「DSH 实验性 · <插件标题>」）、第三方插件（按 Bundle / 插件分组，组头为插件标题或包名）、MCP（按服务器分组，组头「MCP · <server>」；同一服务器的工具合并）、未知来源（组头「未知来源」，排在最后）；官方实验性与第三方插件没有 Bundle 标题时退回包名 / 来源名，MCP 没有服务器名时退回「MCP」；同一类内的插件组 / MCP 服务器组按 Bundle 包名、来源包名或服务器名排序，组内按工具名排序；这三类之外不再细分。每组头部可收起/展开，并带「统一设置」三态控件：组内当前状态一致时对应按钮选中，不一致时三个按钮都不选中；点击任一状态会把本组当前筛选出的可编辑工具统一设为该状态（设置页进入草稿，会话页立即写入本会话）。固定工具组不参与统一设置。其它排序保持平铺；固定工具在「来源」排序下用来源标签显示具体来源名称（仍按插件 / Bundle 标题显示）。

### 受保护工具

`tools_manager` 不可被会话或预设配置：所有写入忽略它。动态模式开启时恒常驻；动态模式关闭的会话从一开始就看不到它（不构成移除）。它同时保证工具集非空，避免「空集加工具」触发 rebase。

### Agent 自身作用域工具（不可管理）

DSH 的 `tools.restrict()` 只过滤继承的工具；Agent 自身作用域贡献的工具（`tools.names(scopeOf(agent.ctx))` 的 `known - restrictable`，当前官方 CUA 的 `cua`（智能体模式）/ `cua_run_code`（传统模式）就是这种）不受 deny 影响。Toolbox 不再对它们做 on-demand / off 的承诺：

- 会话目录与 `/overview` 的工具项带 `unmanageable: true`；`catalog()` 强制 `state: "resident"`、`loaded: false`，`targetDeny` / `disabled` 都跳过它们（其它预设的自有工具边界也不会把它们加入 deny）。
- `applyTo` 不再把这类名字写进 `tools.restrict({ deny })`；对应的旧 `appliedDeny` 会自然被移除，并清掉相关 `loaded` 与 `pendingUndo`。因此不会出现 `pendingNextRemove` 永不清除。
- 会话的 `/apply` 写入、`tools_manager` 的 `load` / `unload` 与 `set` 对这些名字不做改动：前两者返回 `not-available`，`set` 以 `fixed tool` 拒绝；`search` / `list` 的结果带 `unmanageable: true`。`/overview` 的预设工具卡也不把它们列入可编辑矩阵。
- 会话页把这类工具放入「固定」组并标「Agent 自有 · 无法隐藏」；设置页的固定折叠行里同样标注，并在展开说明中写明 Agent 自有工具在 `tools.restrict` 之外、无法隐藏。若 `names()` 不可用（分类拿不到），保持旧的策略回退，不会把所有工具当成不可管理。
- 这是工具所有权的边界，不是缓存延迟：`unmanageable` 的名字始终可见，`restrict` 无法隐藏它；不要用 `immediate` 或反复写 deny 来绕过。

### 模型修改工具状态权限（会话级）

设置页「策略」的「全局默认」区有「新会话允许模型修改工具状态」开关（`defaults.allowModelState`，**默认关闭**），保存后只影响之后新建的会话，既有会话保持原值。会话页「工具管理」的工具卡片顶部另有同名会话开关，会覆盖该默认值，只作用于该会话；两者都不写入预设或会话快照，「重置为预设」也不会改变会话开关。动态模式关闭时，`tools_manager` 不向模型暴露，会话开关会禁用并提示需先开启动态模式；Toolbox 暂停工具面管理时 `/model-state` 直接拒绝。会话开关调用 `POST /plugins/dsh-tools-limit/model-state` 立即生效；会话视图与 `tools_manager status` 都通过 `allowModelState` 暴露该权限。

- 关闭时：模型的 `tools_manager set` 被拒绝（`clear` 不再在模型侧声明，实现仍拒绝），`unload servers` 也被拒绝；工具的 `load` / `unload names` 与 `load servers` 不受影响。
- 开启时：模型只能通过 `tools_manager set` 把本会话当前**未禁用**的可配置工具在 `resident` / `on-demand` 之间切换。值必须是这两个字符串（不接受对象形式）；不能设为 `off`，不能修改当前为 `off` 的工具、带 `guidance` 的固定工具、受保护工具或 Agent 自有的不可管理工具；批量 `set` 中只要有一项不合规，整批不生效。`clear` 仍被拒绝（避免重置整个会话）。
- 该权限只约束模型入口；用户的面板、`/apply`、`/settings` 仍可设置任意状态。`set` 的 `immediate` 行为保持不变。

### 默认延迟、显式立即

- `session.appliedDeny` 记录上一次真正应用的 deny 集合；`applyTo` 对**最新请求头仍包含的工具**默认取「目标 deny ∩ 已应用 deny」，只取消 deny（新增可见），不新增 deny（移除延后）；不在请求头中的工具允许直接新增 deny（立即隐藏）。
- `session.contextReset` 在成功压缩后置真，表示下一次请求会开新系列；同时 `session.contextResetHeaderSeq` 记录压缩时的最近请求头序号。下一次 `request/header` 事件清除两者；进入管理时若会话日志已有更晚的请求头，也会清除过期的重置标记。实际加载集合来自 `Session.requestHeader().tools`（最近一次请求头，完整对应当前请求里模型拿到的工具）；`requestHeader()` 不可用时回退到 `Session.toolHistory()` 作为保守声明集，两者都缺失时保持旧的已应用 deny 规则。
- v11 起每个会话保存 `knownTools`（当前仍存在、它已经处理过的工具名）。每次 apply 在计算新鲜度前，会按当前工具服务的贡献集合剔除已消失的名字；工具重新出现时会被视为新工具。请求头可用时仍以请求头为准：目标隐藏且不在最新请求头中的工具立即应用 deny（包括停用后再启用的插件工具、插件热启用后新注册且未进入请求头的工具，以及 DSH 离线期间启用的插件）；仍在最新请求头中的工具即使不在 `knownTools` 里，也等下一次成功压缩。进入/重新进入管理时同样按这条基线规则处理。只有请求头与 `toolHistory` 都不可用时，才退回 `knownTools`/fresh 判定：以上新工具的 deny 在首次发现时立即应用。之后对同一仍存在工具的显式状态变更仍按常规延迟。
- 宿主监听 `tools/change` 事件，防抖 0ms 后对活动会话重算，因此不在请求头中的目标隐藏新工具无需等压缩或手动点立即应用；已在请求头中的新工具仍等成功压缩。监听 `plugin-manager/changed` 会让 Bundle 元数据缓存失效。
- 进入管理时的 `entryState` 与 `disabledGuards` 都是进程内状态。`entryState` 按会话记录上次的 active/dynamic，**故意不在 `agent/disposed` 时清除**：同一 Session 的 Agent 可能在插件仍在运行时重建，若把它当成首次进入管理而重跑基线，可能把已经应用（例如显式 `immediate`）的 deny 抬掉，直到下一次压缩。插件重载或 Host 重启会清空该表并重新走基线。`disabledGuards` 则随 `agent/disposed` 与插件卸载释放；`tools/pre-execute` 前置门禁读取同一集合。
- 视图里的 `pendingRemovals` 只列出「目标策略已隐藏、但最新请求头仍包含」的工具，条目上带 `pendingHide: true`；`pendingLoads` 列出目标可见但不在请求头中的工具（`pendingLoad: true`），`pendingNextRemovals` 列出移除已应用但旧请求头仍包含的工具（`pendingNextRemove: true`）。每个工具同时带 `inContext`；请求头已不含该工具时不会出现在移除类待生效列表里。设置目标已等于实际加载时不产生任何待生效状态。
- 成功压缩（`compaction/end` 且没有 `error`）时 `applyTo(..., { allowRemovals: true })`，全部延后移除一起应用；失败压缩不动可见面、`compactCount` 也不计。
- 各入口都接受 `immediate: true`：`/apply`、`/settings`、`tools_manager` 的 `unload`/`set`（模型的 `clear` 不开放）。

### 压缩后卸载（固定默认）

每次成功压缩后，已加载的 `on-demand` 工具都会自动卸载，回到“需要时再加载”。会话页把常驻工具切到按需时会先加入 `loaded`，因此它作为已加载的按需工具继续存在，直到下一次成功压缩才卸载。这原本是 `unloadOnCompact` 的默认 `true`，现在已成为固定行为；逐工具开关已移除，策略值统一存为状态字符串。API 仍兼容旧的 `{ "state": "..." }` 对象形式，但 `unloadOnCompact` 字段会被忽略，不再写入状态文件。

## 动态模式

- 开：`on-demand` / `off` 才有意义，会话能看到 `tools_manager`。
- 关：本预设可用且非 `off` 的工具一律常驻（只属于其它预设的工具仍不列入本预设），会话看不到 `tools_manager`（由 deny 实现，注册表不撤销，避免移除已有工具）。
- 会话页有独立的动态模式开关：只改本会话的 `snapshot.dynamic`。关→开按「进入动态模式」用当前请求头做基线；开→关让按需工具恢复常驻并隐藏 `tools_manager`，已有上下文里的移除仍等成功压缩。
- 全局默认 `dynamic.default`（v6 起全新安装为 `true`：预设外按需的默认需要动态模式开启），可按预设覆盖（`dynamic.presets`）；二者都在会话创建时快照。`chat`/`minimal` 不受二者影响，始终按未管理处理；受管的 PTC 系会话与其他预设一样使用 dynamic 配置，未受管的 PTC 会话保持静态。PTC 是否持续受管由组合与路由的 `in-history` 条件决定；全新 PTC 会话在首次请求记录路由前先按预设应用一次。

## 发现工具 `tools_manager`

| 动作 | 行为 |
|---|---|
| `search` | 默认 `scope: "all"`：按名字/描述/来源/服务器匹配当前已注册且未禁用的工具（含固定 guidance / 受保护 / 不可管理工具）；可用 `scope: "mcp" \| "general" \| "loadable"`、`state` 与 `server` 过滤；最多 5 条工具，并附 `servers` 元数据；不含已卸载工具的缓存；结果带 `unmanageable` |
| `list` | 列出会话目录中的非禁用工具及状态/`loaded`（`off` 不返回；`search` 额外按当前注册层过滤） |
| `load` | 工具名（无单次数量上限；空名与重复名忽略）和/或受管 MCP 服务器名（整组加载选中工具），**立即**在下一步可见；失败项回 `not-available`，并带 `reason` 与可重试/状态字段（见下） |
| `unload` | 工具名或受管服务器名：不在最新请求头中的工具**立即**隐藏（工具名卸载时 `effective: "next-step"`）；仍在最新请求头中的工具**默认下次压缩后**才不可见（`effective: "next-compaction"`）；受管服务器卸载的服务器侧 `off` 边界仍默认等压缩，`effective` 报 `next-compaction`（其工具本身按请求头是否仍包含决定是否立即隐藏）；`immediate: true` 一律立即；模型卸载服务器要求「允许模型修改工具状态」，工具名卸载不需要 |
| `status` | 当前会话视图（含 `pendingRemovals`/`pendingLoads`/`pendingNextRemovals`、MCP 服务器/会话目标、工具的 `source` / `official` / `experimental` / `bundle`） |
| `set` | 仅当本会话开启「允许模型修改工具状态」时可用：只能把当前未禁用的可配置工具设为 `resident` / `on-demand`（字符串）；不能设为禁用，不能改已禁用或固定工具；整批校验失败则不生效；`resident → on-demand` 不触发会话页的“保留为按需已加载”转换，仍按「最新请求头是否仍包含」决定立即或延迟；`immediate: true` 一律立即；未受管会话直接拒绝 |
| `clear` | 模型侧 schema 不再声明 `clear`；实现仍拒绝它（避免重新启用已禁用工具或重置整个会话） |

`tools_manager` 的 `names` / `servers` / `tools` 参数在模型侧分别声明为字符串数组、字符串数组和开放对象；不要把 JSON 文本当成参数值传进来。早期版本把它们声明为作者专用的 `json` 节点，模型只能传字符串，会在执行前被 `Array.isArray` 检查拒绝，导致 `load servers` / `load names` 从模型侧不可用（0.6.6 修复）。

- 持久化：模型发起的 `load` / `unload` / `set` 在状态写入已被暂停（修订冲突或写盘暂停）时直接返回 `ok: false` 与 `persistence`，不会只改内存；若写入时才发现瞬时失败，会话变更仍在内存生效并沿用 3 秒去抖重试，但结果不再当作完全成功，而是附加 `persistence: { persisted: false, error, ...persistenceView }` 与 `warning`。

`load` 的失败结果是结构化的：服务器条目带 `reason`、`error`、`nextAction`、`retryable`、`serverState`、`toolCount`、`selectedCount`（服务器级失败另带 `sessionTarget`），可重试时再带 `retryAfterMs`（connecting / reconnecting / failed / closed / 已连接但工具尚未注册时为 5000）。`reason` 取值包括 `server-connecting`、`server-connect-failed`、`server-closed`、`server-tools-pending`、`server-disabled`、`server-paused`、`server-unavailable`、`server-waiting-authorization`、`server-waiting-credentials`、`server-not-managed`、`no-tools-selected`。模型发起的 `load` 遇到 connecting/reconnecting 或已连接但工具尚未注册的服务器时，先最多等待约 8 秒（提前就绪即返回）；连接超时才返回 `server-connecting`，不会立刻失败。`failed` / `closed` 的服务器会在加载前尝试 `mcpManager.restart()`。等待约 8 秒后仍为已连接但 0 个工具时，会清除该服务器保存的旧 `knownTools` 并继续加载，不再反复返回 `server-tools-pending`。工具名条目同样带 `reason` 与 `retryable`：`tool-not-registered`（服务器未发布/未注册，连接中时先等待并刷新目录）、`tool-disabled`（Toolbox 中为 `off`）、`fixed-tool`、`protected-tool`、`unmanageable-tool`、`unknown-tool`、`server-*`（复用的服务器状态原因）。

0.6.6 曾修复 `unload` 的返回值包含仅用于 `load` 的 `limit: undefined`、导致宿主无损 JSON 校验报错的问题。0.7.9 起移除单次加载上限，`load` / `unload` 不再返回 `limit` / `truncated` / `dropped`。

以 `immediate: true` 强制应用一个受管 MCP 服务器的 `off` 时，现在会同时完成 `offApplied` 边界（清空 `active` 与该服务器已加载工具），不再让已隐藏的服务器继续以「待压缩 off」租约阻止自动停服。未带 `immediate` 的路径仍由成功压缩完成边界，cache 安全语义不变。

## 与 dsh-ops 的协同提示

- 在 `ctx.inject(['systemPrompt', 'tools'])` 中注册命名 section `dsh-tools-limit:ops-coordination`，`order: 3050`（位于 `TOOL_COMPUTER_USE` 3000 与 `MCP_SERVERS` 3100 之间），`interpolate: false`，并带固定的 `retirement` 文本。
- `text(context)` 只在 `context.scope` 同时看到 `tools_manager` 和任一 dsh-ops 发现入口（`ops_discover_tools` / `ops_discover_tool` / `ops_tool_info` / `ops_load_sdk`）时返回分工说明；否则返回空串。可见性优先用 `tools.visible(scope)`，旧宿主回退到 `getRegistration` / `registered`，因此被 `tools.restrict` 隐藏或当前预设未暴露时都不会提示。
- 提示只说明所有权与发现入口分工，不重复 dsh-ops 自己的使用说明，也不改工具面、权限、快照或统计。文本随每次组装重新求值；dsh-ops 启用/禁用后自动出现或撤回，dsh-ops 的提示变化本身仍遵循宿主 `systemPrompt` 的追加/替换/退役机制。

## 统计

- 口径：统计的是模型发起的**调用请求**，不是实际执行次数。被审批、前置检查、guard、停用门禁拒绝或未真正执行的调用也会计入；普通工具按 `tool/call` 计数，PTC 内部 binding 按 `tool/ptc-dispatch-start` 计数，配对的 `tool/ptc-dispatch` 不重复计数。PTC 内部调用按实际 binding 名统计；根入口 `run_code` 只负责派发 binding，其自身请求不计入。已知边界：宿主对仍在 PTC 队列里就被放弃的 sub-call 不写任何事件，无法计入；已开始后被拒绝或中止的 binding 会写 start 与 dispatch，按 start 计入一次。
- 实时：监听 `session/event` 的 `tool/call` 与 `tool/ptc-dispatch-start`（`run_code` 根入口除外），按 `(session, tool)` 计数，并写按天桶。读取旧状态时会清理其中残留的 `run_code` 统计行与按天桶。
- 按会话分开统计：会话「工具管理」的工具行调用数、`trend` 与规则建议只使用该会话自己的 `(session, tool)` 计数与按天桶，不同会话互不影响；设置页 `overview` 的全局统计仍跨会话汇总。
- 归档：从官方 Workspace registry 读取 `ctx.get('workspaceRegistry')?.archivedSessionIds`；排除直接归档会话，以及沿 `SessionHeader.origin === "subagent"` 的 `parentSession` 链属于已归档会话的后代（与 DSH `ArchivedSessionGate` 一致）。`origin: "side"` 的分叉会话按独立会话处理。归档行保留在 `stats.sessions` 中，取消归档后恢复；直接归档会话的新调用请求不再计数。
- 删除/不存在：设置页 `overview` 获取时用 `sessionQuery` / `sessionPersistence` 的权威列表核对（不回退到默认目录扫描，DSH 0.4 后端提供删除能力时同样按不存在处理）。仍存活（`ctx.agents` / `ctx.sessions`）或在列表中的会话保留；确认不在任何来源的统计行会从 `stats.sessions` 删除并安排保存，同一核对还会清理该会话的 `sessions` 配置记录（工具策略、快照、MCP 目标等）、`suggestions` 记录以及进程内基线（`entryState` / 定义缓存 / 已见签名 / disabled guard）；已归档会话仍在列表中，只排除出汇总，因此其记录保留到取消归档。列表服务不可用或读取失败时不猜测、不删除。列表若只返回 live 会话（持久化尚未绑定，或服务只处于纯内存状态），不视为权威列表，不据此删除离线会话的统计行或会话记录。默认 desktop 配置下会话日志通常不会被自动删除；该路径针对日志被外部移除或后续真正删除后的会话消失。
- 落盘：3 秒去抖；会话行是唯一真相。`overview` 每次从各会话行合并出 `stats.totals` / `stats.days` 供设置页展示，只在进入设置页或点击相关按钮时计算，不再写回状态文件。保存时也不再重新折叠。会话日统计桶不自动裁剪，状态按约 3 秒去抖整体重写；这是为保留规则窗口与历史统计的已知取舍。
- **手动 recount（从会话日志重算）**：优先通过宿主 `sessionQuery`（`listSessions` + `readSession`）读取已校验事件，覆盖 profile 自定义的 persistence 后端与最新日志格式；`readSession` 返回的 `inheritedEventCount` 之前的事件属于 fork/seed 继承前缀，不重复计入调用、轮次与压缩。该服务缺失时回退到 `sessionPersistence.list()` 给出的 artifact 路径。`sessionQuery` 存在但 `listSessions` 失败时也会先尝试 `sessionPersistence`；两者都不可用时才扫描 `<DSH_HOME>/sessions/<工作区>/<sessionId>/` 下的 `session[.vN].jsonl[.zstd]`（优先最高格式版本；回退路径的 zstd 多帧按帧头与块头解析，不按 magic 字节切帧，未压缩文件直接读）。两条文件回退路径都从日志最后一个 `session/end-seed { inherited: true }` 标记之后开始计数；v0/v1 日志按 header 的 `seedLength` 跳过继承事件，父会话的调用、轮次与压缩不会重复计入子会话。`sessionQuery` 失败且没有 `sessionPersistence` 时不改用默认目录扫描，以免指向另一个存储而清空统计。重算每会话的调用数、成功压缩次数与已完成轮数；读取、解压与解析分批让出事件循环。旧实现同步扫描本机 141 MB / 47 个会话约 5 秒。
  - `scope: "all"` 在会话列表完整且零读取失败时全量替换统计（保留仍在会话列表中的已归档行，移除不存在的行）；列表不完整（例如 `sessionQuery` 只列出 live 会话而持久化未绑定）时把全部旧统计保留为基底再覆盖已扫描行，不删除离线历史。`scope: "workspace"` 当前实现按 `session` 只重算并替换该会话行（API 仍保留 `workspace` 名称），其余行保留。所有可用来源都无法列举名单时中止并保留全部旧统计；单个会话读取或解码失败时保留该会话旧行，并在 `lastRecount.failed` 计数（非零时 `partial: true`，继续保留旧行作为基底）。
- 重算开始前会排除归档会话及其子代理后代，不读取它们的日志；归档行的原有统计保留（仅当对应会话仍在本次发现的列表里）。不具备 `SessionHeader` 的目录回退路径只能识别直接归档 ID，无法遍历子代理父链。`sessionQuery.readSession`、`sessionPersistence` 文件回退与目录回退均按继承前缀跳过 fork/seed 事件。
  - `rebuildCompactCount`：用成功的 `compaction/end` 与 `reason.kind === "completed"` 的 `turn/end` 校正 `compactCount` 和 `turnCount`；`aborted` / `error` / `blocked` / `interrupted` 等结束原因不计入已完成轮数。
  - 重算期间仍会接收实时 `tool/call` / `tool/ptc-dispatch-start` / `turn/end` / `compaction/end`：新事件按时间戳并入快照，避免异步扫描结束时覆盖刚发生的计数。
  - 启动时不再自动扫描历史会话。统计只在会话运行时增量累积，空闲会话不产生统计。要补齐工具面管理暂停期间或安装之前的历史，只能由用户点击「立即重算」或明确调用 `/recount`；重算用日志结果重建并替换对应会话行，不与实时计数重复相加。
  - 设置与结果分开：`recount` 只存手动重算设置（`scope`、`rebuildCompactCount`），`lastRecount` 存上一次运行的时间、范围、会话数、调用数、耗时、`ok`、`partial`、`failed` 与 `badLines`。
  - 已知缺口：重算开始时日志尾部可能还没 flush，重算开始前尚未落盘的调用仍可能少算；重算期间发生的事件会并入。

## 自动规则（只建议，不自动应用）

`rules = { mode, n, turnN, minCalls, windowDays, idleDays }`：

- `mode: "off"` 关闭；`"suggest"`（默认）只在设置与会话视图里生成建议。
- 触发：`compactCount % n == 0` 的成功压缩边界（手动 `/compact` 与自动压缩都算），或 `turnCount % turnN == 0` 的已结束轮次；两者各自只由对应事件触发，任一达到就重新评估。`n: 0` / `turnN: 0` 可分别关闭该触发（`turnN` 默认 `0`，即默认仍只看压缩次数）。
- R1 `hot`：该会话内 `on-demand` 或 `off`，且本会话最近 `windowDays` 天内调用请求 ≥ `minCalls` → 建议 `resident`。
- R2 `idle`：该会话内 `on-demand`、本会话历史上用过、且本会话最近 `idleDays` 天内 0 次调用请求 → 建议 `off`。
- 不碰 `guidance`/受保护工具；建议只是数据，`state.suggestions[sessionId]` 落盘，由界面呈现。

## HTTP API

所有以名称作为对象键的输入（`preset`、`dynamicPresets` 的键、`server`、`tools` 的键）都拒绝与 `Object.prototype` 属性同名的保留名（如 `__proto__`、`constructor`、`toString`），返回 400；读取持久化状态时也会丢弃这些键，避免原型污染。宿主创建的真实同名预设或 MCP 服务器因此无法由 Toolbox 管理。

写路由入口预检查：状态写入已暂停（`stateWritesBlocked`）时，`/apply`、`/model-state`、`/dynamic`、`/apply-all`、`/settings`、`/mcp-settings`、`/mcp-cleanup`、`/mcp-apply`、`/recount`、`/suggest` 在任何内存修改或应用到活动会话之前直接返回 409（修订冲突）或 503（写盘暂停/写失败），并带 `persistence`。首次在保存时才发现冲突的请求仍会先完成内存变更并返回 409，同时另存冲突副本。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/plugins/dsh-tools-limit/state.json?session=` | 会话视图（工具目录含 `inContext`/`pendingHide`/`pendingLoad`/`pendingNextRemove`/`protected`/`unmanageable`/`native`/`residentByDefault`/`source`/`official`/`experimental`/`bundle`、`allowModelState`、`pendingRemovals`/`pendingLoads`/`pendingNextRemovals`、`managed`、`preset`/`presetName`（当前预设 id 与自定义预设显示名；内建预设的本地化名由客户端映射）、`mcpServers`、`mcpPauseSupported`、统计、建议、规则） |
| GET | `/plugins/dsh-tools-limit/overview` | 设置页数据：预设/默认/规则/recount、`availablePresets`（来自 `agentPresets.list()`，仅过滤 `chat`/`minimal`，包含 PTC 系预设；每项含 `offered`，宿主提供 `offered()` 时标明该预设当前是否被 DSH 提供，用于标注已关闭的传统模式）、`excludedPresets`、`presetTools`（每个可用预设的预设内工具名；PTC 去掉 `run_code`）、`presetVisible`（每个预设作用域可见、且不是其它预设专属的工具名）、`presetToolDefaults`（按预设声明的内置默认工具状态，例如 `standard.plugin_manager = "on-demand"`）、工具全集、`mcpServers`（官方管理器当前服务器 + Toolbox 策略 + 已知工具；每行 `stale: true` 表示已不在官方 inventory，只剩 Toolbox 配置）、`mcpManagerAvailable`、`mcpPauseSupported`、统计（仅含未归档且仍存在的会话）、`persistence`（`writesBlocked`、`lastWriteError`、冲突副本信息与迁移/恢复来源） |
| POST | `/plugins/dsh-tools-limit/apply` | `{ session, tools, immediate? }`；`{ session, undo: [name] }` 撤销待生效修改；`{ session, mode: "follow", immediate? }` 重置为预设；未受管会话（`chat`/`minimal`、路由记录为非 `in-history` 的 PTC）为 no-op |
| POST | `/plugins/dsh-tools-limit/model-state` | `{ session, allowModelState: boolean }`：切换该会话是否允许模型通过 `tools_manager set` 修改未禁用工具的状态，以及是否允许 `unload servers`；未受管会话拒绝 |
| POST | `/plugins/dsh-tools-limit/dynamic` | `{ session, dynamic: boolean }`：切换该会话快照里的动态模式；关→开按进入动态模式对齐，不修改其它策略；Toolbox 停用或未受管会话拒绝 |
| POST | `/plugins/dsh-tools-limit/apply-all` | `{ tools, immediate? }`（可选 `preset` 为旧调用方过滤）；不传 `preset` 时作用于所有活动受管会话，每个会话只写入自己目录中实际存在且可管理的工具；`immediate: true` 立即应用移除 |
| POST | `/plugins/dsh-tools-limit/settings` | `{ enabled?, dynamicDefault?, dynamicPresets?, unlisted?, allowModelStateDefault?, rules?, recount?, preset?, tools?, immediate? }`；`recount` 只接受 `scope` / `rebuildCompactCount`（旧 `onStart` 忽略）；`dynamicPresets: { [preset]: true\|false\|null }`（`null` 删除覆盖）；`unlisted` 只影响预设外工具；`preset` + `tools` 里值为 `null` 的工具删除该预设覆盖、回到跟随默认；受保护工具与 `chat`/`minimal` 跳过，PTC 预设可写；普通设置改动只影响新会话，`enabled` 例外（立即重新应用到活动会话）；旧客户端发送的 `ptcExperimental` 会被忽略 |
| POST | `/plugins/dsh-tools-limit/recount` | `{ scope?, session?, rebuildCompactCount? }`；`scope: "workspace"` 需要 `session`，当前按该会话重算并替换一行；归档会话及其子代理后代不参与重算 |
| POST | `/plugins/dsh-tools-limit/suggest` | `{ session }`，立刻重算该会话的规则建议 |
| POST | `/plugins/dsh-tools-limit/mcp-settings` | `{ server, managed?, autoLoad?, autoStopMinutes?, selected?, tools? }`；`selected: null` 表示全选，`tools` 中值 `null` 删除逐工具默认；`managed: true` 且管理器仍为 on-demand 时先做 eager 转换。修改只影响新会话的 autoLoad 与之后加载，现有会话的显式记录不变。传入已移除的 `loadLimit` 会返回 400；`managed: false` 同时删除所有会话的 `mcp.<server>` 加载记录 |
| POST | `/plugins/dsh-tools-limit/mcp-cleanup` | 清理已从官方 MCP inventory 移除的服务器：删除对应的 `mcp.servers` 配置、每会话 `mcp` 加载记录、`loaded`/`knownTools`/`appliedDeny`，以及会话 `tools`/`pendingUndo` 与 `state.sources` 中属于这些服务器的条目；调用统计保留，全局与预设策略不动。响应为 `{ removed, sessions, tools, sources }`。宿主没有 MCP manager 时返回 400，manager 存在但 inventory 读取失败时返回 503，均拒绝清理。客户端在调用前要求确认并列出删除范围 |
| POST | `/plugins/dsh-tools-limit/mcp-apply` | `{ session, server, target: "on"\|"off" }`；`target:'on'` 在会话加载服务器（必要时释放自动停服暂停）并应用当前选中集合，`off` 等待压缩。传入已移除的 `loadLimit` 会返回 400 |

暂停工具面管理（`enabled: false`）会释放所有 deny —— 对模型是**新增**，立即生效；同时会释放 Toolbox 持有的自动停服暂停租约，使服务器按官方当前配置恢复。恢复工具管理会在活动会话上产生移除，默认等压缩（`immediate: true` 立即），并按保存的自动停服设置重新计时。暂停期间 `/apply`、`/model-state`、`/apply-all`、`/mcp-settings`、`/mcp-apply` 会返回 400，模型的 `tools_manager load` / `unload` / `set` 也会返回 paused 错误；`tools_manager` 的 `search` / `list` / `status` 仍可用。`/settings`（仍可保存默认策略、规则、重算设置与启用本身）、`/recount`、`/mcp-cleanup`、`/suggest` 仍可用。路由需要页面凭据（与桌面端其它插件路由一致）。

这里的 `enabled` 是 Toolbox 自己状态文件里的字段（由设置页顶部「工具面管理」控制条的暂停/恢复写入），不是 DSH 插件 Config。界面中的「暂停工具管理」对应 `enabled: false`（历史文档称停用），「恢复工具管理」对应 `enabled: true`；它与宿主详情页的插件启停是两件事。插件 Config 只保留 `stateFile`；旧版本插件配置里残留的 `enabled` 会被忽略，不会启停 Toolbox。

## 状态文件

默认状态文件为 `<DSH_HOME>/storages/dsh-tools-limit/<profile>/state.json`（`version: 13`，先写临时文件再 rename 的原子替换；rename 失败不回退为截断目标文件的直写）。profile 优先取 launcher 提供的 `profileContext.name` / `profileContext.home`；缺失时再依次回退到 `DSH_PROFILE`、`DSH_PROFILE_DIR` 目录名、宿主启动的 profile 目录（`process.cwd()`，其 `package.json` 带 `dsh.profile`）名，最后用 `default`。纯字母数字与 `._-` 的名字保持原名；其它名字编码为 `@<清理后的名字>-<sha256 前 8 位>`，避免 `my profile` 与 `my_profile` 之类的名字共用状态。`DSH_HOME` 优先取 `profileContext.home`；否则取规范化后的 `DSH_HOME`（支持 `~/`，空白视为未设置），再按 profile 目录的上一级是否为 `profiles` 推断，最后回退 `~/.dsh`。显式配置 `stateFile` 时使用该路径。

升级迁移：目标文件不存在时，依次尝试读取 `<DSH_HOME>/dsh-tools-limit/state.json` 与 `~/.dsh/dsh-tools-limit/state.json`（旧版固定路径），成功则加载并写入新路径；旧文件保留不删。显式配置 `stateFile` 时不做迁移。

损坏保护：状态文件不是合法对象时，原文件重命名为 `state.json.corrupt-<时间戳>-<pid>` 后用默认状态启动；读取失败（权限等）或无法移走损坏文件时，本次进程禁用写盘并在日志说明，避免覆盖无法解析的原文件。

并发写保护：每次写入先创建 `state.json.lock`（30 秒以上的陈旧锁可回收），并在锁内比较目标文件当前内容的 sha256 与本 Host 上次读取或写入的修订值。不一致说明另一个 Host 已修改文件：本次不覆盖对方，写入暂停（`/overview.persistence.writesBlocked = true`），本地状态另存为 `state.json.conflict-<时间戳>-<pid>.json`，设置页显示提示与副本路径。单 Host 连续写入仍按原顺序落盘；恢复需要重启或人工合并。写路由在保存失败时不返回 200：修订冲突返回 409，写入失败或处于暂停写盘状态返回 503，响应带 `error` 与 `persistence`；重算的瞬时写失败保留内存结果并定时重试，若进入暂停写盘状态则返回失败。这里的锁只协调本插件实例，不覆盖用户手工编辑状态文件的场景——手工编辑同样会触发冲突保护。

```jsonc
{
  "version": 13,
  "enabled": true,
  "dynamic": { "default": true, "presets": {} },
  "defaults": { "unlisted": "on-demand", "allowModelState": false },   // allowModelState：新会话权限
  "presets": { "standard": { "web_fetch": "off" } },
  "mcp": {
    "servers": {
      "memory": {
        "managed": true,              // 用户显式交给 Toolbox 管理
        "selected": null,             // null=全选；否则为工具名数组
        "tools": { "mcp__memory__search": "off" }, // 逐工具默认；未写=resident
        "autoLoad": false,            // 新会话自动加载；旧会话不回填
        "autoStopMinutes": 0,         // 0=保持运行；需要宿主 pause API
        "knownTools": ["mcp__memory__search"]
      }
    }
  },
  "sessions": {
    "session-…": {
      "mode": "custom|follow",
      "allowModelState": false,   // 是否允许模型调整本会话工具状态；创建时取 defaults.allowModelState
      "tools": {},             // 会话目标策略
      "loaded": [],            // 已加载的 on-demand 工具
      "mcp": {                 // 仅显式加载/自动加载后出现；旧会话迁移后为空对象
        "memory": { "target": "on", "active": null, "offApplied": false }
      },
      "knownTools": ["read"],  // 该会话已处理过的工具名（v11 起；新工具据此识别）
      "pendingUndo": { "web_search": { "state": "on-demand", "loaded": false } }, // 可选；待生效设置的撤销目标
      "compactCount": 0,       // 成功压缩次数
      "turnCount": 0,          // 已结束的对话轮数
      "contextReset": true,    // 可选；成功压缩后、下一次请求头前的旧系列重置标记
      "contextResetHeaderSeq": 123, // 可选；压缩时的最近请求头序号，用于识别离线期间有新请求
      "snapshot": {            // 创建时冻结的设置
        "preset": "standard|null",
        "dynamic": true,
        "policy": {},          // 预设策略副本
        "unlisted": "on-demand"
      },
      "appliedDeny": []        // 上一次真正应用的 deny；用于让移除默认延后
    }
  },
  "stats": {
    "sessions": { "session-…": { "tools": { "read": { "calls": 1, "lastAt": 0 } }, "days": { "2026-12-12": { "read": 1 } } } }
  },
  "rules": { "mode": "suggest", "n": 3, "turnN": 0, "minCalls": 5, "windowDays": 7, "idleDays": 30 },
  "recount": { "scope": "all", "rebuildCompactCount": true },   // 手动重算设置
  "lastRecount": { "at": 0, "scope": "all", "sessions": 0, "calls": 0, "ms": 0 }, // 上次结果
  "suggestions": {},
  "sources": { "plugin_manager": "@deepseek-ai/dsh-plugin-manager" }, // 学习到的工具来源（只保留字符串）
  "audits": []
}
```

v3 → v4 迁移：旧会话里排队中的移除（`queue`）并入目标策略；`appliedDeny` 首次应用时按当时目标初始化。

v4 → v5 迁移：删除 `chat`/`minimal` 的预设与动态覆盖（PTC 配置保留）；`chat`/`minimal` 的既有会话从此按未管理处理（老会话里仍可见的 `tools_manager` 会在下次成功压缩后移除）；PTC 会话由路由条件决定。

v5 → v6 迁移：`dynamic.default` 设为 `true`，`defaults.unlisted` 设为 `"on-demand"`；已有会话快照不改，因此它们的预设外工具仍按原快照决定，需要「重置为预设」才套用新默认。

v6 → v7 迁移：内置官方 Timeline 工具默认常驻；从预设策略里删除只是 `resident` 的 Timeline 工具条目（避免设置页继续显示已冗余的「预设覆盖」），保留 `on-demand` / `off`、会话覆盖、`loaded` 和会话快照。已有会话若没有显式覆盖，会直接按内置常驻生效（由宿主在应用限制时完成，不需要重置会话）。

v7 → v8 迁移：把预设、会话覆盖和会话快照里的旧策略对象（如 `{ state: "on-demand", unloadOnCompact: false }`）统一转为状态字符串，`unloadOnCompact` 字段被丢弃；已加载的 on-demand 工具在下一次成功压缩后卸载。

v8 → v9 迁移：新增按轮数触发自动建议的 `rules.turnN`（缺省 `0`，关闭该触发，行为与旧版一致）和每会话的 `turnCount`（缺省 `0`，之后由 `turn/end` 递增，并在从日志重算时恢复）。不重写既有策略、快照、`loaded` 或压缩次数。

v9 → v10 迁移：新增 `sources`（学习到的工具来源映射）；读取时只保留非空字符串条目，缺省为空对象。不重写既有策略、快照或统计。

v10 → v11 迁移：新增每会话 `knownTools`（已处理的工具名）。受管 v10 会话先置为空数组，下一次 apply 会按当时的最新请求头重新核对：仍在请求头中的工具等成功压缩，缺失的工具立即按目标策略处理；因此旧版“新工具显示为未加载 + 压缩后生效”的状态由现行规则接管，不在请求头中的新工具会即时隐藏。始终不参与管理的 `chat`/`minimal` 会话不写入这个基线。

v11 → v12 迁移：新增 `defaults.loadLimit`（缺省 5）、顶层 `mcp.servers` 和每会话 `mcp` / 可选 `loadLimit`。已有会话的 `mcp` 一律置为空对象，不自动加载任何服务器、不回填服务器默认值；旧工具策略、`loaded`、快照、统计、规则和 `recount` 保留。始终不参与管理的 `chat`/`minimal` 预设，其 MCP 会话记录也始终为空。

v12 → v13 迁移：移除 `defaults.loadLimit` 与每会话 `loadLimit`。`load` / `unload` 的 `names` 不再按单次数量上限截断，也不再返回 `limit` / `truncated` / `dropped`；其余策略、`loaded`、快照与统计不变。

`allowModelState` 是随本功能新增的会话字段，缺省为 `false`；读取旧状态时自动按 `false` 补齐，无需版本迁移。`defaults.allowModelState` 是该默认值，缺省同样按 `false` 处理。

## 兼容性

- MCP inventory 读取失败时不会被当成空库存：自动停服的暂停句柄与空闲计时器会保留，待下一次 inventory 可读时再核对，避免暂停租约泄漏；兼容层 inventory 同时包含官方 `list()` 的保留实例记录，manager 被替换或租约消失时会释放旧句柄，release 等待超过 5 秒会记录超时而不是无限阻塞。
- 重算的实时叠加按会话事件 `seq` 去重（无 `seq` 时回退时间戳），避免同一毫秒内的事件被漏计；zstd 多帧先按字节拼接再统一 UTF-8 解码，默认解压输出上限为 512 MiB。
- `engines.dsh: >=0.3.0-rc.5 <0.5.0`，Node.js `^24.22.3 || >=26.13.1`（与宿主 DSH 的要求一致）；当前实现需要宿主提供 `tools.getAll()` / `tools.names()`（0.3.0-rc.5 与 0.4.0-alpha.1 至 0.4.0-rc.1 均存在，0.2.x 不存在）以及 `@deepseek-ai/dsh-llm` 的投影 API，0.2.x 不在支持范围。宿主侧依赖 `webServer` / `agents` / `tools` 三个服务、`session/event` 事件与 `@deepseek-ai/dsh-scope`。`agentPresets` 用于在设置卡列出可用预设并用 `acquireScope(id)` 取得预设 generation 的作用域；预设内/外工具通过工具服务按 scope 的 `names()`（`known - restrictable`）与会话的作用域父链判定；预设归属无法取得时不会主动隐藏其它预设的工具。工具来源依赖 Cordis 的 `internal/get` 与 `tools.register` 包装；缺少该事件时仍使用静态官方表与已持久化的 `sources`。插件/Bundle 分组依赖 `pluginManager.listBundles()`；服务不可用时 `bundle` 为空并按来源包名分组。目标隐藏的新工具在不在最新请求头中时即时隐藏依赖 `tools/change` 事件；缺失时仍会在下一次 apply（页面操作或压缩）时按同一规则处理；已在请求头中的工具仍等成功压缩。`profileContext` 提供权威的 profile 名与 DSH home；`sessionQuery` / `sessionPersistence` 用于 recount 读取自定义持久化后端，两者都缺失时回退到目录扫描；列举失败时保留旧统计。启动时不再自动重算，手动重算只在设置页「数据」中点击时执行。Cordis 与 schemastery 的 peer 范围分别追加 `^4.2.2-alpha.3` 与 `^3.20.2-alpha.3`，覆盖 DSH 0.4 预发布版本（0.4.0-rc.1 的 Cordis 4.3.0 / schemastery 3.21.0 与当前 0.4.1-alpha.2 的 Cordis 4.3.1-alpha.3 / schemastery 3.21.1-alpha.3 也在该范围内）；DSH 的加载门禁仍只由 `engines.dsh` 决定。会话页布局按 0.4.0-alpha.2 指南迁移，不再依赖已移除的 `data-conversation-composer-overlay`（见「界面（客户端半边）」）。
- MCP 管理层是可选能力：宿主通过 `mcpManager.inventory()`（缺省回退 `list()` + `config.servers`）、`tools.names()` 与 `configEditor` 做服务器读取、当前注册过滤与 eager 转换。`tools_manager` 搜索和会话服务器视图在 manager 缺失时仍可运行，但会按无服务器处理；自动停服还需要 `mcpManager.pause`，宿主没有该接口时设置页显示提示并禁用自动停服，不会写配置。官方 0.3.0-rc.5 manager 仍没有 pause；Toolbox 0.6.3 起通过 `lib/mcp-pause-compat.js` 在运行时补齐它和脱敏 inventory，因此 DSH 更新覆盖 `app.asar` 不再丢失该能力。兼容层依赖当前 manager 的内部形状，未来 DSH 若改这些私有结构会跳过安装并回落到“暂停不可用”提示，届时需要按新版本调整兼容层。卸载时先释放 Toolbox 自己的租约；若仍有其它调用方持有暂停租约，卸载会拒绝，保留兼容层，等租约释放后由下次 Host 卸载/重启清理。
- 官方 Timeline 的默认识别使用固定的 5 个工具名（与 `@deepseek-ai/dsh-timeline` 0.3.x 对齐）；若未来 DSH 给该插件增删工具名，需要同步这个名单。
- 客户端半边不依赖 `@deepseek-ai/dsh-client-ui-primitives`，也不通过 `dsh.client.inject` 加载任何宿主 Client 包；控件与图标引用由 `lib/client.js` 自带，宿主只提供主题 token 与图标 sprite。`lib/client.js` 是手写纯 JS，无需构建。
- 每会话的 `restrict({ deny })` 都挂在 `ctx.effect` 上，插件卸载即释放，不会留下禁用的工具面。
- Toolbox 持有的 MCP 暂停句柄也由插件生命周期持有；Cordis 在 Toolbox 停用、卸载或失效时自动释放租约并恢复服务器，管理器/宿主卸载或关机时不会在清理中反向启动服务器。管理器自身热重载后旧句柄失效，Toolbox 监听 `mcp-manager/status` 并在空闲时重新 acquire。
- **桌面端**（`dsh-app://app`）只在宿主启动时缓存一次客户端模块图。换/改客户端 bundle 后需要整体重启应用；仅重载插件只更新宿主 live graph，页面刷新仍会重放旧图。
