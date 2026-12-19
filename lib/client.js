/**
 * Tool Manager / Toolbox client half.
 *
 * Two slots:
 * - `plugins.bundle.config` (key `dsh-tools-limit`) — settings card on the
 *   plugin detail page.
 * - `conversation.view` (id `toolbox`) — per-session tool surface manager.
 *
 * Hand-written plain JavaScript, no build step, same `window.__ModuleLoader__.load`
 * wrapper as the shipped client packages. All state lives on the host:
 * `state.json`, `/overview`, `/apply`, `/settings`, `/recount`. The interface
 * uses the official `@deepseek-ai/dsh-client-ui-primitives` controls and the
 * `--dsw-*` design tokens so it matches the rest of the application.
 */
window.__ModuleLoader__.load({
  id: 'dsh-tools-limit',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useState } = React
    const UI = require('@deepseek-ai/dsh-client-ui-primitives')
    const {
      Button, Checkbox, DisclosureRow, Input, Menu, Modal, Pill, SegmentedControl, StateDot, Switch, Tag,
      IconAgentPresetOutlineRegular, IconCheckCircleOutlineRegular, IconClockOutlineRegular,
      IconCompactOutlineRegular, IconDataOutlineRegular, IconGaugeOutlineRegular, IconInfoOutlineRegular,
      IconPauseOutlineRegular, IconPlayOutlineRegular, IconRefreshOutlineRegular, IconSaveOutlineRegular,
      IconSearchOutlineRegular, IconSettingsOutlineRegular, IconShieldOutlineRegular,
      IconSlidersTwoOutlineRegular, IconSparkleRegular, IconWarningOutlineRegular,
      IconChevronDownOutlineRegular, IconChevronRightOutlineRegular,
    } = UI

    const NS = 'dsh-tools-limit'
    const API = '/plugins/dsh-tools-limit'
    const EXCLUDED_DEFAULT = ['chat', 'minimal', 'ptc']

    /* ------------------------------------------------------------------ i18n */

    const DICT_ZH = {
      'app.title': '工具管理',
      'settings.title': 'Toolbox · 工具管理',
      'settings.summary': '工具面管理设置',
      'settings.subtitle': '按会话与预设管理工具面：预设内工具默认常驻（standard 的 plugin_manager 默认按需），预设外工具跟随全局默认，只属于其它预设的工具不会带入本预设；极简、ptc、chat 为特殊预设，不参与管理。',
      'settings.enabled': '已启用',
      'settings.disabled': '已停用',
      'settings.disable': '停用工具管理',
      'settings.enable': '启用工具管理',
      'settings.disable.title': '停用工具管理？',
      'settings.disable.body': '停用后，所有工具恢复默认常驻；预设、会话策略与统计保留。',
      'settings.disable.confirm': '停用',
      'settings.enable.title': '启用工具管理？',
      'settings.enable.body': '对现有会话，不在最新请求头中的工具会立即隐藏，仍在请求头中的工具移除将在各自下次成功压缩后生效；目标为禁用的工具在等待期间即不可调用。',
      'settings.enable.confirm': '启用',
      'settings.enable.immediate': '立即应用到现有会话（可能让这些会话重新读取整段上下文）',
      'settings.note.newSessions': '这些设置只影响之后新建的会话；现有会话在「工具管理」标签页里单独调整。',
      'settings.tabs': '工具管理设置分区',
      'settings.excludedNote': '极简、ptc、chat 是特殊预设，不参与工具管理。',
      'common.save': '保存',
      'common.saving': '保存中…',
      'common.cancel': '取消',
      'common.close': '关闭',
      'common.discard': '丢弃',
      'common.refresh': '刷新',
      'common.loading': '加载中…',
      'common.error': '出错',
      'common.retry': '重试',
      'common.saved': '已保存',
      'common.confirm': '确认',
      'common.search': '搜索工具…',
      'common.calls': '调用',
      'tab.overview': '概览',
      'tab.presets': '策略',
      'tab.rules': '规则',
      'tab.data': '数据',
      'overview.tools': '工具',
      'overview.calls': '总调用',
      'overview.recount': '上次重算',
      'overview.rules': '规则',
      'overview.never': '从未',
      'overview.recountNow': '立即重算',
      'overview.recounting': '重算中…',
      'overview.recountDone': '已重算：{sessions} 个会话，耗时 {ms} ms',
      'overview.ruleOff': '关闭',
      'overview.ruleSuggest': '只建议',
      'overview.lastAt': '上次：{sessions} 个会话 / {calls} 次调用 / 耗时 {ms} ms',
      'overview.toolsHint': '可配置 {n} 个',
      'overview.callsHint': '全部会话累计',
      'overview.recountNever': '尚未重算',
      'overview.rulesHint': '每 {n} 次压缩评估',
      'overview.rulesHintBoth': '每 {n} 次压缩或每 {turns} 轮评估',
      'overview.rulesHintTurns': '每 {turns} 轮评估',
      'overview.rulesHintOff': '不自动评估',
      'overview.navigation': '全局默认与预设覆盖在「策略」；建议规则在「规则」；MCP 托管在「MCP」；调用统计与重算在「数据」。',
      'overview.defaultTitle': '默认等同未安装本插件',
      'scope.default': '全局默认',
      'scope.hint': '预设内工具默认常驻（standard 的 plugin_manager 默认按需）；预设外工具共用一个全局默认。每个预设只列出自己的覆盖。',
      'presets.defaultUnlisted': '预设外工具默认',
      'presets.defaultUnlistedHint': '预设之外工具的默认状态；预设内工具与官方时间线工具默认常驻（standard 的 plugin_manager 除外，默认按需），不受此项影响；只属于其它预设的工具不会带入本预设。动态模式关闭时，本预设可用且未禁用的工具仍全部常驻。',
      'presets.dynamicDefault': '动态模式默认',
      'presets.dynamicDefault.off': '关闭：新会话不显示 tools_manager，本预设可用且未禁用的工具保持常驻。',
      'presets.dynamicDefault.on': '开启：新会话显示 tools_manager，可把单个工具设为按需或禁用。',
      'presets.allowModelStateDefault': '新会话允许模型修改工具状态',
      'presets.allowModelStateDefault.off': '关闭：新会话不允许模型通过 tools_manager 修改工具状态，按需工具的加载 / 卸载不受影响。',
      'presets.allowModelStateDefault.on': '开启：新会话允许模型把未禁用的可配置工具在常驻 / 按需之间切换；会话「工具管理」页可单独覆盖。',
      'presets.dynamicOverride': '此预设的动态模式',
      'presets.followGlobal': '跟随全局',
      'presets.on': '开',
      'presets.off': '关',
      'presets.matrix': '预设覆盖',
      'presets.followDefault': '还原为默认',
      'presets.inherit': '默认',
      'presets.onlyChanged': '只看已改',
      'presets.save': '保存预设',
      'presets.reset': '重置该预设',
      'presets.resetBody': '清除此预设的全部覆盖，回到跟随全局默认。现有会话不受影响（它们已有自己的快照）。',
      'presets.applyLive': '应用到同预设的活动会话',
      'presets.applyLiveBody': '把已保存的预设覆盖写到该预设的活动会话。新增立即生效；不在最新请求头中的工具移除立即生效，仍在请求头中的在各自下次压缩后移除（当前上下文不会重读）。',
      'presets.fixed': '固定工具（guidance / 受保护，始终常驻）：{names}',
      'presets.noTools': '没有可编辑的工具',
      'presets.noChanged': '没有改动',
      'presets.col.tool': '工具',
      'presets.col.state': '状态',
      'presets.col.calls': '总调用',
      'presets.dynamicNote': '修改只影响之后新建的会话。',
      'presets.pendingDraft': '待保存 {n} 项',
      'presets.titleOf': '预设 {id}',
      'presets.titleLabel': '预设',
      'presets.selectAria': '选择预设',
      'presets.noPresets': '没有可管理的预设',
      'presets.overrideCount': '{n} 项覆盖',
      'presets.noOverride': '无覆盖',
      'presets.callsTag': '调用 {n}',
      'presets.native': '预设内',
      'presets.outside': '预设外',
      'presets.nativeNote': '预设内工具与官方时间线工具默认常驻（standard 的 plugin_manager 默认按需）；预设外工具使用全局默认（{state}）；固定工具（guidance / 受保护）始终常驻；只属于其它预设的工具不列入本预设。',
      'rules.title': '自动规则',
      'rules.mode': '模式',
      'rules.mode.off': '关闭',
      'rules.mode.suggest': '只建议（不自动应用）',
      'rules.group.triggers': '评估时机',
      'rules.group.thresholds': '建议阈值',
      'rules.every': '每 N 次压缩评估',
      'rules.everyHint': '达到成功压缩次数时评估一次；0 = 关闭压缩次数触发。',
      'rules.everyTurns': '每 N 轮对话评估',
      'rules.everyTurnsHint': '每完成 N 轮对话评估一次；0 = 关闭轮数触发。',
      'rules.minCalls': '近 {d} 天内调用 ≥ N 次 → 建议常驻',
      'rules.windowDays': '窗口天数',
      'rules.windowHint': '“近期调用”的统计窗口（天）。',
      'rules.minCallsShort': '最少调用次数',
      'rules.idle': '{d} 天内 0 次调用 → 建议禁用（按需工具）',
      'rules.idleDays': '闲置天数',
      'rules.days': '天',
      'rules.save': '保存规则',
      'rules.note': '每个会话分别按自己的调用统计给出建议；压缩次数或对话轮数任一达到设定条件都会重新评估，是否应用由你在会话页决定。',
      'rules.invalid': '请输入非负整数；最少调用次数、窗口天数和闲置天数须为正整数；压缩次数与轮数触发至少保留一个正整数。',
      'data.stats': '调用统计',
      'data.statsDesc': '按总调用次数排序，显示前 12 个工具。',
      'data.noStats': '还没有调用统计',
      'data.recount': '从会话日志重算',
      'data.scope': '范围',
      'data.scope.all': '所有工作区',
      'data.scope.workspace': '当前工作区（需要本会话）',
      'data.top': '热门工具',
      'data.wait': '重算需要扫描会话日志（本机约 2 秒）；此按钮始终全量重算。',
      'data.settings': '重算设置',
      'data.saveSettings': '保存重算设置',
      'data.rebuildCompactCount': '从日志重算压缩次数与对话轮数',
      'data.rebuildCompactCountHint': '启用后，用日志里的成功压缩记录与已结束轮次校正每个会话的计数。',
      'data.onStart': '启动时自动重算',
      'data.onStartHint': '宿主启动约 1.5 秒后自动跑一次全量重算，补上停机期间漏掉的调用。',
      'data.topTool': '工具',
      'data.calls': '调用',
      'data.window': '时间窗',
      'session.title': '工具管理',
      'session.view.label': '切换工具管理视图',
      'session.view.tools': '工具',
      'session.view.mcp': 'MCP',
      'session.loading': '加载本会话的工具面…',
      'session.unavailable': '无法读取本会话的工具面（会话可能已结束或路由不可用）。',
      'session.preset': '预设 {preset}',
      'session.dynamicOn': '动态模式 开',
      'session.dynamicOff': '动态模式 关',
      'session.dynamicSwitch': '动态模式',
      'session.mode.custom': '自定义',
      'session.mode.follow': '跟随预设',
      'session.allowModelState': '允许模型修改工具状态',
      'session.allowModelStateHint': '仅本会话生效，默认跟随设置页「策略 → 全局默认」中的「新会话允许模型修改工具状态」。开启后模型可通过 tools_manager 把未禁用的可配置工具在常驻 / 按需之间切换；不能设为禁用，也不能修改已禁用或固定工具；按需工具的加载/卸载不受影响。',
      'session.compactions': '已压缩 {n} 次',
      'session.turns': '已对话 {n} 轮',
      'session.disabledNote': '工具管理已停用；工具面按默认常驻。',
      'session.dynamicOffNote': '动态模式关闭：本预设可用且未禁用的工具保持常驻；可在这里禁用个别工具，或打开上方开关以使用按需加载。',
      'session.pending.title': '待压缩后移除（{n}）',
      'session.pending.body': '仍在模型上下文里，将在下次成功压缩后移除：{names}',
      'session.pending.applyNow': '立即应用',
      'session.pending.confirm': '立即应用这 {n} 项移除？这可能触发一次整段 prompt 的重新读取（未缓存输入）。',
      'session.filter.all': '全部',
      'session.filter.resident': '常驻',
      'session.filter.ondemand': '按需',
      'session.filter.off': '禁用',
      'session.filter.used': '只看有调用',
      'session.fixed': '固定 {n} 个（guidance / 受保护）',
      'session.fixed.note': '带 guidance 的工具始终常驻；受保护工具（tools_manager）不能被配置。',
      'session.loaded': '已加载',
      'session.notLoaded': '未加载',
      'session.pendingHide': '压缩后移除',
      'session.pendingLoad': '下次发送加载',
      'session.pendingNextRemove': '下次发送移除',
      'session.undo': '撤销',
      'session.undoHint': '把这条设置恢复到当前实际加载状态',
      'session.undone': '已撤销',
      'session.suggest': '建议',
      'session.suggest.note': '建议按本会话自己的调用统计计算；点「应用」后立即写入本会话。',
      'session.suggest.add': '应用',
      'session.suggest.ignore': '忽略',
      'session.reset': '重置为预设',
      'session.reset.body': '回到当前预设的默认策略并重新快照；不在最新请求头中的工具移除立即生效，仍在请求头中的默认在下次压缩后移除。',
      'session.reset.immediate': '立即应用移除（可能整段重读）',
      'session.noTools': '没有可显示的工具。',
      'session.applied': '已应用',
      'session.applyNowConfirm': '确认立即应用',
      'session.week': '本会话 7 天 {n} 次',
      'session.weekHint': '本会话近 7 天的调用次数',
      'session.tag.special': '特殊预设',
      'session.special.title': '此预设不参与工具管理',
      'session.special.body': '「{preset}」属于特殊预设（极简 / ptc / chat），插件不会改动它的工具面，因此这里没有可配置项。',
      'session.stateOf': '设置 {tool} 的状态',
      'sort.label': '排序',
      'sort.name': '名称',
      'sort.source': '来源',
      'sort.calls': '调用次数',
      'sort.changed': '已修改优先',
      'sort.state': '状态',
      'source.title': '工具来源',
      'source.official': 'DSH 官方',
      'source.officialHint': 'DSH 官方插件（不含实验性插件）',
      'source.officialExperimental': 'DSH 实验性 · {source}',
      'source.officialExperimentalHint': 'DSH 官方实验性插件',
      'source.unknown': '未知来源',
      'group.uniform': '统一设置',
      'group.uniformFor': '统一设置 {source}',
      'group.count': '{n} 个工具',
      'group.collapse': '收起 {source}',
      'group.expand': '展开 {source}',
      'tool.expandDescription': '展开工具描述',
      'tool.collapseDescription': '收起工具描述',
      'state.resident': '常驻',
      'state.onDemand': '按需',
      'state.off': '禁用',
      'modal.confirm': '确认',
      'tab.mcp': 'MCP',
      'mcp.title': 'MCP 服务器',
      'mcp.serverSummary': '受管 {managed} / 共 {total}',
      'mcp.subtitle': '管理官方 MCP 服务器的 Toolbox 托管状态、默认工具选择与自动停止。服务器级工具状态只是回退默认值：预设或会话里对单个工具的显式覆盖仍然优先。旧会话不会被追溯地自动加载；服务器卸载默认在下次成功压缩后完成，其中不在最新请求头中的工具会立即隐藏。自动停止默认关闭。',
      'mcp.loadLimitLabel': '单次 load 的工具名上限',
      'mcp.loadLimitHint': '默认 5。限制一次 load 调用可传入的工具名数量；按托管服务器整组加载其选中工具不受此上限限制。搜索结果仍最多 5 条。',
      'mcp.loadLimitInvalid': '请输入正整数。',
      'mcp.saveLimit': '保存上限',
      'mcp.managerUnavailable': '此宿主没有可用的 MCP 管理器，Toolbox 无法查看或控制 MCP 服务器。',
      'mcp.pauseUnavailable': '当前宿主未提供 MCP 暂停接口，自动停止不可用。',
      'mcp.empty': '暂时没有 MCP 服务器',
      'mcp.emptyDesc': '在官方 MCP 管理器中添加并启用服务器后，会在这里出现；打开「由 Toolbox 管理」即可按会话加载并设置默认工具。',
      'mcp.noServersTag': '暂无服务器',
      'mcp.consumerCount': '活跃会话 {n}',
      'mcp.toolCount': '工具 {n}',
      'mcp.transportLabel': '传输 {value}',
      'mcp.toolLoadingLabel': '加载方式 {value}',
      'mcp.toolLoading.eager': '预加载',
      'mcp.toolLoading.onDemand': '按需',
      'mcp.toolLoading.external': '外部',
      'mcp.status.connected': '已连接',
      'mcp.status.connecting': '连接中',
      'mcp.status.disabled': '已禁用',
      'mcp.status.closed': '已关闭',
      'mcp.status.failed': '连接失败',
      'mcp.status.reconnecting': '重连中',
      'mcp.status.waitingAuthorization': '等待授权',
      'mcp.status.waitingCredentials': '等待凭据',
      'mcp.managed': '由 Toolbox 管理',
      'mcp.managedHint': '托管后可按会话加载并在此配置。把按需服务器标记为受管时，官方 toolLoading 可能被切换为 eager。',
      'mcp.eagerConfirm.title': '标记此服务器为受管？',
      'mcp.eagerConfirm.body': '这是按需（on-demand）服务器。托管它需要把官方配置中的 toolLoading 改为 eager，使其全部工具注册出来供 Toolbox 管理；这会影响其他会话。',
      'mcp.eagerConfirm.confirm': '转换并托管',
      'mcp.autoLoad': '新会话默认加载此服务器',
      'mcp.autoLoadHint': '只影响之后新建的会话；旧会话不会被追溯地自动加载，已有会话保留自己的选择。',
      'mcp.autoStop': '闲置后自动停止（分钟）',
      'mcp.autoStopHint': '0 = 关闭（默认）。停止服务器会移除它的 instructions 与 resources，且是全局操作：使用它的其他会话也会失去它；下次使用时再恢复。',
      'mcp.autoStopInvalid': '自动停止分钟数必须是非负整数。',
      'mcp.unsaved': '待保存',
      'mcp.selected': '加载时包含的工具',
      'mcp.selectedHint': '勾选决定加载此服务器时要拉取哪些工具（仅对 Toolbox 托管的服务器生效）；旁边的常驻/按需/禁用是加载后的默认状态。默认全部包含，取消勾选一个工具会保存一份显式列出其余工具的列表。',
      'mcp.selectTool': '包含工具 {name}',
      'mcp.selectToolHint': '勾选：加载此服务器时包含该工具。',
      'mcp.toolsSection': '工具选择与默认状态',
      'mcp.toolsSummary': '已选 {selected}/{total}',
      'mcp.selectAll': '全选',
      'mcp.clearSelected': '全不选',
      'mcp.toolStatesHint': '这些是此服务器工具的回退默认状态；预设或会话里对单个工具的显式覆盖仍然优先。',
      'mcp.noTools': '没有已知工具。',
      'mcp.saveServer': '保存服务器',
      'mcp.noChanges': '没有改动。',
      'mcp.state.paused': '已暂停',
      'mcp.state.disabled': '已禁用',
      'session.mcp.title': 'MCP 服务器',
      'session.mcp.offHint': '开启：在本会话加载此服务器的选中工具。关闭：在下次成功压缩后移除此服务器的工具；压缩前重新开启即可取消移除。',
      'session.mcp.refresh': '刷新状态',
      'session.mcp.empty': '没有由 Toolbox 托管的 MCP 服务器。',
      'session.mcp.emptyHint': '在设置页的 MCP 分区开启托管后，服务器会出现在这里。',
      'session.mcp.loadLimit': '本会话单次加载上限',
      'session.mcp.loadLimitHint': '限制本会话一次 load 按工具名加载的数量；当前生效 {n}。按托管服务器整组加载其选中工具不受此限制。',
      'session.mcp.loadLimitOverride': '本会话覆盖',
      'session.mcp.loadLimitGlobal': '跟随全局默认',
      'session.mcp.loadLimitSave': '保存上限',
      'session.mcp.loadLimitUseGlobal': '使用全局默认',
      'session.mcp.loadLimitInvalid': '请输入正整数。',
      'session.mcp.loadLabel': '在本会话加载此服务器的选中工具（关闭后将在下次成功压缩时移除）',
      'session.mcp.loadShort': '本会话加载',
      'session.mcp.target.none': '未加载',
      'session.mcp.target.on': '已加载',
      'session.mcp.target.pendingOff': '待压缩后移除',
      'session.mcp.target.off': '已移除',
      'session.mcp.counts': '使用中 {active} / 已加载 {loaded} / 工具 {tools}',
      'session.mcp.paused': '已暂停：开启即可恢复使用。',
      'session.mcp.applied': '已更新本会话的 MCP 设置。',
    }

    const DICT_EN = {
      'app.title': 'Toolbox',
      'settings.title': 'Toolbox',
      'settings.summary': 'Tool surface settings',
      'settings.subtitle': 'Manage tool surfaces per session and preset: preset-native tools default to resident (plugin_manager defaults to on-demand in standard), tools outside follow the global default, and tools owned only by another preset are not offered in this preset; minimal, ptc and chat are special presets and stay outside management.',
      'settings.enabled': 'Enabled',
      'settings.disabled': 'Disabled',
      'settings.disable': 'Disable tool manager',
      'settings.enable': 'Enable tool manager',
      'settings.disable.title': 'Disable the tool manager?',
      'settings.disable.body': 'Every session returns to the default resident tool surface; presets, session policies and statistics are kept.',
      'settings.disable.confirm': 'Disable',
      'settings.enable.title': 'Enable the tool manager?',
      'settings.enable.body': 'For live sessions, tools not in the latest request header are hidden immediately; tools still in that header are removed after each session\'s next successful compaction. Tools targeted as disabled are rejected while waiting.',
      'settings.enable.confirm': 'Enable',
      'settings.enable.immediate': 'Apply to live sessions immediately (may re-read their whole context)',
      'settings.note.newSessions': 'These settings only affect sessions created afterwards; adjust existing sessions on their Toolbox tab.',
      'settings.tabs': 'Toolbox settings sections',
      'settings.excludedNote': 'Minimal, ptc and chat are special presets and are not managed here.',
      'common.save': 'Save',
      'common.saving': 'Saving…',
      'common.cancel': 'Cancel',
      'common.close': 'Close',
      'common.discard': 'Discard',
      'common.refresh': 'Refresh',
      'common.loading': 'Loading…',
      'common.error': 'Error',
      'common.retry': 'Retry',
      'common.saved': 'Saved',
      'common.confirm': 'Confirm',
      'common.search': 'Search tools…',
      'common.calls': 'Calls',
      'tab.overview': 'Overview',
      'tab.presets': 'Policy',
      'tab.rules': 'Rules',
      'tab.data': 'Data',
      'overview.tools': 'Tools',
      'overview.calls': 'Total calls',
      'overview.recount': 'Last recount',
      'overview.rules': 'Rules',
      'overview.never': 'Never',
      'overview.recountNow': 'Recount now',
      'overview.recounting': 'Recounting…',
      'overview.recountDone': 'Recounted: {sessions} sessions in {ms} ms',
      'overview.ruleOff': 'off',
      'overview.ruleSuggest': 'suggest only',
      'overview.lastAt': 'Last: {sessions} sessions / {calls} calls / {ms} ms',
      'overview.toolsHint': '{n} configurable',
      'overview.callsHint': 'Across all sessions',
      'overview.recountNever': 'Not recounted yet',
      'overview.rulesHint': 'Evaluated every {n} compactions',
      'overview.rulesHintBoth': 'Evaluated every {n} compactions or every {turns} turns',
      'overview.rulesHintTurns': 'Evaluated every {turns} turns',
      'overview.rulesHintOff': 'No automatic evaluation',
      'overview.navigation': 'Global defaults and preset overrides are under Policy; suggestion rules under Rules; MCP hosting under MCP; call statistics and recounts under Data.',
      'overview.defaultTitle': 'Defaults behave as if the plugin were absent',
      'scope.default': 'Global defaults',
      'scope.hint': 'Tools inside a preset default to resident (plugin_manager defaults to on-demand in standard); tools outside share one global default. Each preset only stores its own overrides.',
      'presets.defaultUnlisted': 'Default for tools outside presets',
      'presets.defaultUnlistedHint': 'Default state for tools outside the preset; preset-native tools and the official Timeline tools default to resident (except plugin_manager in standard, which defaults to on-demand) and ignore this setting; tools owned only by another preset are not brought into this preset. With dynamic mode off, tools available to this preset that are not disabled still stay resident.',
      'presets.dynamicDefault': 'Dynamic mode default',
      'presets.dynamicDefault.off': 'Off: new sessions show no tools_manager and every tool available to the preset that is not disabled stays resident.',
      'presets.dynamicDefault.on': 'On: new sessions show tools_manager and tools may be set to on-demand or disabled.',
      'presets.allowModelStateDefault': 'Allow model to change tool states in new sessions',
      'presets.allowModelStateDefault.off': 'Off: new sessions do not let the model change tool states through tools_manager; loading/unloading on-demand tools is unaffected.',
      'presets.allowModelStateDefault.on': 'On: new sessions let the model switch non-disabled configurable tools between resident and on-demand; each session can override this in its Toolbox.',
      'presets.dynamicOverride': 'Dynamic mode for this preset',
      'presets.followGlobal': 'Follow global',
      'presets.on': 'On',
      'presets.off': 'Off',
      'presets.matrix': 'Preset overrides',
      'presets.followDefault': 'Restore to default',
      'presets.inherit': 'default',
      'presets.onlyChanged': 'Only changed',
      'presets.save': 'Save preset',
      'presets.reset': 'Reset this preset',
      'presets.resetBody': 'Remove every override from this preset and return to global defaults. Existing sessions are unaffected (they keep their own snapshots).',
      'presets.applyLive': 'Apply to live sessions of this preset',
      'presets.applyLiveBody': 'Write the saved preset overrides to live sessions of this preset. Additions apply immediately; tools not in the latest request header are removed immediately, while tools still in that header are removed after that session\'s next compaction.',
      'presets.fixed': 'Fixed tools (guidance / protected, always resident): {names}',
      'presets.noTools': 'No editable tools',
      'presets.noChanged': 'Nothing changed',
      'presets.col.tool': 'Tool',
      'presets.col.state': 'State',
      'presets.col.calls': 'Calls',
      'presets.dynamicNote': 'Changes only affect sessions created afterwards.',
      'presets.pendingDraft': '{n} unsaved change(s)',
      'presets.titleOf': 'Preset {id}',
      'presets.titleLabel': 'Preset',
      'presets.selectAria': 'Choose a preset',
      'presets.noPresets': 'No manageable presets',
      'presets.overrideCount': '{n} override(s)',
      'presets.noOverride': 'No overrides',
      'presets.callsTag': '{n} calls',
      'presets.native': 'In preset',
      'presets.outside': 'Outside preset',
      'presets.nativeNote': 'Preset-native tools and the official Timeline tools default to resident (plugin_manager defaults to on-demand in standard); tools outside the preset use the global default ({state}); fixed tools (guidance / protected) always stay resident; tools owned only by another preset are not listed here.',
      'rules.title': 'Rules',
      'rules.mode': 'Mode',
      'rules.mode.off': 'Off',
      'rules.mode.suggest': 'Suggest only (never applied automatically)',
      'rules.group.triggers': 'When to evaluate',
      'rules.group.thresholds': 'Suggestion thresholds',
      'rules.every': 'Evaluate every N compactions',
      'rules.everyHint': 'Evaluated whenever the successful compaction count reaches this interval; 0 disables compaction triggering.',
      'rules.everyTurns': 'Evaluate every N turns',
      'rules.everyTurnsHint': 'Evaluated after every N completed turns; 0 disables turn triggering.',
      'rules.minCalls': 'Called ≥ N times in the last {d} days → suggest resident',
      'rules.windowDays': 'Window days',
      'rules.windowHint': 'Window for "recent calls" (days).',
      'rules.minCallsShort': 'Minimum calls',
      'rules.idle': '0 calls in {d} days → suggest off (on-demand tools)',
      'rules.idleDays': 'Idle days',
      'rules.days': 'days',
      'rules.save': 'Save rules',
      'rules.note': 'Each session is evaluated from its own call stats; recommendations are refreshed when either the compaction interval or the turn interval is reached, and whether to apply one is decided on the session tab.',
      'rules.invalid': 'Enter non-negative integers; minimum calls, window days and idle days must be positive, and at least one of the compaction and turn triggers must be positive.',
      'data.stats': 'Call statistics',
      'data.statsDesc': 'Top 12 tools by total calls.',
      'data.noStats': 'No call statistics yet',
      'data.recount': 'Recount from session logs',
      'data.scope': 'Scope',
      'data.scope.all': 'All workspaces',
      'data.scope.workspace': 'Current workspace (needs this session)',
      'data.top': 'Top tools',
      'data.wait': 'Recounting scans session logs (about 2 seconds here); this button always recounts everything.',
      'data.settings': 'Recount settings',
      'data.saveSettings': 'Save recount settings',
      'data.rebuildCompactCount': 'Rebuild compaction and turn counts from logs',
      'data.rebuildCompactCountHint': 'Correct each session\'s compaction and turn counts from successful compactions and completed turns in its log.',
      'data.onStart': 'Recount on startup',
      'data.onStartHint': 'Run one full recount about 1.5 seconds after the host starts, picking up calls missed while it was down.',
      'data.topTool': 'Tool',
      'data.calls': 'Calls',
      'data.window': 'Window',
      'session.title': 'Toolbox',
      'session.view.label': 'Switch Toolbox view',
      'session.view.tools': 'Tools',
      'session.view.mcp': 'MCP',
      'session.loading': 'Loading this session\'s tool surface…',
      'session.unavailable': 'Cannot read this session\'s tool surface (the session may have ended or the route is unavailable).',
      'session.preset': 'Preset {preset}',
      'session.dynamicOn': 'Dynamic mode on',
      'session.dynamicOff': 'Dynamic mode off',
      'session.dynamicSwitch': 'Dynamic mode',
      'session.mode.custom': 'Custom',
      'session.mode.follow': 'Follows preset',
      'session.allowModelState': 'Allow model to change tool states',
      'session.allowModelStateHint': 'Session-only; defaults to the "Allow model to change tool states in new sessions" choice under Settings → Policy → Global defaults. When enabled, the model can use tools_manager to switch non-disabled configurable tools between resident and on-demand. It cannot disable tools or change disabled or fixed tools; loading/unloading on-demand tools is unaffected.',
      'session.compactions': 'Compacted {n}×',
      'session.turns': '{n} turns',
      'session.disabledNote': 'The tool manager is disabled; the surface stays at the default resident set.',
      'session.dynamicOffNote': 'Dynamic mode is off: every tool available to this preset that is not disabled stays resident. Disable individual tools here, or turn it back on above to use on-demand loading.',
      'session.pending.title': 'Pending removals after compaction ({n})',
      'session.pending.body': 'Still in the model context; removed after the next successful compaction: {names}',
      'session.pending.applyNow': 'Apply now',
      'session.pending.confirm': 'Apply these {n} removals now? This may force a full re-read of the prompt (uncached input).',
      'session.filter.all': 'All',
      'session.filter.resident': 'Resident',
      'session.filter.ondemand': 'On demand',
      'session.filter.off': 'Disabled',
      'session.filter.used': 'Only used',
      'session.fixed': '{n} fixed (guidance / protected)',
      'session.fixed.note': 'Tools with guidance are always resident; protected tools (tools_manager) cannot be configured.',
      'session.loaded': 'loaded',
      'session.notLoaded': 'not loaded',
      'session.pendingHide': 'removed after compaction',
      'session.pendingLoad': 'loads on next send',
      'session.pendingNextRemove': 'removed on next send',
      'session.undo': 'Undo',
      'session.undoHint': 'Return this setting to the current loaded state',
      'session.undone': 'Undone',
      'session.suggest': 'Suggestions',
      'session.suggest.note': 'Suggestions use this session\'s own call stats; "Apply" writes the change to this session immediately.',
      'session.suggest.add': 'Apply',
      'session.suggest.ignore': 'Ignore',
      'session.reset': 'Reset to preset',
      'session.reset.body': 'Return to the current preset defaults and re-snapshot; tools not in the latest request header are removed immediately, while tools still in that header are removed after the next compaction.',
      'session.reset.immediate': 'Apply removals immediately (may re-read the whole prompt)',
      'session.noTools': 'No tools to show.',
      'session.applied': 'Applied',
      'session.applyNowConfirm': 'Apply now',
      'session.week': 'This session, 7d: {n}',
      'session.weekHint': 'Calls in this session over the last 7 days',
      'session.tag.special': 'Special preset',
      'session.special.title': 'This preset is not managed',
      'session.special.body': '"{preset}" is a special preset (minimal / ptc / chat); the plugin leaves its tool surface untouched, so there is nothing to configure here.',
      'session.stateOf': 'State for {tool}',
      'sort.label': 'Sort',
      'sort.name': 'Name',
      'sort.source': 'Source',
      'sort.calls': 'Calls',
      'sort.changed': 'Changed first',
      'sort.state': 'State',
      'source.title': 'Tool source',
      'source.official': 'DSH official',
      'source.officialHint': 'DSH official plugins (excluding experimental plugins)',
      'source.officialExperimental': 'DSH experimental · {source}',
      'source.officialExperimentalHint': 'DSH official experimental plugin',
      'source.unknown': 'Unknown source',
      'group.uniform': 'Set all',
      'group.uniformFor': 'Set all {source}',
      'group.count': '{n} tools',
      'group.collapse': 'Collapse {source}',
      'group.expand': 'Expand {source}',
      'tool.expandDescription': 'Show tool description',
      'tool.collapseDescription': 'Hide tool description',
      'state.resident': 'Resident',
      'state.onDemand': 'On demand',
      'state.off': 'Disabled',
      'modal.confirm': 'Confirm',
      'tab.mcp': 'MCP',
      'mcp.title': 'MCP servers',
      'mcp.serverSummary': 'Managed {managed} / {total}',
      'mcp.subtitle': 'Manage Toolbox ownership, default tool selection and auto-stop for official MCP servers. Per-server tool states are fallback defaults: explicit per-tool overrides in presets or sessions still win. Existing sessions are not retroactively auto-loaded; a server unload completes after the next successful compaction, while tools not in the latest request header are hidden immediately. Auto-stop is off by default.',
      'mcp.loadLimitLabel': 'Per-load tool-name limit',
      'mcp.loadLimitHint': 'Default 5. Limits how many tool names one load call may pass; loading a managed server\'s selected tools as a group is not limited by it. Search still returns at most 5 results.',
      'mcp.loadLimitInvalid': 'Enter a positive integer.',
      'mcp.saveLimit': 'Save limit',
      'mcp.managerUnavailable': 'No MCP manager is available in this host, so Toolbox cannot see or control MCP servers.',
      'mcp.pauseUnavailable': 'The host does not provide the MCP pause API, so auto-stop is unavailable.',
      'mcp.empty': 'No MCP servers yet',
      'mcp.emptyDesc': 'Add and enable servers in the official MCP manager and they will appear here. Turn on "Managed by Toolbox" to load them per session and configure their default tools.',
      'mcp.noServersTag': 'No servers',
      'mcp.consumerCount': 'Live sessions {n}',
      'mcp.toolCount': 'Tools {n}',
      'mcp.transportLabel': 'Transport {value}',
      'mcp.toolLoadingLabel': 'Loading {value}',
      'mcp.toolLoading.eager': 'Eager',
      'mcp.toolLoading.onDemand': 'On demand',
      'mcp.toolLoading.external': 'External',
      'mcp.status.connected': 'Connected',
      'mcp.status.connecting': 'Connecting',
      'mcp.status.disabled': 'Disabled',
      'mcp.status.closed': 'Closed',
      'mcp.status.failed': 'Connection failed',
      'mcp.status.reconnecting': 'Reconnecting',
      'mcp.status.waitingAuthorization': 'Awaiting authorization',
      'mcp.status.waitingCredentials': 'Awaiting credentials',
      'mcp.managed': 'Managed by Toolbox',
      'mcp.managedHint': 'Managed servers can be loaded per session and configured here. Marking an on-demand server as managed may switch its official toolLoading to eager.',
      'mcp.eagerConfirm.title': 'Mark this server as managed?',
      'mcp.eagerConfirm.body': 'This is an on-demand server. Managing it requires switching toolLoading to eager in the official MCP config so all of its tools register for Toolbox to manage; this affects other sessions as well.',
      'mcp.eagerConfirm.confirm': 'Convert and manage',
      'mcp.autoLoad': 'New sessions load this server by default',
      'mcp.autoLoadHint': 'Only affects sessions created afterwards; existing sessions are not retroactively auto-loaded and keep their own choice.',
      'mcp.autoStop': 'Auto-stop after idle minutes',
      'mcp.autoStopHint': '0 = off (default). Stopping a server removes its instructions and resources and is global: other sessions using it lose it too; the next use resumes it.',
      'mcp.autoStopInvalid': 'Auto-stop minutes must be a non-negative integer.',
      'mcp.unsaved': 'Unsaved',
      'mcp.selected': 'Included when loaded',
      'mcp.selectedHint': 'The checkboxes choose which tools to load when this server is loaded (only for servers managed by Toolbox); the Resident / On-demand / Off pills set their default state after loading. All tools are included by default; unchecking one stores an explicit list of the remaining tools.',
      'mcp.selectTool': 'Include {name}',
      'mcp.selectToolHint': 'Checked: include this tool when this server is loaded.',
      'mcp.toolsSection': 'Tool selection and default states',
      'mcp.toolsSummary': '{selected}/{total} selected',
      'mcp.selectAll': 'Select all',
      'mcp.clearSelected': 'Clear',
      'mcp.toolStatesHint': 'These are fallback default states for this server\'s tools; explicit per-tool overrides in presets or sessions still win.',
      'mcp.noTools': 'No known tools.',
      'mcp.saveServer': 'Save server',
      'mcp.noChanges': 'Nothing changed.',
      'mcp.state.paused': 'Paused',
      'mcp.state.disabled': 'Disabled',
      'session.mcp.title': 'MCP servers',
      'session.mcp.offHint': 'On: load this server\'s selected tools in this session. Off: remove this server\'s tools after the next successful compaction; switching it back on before then cancels the removal.',
      'session.mcp.refresh': 'Refresh status',
      'session.mcp.empty': 'No MCP servers are managed by Toolbox.',
      'session.mcp.emptyHint': 'Servers appear here after management is enabled in the MCP section of settings.',
      'session.mcp.loadLimit': 'Per-load limit for this session',
      'session.mcp.loadLimitHint': 'Limits how many tool names one load call may pass in this session; effective now: {n}. Loading a managed server\'s selected tools as a group is not limited by it.',
      'session.mcp.loadLimitOverride': 'Session override',
      'session.mcp.loadLimitGlobal': 'Following global default',
      'session.mcp.loadLimitSave': 'Save limit',
      'session.mcp.loadLimitUseGlobal': 'Use global default',
      'session.mcp.loadLimitInvalid': 'Enter a positive integer.',
      'session.mcp.loadLabel': 'Load this server\'s selected tools in this session (off removes them after the next successful compaction)',
      'session.mcp.loadShort': 'Load in this session',
      'session.mcp.target.none': 'Not loaded',
      'session.mcp.target.on': 'Loaded',
      'session.mcp.target.pendingOff': 'Pending removal at compaction',
      'session.mcp.target.off': 'Removed',
      'session.mcp.counts': 'Active {active} / Loaded {loaded} / Tools {tools}',
      'session.mcp.paused': 'Paused: switch on to resume.',
      'session.mcp.applied': 'Updated the MCP settings for this session.',
    }

    /* ----------------------------------------------------------------- styles */

    const CSS_TEXT = `
.dts-root, .dts-page { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 20px; }
.dts-root { display: flex; flex-direction: column; gap: 16px; width: 100%; max-width: 920px; min-width: 0; box-sizing: border-box; }
.dts-page { display: flex; flex-direction: column; gap: 14px; width: 100%; height: 100%; overflow-y: auto; padding: 20px 24px 28px; box-sizing: border-box; }
.dts-page > .dts-header,
.dts-page > .dts-notice,
.dts-page > .dts-pending,
.dts-page > .dts-card { width: 100%; max-width: 920px; margin-left: auto; margin-right: auto; }
.dts-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 18px; border-radius: var(--dsw-radius-lg, 12px); border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); }
.dts-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.dts-hero-main { min-width: 0; display: flex; flex-direction: column; gap: 8px; }
.dts-title-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dts-logo { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; flex: none; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-brand-primary); border: 0.5px solid var(--dsw-alias-border-l3); }
.dts-title { margin: 0; font-size: 18px; line-height: 26px; font-weight: 600; letter-spacing: -0.01em; color: var(--dsw-alias-label-primary); }
.dts-sub { margin: 0; max-width: 620px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dts-tabbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dts-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dts-dynamic-field { display: inline-flex; align-items: center; gap: 6px; }
.dts-dynamic-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-stack { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.dts-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; border-radius: var(--dsw-radius-lg, 12px); border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); min-width: 0; box-sizing: border-box; }
.dts-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.dts-card-title { margin: 0; display: flex; align-items: center; gap: 8px; font-size: 14px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dts-card-desc { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-section-title { margin: 2px 0 0; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dts-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); flex-wrap: wrap; }
.dts-row:last-child, .dts-row-last { border-bottom: none; }
.dts-col { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.dts-label { font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dts-divider { height: 0.5px; background: var(--dsw-alias-border-l2); margin: 0; }
.dts-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
.dts-stat { display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: var(--dsw-radius-lg, 12px); border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); min-width: 0; }
.dts-stat-head { display: flex; align-items: center; gap: 8px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-stat-icon { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); flex: none; }
.dts-stat-value { font-size: 22px; line-height: 28px; font-weight: 600; letter-spacing: -0.02em; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dts-stat-foot { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }
.dts-notice { display: flex; align-items: flex-start; gap: 8px; padding: 9px 11px; border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dts-notice > svg { flex: none; margin-top: 2px; }
.dts-notice[data-kind='success'] { color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 9%, transparent); }
.dts-notice[data-kind='error'] { color: var(--dsw-alias-label-error); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
.dts-notice[data-kind='warning'] { color: var(--dsw-alias-state-warn-primary); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 10%, transparent); }
.dts-loading { display: flex; align-items: center; gap: 8px; padding: 20px 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; }
.dts-empty { display: flex; align-items: center; gap: 8px; padding: 16px 4px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; }
.dts-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dts-search { flex: 1 1 200px; max-width: 320px; min-width: 160px; }
.dts-field-input { width: 120px; }
.dts-sort { display: inline-flex; align-items: center; gap: 6px; }
.dts-sort-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-select-wrap { display: inline-flex; align-items: center; }
.dts-select { display: inline-flex; align-items: center; gap: 6px; height: 30px; box-sizing: border-box; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; }
.dts-select:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dts-select:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-select-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dts-select-icon { flex: none; color: var(--dsw-alias-label-secondary); }
.dts-title-select-wrap { display: inline-flex; align-items: center; }
.dts-title-select { display: inline-flex; align-items: center; gap: 2px; margin: 0; padding: 2px 4px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 20px; font-weight: 600; cursor: pointer; }
.dts-title-select:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dts-title-select:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 1px; }
.dts-title-select-icon { flex: none; color: var(--dsw-alias-label-secondary); }
.dts-select[aria-expanded='true'], .dts-title-select[aria-expanded='true'] { background: var(--dsw-alias-interactive-bg-hover); }
.dts-pills { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.dts-tool-list { display: flex; flex-direction: column; }
.dts-tool-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 7px 2px; border-bottom: 0.5px solid var(--dsw-alias-border-l2); flex-wrap: wrap; }
.dts-tool-row:last-child { border-bottom: none; }
.dts-tool-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 220px; }
.dts-tool-name-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dts-source { display: inline-flex; align-items: center; min-width: 0; }
.dts-source-group { margin: 0 0 10px; border: 0.5px solid var(--dsw-alias-border-l2); border-left: 2px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 8px); background: var(--dsw-alias-bg-layer-1); overflow: hidden; }
.dts-source-group:last-child { margin-bottom: 0; }
.dts-source-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); }
.dts-source-head-open { border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dts-source-toggle { display: inline-flex; align-items: center; gap: 4px; margin: 0; padding: 2px 6px 2px 2px; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.dts-source-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dts-source-toggle:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-source-glyph { flex: none; color: var(--dsw-alias-label-secondary); }
.dts-source-name { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dts-source-bulk { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.dts-source-bulk-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.dts-source-body { display: flex; flex-direction: column; padding: 2px 10px 2px 14px; }
.dts-tool-name { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dts-tool-name-button { display: inline-flex; align-items: center; gap: 2px; margin: 0; padding: 0; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.dts-tool-name-button:hover .dts-tool-name { text-decoration: underline; text-underline-offset: 2px; }
.dts-tool-name-button:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-undo { margin: 0; padding: 0 2px; border: none; border-radius: var(--dsw-radius-xs, 4px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }
.dts-undo:hover { color: var(--dsw-alias-label-primary); }
.dts-undo:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-undo:disabled { color: var(--dsw-alias-label-tertiary); cursor: default; text-decoration: none; }
.dts-tool-chevron { flex: none; color: var(--dsw-alias-label-tertiary); }
.dts-tool-desc-open { margin-top: 4px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.dts-tool-side { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dts-tool-side button.dts-restore { width: 28px; padding: 0; }
.dts-fixed-wrap { border-bottom: 0.5px solid var(--dsw-alias-border-l2); padding-bottom: 4px; }
.dts-fixed-body { display: flex; flex-direction: column; gap: 2px; padding: 4px 0 8px 22px; }
.dts-fixed-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 4px 0; }
.dts-fixed-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.dts-fixed-title { font-size: 13px; color: var(--dsw-alias-label-secondary); }
.dts-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dts-field-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-bar-row { display: grid; grid-template-columns: minmax(100px, 160px) minmax(0, 1fr) auto; align-items: center; gap: 10px; padding: 6px 0; }
.dts-bar-name { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dts-bar-track { height: 6px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.dts-bar-fill { height: 100%; border-radius: 999px; background: var(--dsw-alias-brand-primary); opacity: .75; }
.dts-bar-count { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.dts-pending { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 14px; border-radius: var(--dsw-radius-lg, 12px); border: 0.5px solid color-mix(in srgb, var(--dsw-alias-state-warn-primary) 35%, transparent); background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 8%, transparent); }
.dts-pending-main { display: flex; gap: 10px; align-items: flex-start; min-width: 0; flex: 1 1 260px; }
.dts-pending-icon { color: var(--dsw-alias-state-warn-primary); margin-top: 1px; flex: none; }
.dts-pending-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dts-side-wrap { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
label.dts-check { font-size: 12px; line-height: 18px; }
button.dts-btn-danger { color: var(--dsw-alias-label-error); }
button.dts-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover)); }
button.dts-btn-dangerFill { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-foreground); }
button.dts-btn-dangerFill:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary); filter: brightness(.94); }
.dts-mcp-grid { display: flex; flex-direction: column; gap: 10px; }
.dts-mcp-server { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: var(--dsw-radius-lg, 12px); border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); min-width: 0; box-sizing: border-box; }
.dts-mcp-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dts-mcp-name { font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dts-mcp-row { display: inline-flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dts-mcp-tools { display: flex; flex-direction: column; }
.dts-mcp-tool { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 6px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }
.dts-mcp-tool:last-child { border-bottom: none; }
.dts-mcp-tool-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.dts-mcp-tool-desc { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dts-mcp-inline { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dts-mcp-switch-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dts-mcp-section { display: flex; flex-direction: column; gap: 8px; padding-top: 2px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dts-mcp-section-toggle { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; width: 100%; margin: 0; padding: 4px 2px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: inherit; font: inherit; cursor: pointer; text-align: left; }
.dts-mcp-section-toggle:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dts-mcp-section-toggle:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-mcp-section-heading { display: inline-flex; align-items: center; gap: 6px; min-width: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dts-mcp-section-body { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dts-mcp-select-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dts-mcp-select-actions { display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.dts-mcp-tool .dts-check { font-weight: 600; }
.dts-mcp-tool-name-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.dts-sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.dts-mcp-empty { flex-direction: row; align-items: flex-start; gap: 14px; }
.dts-mcp-empty-icon { display: inline-flex; align-items: center; justify-content: center; width: 38px; height: 38px; flex: none; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l3); color: var(--dsw-alias-label-secondary); }
.dts-mcp-empty-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dts-mcp-empty-note { display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.dts-mcp-empty-note > svg { flex: none; margin-top: 2px; }
/* A full-pane Toolbox view has no chat composer; hide the chat seat only while
 * this view is the one mounted inside a conversation content region. */
 [data-conversation-content]:has(.dts-page) [data-conversation-region='composer'] { display: none; }
 [data-conversation-content]:has(.dts-page) [data-width-handle] { display: none; }
@media (max-width: 700px) {
  .dts-page { padding: 16px; }
}
`;

    /* ---------------------------------------------------------------- helpers */

    function withVars(text, vars) {
      if (vars === undefined || vars === null) return text
      let out = text
      for (const key of Object.keys(vars)) out = out.split('{' + key + '}').join(String(vars[key]))
      return out
    }

    function makeT(props) {
      const fn = typeof props?.t === 'function' ? props.t : (key) => (DICT_ZH[key] ?? key)
      return (key, vars) => withVars(fn(key), vars)
    }

    async function api(path, options = {}) {
      const init = {
        method: options.method ?? 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
      }
      if (options.body !== undefined) {
        init.headers = { 'content-type': 'application/json' }
        init.body = JSON.stringify(options.body)
      }
      const response = await fetch(API + path, init)
      let data = null
      try { data = await response.json() } catch { data = null }
      if (!response.ok) {
        const message = data !== null && typeof data === 'object' && data.error !== undefined
          ? (typeof data.error === 'string' ? data.error : JSON.stringify(data.error))
          : 'HTTP ' + response.status
        const error = new Error(message)
        error.status = response.status
        throw error
      }
      return data
    }

    function sumCalls(totals) {
      let total = 0
      for (const row of Object.values(totals ?? {})) total += Number(row?.calls) || 0
      return total
    }

    function fmtTime(at) {
      if (typeof at !== 'number' || !Number.isFinite(at)) return '—'
      try {
        const date = new Date(at)
        const pad = (value) => String(value).padStart(2, '0')
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
      } catch {
        return '—'
      }
    }

    function rawState(value) {
      if (typeof value === 'string') return value
      if (value !== null && typeof value === 'object' && typeof value.state === 'string') return value.state
      return undefined
    }

    function resolvePolicy(raw, fallback) {
      if (raw === undefined || raw === null) {
        const state = fallback === 'off' || fallback === 'on-demand' ? fallback : 'resident'
        return { state, inherited: true }
      }
      const state = rawState(raw)
      return { state: state === undefined ? 'resident' : state, inherited: false }
    }

    function stateLabelKey(state) {
      return state === 'on-demand' ? 'state.onDemand' : state === 'off' ? 'state.off' : 'state.resident'
    }

    function stateTone(state) {
      return state === 'on-demand' ? 'info' : state === 'off' ? 'danger' : 'neutral'
    }

    function stateOptions(t) {
      return [
        { value: 'resident', label: t('state.resident') },
        { value: 'on-demand', label: t('state.onDemand') },
        { value: 'off', label: t('state.off') },
      ]
    }

    function StyleTag() {
      return h('style', { 'data-dsh-tools-limit': '' }, CSS_TEXT)
    }

    function Notice({ kind = 'info', children }) {
      const icon = kind === 'error' || kind === 'warning'
        ? h(IconWarningOutlineRegular, { size: 14 })
        : kind === 'success'
          ? h(IconCheckCircleOutlineRegular, { size: 14 })
          : h(IconInfoOutlineRegular, { size: 14 })
      return h('div', { className: 'dts-notice', 'data-kind': kind, role: kind === 'error' ? 'alert' : 'status' },
        icon, h('span', { style: { minWidth: 0 } }, children))
    }

    function ConfirmDialog({
      open, title, description, tone, children, cancelLabel, confirmLabel, confirmVariant = 'primary',
      confirmClass, busy, onCancel, onConfirm, t,
    }) {
      if (open !== true) return null
      const confirmButton = h(Button, {
        key: 'ok',
        variant: confirmVariant,
        size: 'md',
        className: confirmClass,
        disabled: busy === true,
        onClick: () => { if (busy !== true && typeof onConfirm === 'function') void onConfirm() },
      }, confirmLabel)
      return h(Modal, {
        open: true,
        title,
        description,
        tone,
        closeLabel: t('common.close'),
        onClose: () => { if (busy !== true && typeof onCancel === 'function') onCancel() },
        footer: [
          h(Button, { key: 'cancel', variant: 'ghost', size: 'md', disabled: busy === true, onClick: () => { if (busy !== true) onCancel() } }, cancelLabel ?? t('common.cancel')),
          confirmButton,
        ],
      }, children)
    }

    function ChoicePills({ value, options, onChange, disabled, label }) {
      return h('div', { className: 'dts-pills', role: 'group', 'aria-label': label },
        options.map((option) => h(Pill, {
          key: option.value,
          active: value === option.value,
          disabled: disabled === true,
          'aria-pressed': value === option.value,
          title: option.title,
          onClick: () => { if (disabled !== true && value !== option.value) onChange(option.value) },
        }, option.label)))
    }

    function InfoRow({ label, hint, children, last }) {
      return h('div', { className: last === true ? 'dts-row dts-row-last' : 'dts-row' },
        h('div', { className: 'dts-col' },
          h('span', { className: 'dts-label' }, label),
          hint === undefined || hint === null ? null : h('p', { className: 'dts-hint' }, hint)),
        children)
    }

    function pickPresetIds(data) {
      const excluded = new Set(data?.excludedPresets ?? EXCLUDED_DEFAULT)
      const ids = new Set()
      for (const preset of data?.availablePresets ?? []) {
        if (preset !== null && typeof preset === 'object' && typeof preset.id === 'string' && !excluded.has(preset.id)) ids.add(preset.id)
      }
      for (const key of Object.keys(data?.presets ?? {})) if (!excluded.has(key)) ids.add(key)
      for (const key of Object.keys(data?.dynamic?.presets ?? {})) if (!excluded.has(key)) ids.add(key)
      return [...ids].sort()
    }

    function ToolName({ tool, expanded, onToggle, t }) {
      const description = typeof tool.description === 'string' ? tool.description.trim() : ''
      if (description === '') return h('span', { className: 'dts-tool-name' }, tool.name)
      const open = expanded === true
      return h('button', {
        type: 'button',
        className: 'dts-tool-name-button',
        'aria-expanded': open,
        title: open ? t('tool.collapseDescription') : t('tool.expandDescription'),
        onClick: onToggle,
      },
        h(open ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 12, className: 'dts-tool-chevron' }),
        h('span', { className: 'dts-tool-name' }, tool.name))
    }

    // Shared dropdown for every Toolbox selector. A native <select> list is
    // drawn by the OS and cannot follow the app theme; the official Menu
    // primitive gives it the same material, hover, selected check and keyboard
    // navigation as the rest of DSH. State is local so adding a menu never
    // shifts the hook order of the owning tab.
    function MenuSelect({ value, options, onChange, label, variant = 'title' }) {
      const [open, setOpen] = useState(false)
      const selected = options.find(option => option.value === value)
      const title = variant === 'title'
      const close = () => setOpen(false)
      return h(Menu, {
        open,
        className: title ? 'dts-title-select-wrap' : 'dts-select-wrap',
        portal: true,
        compact: !title,
        anchor: h('button', {
          type: 'button',
          className: title ? 'dts-title-select' : 'dts-select',
          'aria-label': label,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onClick: () => setOpen(current => !current),
        },
          h('span', { className: title ? null : 'dts-select-label' }, selected !== undefined ? selected.label : value),
          h(IconChevronDownOutlineRegular, { size: title ? 15 : 12, className: title ? 'dts-title-select-icon' : 'dts-select-icon' })),
        items: options.map(option => ({ id: option.value, label: option.label })),
        selectedId: value,
        onSelect: (next) => {
          close()
          if (next !== value) onChange(next)
        },
        onClose: close,
      })
    }

    function SortSelect({ value, options, onChange, t }) {
      return h('span', { className: 'dts-sort' },
        h('span', { className: 'dts-sort-label' }, t('sort.label')),
        h(MenuSelect, {
          variant: 'control',
          value,
          options,
          onChange,
          label: t('sort.label'),
        }))
    }

    function hasSourceInfo(tool) {
      return tool?.official === true || tool?.official === false || typeof tool?.source === 'string'
    }

    function localTextOf(resolveText, text) {
      if (text === undefined || text === null) return ''
      if (typeof resolveText === 'function') {
        try {
          const resolved = resolveText(text)
          if (typeof resolved === 'string') return resolved
        } catch {
          // Fall through to the local fallback.
        }
      }
      if (typeof text === 'string') return text
      if (text !== null && typeof text === 'object') {
        for (const locale of ['zh', 'en']) {
          if (typeof text[locale] === 'string' && text[locale] !== '') return text[locale]
        }
        for (const value of Object.values(text)) {
          if (typeof value === 'string' && value !== '') return value
        }
      }
      return ''
    }

    function bundleNameOf(tool) {
      return typeof tool?.bundle?.name === 'string' && tool.bundle.name !== '' ? tool.bundle.name : ''
    }

    function sourceRankOf(tool) {
      if (tool?.official === true) return tool?.experimental === true ? 1 : 0
      if (typeof tool?.source === 'string' && tool.source !== '') return 2
      return 3
    }

    function compareToolsBySource(left, right) {
      const leftRank = sourceRankOf(left)
      const rightRank = sourceRankOf(right)
      if (leftRank !== rightRank) return leftRank - rightRank
      if (leftRank === 1 || leftRank === 2) {
        const leftKey = bundleNameOf(left) || (typeof left.source === 'string' ? left.source : '')
        const rightKey = bundleNameOf(right) || (typeof right.source === 'string' ? right.source : '')
        const delta = leftKey.localeCompare(rightKey)
        if (delta !== 0) return delta
      }
      return left.name.localeCompare(right.name)
    }

    function sourceTitleOf(tool, resolveText) {
      const title = localTextOf(resolveText, tool?.bundle?.title)
      if (title !== '') return title
      const bundleName = bundleNameOf(tool)
      if (bundleName !== '') return bundleName
      return typeof tool?.source === 'string' ? tool.source : ''
    }

    function sourceLabelOf(t, tool, resolveText) {
      if (tool?.official === true) {
        if (tool.experimental === true) {
          const source = sourceTitleOf(tool, resolveText)
          const label = source !== '' ? source : t('source.unknown')
          return t('source.officialExperimental', { source: label })
        }
        return t('source.official')
      }
      const source = sourceTitleOf(tool, resolveText)
      if (source !== '') return source
      return t('source.unknown')
    }

    function sourceGroupKeyOf(tool) {
      const bundleName = bundleNameOf(tool)
      if (tool?.official === true) {
        if (tool.experimental === true) {
          if (bundleName !== '') return 'official-experimental:bundle:' + bundleName
          return 'official-experimental:' + (typeof tool.source === 'string' && tool.source !== '' ? tool.source : 'unknown')
        }
        return 'official'
      }
      if (bundleName !== '') return 'bundle:' + bundleName
      if (typeof tool?.source === 'string' && tool.source !== '') return 'source:' + tool.source
      return 'unknown'
    }

    function groupToolsBySource(sortedTools) {
      const groups = new Map()
      for (const tool of sortedTools) {
        const key = sourceGroupKeyOf(tool)
        let group = groups.get(key)
        if (group === undefined) {
          group = { key, sample: tool, tools: [] }
          groups.set(key, group)
        }
        group.tools.push(tool)
      }
      return [...groups.values()]
    }

    function sourceGroupCollapseKey(key) {
      return 'source-collapsed:' + key
    }

    function SourceTag({ tool, t, resolveText }) {
      if (!hasSourceInfo(tool)) return null
      const official = tool.official === true
      const experimental = official && tool.experimental === true
      return h('span', {
        className: 'dts-source',
        title: official ? t(experimental ? 'source.officialExperimentalHint' : 'source.officialHint') : t('source.title'),
      }, h(Tag, { tone: 'quiet' }, sourceLabelOf(t, tool, resolveText)))
    }

    function SourceGroupHeader({
      label, official, experimental, count, collapsed, onToggle, uniform, onUniform, disabled, t,
    }) {
      return h('div', { className: collapsed === true ? 'dts-source-head' : 'dts-source-head dts-source-head-open' },
        h('button', {
          type: 'button',
          className: 'dts-source-toggle',
          'aria-expanded': collapsed !== true,
          'aria-label': t(collapsed === true ? 'group.expand' : 'group.collapse', { source: label }),
          onClick: onToggle,
        },
          h(collapsed === true ? IconChevronRightOutlineRegular : IconChevronDownOutlineRegular, {
            size: 12,
            className: 'dts-source-glyph',
          }),
          h('span', {
            className: 'dts-source-name',
            title: official === true
              ? t(experimental === true ? 'source.officialExperimentalHint' : 'source.officialHint')
              : t('source.title'),
          }, label),
          h(Tag, { tone: 'quiet' }, t('group.count', { n: count }))),
        h('div', { className: 'dts-source-bulk' },
          h('span', { className: 'dts-source-bulk-label' }, t('group.uniform')),
          h(ChoicePills, {
            value: uniform,
            options: stateOptions(t),
            disabled: disabled === true,
            onChange: onUniform,
            label: t('group.uniformFor', { source: label }),
          })))
    }

    /* --------------------------------------------------------- settings card */

    function Tabs({ tab, onChange, t }) {
      const options = [
        { value: 'overview', label: t('tab.overview') },
        { value: 'presets', label: t('tab.presets') },
        { value: 'rules', label: t('tab.rules') },
        { value: 'mcp', label: t('tab.mcp') },
        { value: 'data', label: t('tab.data') },
      ]
      return h(SegmentedControl, {
        id: 'dts-settings-tabs',
        value: tab,
        options,
        onChange,
        label: t('settings.tabs'),
      })
    }

    function mcpServerDraft(server) {
      return {
        managed: server?.managed === true,
        autoLoad: server?.autoLoad === true,
        autoStop: String(server?.autoStopMinutes ?? 0),
        selected: Array.isArray(server?.selected) ? [...server.selected] : null,
        tools: {},
      }
    }

    function mcpServerPatch(server, draft) {
      const patch = {}
      const managed = draft?.managed === true
      if (managed !== (server?.managed === true)) patch.managed = managed
      const autoLoad = draft?.autoLoad === true
      if (autoLoad !== (server?.autoLoad === true)) patch.autoLoad = autoLoad
      const minutes = Number(draft?.autoStop)
      if (!Number.isInteger(minutes) || minutes < 0) return { error: 'autoStop' }
      if (minutes !== (server?.autoStopMinutes ?? 0)) patch.autoStopMinutes = minutes
      const selected = draft?.selected === undefined ? null : draft.selected
      if (selected === null) {
        if (!(server?.selected === null || server?.selected === undefined)) patch.selected = null
      } else {
        const base = Array.isArray(server?.selected) ? server.selected : null
        const same = base !== null
          && base.length === selected.length
          && selected.every(name => base.includes(name))
        if (!same) patch.selected = selected
      }
      const toolChanges = {}
      for (const tool of Array.isArray(server?.tools) ? server.tools : []) {
        const value = draft?.tools?.[tool.name]
        if (value === undefined || value === tool.state) continue
        toolChanges[tool.name] = value
      }
      if (Object.keys(toolChanges).length > 0) patch.tools = toolChanges
      return { patch }
    }

    const MCP_STATUS_LABEL_KEYS = {
      connected: 'mcp.status.connected',
      connecting: 'mcp.status.connecting',
      disabled: 'mcp.status.disabled',
      closed: 'mcp.status.closed',
      failed: 'mcp.status.failed',
      reconnecting: 'mcp.status.reconnecting',
      'waiting-authorization': 'mcp.status.waitingAuthorization',
      'waiting-credentials': 'mcp.status.waitingCredentials',
    }

    function mcpStatusStateOf(server) {
      return server?.status !== null && typeof server?.status === 'object'
        && typeof server.status.state === 'string'
        ? server.status.state
        : ''
    }

    function mcpStatusLabelOf(t, state) {
      const key = MCP_STATUS_LABEL_KEYS[state]
      return key === undefined ? state : t(key)
    }

    function mcpStatusToneOf(state) {
      if (state === 'connected') return 'success'
      if (state === 'failed') return 'danger'
      if (state === 'connecting' || state === 'reconnecting'
        || state === 'waiting-authorization' || state === 'waiting-credentials') return 'warning'
      return 'quiet'
    }

    function mcpStatusVisible(server, state) {
      if (state === '') return false
      // Paused or disabled already explains a manager-synthesised `disabled`
      // status, so keep the header free of a duplicate tag.
      return !(state === 'disabled' && (server?.paused === true || server?.enabled === false))
    }

    function mcpToolLoadingLabelOf(t, value) {
      if (value === 'eager') return t('mcp.toolLoading.eager')
      if (value === 'on-demand') return t('mcp.toolLoading.onDemand')
      if (value === 'external') return t('mcp.toolLoading.external')
      return value ?? '—'
    }

    function McpServerCard({ server, t, reload, pauseSupported }) {
      const [draft, setDraft] = useState(() => mcpServerDraft(server))
      const [confirmManaged, setConfirmManaged] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [toolsOpen, setToolsOpen] = useState(null)
      const [expandedTools, setExpandedTools] = useState({})

      useEffect(() => {
        setDraft(mcpServerDraft(server))
      }, [server])

      const tools = Array.isArray(server?.tools) ? server.tools : []
      const allNames = tools.map(tool => tool.name)
      const selected = draft?.selected === undefined ? null : draft.selected
      const checkedOf = name => selected === null || selected.includes(name)
      const statusState = mcpStatusStateOf(server)
      const patchResult = mcpServerPatch(server, draft)
      const dirty = patchResult.error !== undefined || Object.keys(patchResult.patch).length > 0
      const selectedCount = selected === null
        ? allNames.length
        : allNames.filter(name => selected.includes(name)).length
      const allSelected = selected === null
        || (allNames.length > 0 && allNames.every(name => selected.includes(name)))
      const showTools = toolsOpen === null ? tools.length <= 4 : toolsOpen === true
      const selectAll = () => setDraft(previous => ({ ...previous, selected: null }))
      const clearSelected = () => setDraft(previous => ({ ...previous, selected: [] }))
      const toggleSelected = (name) => {
        setDraft((previous) => {
          const current = previous?.selected === undefined ? null : previous.selected
          if (current === null) {
            return { ...previous, selected: allNames.filter(item => item !== name) }
          }
          return {
            ...previous,
            selected: current.includes(name)
              ? current.filter(item => item !== name)
              : [...current, name],
          }
        })
      }
      const isToolExpanded = (name) => expandedTools?.[name] === true
      const toggleToolExpanded = (name) => {
        setExpandedTools((previous) => {
          const next = { ...(previous ?? {}) }
          next[name] = next[name] !== true
          return next
        })
      }
      const setToolState = (name, value) => {
        setDraft(previous => ({ ...previous, tools: { ...(previous?.tools ?? {}), [name]: value } }))
      }
      const save = async () => {
        const result = mcpServerPatch(server, draft)
        if (result.error !== undefined) {
          setNotice({ kind: 'error', message: t('mcp.autoStopInvalid') })
          return
        }
        if (Object.keys(result.patch).length === 0) {
          setNotice({ kind: 'info', message: t('mcp.noChanges') })
          return
        }
        if (result.patch.autoStopMinutes > 0 && pauseSupported !== true) {
          setNotice({ kind: 'error', message: t('mcp.pauseUnavailable') })
          return
        }
        setBusy(true)
        try {
          await api('/mcp-settings', { method: 'POST', body: { server: server.name, ...result.patch } })
          setNotice({ kind: 'success', message: t('common.saved') })
          await reload()
        } catch (err) {
          setNotice({ kind: 'error', message: err.message })
        } finally {
          setBusy(false)
        }
      }
      const noticeNode = notice === null
        ? null
        : h(Notice, { kind: notice.kind === 'error' ? 'error' : notice.kind === 'success' ? 'success' : 'info' }, notice.message)
      return h('div', { className: 'dts-mcp-server' },
        h('div', { className: 'dts-mcp-head' },
          h('div', { className: 'dts-col' },
            h('div', { className: 'dts-tool-name-row' },
              h('span', { className: 'dts-mcp-name' }, server?.name ?? ''),
              mcpStatusVisible(server, statusState)
                ? h(Tag, { tone: mcpStatusToneOf(statusState) }, mcpStatusLabelOf(t, statusState))
                : null,
              server?.paused === true ? h(Tag, { tone: 'warning' }, t('mcp.state.paused')) : null,
              server?.enabled === false ? h(Tag, { tone: 'danger' }, t('mcp.state.disabled')) : null),
            h('div', { className: 'dts-meta' },
              h(Tag, { tone: 'quiet' }, t('mcp.transportLabel', { value: server?.transport ?? '—' })),
              h(Tag, { tone: 'quiet' }, t('mcp.toolLoadingLabel', { value: mcpToolLoadingLabelOf(t, server?.toolLoading) })),
              h(Tag, { tone: 'quiet' }, t('mcp.toolCount', { n: server?.toolCount ?? tools.length })),
              h(Tag, { tone: 'quiet' }, t('mcp.consumerCount', { n: server?.consumerCount ?? 0 })))),
          h('div', { className: 'dts-mcp-row' },
            dirty ? h(Tag, { tone: 'info' }, t('mcp.unsaved')) : null,
            h(Button, {
              variant: 'primary',
              size: 'sm',
              disabled: busy || !dirty,
              onClick: () => { void save() },
            }, t('mcp.saveServer')))),
        h(InfoRow, {
          label: t('mcp.managed'),
          hint: t('mcp.managedHint'),
        }, h(Switch, {
          label: t('mcp.managed'),
          checked: draft?.managed === true,
          disabled: busy,
          onChange: (next) => {
            if (next === true && server?.managed !== true && server?.toolLoading === 'on-demand') {
              setConfirmManaged(true)
              return
            }
            setDraft(previous => ({ ...previous, managed: next === true }))
          },
        })),
        h(InfoRow, {
          label: t('mcp.autoLoad'),
          hint: t('mcp.autoLoadHint'),
        }, h(Switch, {
          label: t('mcp.autoLoad'),
          checked: draft?.autoLoad === true,
          disabled: busy,
          onChange: (next) => setDraft(previous => ({ ...previous, autoLoad: next === true })),
        })),
        h(InfoRow, {
          label: t('mcp.autoStop'),
          hint: t('mcp.autoStopHint'),
        }, h(Input, {
          className: 'dts-field-input',
          type: 'number',
          min: 0,
          'aria-label': t('mcp.autoStop'),
          value: draft?.autoStop ?? '0',
          disabled: busy || pauseSupported !== true,
          onChange: (event) => setDraft(previous => ({ ...previous, autoStop: event.currentTarget.value })),
        })),
        noticeNode,
        tools.length === 0
          ? h('div', { className: 'dts-empty' }, h(IconInfoOutlineRegular, { size: 16 }), t('mcp.noTools'))
          : h('div', { className: 'dts-mcp-section' },
            h('button', {
              type: 'button',
              className: 'dts-mcp-section-toggle',
              'aria-expanded': showTools,
              onClick: () => setToolsOpen(!showTools),
            },
              h('span', { className: 'dts-mcp-section-heading' },
                h(showTools ? IconChevronDownOutlineRegular : IconChevronRightOutlineRegular, { size: 12 }),
                t('mcp.toolsSection')),
              h(Tag, { tone: 'quiet' }, t('mcp.toolsSummary', { selected: selectedCount, total: allNames.length }))),
            showTools
              ? h('div', { className: 'dts-mcp-section-body' },
                h('div', { className: 'dts-mcp-select-bar' },
                  h('span', { className: 'dts-field-label' }, t('mcp.selected')),
                  h('div', { className: 'dts-mcp-select-actions' },
                    h(Button, {
                      variant: 'ghost',
                      size: 'sm',
                      disabled: busy || allSelected || allNames.length === 0,
                      onClick: selectAll,
                    }, t('mcp.selectAll')),
                    h(Button, {
                      variant: 'ghost',
                      size: 'sm',
                      disabled: busy || selectedCount === 0,
                      onClick: clearSelected,
                    }, t('mcp.clearSelected')))),
                h('p', { className: 'dts-hint' }, t('mcp.selectedHint')),
                h('div', { className: 'dts-mcp-tools' }, tools.map(tool => h('div', { key: tool.name, className: 'dts-mcp-tool' },
                  h('div', { className: 'dts-mcp-tool-main' },
                    h('div', { className: 'dts-mcp-tool-name-row' },
                      h(Checkbox, {
                        className: 'dts-check',
                        checked: checkedOf(tool.name),
                        disabled: busy,
                        label: h('span', { className: 'dts-sr-only' }, t('mcp.selectTool', { name: tool.name })),
                        title: t('mcp.selectToolHint'),
                        onChange: () => toggleSelected(tool.name),
                      }),
                      h(ToolName, {
                        tool,
                        expanded: isToolExpanded(tool.name),
                        onToggle: () => toggleToolExpanded(tool.name),
                        t,
                      })),
                    isToolExpanded(tool.name) && String(tool.description ?? '').trim() !== ''
                      ? h('div', { className: 'dts-tool-desc-open' }, tool.description)
                      : null),
                  h(ChoicePills, {
                    value: draft?.tools?.[tool.name] ?? tool.state,
                    options: stateOptions(t),
                    disabled: busy,
                    onChange: (next) => setToolState(tool.name, next),
                    label: tool.name,
                  })))),
                h('p', { className: 'dts-hint' }, t('mcp.toolStatesHint')))
              : null),
        h(ConfirmDialog, {
          open: confirmManaged,
          title: t('mcp.eagerConfirm.title'),
          description: t('mcp.eagerConfirm.body'),
          tone: 'warning',
          confirmLabel: t('mcp.eagerConfirm.confirm'),
          confirmVariant: 'primary',
          busy,
          onCancel: () => setConfirmManaged(false),
          onConfirm: () => {
            setDraft(previous => ({ ...previous, managed: true }))
            setConfirmManaged(false)
          },
          t,
        }))
    }

    function McpTab({ data, t, reload }) {
      const [limit, setLimit] = useState(() => String(data?.defaults?.loadLimit ?? 5))
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      useEffect(() => {
        setLimit(String(data?.defaults?.loadLimit ?? 5))
      }, [data?.defaults?.loadLimit])
      const servers = Array.isArray(data?.mcpServers) ? data.mcpServers : []
      const managedCount = servers.filter(server => server?.managed === true).length
      const managerAvailable = data?.mcpManagerAvailable === true
      const pauseSupported = data?.mcpPauseSupported === true
      const saveLimit = async () => {
        const value = Number(limit)
        if (!Number.isInteger(value) || value < 1) {
          setNotice({ kind: 'error', message: t('mcp.loadLimitInvalid') })
          return
        }
        setBusy(true)
        try {
          await api('/mcp-settings', { method: 'POST', body: { loadLimit: value } })
          setNotice({ kind: 'success', message: t('common.saved') })
          await reload()
        } catch (err) {
          setNotice({ kind: 'error', message: err.message })
        } finally {
          setBusy(false)
        }
      }
      const noticeNode = notice === null
        ? null
        : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
          notice.message !== '' ? notice.message : t('common.saved'))
      return h('div', { className: 'dts-stack' },
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' },
                h(IconCompactOutlineRegular, { size: 16 }),
                t('mcp.loadLimitLabel')),
              h('p', { className: 'dts-card-desc' }, t('mcp.loadLimitHint'))),
            h('div', { className: 'dts-mcp-row' },
              h(Input, {
                className: 'dts-field-input',
                type: 'number',
                min: 1,
                'aria-label': t('mcp.loadLimitLabel'),
                value: limit,
                disabled: busy,
                onChange: (event) => setLimit(event.currentTarget.value),
              }),
              h(Button, {
                variant: 'primary',
                size: 'sm',
                disabled: busy,
                onClick: () => { void saveLimit() },
              }, t('mcp.saveLimit')))),
          noticeNode),
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' },
                h(IconSettingsOutlineRegular, { size: 16 }),
                t('mcp.title')),
              h('p', { className: 'dts-card-desc' }, t('mcp.subtitle'))),
            servers.length > 0
              ? h(Tag, { tone: managedCount > 0 ? 'info' : 'quiet' },
                t('mcp.serverSummary', { managed: managedCount, total: servers.length }))
              : managerAvailable
                ? h(Tag, { tone: 'quiet' }, t('mcp.noServersTag'))
                : null),
          managerAvailable ? null : h(Notice, { kind: 'error' }, t('mcp.managerUnavailable')),
          managerAvailable && !pauseSupported
            ? h(Notice, { kind: 'warning' }, t('mcp.pauseUnavailable'))
            : null),
        managerAvailable
          ? (servers.length === 0
              ? h('div', { className: 'dts-card dts-mcp-empty' },
                h('div', { className: 'dts-mcp-empty-icon' }, h(IconSettingsOutlineRegular, { size: 18 })),
                h('div', { className: 'dts-mcp-empty-main' },
                  h('h3', { className: 'dts-card-title' }, t('mcp.empty')),
                  h('p', { className: 'dts-card-desc' }, t('mcp.emptyDesc'))))
              : h('div', { className: 'dts-mcp-grid' },
                servers.map(server => h(McpServerCard, {
                  key: server.name,
                  server,
                  t,
                  reload,
                  pauseSupported,
                }))))
          : null)
    }

    function SettingsCard(props) {
      const t = makeT(props)
      const resolveText = typeof props?.resolveText === 'function' ? props.resolveText : undefined
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [tab, setTab] = useState('overview')
      const [notice, setNotice] = useState(null)
      const [modal, setModal] = useState(null)
      const [immediateEnable, setImmediateEnable] = useState(false)
      const [busy, setBusy] = useState(false)

      const reload = useCallback(async () => {
        try {
          const next = await api('/overview')
          setData(next)
          setError(null)
        } catch (err) {
          setError(err)
        } finally {
          setLoading(false)
        }
      }, [])

      useEffect(() => { void reload() }, [reload])

      if (props?.view === 'summary') return h('span', null, t('settings.summary'))

      if (loading) {
        return h('div', { className: 'dts-root' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h('div', { className: 'dts-loading' },
              h(StateDot, { state: 'ongoing', size: 16 }),
              t('common.loading'))))
      }

      if (data === null) {
        return h('div', { className: 'dts-root' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h(Notice, { kind: 'error' }, t('common.error') + (error !== null ? '：' + error.message : '')),
            h('div', null,
              h(Button, {
                variant: 'outline',
                size: 'sm',
                icon: h(IconRefreshOutlineRegular, { size: 14 }),
                onClick: () => { setLoading(true); void reload() },
              }, t('common.retry')))))
      }

      const report = (kind, message) => setNotice({ kind, message: message ?? '' })

      const openSwitch = () => {
        setImmediateEnable(false)
        setNotice(null)
        setModal(data.enabled ? 'disable' : 'enable')
      }

      const confirmSwitch = async () => {
        setBusy(true)
        try {
          const body = data.enabled ? { enabled: false } : { enabled: true, immediate: immediateEnable }
          await api('/settings', { method: 'POST', body })
          await reload()
          setModal(null)
          report('success', t('common.saved'))
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      let body = null
      if (tab === 'overview') body = h(OverviewTab, { data, t })
      else if (tab === 'presets') body = h(PresetsTab, { data, t, report, reload, resolveText })
      else if (tab === 'rules') body = h(RulesTab, { data, t, report, reload })
      else if (tab === 'mcp') body = h(McpTab, { data, t, report, reload })
      else body = h(DataTab, { data, t, report, reload })

      const noticeNode = error !== null
        ? h(Notice, { kind: 'error' }, t('common.error') + (error.message !== undefined ? '：' + error.message : ''))
        : notice === null
          ? null
          : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
            notice.kind === 'error'
              ? (notice.message !== '' ? notice.message : t('common.error'))
              : (notice.message !== '' ? notice.message : t('common.saved')))

      const modalOpen = modal === 'disable' || modal === 'enable'
      const modalTitle = modal === 'disable' ? t('settings.disable.title') : t('settings.enable.title')
      const modalDescription = modal === 'disable' ? t('settings.disable.body') : t('settings.enable.body')
      const modalConfirmLabel = modal === 'disable' ? t('settings.disable.confirm') : t('settings.enable.confirm')

      return h('div', { className: 'dts-root' },
        h(StyleTag),
        h('div', { className: 'dts-hero' },
          h('div', { className: 'dts-hero-main' },
            h('div', { className: 'dts-title-row' },
              h('span', { className: 'dts-logo' }, h(IconSlidersTwoOutlineRegular, { size: 18 })),
              h('h2', { className: 'dts-title' }, t('settings.title')),
              h(Tag, { tone: data.enabled ? 'success' : 'danger' }, data.enabled ? t('settings.enabled') : t('settings.disabled'))),
            h('p', { className: 'dts-sub' }, t('settings.subtitle'))),
          h('div', { className: 'dts-actions' },
            h(Button, {
              variant: 'ghost',
              size: 'sm',
              icon: h(IconRefreshOutlineRegular, { size: 14 }),
              disabled: busy,
              onClick: () => { void reload() },
            }, t('common.refresh')),
            h(Button, {
              variant: data.enabled ? 'outline' : 'primary',
              size: 'md',
              className: data.enabled ? 'dts-btn-danger' : '',
              icon: h(data.enabled ? IconPauseOutlineRegular : IconPlayOutlineRegular, { size: 16 }),
              disabled: busy,
              onClick: openSwitch,
            }, data.enabled ? t('settings.disable') : t('settings.enable')))),
        h('div', { className: 'dts-tabbar' }, h(Tabs, { tab, onChange: (next) => { setTab(next); setNotice(null) }, t })),
        noticeNode,
        body,
        h(ConfirmDialog, {
          open: modalOpen,
          title: modalTitle,
          description: modalDescription,
          tone: modal === 'disable' ? 'warning' : undefined,
          confirmLabel: modalConfirmLabel,
          confirmVariant: 'primary',
          confirmClass: modal === 'disable' ? 'dts-btn-dangerFill' : '',
          busy,
          onCancel: () => { if (!busy) setModal(null) },
          onConfirm: confirmSwitch,
          t,
        }, modal === 'enable'
          ? h(Checkbox, {
            className: 'dts-check',
            checked: immediateEnable,
            disabled: busy,
            onChange: (next) => setImmediateEnable(next === true),
            label: t('settings.enable.immediate'),
          })
          : undefined))
    }

    function OverviewTab({ data, t }) {
      const tools = data.tools ?? []
      const editable = tools.filter(tool => tool.guidance !== true && tool.protected !== true).length
      const calls = sumCalls(data.stats?.totals)
      const last = data.lastRecount
      const rules = data.rules ?? {}
      const ruleMode = rules.mode === 'off' ? t('overview.ruleOff') : t('overview.ruleSuggest')
      const compactionEvery = Number.isInteger(rules.n) && rules.n > 0 ? rules.n : 0
      const turnEvery = Number.isInteger(rules.turnN) && rules.turnN > 0 ? rules.turnN : 0
      const rulesHint = compactionEvery > 0 && turnEvery > 0
        ? t('overview.rulesHintBoth', { n: compactionEvery, turns: turnEvery })
        : compactionEvery > 0
          ? t('overview.rulesHint', { n: compactionEvery })
          : turnEvery > 0
            ? t('overview.rulesHintTurns', { turns: turnEvery })
            : t('overview.rulesHintOff')
      const tiles = [
        { icon: IconSlidersTwoOutlineRegular, label: t('overview.tools'), value: String(tools.length), foot: t('overview.toolsHint', { n: editable }) },
        { icon: IconGaugeOutlineRegular, label: t('overview.calls'), value: String(calls), foot: t('overview.callsHint') },
        { icon: IconClockOutlineRegular, label: t('overview.recount'), value: last === null || last === undefined ? t('overview.never') : fmtTime(last.at), foot: last === null || last === undefined ? t('overview.recountNever') : t('overview.lastAt', { sessions: last.sessions ?? 0, calls: last.calls ?? 0, ms: last.ms ?? 0 }) },
        { icon: IconShieldOutlineRegular, label: t('overview.rules'), value: ruleMode, foot: rulesHint },
      ]
      return h('div', { className: 'dts-stack' },
        h('div', { className: 'dts-grid' },
          tiles.map((tile, index) => h('div', { key: String(index), className: 'dts-stat' },
            h('div', { className: 'dts-stat-head' },
              h('span', { className: 'dts-stat-icon' }, h(tile.icon, { size: 16 })),
              tile.label),
            h('div', { className: 'dts-stat-value' }, tile.value),
            h('div', { className: 'dts-stat-foot' }, tile.foot)))),
        h('p', { className: 'dts-hint' }, t('overview.navigation')))
    }

    function GlobalDefaultsCard({ data, t, busy, saveSettings }) {
      const defaults = data.defaults?.unlisted ?? 'resident'
      const dynamicDefault = data.dynamic?.default === true
      const allowModelStateDefault = data.defaults?.allowModelState === true
      return h('div', { className: 'dts-card' },
        h('div', { className: 'dts-card-head' },
          h('div', { className: 'dts-col' },
            h('h3', { className: 'dts-card-title' },
              h(IconSettingsOutlineRegular, { size: 16 }),
              t('scope.default')),
            h('p', { className: 'dts-card-desc' }, t('scope.hint'))),
          h(Tag, { tone: stateTone(defaults) }, t(stateLabelKey(defaults)))),
        h(InfoRow, {
          label: t('presets.defaultUnlisted'),
          hint: t('presets.defaultUnlistedHint'),
        }, h(ChoicePills, {
          value: defaults,
          options: stateOptions(t),
          disabled: busy,
          onChange: (next) => { void saveSettings({ unlisted: next }) },
          label: t('presets.defaultUnlisted'),
        })),
        h(InfoRow, {
          label: t('presets.dynamicDefault'),
          hint: dynamicDefault ? t('presets.dynamicDefault.on') : t('presets.dynamicDefault.off'),
        }, h(Switch, {
          label: t('presets.dynamicDefault'),
          checked: dynamicDefault,
          disabled: busy,
          onChange: (next) => { void saveSettings({ dynamicDefault: next === true }) },
        })),
        h(InfoRow, {
          label: t('presets.allowModelStateDefault'),
          hint: allowModelStateDefault ? t('presets.allowModelStateDefault.on') : t('presets.allowModelStateDefault.off'),
          last: true,
        }, h(Switch, {
          label: t('presets.allowModelStateDefault'),
          checked: allowModelStateDefault,
          disabled: busy,
          onChange: (next) => { void saveSettings({ allowModelStateDefault: next === true }) },
        })),
        h('p', { className: 'dts-hint' }, t('settings.note.newSessions')))
    }

    function PresetsTab({ data, t, report, reload, resolveText }) {
      const [scope, setScope] = useState(() => pickPresetIds(data)[0] ?? '')
      const [draft, setDraft] = useState({})
      const [query, setQuery] = useState('')
      const [onlyChanged, setOnlyChanged] = useState(false)
      const [busy, setBusy] = useState(false)
      const [confirm, setConfirm] = useState(null)
      const [sortBy, setSortBy] = useState('name')
      const [expanded, setExpanded] = useState({})

      const presetIds = useMemo(() => pickPresetIds(data), [data])
      const activeScope = presetIds.includes(scope) ? scope : (presetIds[0] ?? '')

      useEffect(() => { setDraft({}); setExpanded({}) }, [activeScope])

      const defaults = data.defaults?.unlisted ?? 'resident'
      const savedOverrides = activeScope === '' ? {} : (data.presets?.[activeScope] ?? {})
      const builtinDefaults = activeScope === '' ? {} : (data.presetToolDefaults?.[activeScope] ?? {})
      const allTools = data.tools ?? []
      // The host reports which tools the preset's own plugin composition provides
      // (and which tools the preset can actually see). Missing data falls back
      // conservatively: show every known tool as preset-native/resident.
      const nativeNames = data.presetTools?.[activeScope]
      const nativeSet = Array.isArray(nativeNames) ? new Set(nativeNames) : null
      const visibleNames = data.presetVisible?.[activeScope]
      const visibleSet = Array.isArray(visibleNames) ? new Set(visibleNames) : null
      const scopedTools = visibleSet === null ? allTools : allTools.filter(tool => visibleSet.has(tool.name))
      const fixed = scopedTools.filter(tool => tool.guidance === true || tool.protected === true)
      const editable = scopedTools.filter(tool => tool.guidance !== true && tool.protected !== true)
      const queryText = query.trim().toLowerCase()
      const callsOf = (tool) => data.stats?.totals?.[tool.name]?.calls ?? 0
      const isChanged = (tool) => draft[tool.name] !== undefined || savedOverrides[tool.name] !== undefined
      const rows = editable.filter((tool) => {
        if (queryText !== '' && !(tool.name.toLowerCase().includes(queryText) || String(tool.description ?? '').toLowerCase().includes(queryText))) return false
        if (onlyChanged && !isChanged(tool)) return false
        return true
      }).sort((left, right) => {
        if (sortBy === 'source') {
          return compareToolsBySource(left, right)
        } else if (sortBy === 'calls') {
          const delta = callsOf(right) - callsOf(left)
          if (delta !== 0) return delta
        } else if (sortBy === 'changed') {
          const leftChanged = isChanged(left)
          const rightChanged = isChanged(right)
          if (leftChanged !== rightChanged) return leftChanged ? -1 : 1
        }
        return left.name.localeCompare(right.name)
      })
      const presetRowInfo = (tool) => {
        const draftRaw = draft[tool.name]
        const draftDefined = draftRaw !== undefined
        const isNative = nativeSet === null ? null : nativeSet.has(tool.name)
        // A built-in per-preset default (e.g. plugin_manager in standard)
        // wins before the native/unlisted fallback; explicit overrides win
        // above it.
        const fallback = builtinDefaults[tool.name]
          ?? (isNative === false && tool.residentByDefault !== true ? defaults : 'resident')
        const saved = resolvePolicy(savedOverrides[tool.name], fallback)
        const state = draftDefined ? (draftRaw === null ? saved.state : rawState(draftRaw)) : saved.state
        return { draftRaw, draftDefined, isNative, saved, state }
      }
      const presetStateOf = (tool) => presetRowInfo(tool).state
      const toggleExpanded = (name) => setExpanded(previous => ({ ...previous, [name]: previous[name] !== true }))
      const chooseScope = (next) => {
        if (next === activeScope) return
        setScope(next)
        setDraft({})
        setExpanded({})
      }
      const sortOptions = [
        { value: 'name', label: t('sort.name') },
        { value: 'source', label: t('sort.source') },
        { value: 'calls', label: t('sort.calls') },
        { value: 'changed', label: t('sort.changed') },
      ]

      const saveSettings = async (body, message) => {
        setBusy(true)
        try {
          await api('/settings', { method: 'POST', body })
          await reload()
          report('success', message ?? t('common.saved'))
          return true
        } catch (err) {
          report('error', err.message)
          return false
        } finally {
          setBusy(false)
        }
      }

      if (presetIds.length === 0) {
        return h('div', { className: 'dts-stack' },
          h(GlobalDefaultsCard, { data, t, busy, saveSettings }),
          h('div', { className: 'dts-card' },
            h('div', { className: 'dts-empty' },
              h(IconInfoOutlineRegular, { size: 16 }),
              t('presets.noPresets')),
            h('p', { className: 'dts-hint' }, t('settings.excludedNote'))))
      }

      const saveDraft = async () => {
        if (activeScope === '' || Object.keys(draft).length === 0) return
        const ok = await saveSettings({ preset: activeScope, tools: draft })
        if (ok) setDraft({})
      }

      const resetPreset = async () => {
        const tools = {}
        for (const tool of allTools) tools[tool.name] = null
        setConfirm(null)
        const ok = await saveSettings({ preset: activeScope, tools }, t('common.saved'))
        if (ok) setDraft({})
      }

      const applyLive = async () => {
        const patch = {}
        for (const [name, value] of Object.entries(savedOverrides)) {
          if (value !== null && value !== undefined) patch[name] = value
        }
        setConfirm(null)
        if (Object.keys(patch).length === 0) return
        setBusy(true)
        try {
          await api('/apply-all', { method: 'POST', body: { preset: activeScope, tools: patch } })
          report('success', t('common.saved'))
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const dynamicForPreset = data.dynamic?.presets?.[activeScope]
      const presetMeta = (data.availablePresets ?? []).find(preset => preset.id === activeScope)
      const overrideCount = Object.keys(savedOverrides).length
      const draftCount = Object.keys(draft).length

      const setGroupDraft = (group, state) => {
        setDraft((previous) => {
          const next = { ...previous }
          for (const tool of group.tools) next[tool.name] = state
          return next
        })
      }

      const rowFor = (tool) => {
        const { draftRaw, draftDefined, isNative, saved, state } = presetRowInfo(tool)
        const calls = data.stats?.totals?.[tool.name]?.calls ?? 0
        const inheritedNow = draftDefined ? draftRaw === null : saved.inherited
        const showFollow = draftDefined ? draftRaw !== null : !saved.inherited
        const setTool = (nextState) => {
          setDraft((previous) => {
            const next = { ...previous }
            next[tool.name] = nextState
            return next
          })
        }
        const followDefault = () => {
          setDraft(previous => ({ ...previous, [tool.name]: null }))
        }
        return h('div', { key: tool.name, className: 'dts-tool-row' },
          h('div', { className: 'dts-tool-main' },
            h('div', { className: 'dts-tool-name-row' },
              h(ToolName, {
                tool,
                expanded: expanded[tool.name] === true,
                onToggle: () => toggleExpanded(tool.name),
                t,
              }),
              isNative === null ? null : h(Tag, { tone: isNative ? 'neutral' : 'quiet' }, t(isNative ? 'presets.native' : 'presets.outside')),
              inheritedNow ? h(Tag, { tone: 'quiet' }, t('presets.inherit')) : null,
              calls > 0 ? h(Tag, { tone: 'quiet' }, t('presets.callsTag', { n: calls })) : null),
            expanded[tool.name] === true && String(tool.description ?? '').trim() !== ''
              ? h('div', { className: 'dts-tool-desc-open' }, tool.description)
              : null),
          h('div', { className: 'dts-tool-side' },
            h(Button, {
              className: 'dts-restore',
              variant: 'ghost',
              size: 'sm',
              icon: h(IconRefreshOutlineRegular, { size: 14 }),
              disabled: busy || !showFollow,
              title: t('presets.followDefault'),
              'aria-label': t('presets.followDefault'),
              onClick: followDefault,
            }),
            h(ChoicePills, {
              value: state,
              options: stateOptions(t),
              disabled: busy,
              onChange: setTool,
              label: t('presets.col.state') + ' ' + tool.name,
            })))
      }

      const sourceGroups = sortBy === 'source' ? groupToolsBySource(rows) : null
      const renderedRows = rows.length === 0
        ? h('div', { className: 'dts-empty' },
          h(IconInfoOutlineRegular, { size: 16 }),
          onlyChanged ? t('presets.noChanged') : t('presets.noTools'))
        : sourceGroups !== null
          ? h('div', { className: 'dts-tool-list' },
            sourceGroups.map((group) => {
              const collapsed = expanded[sourceGroupCollapseKey(group.key)] === true
              const states = group.tools.map(presetStateOf)
              const uniform = states.length > 0 && states.every(value => value === states[0]) ? states[0] : undefined
              const label = sourceLabelOf(t, group.sample, resolveText)
              return h('div', { key: group.key, className: 'dts-source-group' },
                h(SourceGroupHeader, {
                  label,
                  official: group.sample?.official === true,
                  experimental: group.sample?.experimental === true,
                  count: group.tools.length,
                  collapsed,
                  onToggle: () => toggleExpanded(sourceGroupCollapseKey(group.key)),
                  uniform,
                  onUniform: (next) => setGroupDraft(group, next),
                  disabled: busy,
                  t,
                }),
                collapsed ? null : h('div', { className: 'dts-source-body' }, group.tools.map(rowFor)))
            }))
          : h('div', { className: 'dts-tool-list' }, rows.map(rowFor))

      const headerCard = h('div', { className: 'dts-card' },
        h('div', { className: 'dts-card-head' },
          h('div', { className: 'dts-col' },
            h('h3', { className: 'dts-card-title' },
              h(IconAgentPresetOutlineRegular, { size: 16 }),
              h('span', null, t('presets.titleLabel')),
              h(MenuSelect, {
                variant: 'title',
                value: activeScope,
                options: presetIds.map(id => ({ value: id, label: id })),
                onChange: chooseScope,
                label: t('presets.selectAria'),
              })),
            presetMeta?.description ? h('p', { className: 'dts-card-desc' }, presetMeta.description) : null),
          h(Tag, { tone: overrideCount > 0 ? 'info' : 'outline' },
            overrideCount > 0 ? t('presets.overrideCount', { n: overrideCount }) : t('presets.noOverride'))),
        h(InfoRow, {
          label: t('presets.dynamicOverride'),
          hint: t('presets.dynamicNote'),
          last: true,
        }, h(ChoicePills, {
          value: dynamicForPreset === true ? 'on' : (dynamicForPreset === false ? 'off' : 'follow'),
          options: [
            { value: 'follow', label: t('presets.followGlobal') },
            { value: 'on', label: t('presets.on') },
            { value: 'off', label: t('presets.off') },
          ],
          disabled: busy,
          onChange: (next) => { void saveSettings({ dynamicPresets: { [activeScope]: next === 'follow' ? null : next === 'on' } }) },
          label: t('presets.dynamicOverride'),
        })),
        h('p', { className: 'dts-hint' }, t('settings.excludedNote')))

      const presetPanel = h('div', { className: 'dts-stack' },
        h(GlobalDefaultsCard, { data, t, busy, saveSettings }),
        headerCard,
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('h3', { className: 'dts-card-title' }, t('presets.matrix')),
            draftCount > 0 ? h(Tag, { tone: 'info' }, t('presets.pendingDraft', { n: draftCount })) : null),
          h('div', { className: 'dts-toolbar' },
            h(Input, {
              className: 'dts-search',
              icon: h(IconSearchOutlineRegular, { size: 14 }),
              placeholder: t('common.search'),
              'aria-label': t('common.search'),
              value: query,
              onChange: (event) => setQuery(event.currentTarget.value),
            }),
            h(SortSelect, { value: sortBy, options: sortOptions, onChange: setSortBy, t }),
            h(Checkbox, {
              className: 'dts-check',
              checked: onlyChanged,
              onChange: (next) => setOnlyChanged(next === true),
              label: t('presets.onlyChanged'),
            })),
          fixed.length > 0 ? h('p', { className: 'dts-hint' }, t('presets.fixed', { names: fixed.map(tool => tool.name).join(', ') })) : null,
          nativeSet !== null ? h('p', { className: 'dts-hint' }, t('presets.nativeNote', { state: t(stateLabelKey(defaults)) })) : null,
          renderedRows,
          h('div', { className: 'dts-divider' }),
          h('div', { className: 'dts-actions', style: { justifyContent: 'space-between' } },
            h('div', { className: 'dts-actions' },
              h(Button, {
                variant: 'primary',
                size: 'sm',
                icon: h(IconSaveOutlineRegular, { size: 14 }),
                disabled: busy || draftCount === 0,
                onClick: () => { void saveDraft() },
              }, t('presets.save')),
              h(Button, {
                variant: 'ghost',
                size: 'sm',
                disabled: busy || draftCount === 0,
                onClick: () => setDraft({}),
              }, t('common.discard'))),
            h('div', { className: 'dts-actions' },
              h(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: busy || (overrideCount === 0 && draftCount === 0),
                onClick: () => setConfirm('reset'),
              }, t('presets.reset')),
              h(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: busy || overrideCount === 0,
                onClick: () => setConfirm('live'),
              }, t('presets.applyLive'))))))

      const resetOpen = confirm === 'reset'
      return h('div', { className: 'dts-stack' },
        presetPanel,
        h(ConfirmDialog, {
          open: confirm === 'reset' || confirm === 'live',
          title: resetOpen ? t('presets.reset') : t('presets.applyLive'),
          description: resetOpen ? t('presets.resetBody') : t('presets.applyLiveBody'),
          tone: resetOpen ? 'warning' : undefined,
          confirmLabel: t('common.confirm'),
          confirmVariant: 'primary',
          confirmClass: resetOpen ? 'dts-btn-dangerFill' : '',
          busy,
          onCancel: () => setConfirm(null),
          onConfirm: resetOpen ? resetPreset : applyLive,
          t,
        }))
    }

    function RulesTab({ data, t, report, reload }) {
      const initial = data.rules ?? {}
      const [mode, setMode] = useState(initial.mode === 'off' ? 'off' : 'suggest')
      const [n, setN] = useState(String(initial.n ?? 3))
      const [turnN, setTurnN] = useState(String(initial.turnN ?? 0))
      const [minCalls, setMinCalls] = useState(String(initial.minCalls ?? 5))
      const [windowDays, setWindowDays] = useState(String(initial.windowDays ?? 7))
      const [idleDays, setIdleDays] = useState(String(initial.idleDays ?? 30))
      const [busy, setBusy] = useState(false)

      const save = async () => {
        const values = { n: Number(n), turnN: Number(turnN), minCalls: Number(minCalls), windowDays: Number(windowDays), idleDays: Number(idleDays) }
        const triggersValid = [values.n, values.turnN].every(value => Number.isInteger(value) && value >= 0)
          && (values.n > 0 || values.turnN > 0)
        const thresholdsValid = [values.minCalls, values.windowDays, values.idleDays]
          .every(value => Number.isInteger(value) && value > 0)
        if (!triggersValid || !thresholdsValid) {
          report('error', t('rules.invalid'))
          return
        }
        setBusy(true)
        try {
          await api('/settings', { method: 'POST', body: { rules: { mode, ...values } } })
          await reload()
          report('success', t('common.saved'))
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const field = (key, label, hint, value, onChange, min = 1) => h(InfoRow, { key, label, hint },
        h(Input, {
          className: 'dts-field-input',
          type: 'number',
          min,
          step: 1,
          value,
          disabled: busy,
          'aria-label': label,
          onChange: (event) => onChange(event.currentTarget.value),
        }))

      return h('div', { className: 'dts-stack' },
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' }, t('rules.title')),
              h('p', { className: 'dts-card-desc' }, t('rules.note')))),
          h(InfoRow, {
            label: t('rules.mode'),
            last: true,
          }, h(ChoicePills, {
            value: mode,
            options: [
              { value: 'off', label: t('rules.mode.off') },
              { value: 'suggest', label: t('rules.mode.suggest') },
            ],
            disabled: busy,
            onChange: setMode,
            label: t('rules.mode'),
          })),
          h('div', { className: 'dts-divider' }),
          h('div', { className: 'dts-section-title' }, t('rules.group.triggers')),
          field('n', t('rules.every'), t('rules.everyHint'), n, setN, 0),
          field('turnN', t('rules.everyTurns'), t('rules.everyTurnsHint'), turnN, setTurnN, 0),
          h('div', { className: 'dts-section-title' }, t('rules.group.thresholds')),
          field('window', t('rules.windowDays'), t('rules.windowHint'), windowDays, setWindowDays),
          field('min', t('rules.minCallsShort'), t('rules.minCalls', { d: windowDays }), minCalls, setMinCalls),
          field('idle', t('rules.idleDays'), t('rules.idle', { d: idleDays }), idleDays, setIdleDays),
          h('div', { className: 'dts-actions' },
            h(Button, {
              variant: 'primary',
              size: 'sm',
              icon: h(IconSaveOutlineRegular, { size: 14 }),
              disabled: busy,
              onClick: () => { void save() },
            }, t('rules.save')))))
    }

    function DataTab({ data, t, report, reload }) {
      const recount = data.recount ?? {}
      const [rebuild, setRebuild] = useState(recount.rebuildCompactCount !== false)
      const [onStart, setOnStart] = useState(recount.onStart !== false)
      const [busy, setBusy] = useState(false)

      const top = useMemo(() => Object.entries(data.stats?.totals ?? {})
        .map(([name, row]) => ({ name, calls: Number(row?.calls) || 0 }))
        .sort((left, right) => right.calls - left.calls)
        .slice(0, 12), [data])
      const maxCalls = top.length > 0 ? top[0].calls : 0

      const saveSettings = async () => {
        setBusy(true)
        try {
          await api('/settings', { method: 'POST', body: { recount: { rebuildCompactCount: rebuild, onStart } } })
          await reload()
          report('success', t('common.saved'))
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const recountNow = async () => {
        setBusy(true)
        try {
          const result = await api('/recount', { method: 'POST', body: { scope: 'all', rebuildCompactCount: rebuild } })
          report('success', t('overview.recountDone', { sessions: result.recount?.sessions ?? 0, ms: result.recount?.ms ?? 0 }))
          await reload()
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const last = data.lastRecount
      return h('div', { className: 'dts-stack' },
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' }, t('data.stats')),
              h('p', { className: 'dts-card-desc' }, t('data.statsDesc')))),
          top.length === 0
            ? h('div', { className: 'dts-empty' },
              h(IconInfoOutlineRegular, { size: 16 }),
              t('data.noStats'))
            : h('div', null,
              top.map((row) => h('div', { key: row.name, className: 'dts-bar-row' },
                h('span', { className: 'dts-bar-name', title: row.name }, row.name),
                h('div', { className: 'dts-bar-track' },
                  h('div', {
                    className: 'dts-bar-fill',
                    style: { width: maxCalls > 0 ? String(Math.max(2, Math.round(row.calls / maxCalls * 100))) + '%' : '0%' },
                  })),
                h('span', { className: 'dts-bar-count' }, String(row.calls)))))),
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' },
                h(IconDataOutlineRegular, { size: 16 }),
                t('data.recount')),
              h('p', { className: 'dts-card-desc' }, t('data.wait')))),
          h(InfoRow, {
            label: t('data.rebuildCompactCount'),
            hint: t('data.rebuildCompactCountHint'),
          }, h(Switch, {
            label: t('data.rebuildCompactCount'),
            checked: rebuild,
            disabled: busy,
            onChange: (next) => setRebuild(next === true),
          })),
          h(InfoRow, {
            label: t('data.onStart'),
            hint: t('data.onStartHint'),
            last: true,
          }, h(Switch, {
            label: t('data.onStart'),
            checked: onStart,
            disabled: busy,
            onChange: (next) => setOnStart(next === true),
          })),
          last !== null && last !== undefined
            ? h('p', { className: 'dts-hint' }, t('overview.lastAt', { sessions: last.sessions ?? 0, calls: last.calls ?? 0, ms: last.ms ?? 0 }))
            : null,
          h('div', { className: 'dts-actions' },
            h(Button, {
              variant: 'outline',
              size: 'sm',
              icon: h(IconSaveOutlineRegular, { size: 14 }),
              disabled: busy,
              onClick: () => { void saveSettings() },
            }, t('data.saveSettings')),
            h(Button, {
              variant: 'primary',
              size: 'sm',
              icon: h(IconRefreshOutlineRegular, { size: 14 }),
              disabled: busy,
              onClick: () => { void recountNow() },
            }, busy ? t('overview.recounting') : t('overview.recountNow')))))
    }

    /* ----------------------------------------------------------- session view */

    function SessionMcpCard({ data, sessionId, t, onUpdated, onReload }) {
      const [limit, setLimit] = useState(() => (typeof data?.loadLimit === 'number' ? String(data.loadLimit) : ''))
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      useEffect(() => {
        if (typeof data?.loadLimit === 'number') setLimit(String(data.loadLimit))
      }, [data?.loadLimit])
      const servers = Array.isArray(data?.mcpServers) ? data.mcpServers : []
      const hasLimit = typeof data?.loadLimit === 'number'
      const post = async (body, message) => {
        setBusy(true)
        try {
          const updated = await api('/mcp-apply', {
            method: 'POST',
            body: { session: sessionId, ...body },
          })
          onUpdated(updated)
          setNotice({ kind: 'success', message })
        } catch (err) {
          setNotice({ kind: 'error', message: err.message })
        } finally {
          setBusy(false)
        }
      }
      if (servers.length === 0 && !hasLimit) return null
      const saveLimit = () => {
        const value = Number(limit)
        if (!Number.isInteger(value) || value < 1) {
          setNotice({ kind: 'error', message: t('session.mcp.loadLimitInvalid') })
          return
        }
        void post({ loadLimit: value }, t('session.mcp.applied'))
      }
      const useGlobalDefault = () => { void post({ loadLimit: null }, t('session.mcp.applied')) }
      const noticeNode = notice === null
        ? null
        : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
          notice.message !== '' ? notice.message : t('session.mcp.applied'))
      return h('div', { className: 'dts-card' },
        h('div', { className: 'dts-card-head' },
          h('div', { className: 'dts-col' },
            h('h3', { className: 'dts-card-title' },
              h(IconSettingsOutlineRegular, { size: 16 }),
              t('session.mcp.title')),
            servers.length === 0
              ? null
              : h('p', { className: 'dts-card-desc' }, t('session.mcp.offHint'))),
          h(Button, {
            variant: 'ghost',
            size: 'sm',
            icon: h(IconRefreshOutlineRegular, { size: 14 }),
            disabled: busy,
            onClick: () => { if (typeof onReload === 'function') void onReload() },
          }, t('session.mcp.refresh'))),
        noticeNode,
        hasLimit
          ? h(InfoRow, {
            label: t('session.mcp.loadLimit'),
            hint: t('session.mcp.loadLimitHint', { n: data.loadLimit }),
            last: servers.length === 0,
          }, h('div', { className: 'dts-mcp-row' },
            h(Tag, { tone: data.loadLimitOverride === true ? 'info' : 'quiet' },
              t(data.loadLimitOverride === true ? 'session.mcp.loadLimitOverride' : 'session.mcp.loadLimitGlobal')),
            h(Input, {
              className: 'dts-field-input',
              type: 'number',
              min: 1,
              'aria-label': t('session.mcp.loadLimit'),
              value: limit,
              disabled: busy,
              onChange: (event) => setLimit(event.currentTarget.value),
            }),
            h(Button, {
              variant: 'primary',
              size: 'sm',
              disabled: busy,
              onClick: saveLimit,
            }, t('session.mcp.loadLimitSave')),
            data.loadLimitOverride === true
              ? h(Button, {
                variant: 'ghost',
                size: 'sm',
                disabled: busy,
                onClick: useGlobalDefault,
              }, t('session.mcp.loadLimitUseGlobal'))
              : null))
          : null,
        servers.length === 0
          ? h('div', { className: 'dts-mcp-empty-note' },
            h(IconInfoOutlineRegular, { size: 16 }),
            h('div', { className: 'dts-mcp-empty-main' },
              h('span', { className: 'dts-label' }, t('session.mcp.empty')),
              h('p', { className: 'dts-hint' }, t('session.mcp.emptyHint'))))
          : h('div', { className: 'dts-mcp-grid' }, servers.map(server => {
            const current = server?.session ?? null
            const checked = current !== null && current.target === 'on'
            const targetLabel = current === null
              ? t('session.mcp.target.none')
              : current.target === 'on'
                ? t('session.mcp.target.on')
                : current.pendingOff === true
                  ? t('session.mcp.target.pendingOff')
                  : t('session.mcp.target.off')
            const targetTone = current === null
              ? 'neutral'
              : current.target === 'on'
                ? 'success'
                : current.pendingOff === true
                  ? 'warning'
                  : 'neutral'
            const statusState = mcpStatusStateOf(server)
            return h('div', { key: server.name, className: 'dts-mcp-server' },
              h('div', { className: 'dts-mcp-head' },
                h('div', { className: 'dts-col' },
                  h('div', { className: 'dts-tool-name-row' },
                    h('span', { className: 'dts-mcp-name' }, server.name),
                    h(Tag, { tone: targetTone }, targetLabel),
                    mcpStatusVisible(server, statusState)
                      ? h(Tag, { tone: mcpStatusToneOf(statusState) }, mcpStatusLabelOf(t, statusState))
                      : null,
                    server.paused === true ? h(Tag, { tone: 'warning' }, t('mcp.state.paused')) : null,
                    server.enabled === false ? h(Tag, { tone: 'danger' }, t('mcp.state.disabled')) : null),
                  h('div', { className: 'dts-meta' },
                    h(Tag, { tone: 'quiet' }, t('session.mcp.counts', {
                      active: server.activeCount ?? 0,
                      loaded: server.loadedCount ?? 0,
                      tools: server.toolCount ?? 0,
                    })),
                    h(Tag, { tone: 'quiet' }, t('mcp.consumerCount', { n: server.consumerCount ?? 0 }))))),
              server.paused === true ? h('p', { className: 'dts-hint' }, t('session.mcp.paused')) : null,
              h('div', { className: 'dts-mcp-row' },
                h('span', { className: 'dts-mcp-switch-label' }, t('session.mcp.loadShort')),
                h(Switch, {
                  label: t('session.mcp.loadLabel'),
                  checked,
                  disabled: busy,
                  onChange: (next) => {
                    void post({ server: server.name, target: next === true ? 'on' : 'off' }, t('session.mcp.applied'))
                  },
                })))
          })))
    }

    function ToolboxView(props) {
      const t = makeT(props)
      const resolveText = typeof props?.resolveText === 'function' ? props.resolveText : undefined
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [query, setQuery] = useState('')
      const [group, setGroup] = useState('all')
      const [onlyUsed, setOnlyUsed] = useState(false)
      const [fixedOpen, setFixedOpen] = useState(false)
      const [ignored, setIgnored] = useState({})
      const [busy, setBusy] = useState(false)
      const [modal, setModal] = useState(null)
      const [notice, setNotice] = useState(null)
      const [resetImmediate, setResetImmediate] = useState(false)
      const [sortBy, setSortBy] = useState('name')
      const [expanded, setExpanded] = useState({})
      const [view, setView] = useState('tools')
      const chooseView = (next) => {
        const value = next === 'mcp' ? 'mcp' : 'tools'
        setView(value)
        if (typeof document !== 'undefined') {
          const page = document.querySelector('.dts-page')
          if (page !== null) page.scrollTop = 0
        }
      }

      const reload = useCallback(async () => {
        if (sessionId === '') {
          setError(new Error('session id unavailable'))
          setLoading(false)
          return
        }
        try {
          const next = await api('/state.json?session=' + encodeURIComponent(sessionId))
          setData(next)
          setError(null)
        } catch (err) {
          setError(err)
        } finally {
          setLoading(false)
        }
      }, [sessionId])

      useEffect(() => { void reload() }, [reload])

      if (loading) {
        return h('div', { className: 'dts-page' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h('div', { className: 'dts-loading' },
              h(StateDot, { state: 'ongoing', size: 16 }),
              t('session.loading'))))
      }

      if (data === null) {
        return h('div', { className: 'dts-page' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h(Notice, { kind: 'error' }, t('session.unavailable') + (error !== null ? '（' + error.message + '）' : '')),
            h('div', null,
              h(Button, {
                variant: 'outline',
                size: 'sm',
                icon: h(IconRefreshOutlineRegular, { size: 14 }),
                onClick: () => { setLoading(true); void reload() },
              }, t('common.retry')))))
      }

      const managed = data.managed !== false
      const showMcp = managed && view === 'mcp'
      const tools = Array.isArray(data.tools) ? data.tools : []
      const fixed = tools.filter(tool => tool.guidance === true || tool.protected === true)
      const editable = tools.filter(tool => tool.guidance !== true && tool.protected !== true)
      const q = query.trim().toLowerCase()
      const weekOf = (name) => data.trend?.[name]?.week ?? data.stats?.tools?.[name]?.calls ?? 0
      const used = (name) => (data.stats?.tools?.[name]?.calls ?? 0) > 0

      const header = h('div', { className: 'dts-header' },
        h('div', { className: 'dts-hero-main' },
          h('div', { className: 'dts-title-row' },
            h('span', { className: 'dts-logo' }, h(IconSlidersTwoOutlineRegular, { size: 18 })),
            h('h2', { className: 'dts-title' }, t('session.title')),
            managed
              ? h(MenuSelect, {
                variant: 'title',
                value: view,
                options: [
                  { value: 'tools', label: t('session.view.tools') },
                  { value: 'mcp', label: t('session.view.mcp') },
                ],
                onChange: chooseView,
                label: t('session.view.label'),
              })
              : null,
            !managed ? h(Tag, { tone: 'outline' }, t('session.tag.special')) : null),
          h('div', { className: 'dts-meta' },
            h(Tag, { tone: 'outline' }, t('session.preset', { preset: data.preset ?? '—' })),
            managed
              ? h('span', { className: 'dts-dynamic-field' },
                h('span', { className: 'dts-dynamic-label' }, data.dynamic === true ? t('session.dynamicOn') : t('session.dynamicOff')),
                h(Switch, {
                  label: t('session.dynamicSwitch'),
                  checked: data.dynamic === true,
                  disabled: busy || data.enabled === false,
                  onChange: (next) => { void toggleDynamic(next === true) },
                }))
              : h(Tag, { tone: 'neutral' }, data.dynamic === true ? t('session.dynamicOn') : t('session.dynamicOff')),
            h(Tag, { tone: 'neutral' }, data.mode === 'custom' ? t('session.mode.custom') : t('session.mode.follow')),
            h(Tag, { tone: 'quiet' }, t('session.compactions', { n: data.compactCount ?? 0 })),
            h(Tag, { tone: 'quiet' }, t('session.turns', { n: data.turnCount ?? 0 })))),
        h('div', { className: 'dts-actions' },
          h(Button, {
            variant: 'outline',
            size: 'sm',
            icon: h(IconRefreshOutlineRegular, { size: 14 }),
            disabled: busy,
            onClick: () => { void reload() },
          }, t('common.refresh')),
          managed
            ? h(Button, {
              variant: 'outline',
              size: 'sm',
              icon: h(IconCompactOutlineRegular, { size: 14 }),
              disabled: busy,
              onClick: () => { setResetImmediate(false); setModal({ kind: 'reset' }) },
            }, t('session.reset'))
            : null))

      if (!managed) {
        return h('div', { className: 'dts-page' },
          h(StyleTag),
          header,
          h('div', { className: 'dts-card' },
            h('h3', { className: 'dts-card-title' },
              h(IconInfoOutlineRegular, { size: 16 }),
              t('session.special.title')),
            h('p', { className: 'dts-card-desc' }, t('session.special.body', { preset: data.preset ?? '—' }))))
      }

      const toggleExpanded = (name) => setExpanded(previous => ({ ...previous, [name]: previous[name] !== true }))
      const compareTools = (left, right) => {
        if (sortBy === 'source') {
          return compareToolsBySource(left, right)
        } else if (sortBy === 'calls') {
          const delta = weekOf(right.name) - weekOf(left.name)
          if (delta !== 0) return delta
        } else if (sortBy === 'state') {
          const rank = { resident: 0, 'on-demand': 1, off: 2 }
          const delta = (rank[left.state] ?? 3) - (rank[right.state] ?? 3)
          if (delta !== 0) return delta
        }
        return left.name.localeCompare(right.name)
      }
      const sortOptions = [
        { value: 'name', label: t('sort.name') },
        { value: 'source', label: t('sort.source') },
        { value: 'calls', label: t('sort.calls') },
        { value: 'state', label: t('sort.state') },
      ]
      const fixedSorted = [...fixed].sort(compareTools)

      const filtered = editable.filter(tool => {
        if (q !== '' && !(tool.name.toLowerCase().includes(q) || String(tool.description ?? '').toLowerCase().includes(q))) return false
        if (group !== 'all' && tool.state !== group) return false
        if (onlyUsed && !used(tool.name)) return false
        return true
      }).sort(compareTools)

      const report = (kind, message) => setNotice({ kind, message: message ?? '' })

      const apply = async (extra, { message } = {}) => {
        const body = { session: sessionId, ...(extra ?? {}) }
        setBusy(true)
        try {
          const next = await api('/apply', { method: 'POST', body })
          setData(next)
          setError(null)
          if (message !== undefined) report('success', message)
          setModal(null)
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const applyTools = (tools) => {
        if (tools === null || typeof tools !== 'object' || Object.keys(tools).length === 0) return
        // Each edit is written immediately: the next model step must see the
        // final selection without a separate "Apply" click.
        setNotice(null)
        void apply({ tools })
      }

      const undo = (name) => {
        if (typeof name !== 'string' || name === '') return
        setNotice(null)
        void apply({ undo: [name] }, { message: t('session.undone') })
      }

      const toggleAllowModelState = async (next) => {
        setBusy(true)
        try {
          const updated = await api('/model-state', {
            method: 'POST',
            body: { session: sessionId, allowModelState: next === true },
          })
          setData(updated)
          setError(null)
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const toggleDynamic = async (next) => {
        setBusy(true)
        try {
          const updated = await api('/dynamic', {
            method: 'POST',
            body: { session: sessionId, dynamic: next === true },
          })
          setData(updated)
          setError(null)
        } catch (err) {
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const suggestions = (data.suggestions?.items ?? []).filter(item =>
        ignored[item.tool + ':' + item.rule] !== true
        && tools.find(tool => tool.name === item.tool)?.state !== item.to)

      const chips = [
        ['all', 'session.filter.all'],
        ['resident', 'session.filter.resident'],
        ['on-demand', 'session.filter.ondemand'],
        ['off', 'session.filter.off'],
      ]

      const rowFor = (tool) => {
        const state = tool.state
        const pending = tool.pendingHide === true
        const pendingLoad = tool.pendingLoad === true
        const pendingNextRemove = tool.pendingNextRemove === true
        const undoable = pending || pendingLoad || pendingNextRemove
        const targetVisible = state === 'resident' || (state === 'on-demand' && tool.loaded === true)
        return h('div', { key: tool.name, className: 'dts-tool-row' },
          h('div', { className: 'dts-tool-main' },
            h('div', { className: 'dts-tool-name-row' },
              h(ToolName, {
                tool,
                expanded: expanded[tool.name] === true,
                onToggle: () => toggleExpanded(tool.name),
                t,
              }),
              tool.native === true ? h(Tag, { tone: 'neutral' }, t('presets.native'))
                : tool.native === false ? h(Tag, { tone: 'quiet' }, t('presets.outside')) : null,
              // Pending states describe the difference between the setting and
              // the actual request header. A tool waiting for compaction is not
              // "not loaded" yet; only a settled hidden tool gets that tag.
              // "loaded" is the on-demand loaded setting. A pending load is
              // shown as "next send" instead; after compaction reset no
              // pending flag is shown, and the tool still reads as loaded.
              state === 'on-demand' && tool.loaded === true && !undoable
                ? h(Tag, { tone: 'success' }, t('session.loaded')) : null,
              state === 'on-demand' && !targetVisible && !pending && !pendingNextRemove
                ? h(Tag, { tone: 'neutral' }, t('session.notLoaded')) : null,
              pending ? h(Tag, { tone: 'warning' }, t('session.pendingHide')) : null,
              pendingNextRemove ? h(Tag, { tone: 'warning' }, t('session.pendingNextRemove')) : null,
              pendingLoad ? h(Tag, { tone: 'info' }, t('session.pendingLoad')) : null,
              undoable
                ? h('button', {
                  type: 'button',
                  className: 'dts-undo',
                  disabled: busy,
                  title: t('session.undoHint'),
                  'aria-label': t('session.undo') + ' ' + tool.name,
                  onClick: () => undo(tool.name),
                }, t('session.undo')) : null,
              h('span', { title: t('session.weekHint') },
                h(Tag, { tone: 'quiet' }, t('session.week', { n: weekOf(tool.name) })))), 
            expanded[tool.name] === true && String(tool.description ?? '').trim() !== ''
              ? h('div', { className: 'dts-tool-desc-open' }, tool.description)
              : null),
          h('div', { className: 'dts-tool-side' },
            h(ChoicePills, {
              value: state,
              options: stateOptions(t),
              disabled: busy,
              onChange: (next) => applyTools({ [tool.name]: next }),
              label: t('session.stateOf', { tool: tool.name }),
            })))
      }

      const setGroupState = (group, state) => {
        const patch = {}
        for (const tool of group.tools) patch[tool.name] = state
        applyTools(patch)
      }
      const sourceGroups = sortBy === 'source' ? groupToolsBySource(filtered) : null
      const renderedFiltered = sourceGroups !== null
        ? h('div', { className: 'dts-tool-list' },
          sourceGroups.map((group) => {
            const collapsed = expanded[sourceGroupCollapseKey(group.key)] === true
            const states = group.tools.map(tool => tool.state)
            const uniform = states.length > 0 && states.every(value => value === states[0]) ? states[0] : undefined
            const label = sourceLabelOf(t, group.sample, resolveText)
            return h('div', { key: group.key, className: 'dts-source-group' },
              h(SourceGroupHeader, {
                label,
                official: group.sample?.official === true,
                experimental: group.sample?.experimental === true,
                count: group.tools.length,
                collapsed,
                onToggle: () => toggleExpanded(sourceGroupCollapseKey(group.key)),
                uniform,
                onUniform: (next) => setGroupState(group, next),
                disabled: busy,
                t,
              }),
              collapsed ? null : h('div', { className: 'dts-source-body' }, group.tools.map(rowFor)))
          }))
        : h('div', { className: 'dts-tool-list' }, filtered.map(rowFor))

      const stateForSuggestion = (value) => t(stateLabelKey(value))

      const pending = data.pendingRemovals ?? []
      const pendingModalOpen = modal !== null && modal.kind === 'pending'
      const resetModalOpen = modal !== null && modal.kind === 'reset'

      const noticeNode = error !== null
        ? h(Notice, { kind: 'error' }, t('common.error') + (error.message !== undefined ? '：' + error.message : ''))
        : notice === null
          ? null
          : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
            notice.kind === 'error'
              ? (notice.message !== '' ? notice.message : t('common.error'))
              : (notice.message !== '' ? notice.message : t('session.applied')))

      return h('div', { className: 'dts-page' },
        h(StyleTag),
        header,
        noticeNode,
        data.enabled === false ? h(Notice, { kind: 'info' }, t('session.disabledNote')) : null,
        data.enabled !== false && data.dynamic === false ? h(Notice, { kind: 'info' }, t('session.dynamicOffNote')) : null,
        !showMcp && pending.length > 0
          ? h('div', { className: 'dts-pending' },
            h('div', { className: 'dts-pending-main' },
              h(IconWarningOutlineRegular, { size: 18, className: 'dts-pending-icon' }),
              h('div', null,
                h('p', { className: 'dts-pending-title' }, t('session.pending.title', { n: pending.length })),
                h('p', { className: 'dts-hint' }, t('session.pending.body', { names: pending.join(', ') })))),
            h(Button, {
              variant: 'outline',
              size: 'sm',
              className: 'dts-btn-danger',
              disabled: busy,
              onClick: () => setModal({ kind: 'pending' }),
            }, t('session.pending.applyNow')))
          : null,
        !showMcp && suggestions.length > 0
          ? h('div', { className: 'dts-card' },
            h('div', { className: 'dts-card-head' },
              h('div', { className: 'dts-col' },
                h('h3', { className: 'dts-card-title' },
                  h(IconSparkleRegular, { size: 16 }),
                  t('session.suggest')),
                h('p', { className: 'dts-card-desc' }, t('session.suggest.note')))),
            suggestions.map((item) => h('div', { key: item.tool + ':' + item.rule, className: 'dts-row' },
              h('div', { className: 'dts-col' },
                h('div', { className: 'dts-tool-name-row' },
                  h('span', { className: 'dts-tool-name' }, item.tool),
                  h(Tag, { tone: stateTone(item.from) }, stateForSuggestion(item.from)),
                  h('span', { className: 'dts-hint' }, '→'),
                  h(Tag, { tone: stateTone(item.to) }, stateForSuggestion(item.to))),
                h('p', { className: 'dts-hint' }, (item.why ?? '') + ' · ' + (item.rule ?? ''))),
              h('div', { className: 'dts-actions' },
                h(Button, {
                  variant: 'outline',
                  size: 'sm',
                  disabled: busy,
                  onClick: () => applyTools({ [item.tool]: item.to }),
                }, t('session.suggest.add')),
                h(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  disabled: busy,
                  onClick: () => setIgnored(previous => ({ ...previous, [item.tool + ':' + item.rule]: true })),
                }, t('session.suggest.ignore'))))))
          : null,
        showMcp
          ? h(SessionMcpCard, {
            data,
            sessionId,
            t,
            onUpdated: (next) => setData(next),
            onReload: reload,
          })
          : null,
        showMcp ? null : h('div', { className: 'dts-card' },
          h(InfoRow, {
            label: t('session.allowModelState'),
            hint: t('session.allowModelStateHint'),
            last: true,
          }, h(Switch, {
            label: t('session.allowModelState'),
            checked: data.allowModelState === true,
            disabled: busy,
            onChange: (next) => { void toggleAllowModelState(next === true) },
          })),
          h('div', { className: 'dts-toolbar' },
            h(Input, {
              className: 'dts-search',
              icon: h(IconSearchOutlineRegular, { size: 14 }),
              placeholder: t('common.search'),
              'aria-label': t('common.search'),
              value: query,
              onChange: (event) => setQuery(event.currentTarget.value),
            }),
            h('div', { className: 'dts-pills' },
              chips.map(([id, labelKey]) => h(Pill, {
                key: id,
                active: group === id,
                'aria-pressed': group === id,
                onClick: () => setGroup(id),
              }, t(labelKey)))),
            h(SortSelect, { value: sortBy, options: sortOptions, onChange: setSortBy, t }),
            h(Checkbox, {
              className: 'dts-check',
              checked: onlyUsed,
              onChange: (next) => setOnlyUsed(next === true),
              label: t('session.filter.used'),
            })),
          fixed.length > 0
            ? h('div', { className: 'dts-fixed-wrap' },
              h(DisclosureRow, {
                icon: h(IconShieldOutlineRegular, { size: 16 }),
                title: t('session.fixed', { n: fixed.length }),
                open: fixedOpen,
                expandable: true,
                onToggle: () => setFixedOpen(!fixedOpen),
                titleClassName: 'dts-fixed-title',
              },
                h('div', { className: 'dts-fixed-body' },
                  h('p', { className: 'dts-hint' }, t('session.fixed.note')),
                  fixedSorted.map((tool) => {
                    const open = expanded[tool.name] === true
                    return h('div', { key: tool.name, className: 'dts-fixed-row' },
                      h('div', { className: 'dts-fixed-main' },
                        h(ToolName, { tool, expanded: open, onToggle: () => toggleExpanded(tool.name), t }),
                        open && String(tool.description ?? '').trim() !== ''
                          ? h('div', { className: 'dts-tool-desc-open' }, tool.description)
                          : null),
                      tool.native === true ? h(Tag, { tone: 'neutral' }, t('presets.native'))
                        : tool.native === false ? h(Tag, { tone: 'quiet' }, t('presets.outside')) : null,
                      sortBy === 'source' ? h(SourceTag, { tool, t, resolveText }) : null,
                      h(Tag, { tone: stateTone(tool.state) }, t(stateLabelKey(tool.state))))
                  }))))
            : null,
          filtered.length === 0
            ? h('div', { className: 'dts-empty' },
              h(IconInfoOutlineRegular, { size: 16 }),
              t('session.noTools'))
            : renderedFiltered),
        h(ConfirmDialog, {
          open: pendingModalOpen,
          title: t('session.pending.applyNow'),
          description: t('session.pending.confirm', { n: pending.length }),
          tone: 'warning',
          confirmLabel: t('session.applyNowConfirm'),
          confirmVariant: 'primary',
          confirmClass: 'dts-btn-dangerFill',
          busy,
          onCancel: () => setModal(null),
          onConfirm: () => apply({ immediate: true }),
          t,
        }, h('p', { className: 'dts-hint' }, pending.join(', '))),
        h(ConfirmDialog, {
          open: resetModalOpen,
          title: t('session.reset'),
          description: t('session.reset.body'),
          tone: 'warning',
          confirmLabel: t('common.confirm'),
          confirmVariant: 'primary',
          confirmClass: '',
          busy,
          onCancel: () => setModal(null),
          onConfirm: () => apply({ mode: 'follow', immediate: resetImmediate }, { message: t('session.applied') }),
          t,
        }, h(Checkbox, {
          className: 'dts-check',
          checked: resetImmediate,
          disabled: busy,
          onChange: (next) => setResetImmediate(next === true),
          label: t('session.reset.immediate'),
        })))
    }

    /* ------------------------------------------------------------- register */

    const inject = ['locale', 'slots']

    function apply(ctx) {
      try {
        ctx.effect(
          () => ctx.locale.register(NS, { zh: DICT_ZH, en: DICT_EN }),
          'dsh-tools-limit: dictionaries',
        )
        const t = ctx.locale.bind(NS)
        const resolvePackageText = text => {
          try {
            if (typeof ctx.locale.resolveText === 'function') return ctx.locale.resolveText(text)
          } catch {
            // Fall through to the local fallback.
          }
          if (typeof text === 'string') return text
          if (text !== null && typeof text === 'object') {
            if (typeof text.zh === 'string') return text.zh
            if (typeof text.en === 'string') return text.en
          }
          return ''
        }

        ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: NS,
          locale: NS,
          inject: () => ({ resolveText: resolvePackageText }),
        }, SettingsCard)), 'dsh-tools-limit: settings card')

        ctx.effect(() => ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'toolbox',
          order: 50,
          locale: NS,
          label: () => t('app.title'),
          inject: sessionId => ({ sessionId, resolveText: resolvePackageText }),
        }, ToolboxView)), 'dsh-tools-limit: conversation view')
      } catch (_error) {
        // A client-side registration failure must not abort the web boot.
      }
    }

    exports.name = NS
    exports.inject = inject
    exports.apply = apply
    return module.exports
  },
})
