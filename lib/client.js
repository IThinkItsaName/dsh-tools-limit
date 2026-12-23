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
 * keeps its own small controls and uses the host's `--dsw-*` design tokens so
 * it matches the rest of the application without importing a host Client
 * package or querying host-owned DOM.
 */
window.__ModuleLoader__.load({
  id: 'dsh-tools-limit',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const { createPortal } = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'dsh-tools-limit'
    const API = '/plugins/dsh-tools-limit'
    const EXCLUDED_DEFAULT = ['chat', 'minimal', 'ptc']
    const PTC_SCOPE = '__ptc_dynamic_tools__'
    const SETTINGS_TABS = ['overview', 'presets', 'rules', 'mcp', 'data']
    // Keeps unsaved edits alive across an in-page navigation that unmounts the
    // settings slot. A reload still warns through beforeunload; this cache is
    // for the Host UI switching between plugin pages without unloading the page.
    const settingsDraftCache = { tab: null, presets: null, rules: null, data: null, mcp: new Map() }
    function clearSettingsDraft(tab) {
      if (tab === 'presets') settingsDraftCache.presets = null
      else if (tab === 'rules') settingsDraftCache.rules = null
      else if (tab === 'data') settingsDraftCache.data = null
      else if (tab === 'mcp') settingsDraftCache.mcp.clear()
    }
    function hasUnsavedDrafts() {
      return settingsDraftCache.presets !== null
        || settingsDraftCache.rules !== null
        || settingsDraftCache.data !== null
        || settingsDraftCache.mcp.size > 0
    }
    // A clean overview is authoritative for which server cards still exist.
    // Drop drafts that can no longer be reached; keep the rest across page
    // unmounts so a full navigation back to Toolbox still restores edits.
    function pruneMcpDrafts(servers, managerAvailable = true) {
      if (managerAvailable !== true || !Array.isArray(servers)) return false
      const active = new Set(servers
        .filter(server => server?.stale !== true)
        .map(server => server?.name)
        .filter(name => typeof name === 'string' && name !== ''))
      let changed = false
      for (const name of [...settingsDraftCache.mcp.keys()]) {
        if (active.has(name)) continue
        settingsDraftCache.mcp.delete(name)
        changed = true
      }
      return changed
    }

    /* ------------------------------------------------------------------ i18n */

    const DICT_ZH = {
      'app.title': '工具管理',
      'settings.title': 'Toolbox · 工具管理',
      'settings.summary': '工具面管理设置',
      'settings.subtitle': '按预设和会话管理工具面：全局默认用于新会话，预设覆盖保存在各自预设；极简与 chat 始终不参与管理。',
      'settings.enabled': '已启用',
      'settings.disabled': '已停用',
      'settings.disabledNote': 'Toolbox 已停用；重新启用后才能修改设置。',
      'settings.disable': '停用工具管理',
      'settings.enable': '启用工具管理',
      'settings.disable.title': '停用工具管理？',
      'settings.disable.body': '停用后，所有工具恢复默认常驻；预设、会话策略与统计保留。',
      'settings.disable.confirm': '停用',
      'settings.enable.title': '启用工具管理？',
      'settings.enable.body': '对现有会话，不在最新请求头中的工具会立即隐藏，仍在请求头中的工具移除将在各自下次成功压缩后生效；目标为禁用的工具在等待期间即不可调用。',
      'settings.enable.confirm': '启用',
      'settings.enable.immediate': '立即应用到现有会话（可能让这些会话重新读取整段上下文）',
      'settings.note.newSessions': '以上默认只影响之后新建的会话；现有会话在「工具管理」标签页里单独调整。',
      'settings.ptc.desc': '仅适用于通过 PTC 根提供工具的预设（如 ptc、ops-ptc），不出现在预设矩阵中。',
      'settings.ptc.label': '启用 PTC 动态工具',
      'settings.ptc.note': '切换会立即重新应用到活动 PTC 会话，不等新建会话。',
      'settings.tabs': '工具管理设置分区',
      'settings.discardTab.title': '放弃未保存的修改？',
      'settings.discardTab.body': '当前分区有未保存的修改；切换分区会丢弃这些修改。',
      'settings.discardTab.confirm': '丢弃并切换',
      'settings.persistence.blocked': '状态文件无法写入；本页的更改不会保存。请检查文件权限后重启宿主。',
      'settings.persistence.conflict': '另一个 Host 已修改状态文件。本次更改已另存为 {path}，写入已暂停；请重启或合并后再继续。',
      'settings.persistence.writeFailed': '上次保存未落盘：{error}。稍后会自动重试。',
      'settings.persistence.recovered': '检测到损坏的状态文件，已备份到 {backup} 并重新开始。',
      'settings.excludedNote': '极简与 chat 是特殊预设，始终不参与管理；ptc 衍生预设在预设下拉的「PTC 动态工具」里单独管理，不进入下方的预设矩阵。',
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
      'overview.navigation': '全局默认、预设（含 PTC 动态工具）与预设覆盖在「策略」；建议规则在「规则」；MCP 托管在「MCP」；调用统计与重算在「数据」。',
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
    'presets.ptcExperimental': 'PTC 动态工具',
    'presets.ptcExperimental.off': '关闭：所有 PTC 衍生预设保持原样，不参与 Toolbox 管理。',
    'presets.ptcExperimental.on': '开启：对通过 PTC 根提供工具的预设（如 ptc、ops-ptc），仅在模型路由支持 in-history 系统更新时，用 binding 的按需 / 常驻状态管理下一轮 SDK。',
      'presets.dynamicOverride': '此预设的动态模式',
      'presets.followGlobal': '跟随全局',
      'presets.on': '开',
      'presets.off': '关',
      'presets.matrix': '预设覆盖',
      'presets.discardDraft.title': '切换预设？',
      'presets.discardDraft.body': '当前预设的矩阵有未保存的修改；切换预设会丢弃这些修改。',
      'presets.discardDraft.confirm': '丢弃并切换',
      'presets.followDefault': '还原为默认',
      'presets.inherit': '默认',
      'presets.onlyChanged': '只看已改',
      'presets.save': '保存预设',
      'presets.reset': '重置该预设',
      'presets.resetBody': '清除此预设的全部覆盖，回到跟随全局默认。现有会话不受影响（它们已有自己的快照）。',
      'presets.applyLive': '应用到所有活动会话',
      'presets.applyLiveBody': '把当前预设已保存的覆盖应用到所有活动会话；每个会话只写入自己实际拥有且可管理的工具，不按预设筛选。新增立即生效；不在最新请求头中的工具移除立即生效，仍在请求头中的在各自下次压缩后移除（当前上下文不会重读）。',
      'presets.applyLiveDone': '已应用到 {n} 个活动会话。',
      'presets.fixed': '固定工具（guidance / 受保护 / 不可管理，始终常驻）：{names}',
      'presets.unmanageable': 'Agent 自有、Toolbox 无法隐藏：{names}',
      'presets.noTools': '没有可编辑的工具',
      'presets.noMatch': '没有匹配的工具',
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
      'data.recountPartial': '重算时有 {failed} 个日志无法读取，旧统计已保留。',
      'data.recountFailed': '重算失败：{error}。旧统计已保留。',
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
      'session.disabledNote': '工具管理已停用；重新启用后才能调整本会话的工具面。',
      'session.dynamicOffNote': '动态模式关闭：本预设可用且未禁用的工具保持常驻；可在这里禁用个别工具，或打开上方开关以使用按需加载。',
      'session.pending.title': '待压缩后移除（{n}）',
      'session.pending.body': '仍在模型上下文里，将在下次成功压缩后移除：{names}',
      'session.pending.applyNow': '立即应用',
      'session.pending.confirm': '立即应用这 {n} 项移除？这可能触发一次整段 prompt 的重新读取（未缓存输入）。',
      'session.residual.title': 'MCP 受管残留（{n}）',
      'session.residual.note': '仍在模型请求头中，但被 MCP 管理状态隐藏；这些工具不出现在下方可调整列表中，将在压缩或下次发送后移除。',
      'session.residual.readonly': '只读',
      'session.residual.server': 'MCP：{server}',
      'session.filter.all': '全部',
      'session.filter.resident': '常驻',
      'session.filter.ondemand': '按需',
      'session.filter.off': '禁用',
      'session.filter.used': '只看有调用',
      'session.fixed': '固定 {n} 个（guidance / 受保护 / 不可管理）',
      'session.fixed.note': '带 guidance 的工具始终常驻；受保护工具（tools_manager）不能被配置。Agent 自有工具（如 cua_run_code）在 tools.restrict 之外，Toolbox 无法隐藏，按常驻显示。',
      'session.unmanageable': 'Agent 自有 · 无法隐藏',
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
      'session.suggest.whyHot': '{days} 天内 {calls} 次调用',
      'session.suggest.whyIdle': '{days} 天内无调用',
      'session.reset': '重置为预设',
      'session.reset.body': '回到当前预设的默认策略并重新快照；不在最新请求头中的工具移除立即生效，仍在请求头中的默认在下次压缩后移除。',
      'session.reset.immediate': '立即应用移除（可能整段重读）',
      'session.noTools': '没有可显示的工具。',
      'session.noMatch': '没有匹配的工具。',
      'session.applied': '已应用',
      'session.applyNowConfirm': '确认立即应用',
      'session.week': '本会话 {d} 天 {n} 次',
      'session.weekHint': '本会话近 {d} 天的调用次数',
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
      'mcp.staleTitle': '已移除的 MCP 服务器',
      'mcp.staleDesc': '官方 MCP 管理器中已不存在 {count} 个服务器：{names}。Toolbox 仍保留着它们的配置。清理会删除这些服务器配置、会话加载记录与已移除工具的状态；历史调用统计保留。',
      'mcp.cleanup': '清理已移除服务器',
      'mcp.cleanupDone': '已清理 {n} 个已移除服务器的状态。',
      'mcp.cleanupConfirm.title': '确认清理已移除服务器？',
      'mcp.cleanupConfirm.body': '将清理 {count} 个服务器：{names}。会删除 Toolbox 的服务器配置、会话加载记录与已移除工具的状态；不会修改官方 MCP 配置，不会恢复或停止服务器，历史调用统计保留。',
      'mcp.cleanupConfirm.confirm': '确认清理',
      'session.mcp.title': 'MCP 服务器',
      'session.mcp.offHint': '开启：在本会话加载此服务器的选中工具。关闭：在下次成功压缩后移除此服务器的工具；压缩前重新开启即可取消移除。',
      'session.mcp.refresh': '刷新状态',
      'session.mcp.empty': '没有由 Toolbox 托管的 MCP 服务器。',
      'session.mcp.emptyHint': '在设置页的 MCP 分区开启托管后，服务器会出现在这里。',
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
      'settings.subtitle': 'Manage tool surfaces by preset and session: global defaults apply to new sessions, and overrides live with each preset; minimal and chat always stay unmanaged.',
      'settings.enabled': 'Enabled',
      'settings.disabled': 'Disabled',
      'settings.disabledNote': 'Toolbox is disabled; re-enable it to change settings.',
      'settings.disable': 'Disable tool manager',
      'settings.enable': 'Enable tool manager',
      'settings.disable.title': 'Disable the tool manager?',
      'settings.disable.body': 'Every session returns to the default resident tool surface; presets, session policies and statistics are kept.',
      'settings.disable.confirm': 'Disable',
      'settings.enable.title': 'Enable the tool manager?',
      'settings.enable.body': 'For live sessions, tools not in the latest request header are hidden immediately; tools still in that header are removed after each session\'s next successful compaction. Tools targeted as disabled are rejected while waiting.',
      'settings.enable.confirm': 'Enable',
      'settings.enable.immediate': 'Apply to live sessions immediately (may re-read their whole context)',
      'settings.note.newSessions': 'These defaults only affect sessions created afterwards. Adjust existing sessions on their Toolbox tab.',
      'settings.ptc.desc': 'Applies only to presets that expose tools through the PTC root (such as ptc and ops-ptc); it does not appear in the preset matrix.',
      'settings.ptc.label': 'Enable PTC dynamic tools',
      'settings.ptc.note': 'Toggling this reapplies to live PTC sessions immediately rather than waiting for new sessions.',
      'settings.tabs': 'Toolbox settings sections',
      'settings.discardTab.title': 'Discard unsaved changes?',
      'settings.discardTab.body': 'This section has unsaved changes. Switching sections will discard them.',
      'settings.discardTab.confirm': 'Discard and switch',
      'settings.persistence.blocked': 'The state file cannot be written; changes on this page will not be saved. Check file permissions and restart the Host.',
      'settings.persistence.conflict': 'Another Host changed the state file. These changes were copied to {path} and writing is paused; restart or merge before continuing.',
      'settings.persistence.writeFailed': 'The last save did not reach disk: {error}. It will retry shortly.',
      'settings.persistence.recovered': 'A damaged state file was found. It was backed up to {backup} and the plugin started fresh.',
      'settings.excludedNote': 'Minimal and chat are special presets and always stay unmanaged; PTC-derived presets are managed separately by the PTC dynamic tools option in the preset dropdown and do not appear in the preset matrix below.',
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
      'overview.navigation': 'Global defaults, presets (including PTC dynamic tools) and preset overrides are under Policy; suggestion rules under Rules; MCP hosting under MCP; call statistics and recounts under Data.',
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
    'presets.ptcExperimental': 'PTC dynamic tools',
    'presets.ptcExperimental.off': 'Off: every PTC-derived preset is left untouched and outside Toolbox management.',
    'presets.ptcExperimental.on': 'On: presets with a PTC root (such as ptc and ops-ptc) manage binding on-demand/resident state for the next SDK, only when the model route supports in-history system updates.',
      'presets.dynamicOverride': 'Dynamic mode for this preset',
      'presets.followGlobal': 'Follow global',
      'presets.on': 'On',
      'presets.off': 'Off',
      'presets.matrix': 'Preset overrides',
      'presets.discardDraft.title': 'Switch preset?',
      'presets.discardDraft.body': 'The current preset matrix has unsaved changes. Switching presets will discard them.',
      'presets.discardDraft.confirm': 'Discard and switch',
      'presets.followDefault': 'Restore to default',
      'presets.inherit': 'default',
      'presets.onlyChanged': 'Only changed',
      'presets.save': 'Save preset',
      'presets.reset': 'Reset this preset',
      'presets.resetBody': 'Remove every override from this preset and return to global defaults. Existing sessions are unaffected (they keep their own snapshots).',
      'presets.applyLive': 'Apply to all live sessions',
      'presets.applyLiveBody': 'Write this preset\'s saved overrides to every live session. Each session receives only the tools it actually owns and can manage; sessions are not filtered by preset. Additions apply immediately; tools not in the latest request header are removed immediately, while tools still in that header are removed after that session\'s next compaction.',
      'presets.applyLiveDone': 'Applied to {n} live session(s).',
      'presets.fixed': 'Fixed tools (guidance / protected / unmanageable, always resident): {names}',
      'presets.unmanageable': 'Agent-owned and cannot be hidden by Toolbox: {names}',
      'presets.noTools': 'No editable tools',
      'presets.noMatch': 'No matching tools',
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
      'data.recountPartial': 'Recount could not read {failed} log(s); the previous statistics were kept.',
      'data.recountFailed': 'Recount failed: {error}. The previous statistics were kept.',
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
      'session.disabledNote': 'The tool manager is disabled; re-enable it before changing this session\'s tool surface.',
      'session.dynamicOffNote': 'Dynamic mode is off: every tool available to this preset that is not disabled stays resident. Disable individual tools here, or turn it back on above to use on-demand loading.',
      'session.pending.title': 'Pending removals after compaction ({n})',
      'session.pending.body': 'Still in the model context; removed after the next successful compaction: {names}',
      'session.pending.applyNow': 'Apply now',
      'session.pending.confirm': 'Apply these {n} removals now? This may force a full re-read of the prompt (uncached input).',
      'session.residual.title': 'Managed MCP residue ({n})',
      'session.residual.note': 'Still in the model request header but hidden by managed MCP state; these tools are not in the adjustable list below and will be removed after compaction or on the next send.',
      'session.residual.readonly': 'read-only',
      'session.residual.server': 'MCP: {server}',
      'session.filter.all': 'All',
      'session.filter.resident': 'Resident',
      'session.filter.ondemand': 'On demand',
      'session.filter.off': 'Disabled',
      'session.filter.used': 'Only used',
      'session.fixed': '{n} fixed (guidance / protected / unmanageable)',
      'session.fixed.note': 'Tools with guidance are always resident; protected tools (tools_manager) cannot be configured. Agent-owned tools (such as cua_run_code) are outside tools.restrict: Toolbox cannot hide them and shows them as resident.',
      'session.unmanageable': 'Agent-owned · cannot hide',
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
      'session.suggest.whyHot': '{calls} call(s) in {days} day(s)',
      'session.suggest.whyIdle': 'No calls in {days} day(s)',
      'session.reset': 'Reset to preset',
      'session.reset.body': 'Return to the current preset defaults and re-snapshot; tools not in the latest request header are removed immediately, while tools still in that header are removed after the next compaction.',
      'session.reset.immediate': 'Apply removals immediately (may re-read the whole prompt)',
      'session.noTools': 'No tools to show.',
      'session.noMatch': 'No matching tools.',
      'session.applied': 'Applied',
      'session.applyNowConfirm': 'Apply now',
      'session.week': 'This session, {d}d: {n}',
      'session.weekHint': 'Calls in this session over the last {d} days',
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
      'mcp.staleTitle': 'Removed MCP servers',
      'mcp.staleDesc': '{count} server(s) no longer exist in the official MCP manager: {names}. Toolbox still keeps their settings. Cleanup removes those server settings, session load records and removed tool states; call statistics are kept.',
      'mcp.cleanup': 'Clean up removed servers',
      'mcp.cleanupDone': 'Cleared state for {n} removed server(s).',
      'mcp.cleanupConfirm.title': 'Clean up removed servers?',
      'mcp.cleanupConfirm.body': 'Clean up {count} server(s): {names}. This removes Toolbox server settings, session load records and removed tool states. It does not change official MCP settings, start or stop servers, and keeps call statistics.',
      'mcp.cleanupConfirm.confirm': 'Clean up',
      'session.mcp.title': 'MCP servers',
      'session.mcp.offHint': 'On: load this server\'s selected tools in this session. Off: remove this server\'s tools after the next successful compaction; switching it back on before then cancels the removal.',
      'session.mcp.refresh': 'Refresh status',
      'session.mcp.empty': 'No MCP servers are managed by Toolbox.',
      'session.mcp.emptyHint': 'Servers appear here after management is enabled in the MCP section of settings.',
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
.dts-fieldset { border: 0; margin: 0; padding: 0; min-inline-size: 0; }
.dts-page { display: flex; flex-direction: column; gap: 14px; width: 100%; height: 100%; overflow-y: auto; padding: 20px 24px calc(var(--dsh-composer-height, 152px) + 28px); box-sizing: border-box; }
/* The host has no registration option for hiding a view's composer. Keep the
   one host-DOM dependency narrow: only while a Toolbox page is mounted in
   conversation content, hide the host composer seat (and its dock/status). */
[data-conversation-content]:has(.dts-page) [data-conversation-region='composer'] { display: none; }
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
.dts-notice[data-kind='error'] { color: var(--dsw-alias-state-error-primary); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 9%, transparent); }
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
button.dts-btn-danger { color: var(--dsw-alias-state-error-primary); }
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
/* ------------------------------------------------------------------ controls
 * Local controls mirror the host's material without importing its Client UI
 * package or addressing host-owned DOM. */
.dts-ctl-btn { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; padding: 0 14px; border: none; border-radius: var(--dsw-radius-md, 10px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; cursor: pointer; }
.dts-ctl-btn:disabled { cursor: not-allowed; opacity: .4; }
.dts-ctl-btn-md { height: 36px; }
.dts-ctl-btn-sm { height: 28px; padding: 0 10px; border-radius: var(--dsw-radius-sm, 8px); font-size: 12px; line-height: 18px; }
.dts-ctl-btn-primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dts-ctl-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dts-ctl-btn-ghost:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-btn-ghost:active:not(:disabled) { background: var(--dsw-alias-interactive-bg-active); }
.dts-ctl-btn-outline { border: .5px solid transparent; background: transparent; box-shadow: inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
.dts-ctl-btn-outline:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-btn-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; flex: none; }
.dts-ctl-btn:focus-visible, .dts-ctl-pill-interactive:focus-visible, .dts-ctl-segment:focus-visible, .dts-ctl-switch:focus-visible, .dts-ctl-menu-item:focus-visible, .dts-ctl-modal-close:focus-visible, .dts-ctl-disclosure-toggle:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-ctl-checkbox { display: inline-flex; align-items: center; gap: 8px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 20px; cursor: pointer; }
.dts-ctl-checkbox-control { position: relative; display: inline-flex; flex: none; }
.dts-ctl-checkbox input { appearance: none; box-sizing: border-box; flex: 0 0 auto; width: 16px; height: 16px; margin: 0; border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-xs, 4px); background: var(--dsw-alias-bg-layer-1); cursor: inherit; }
.dts-ctl-checkbox input:checked { border-color: var(--dsw-alias-button-primary-fill); background: var(--dsw-alias-button-primary-fill); }
.dts-ctl-checkbox-mark { position: absolute; inset: 0; margin: auto; display: flex; width: 12px; height: 12px; visibility: hidden; pointer-events: none; color: var(--dsw-alias-label-primary-foreground); }
.dts-ctl-checkbox input:checked + .dts-ctl-checkbox-mark { visibility: visible; }
.dts-ctl-checkbox input:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.dts-ctl-checkbox:has(input:disabled) { cursor: default; opacity: .5; }
.dts-ctl-input-wrap { box-sizing: border-box; display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 8px; border: .5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-1); }
.dts-ctl-input-wrap:focus-within { border-color: var(--dsw-alias-state-business-primary); }
.dts-ctl-input-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; flex: none; color: var(--dsw-alias-label-tertiary); }
.dts-ctl-input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 22px; }
.dts-ctl-input::placeholder { color: var(--dsw-alias-label-tertiary); }
.dts-ctl-switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
.dts-ctl-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.dts-ctl-switch:disabled { cursor: default; opacity: .5; }
.dts-ctl-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform 120ms ease; }
.dts-ctl-switch[aria-checked='false'] .dts-ctl-switch-thumb { background: var(--dsw-alias-switch-thumb); }
.dts-ctl-switch[aria-checked='true'] .dts-ctl-switch-thumb { transform: translateX(16px); }
.dts-ctl-pill { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border: none; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; line-height: 18px; }
.dts-ctl-pill-interactive { cursor: pointer; }
.dts-ctl-pill-interactive:hover:not(:disabled):not(.dts-ctl-pill-active) { background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-pill-active { background: var(--dsw-alias-button-ghost-active-fill); color: var(--dsw-alias-label-primary); box-shadow: inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border); }
.dts-ctl-pill-interactive:disabled { cursor: default; opacity: .4; }
.dts-ctl-tag { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
.dts-ctl-tag[data-tone='outline'] { border: .5px solid var(--dsw-alias-border-l4); color: var(--dsw-alias-label-tertiary); }
.dts-ctl-tag[data-tone='solid'] { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-bg-layer-3); }
.dts-ctl-tag[data-tone='neutral'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
.dts-ctl-tag[data-tone='quiet'] { color: var(--dsw-alias-label-tertiary); }
.dts-ctl-tag[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
.dts-ctl-tag[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); }
.dts-ctl-tag[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }
.dts-ctl-tag[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
.dts-ctl-segmented { display: inline-flex; align-items: center; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-segment { box-sizing: border-box; height: 28px; padding: 0 16px; border: 0; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; line-height: 20px; font-weight: 500; white-space: nowrap; cursor: pointer; }
.dts-ctl-segment-active { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: var(--dsw-elevation-soft); }
.dts-ctl-segment:hover:not(:disabled) { color: var(--dsw-alias-label-primary); }
.dts-ctl-segment:disabled { cursor: default; opacity: .4; }
.dts-ctl-state-dot { display: inline-block; flex: none; border-radius: 50%; background: var(--dsw-alias-border-l3); }
.dts-ctl-state-dot[data-state='done'], .dts-ctl-state-dot[data-state='success'] { background: var(--dsw-alias-state-success-primary); }
.dts-ctl-state-dot[data-state='warning'] { background: var(--dsw-alias-state-warn-primary); }
.dts-ctl-state-dot[data-state='error'] { background: var(--dsw-alias-state-error-primary); }
.dts-ctl-state-spinner { display: inline-flex; align-items: center; justify-content: center; background: transparent; }
.dts-ctl-state-spinner-ring { width: 100%; height: 100%; box-sizing: border-box; border: 2px solid var(--dsw-alias-border-l3); border-top-color: var(--dsw-alias-state-business-primary); border-radius: 50%; animation: dts-ctl-spin 1s linear infinite; }
@keyframes dts-ctl-spin { to { transform: rotate(360deg); } }
.dts-ctl-disclosure { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.dts-ctl-disclosure-header { display: flex; align-items: center; min-width: 0; }
.dts-ctl-disclosure-toggle { display: inline-flex; align-items: center; gap: 6px; min-width: 0; padding: 0; border: none; background: none; color: var(--dsw-alias-label-tertiary); font: inherit; text-align: left; cursor: pointer; }
.dts-ctl-disclosure-toggle:hover { color: var(--dsw-alias-label-secondary); }
.dts-ctl-disclosure-icon { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; flex: none; }
.dts-ctl-disclosure-title { font-size: 13px; line-height: 24px; color: inherit; }
.dts-ctl-modal-root { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: max(24px, var(--dsh-frame-overlay-top, 24px)) 24px; pointer-events: auto; }
.dts-ctl-modal-mask { position: absolute; inset: 0; background: var(--dsw-alias-bg-mask-1); backdrop-filter: var(--dsw-mask-blur); }
.dts-ctl-modal { box-sizing: border-box; position: relative; z-index: 1; display: flex; flex-direction: column; gap: 20px; width: min(380px, 100%); padding: 0 0 24px; overflow: hidden; border: 0; border-radius: var(--dsw-radius-panel, 14px); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.dts-ctl-modal-content { display: flex; flex-direction: column; width: 100%; }
.dts-ctl-modal-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 22px 24px 12px; }
.dts-ctl-modal-title { margin: 0; display: flex; align-items: flex-start; gap: 8px; color: var(--dsw-alias-label-primary); font-size: 16px; line-height: 24px; font-weight: 500; }
.dts-ctl-modal-warning-icon { flex: none; margin-top: 3px; color: var(--dsw-alias-state-warn-primary); }
.dts-ctl-modal-close { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-sm, 8px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dts-ctl-modal-close:hover { background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-modal-description { margin: 0; padding: 0 24px; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; }
.dts-ctl-modal-body { display: flex; flex-direction: column; min-width: 0; margin-top: 20px; padding: 0 24px; gap: 10px; }
.dts-ctl-modal-header + .dts-ctl-modal-body { margin-top: 8px; }
.dts-ctl-modal-footer { display: flex; align-items: center; justify-content: flex-end; gap: 8px; padding: 0 24px; }
.dts-ctl-menu { position: absolute; top: calc(100% + 4px); left: 0; z-index: 30; display: flex; flex-direction: column; gap: 2px; min-width: 160px; max-height: 280px; overflow: auto; padding: 4px; border: .5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2); box-shadow: var(--dsw-elevation-prominent); }
.dts-title-select-wrap, .dts-select-wrap { position: relative; }
.dts-ctl-menu-item { box-sizing: border-box; display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 6px 8px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 20px; text-align: left; cursor: pointer; }
.dts-ctl-menu-item:hover, .dts-ctl-menu-item-active { background: var(--dsw-alias-interactive-bg-hover); }
.dts-ctl-menu-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dts-ctl-menu-check { display: inline-flex; flex: none; color: var(--dsw-alias-label-primary); }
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
      if (options.signal !== undefined) init.signal = options.signal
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

    function joinClass(...values) {
      return values.filter(value => typeof value === 'string' && value !== '').join(' ')
    }

    /*
     * Self-contained controls. The DSH authoring guide asks plugins not to
     * require host Client packages; the host's icon sprite remains a theme
     * service, while all behavior and layout below belong to this plugin.
     */
    const ICON_GLYPHS = {
      IconAgentPresetOutlineRegular: 'agent-preset-outline',
      IconCheckCircleOutlineRegular: 'check-circle-outline',
      IconCheckOutlineRegular: 'check-outline',
      IconChevronDownOutlineRegular: 'chevron-down-outline',
      IconChevronRightOutlineRegular: 'chevron-right-outline',
      IconClockOutlineRegular: 'clock-outline',
      IconCloseOutlineRegular: 'close-outline',
      IconCompactOutlineRegular: 'compact-outline',
      IconDataOutlineRegular: 'data-outline',
      IconGaugeOutlineRegular: 'gauge-outline',
      IconInfoOutlineRegular: 'info-outline',
      IconPauseOutlineRegular: 'pause-outline',
      IconPlayOutlineRegular: 'play-outline',
      IconRefreshOutlineRegular: 'refresh-outline',
      IconSaveOutlineRegular: 'save-outline',
      IconSearchOutlineRegular: 'search-outline',
      IconSettingsOutlineRegular: 'settings-outline',
      IconShieldOutlineRegular: 'shield-outline',
      IconSlidersTwoOutlineRegular: 'sliders-two-outline',
      IconSparkleRegular: 'sparkle',
      IconWarningOutlineRegular: 'warning-outline',
    }

    function makeIcon(glyph) {
      return function Icon({ size = 16, className }) {
        return h('svg', {
          width: size,
          height: size,
          className,
          'aria-hidden': 'true',
          focusable: 'false',
          'data-icon': 'dsh-tools-limit:' + glyph,
        }, h('use', { href: '#dsw-icon-' + glyph + '-regular' }))
      }
    }

    const IconAgentPresetOutlineRegular = makeIcon(ICON_GLYPHS.IconAgentPresetOutlineRegular)
    const IconCheckCircleOutlineRegular = makeIcon(ICON_GLYPHS.IconCheckCircleOutlineRegular)
    const IconCheckOutlineRegular = makeIcon(ICON_GLYPHS.IconCheckOutlineRegular)
    const IconChevronDownOutlineRegular = makeIcon(ICON_GLYPHS.IconChevronDownOutlineRegular)
    const IconChevronRightOutlineRegular = makeIcon(ICON_GLYPHS.IconChevronRightOutlineRegular)
    const IconClockOutlineRegular = makeIcon(ICON_GLYPHS.IconClockOutlineRegular)
    const IconCloseOutlineRegular = makeIcon(ICON_GLYPHS.IconCloseOutlineRegular)
    const IconCompactOutlineRegular = makeIcon(ICON_GLYPHS.IconCompactOutlineRegular)
    const IconDataOutlineRegular = makeIcon(ICON_GLYPHS.IconDataOutlineRegular)
    const IconGaugeOutlineRegular = makeIcon(ICON_GLYPHS.IconGaugeOutlineRegular)
    const IconInfoOutlineRegular = makeIcon(ICON_GLYPHS.IconInfoOutlineRegular)
    const IconPauseOutlineRegular = makeIcon(ICON_GLYPHS.IconPauseOutlineRegular)
    const IconPlayOutlineRegular = makeIcon(ICON_GLYPHS.IconPlayOutlineRegular)
    const IconRefreshOutlineRegular = makeIcon(ICON_GLYPHS.IconRefreshOutlineRegular)
    const IconSaveOutlineRegular = makeIcon(ICON_GLYPHS.IconSaveOutlineRegular)
    const IconSearchOutlineRegular = makeIcon(ICON_GLYPHS.IconSearchOutlineRegular)
    const IconSettingsOutlineRegular = makeIcon(ICON_GLYPHS.IconSettingsOutlineRegular)
    const IconShieldOutlineRegular = makeIcon(ICON_GLYPHS.IconShieldOutlineRegular)
    const IconSlidersTwoOutlineRegular = makeIcon(ICON_GLYPHS.IconSlidersTwoOutlineRegular)
    const IconSparkleRegular = makeIcon(ICON_GLYPHS.IconSparkleRegular)
    const IconWarningOutlineRegular = makeIcon(ICON_GLYPHS.IconWarningOutlineRegular)

    function Button({ variant = 'ghost', size = 'md', icon, className, children, ...rest }) {
      return h('button', {
        type: 'button',
        ...rest,
        className: joinClass('dts-ctl-btn', 'dts-ctl-btn-' + variant, 'dts-ctl-btn-' + size, className),
      }, icon !== undefined && icon !== null ? h('span', { className: 'dts-ctl-btn-icon' }, icon) : null, children)
    }

    function Checkbox({ checked, onChange, label, disabled = false, title, className, indeterminate = false }) {
      return h('label', { className: joinClass('dts-ctl-checkbox', className), title },
        h('span', { className: 'dts-ctl-checkbox-control' },
          h('input', {
            type: 'checkbox',
            checked: checked === true,
            disabled,
            onChange: (event) => { if (typeof onChange === 'function') onChange(event.target.checked) },
            ref: (element) => { if (element !== null) element.indeterminate = indeterminate === true },
          }),
          h('span', { className: 'dts-ctl-checkbox-mark', 'aria-hidden': 'true' },
            h(IconCheckOutlineRegular, { size: 12 }))),
        h('span', null, label))
    }

    function Input({ icon, className, ...rest }) {
      return h('span', { className: joinClass('dts-ctl-input-wrap', className) },
        icon !== undefined && icon !== null ? h('span', { className: 'dts-ctl-input-icon' }, icon) : null,
        h('input', { ...rest, className: 'dts-ctl-input' }))
    }

    function Switch({ checked, onChange, label, disabled = false, title, className }) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked === true,
        'aria-label': label,
        title,
        disabled,
        className: joinClass('dts-ctl-switch', className),
        onClick: () => { if (typeof onChange === 'function') onChange(checked !== true) },
      }, h('span', { className: 'dts-ctl-switch-thumb' }))
    }

    function Pill({ active = false, className, children, onClick, ...rest }) {
      const classes = joinClass('dts-ctl-pill', active === true ? 'dts-ctl-pill-active' : '', className)
      if (typeof onClick !== 'function') return h('span', { className: classes }, children)
      return h('button', {
        type: 'button',
        className: joinClass(classes, 'dts-ctl-pill-interactive'),
        onClick,
        ...rest,
      }, children)
    }

    function Tag({ tone = 'outline', className, children }) {
      return h('span', { className: joinClass('dts-ctl-tag', className), 'data-tone': tone }, children)
    }

    function SegmentedControl({ id, value, options, onChange, label, disabled = false, className }) {
      const enabled = options.filter(option => option.disabled !== true)
      const buttonRefs = useRef(new Map())
      const focusOption = (key) => {
        const button = buttonRefs.current.get(key)
        if (button !== undefined && typeof button.focus === 'function') button.focus()
      }
      const walk = (key) => {
        if (typeof onChange !== 'function' || enabled.length === 0) return
        if (key === 'Home') {
          if (enabled[0].value !== value) {
            onChange(enabled[0].value)
            focusOption(enabled[0].value)
          }
          return
        }
        if (key === 'End') {
          const last = enabled[enabled.length - 1]
          if (last.value !== value) {
            onChange(last.value)
            focusOption(last.value)
          }
          return
        }
        const step = key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1
        const current = enabled.findIndex(option => option.value === value)
        const next = enabled[(current + step + enabled.length) % enabled.length]
        if (next !== undefined && next.value !== value) {
          onChange(next.value)
          focusOption(next.value)
        }
      }
      const onKeyDown = (event) => {
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight'
          || event.key === 'ArrowUp' || event.key === 'ArrowDown'
          || event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          walk(event.key)
        }
      }
      return h('div', {
        role: 'tablist',
        'aria-label': label,
        className: joinClass('dts-ctl-segmented', className),
      }, options.map((option) => {
        const active = option.value === value
        return h('button', {
          key: option.value,
          ref: (element) => {
            if (element === null) buttonRefs.current.delete(option.value)
            else buttonRefs.current.set(option.value, element)
          },
          id: id + '-' + option.value,
          type: 'button',
          role: 'tab',
          'aria-selected': active,
          'aria-controls': id + '-' + option.value + '-panel',
          tabIndex: active ? 0 : -1,
          disabled: disabled === true || option.disabled === true,
          title: option.title,
          className: active ? 'dts-ctl-segment dts-ctl-segment-active' : 'dts-ctl-segment',
          onClick: () => { if (!active && typeof onChange === 'function') onChange(option.value) },
          onKeyDown,
        }, option.label)
      }))
    }

    function StateDot({ state, size, className }) {
      const edge = typeof size === 'number' ? size : (state === 'ongoing' ? 14 : 10)
      if (state === 'ongoing') {
        return h('span', {
          className: joinClass('dts-ctl-state-dot', 'dts-ctl-state-spinner', className),
          style: { width: edge, height: edge },
          'aria-hidden': 'true',
        }, h('span', { className: 'dts-ctl-state-spinner-ring' }))
      }
      return h('span', {
        className: joinClass('dts-ctl-state-dot', className),
        'data-state': state,
        style: { width: edge, height: edge },
        'aria-hidden': 'true',
      })
    }

    function DisclosureRow({ icon, title, open, expandable, onToggle, titleClassName, className, children }) {
      return h('div', { className: joinClass('dts-ctl-disclosure', className), 'data-open': open === true || undefined },
        h('div', { className: 'dts-ctl-disclosure-header' },
          h('button', {
            type: 'button',
            className: 'dts-ctl-disclosure-toggle',
            'aria-expanded': open === true,
            disabled: expandable === false,
            onClick: typeof onToggle === 'function' ? onToggle : undefined,
          },
            h('span', { className: 'dts-ctl-disclosure-icon' },
              open === true ? h(IconChevronDownOutlineRegular, { size: 14 }) : icon),
            h('span', { className: joinClass('dts-ctl-disclosure-title', titleClassName) }, title))),
        open === true ? children : null)
    }

    // Our own dialog layer, since the host modal stack is private to the host
    // primitive. It follows the same contract: portal to body, top-layer Escape,
    // a complete Tab trap from the container, and focus restoration.
    const modalLayers = []

    function modalFocusable(container) {
      if (container === null || typeof container.querySelectorAll !== 'function') return []
      return [...container.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      )].filter(element => typeof element.closest !== 'function' || element.closest('[inert], [hidden]') === null)
    }

    function modalTabTarget(dialog, active, shift) {
      const focusable = modalFocusable(dialog)
      if (focusable.length === 0) return dialog
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (active === dialog || active === null || active === undefined
        || typeof dialog.contains !== 'function' || !dialog.contains(active)) {
        return shift ? last : first
      }
      if (shift && active === first) return last
      if (!shift && active === last) return first
      return null
    }

    function Modal({ open, title, description, tone, children, footer, closeLabel, onClose }) {
      const dialogRef = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      useEffect(() => {
        if (open !== true || typeof document === 'undefined') return undefined
        const dialog = dialogRef.current
        if (dialog === null) return undefined
        const previous = document.activeElement
        const layer = { dialog }
        modalLayers.push(layer)
        const initial = (typeof dialog.querySelector === 'function'
          ? dialog.querySelector('[data-modal-autofocus]')
          : null) ?? modalFocusable(dialog)[0] ?? dialog
        if (typeof initial?.focus === 'function') initial.focus()
        const onKeyDown = (event) => {
          if (event.defaultPrevented || modalLayers[modalLayers.length - 1] !== layer) return
          if (event.key === 'Escape') {
            event.preventDefault()
            if (typeof closeRef.current === 'function') closeRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const target = modalTabTarget(dialog, document.activeElement, event.shiftKey)
          if (target === null) return
          event.preventDefault()
          if (typeof target.focus === 'function') target.focus()
        }
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('keydown', onKeyDown)
          const index = modalLayers.indexOf(layer)
          if (index >= 0) modalLayers.splice(index, 1)
          if (previous !== null && previous !== undefined && typeof previous.focus === 'function') previous.focus()
        }
      }, [open])
      if (open !== true) return null
      const content = h('div', { className: 'dts-ctl-modal-root', role: 'presentation' },
        h('div', { className: 'dts-ctl-modal-mask', 'aria-hidden': 'true', onClick: onClose }),
        h('div', {
          ref: dialogRef,
          tabIndex: -1,
          className: joinClass('dts-ctl-modal', tone === 'warning' ? 'dts-ctl-modal-warning' : ''),
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': title,
        },
          h('div', { className: 'dts-ctl-modal-content' },
            h('div', { className: 'dts-ctl-modal-header' },
              h('h2', { className: 'dts-ctl-modal-title' },
                tone === 'warning'
                  ? h(IconWarningOutlineRegular, { size: 18, className: 'dts-ctl-modal-warning-icon' })
                  : null,
                title),
              h('button', {
                type: 'button',
                className: 'dts-ctl-modal-close',
                'aria-label': closeLabel,
                onClick: onClose,
              }, h(IconCloseOutlineRegular, { size: 14 }))),
            description !== undefined && description !== ''
              ? h('p', { className: 'dts-ctl-modal-description' }, description)
              : null,
            children !== undefined && children !== null
              ? h('div', { className: 'dts-ctl-modal-body' }, children)
              : null),
          footer !== undefined && footer !== null
            ? h('div', { className: 'dts-ctl-modal-footer' }, footer)
            : null))
      if (typeof document !== 'undefined' && document.body !== undefined && typeof createPortal === 'function') {
        return createPortal(content, document.body)
      }
      return content
    }

    /*
     * Reads are cancellable snapshots; writes are user actions that must finish
     * reporting their result. A refresh therefore invalidates older reads, but
     * never invalidates an in-flight write. Only component disposal drops a
     * write response.
     */
    function createApiGate() {
      let readSequence = 0
      let writeSequence = 0
      let readController = null
      let disposed = false
      const beginRead = () => {
        if (disposed) {
          const controller = new AbortController()
          controller.abort()
          return { id: 0, signal: controller.signal }
        }
        if (readController !== null) readController.abort()
        readController = new AbortController()
        return { id: ++readSequence, signal: readController.signal }
      }
      const beginWrite = () => {
        readSequence += 1
        if (readController !== null) readController.abort()
        readController = null
        const id = ++writeSequence
        return { id: disposed ? 0 : id }
      }
      const isCurrent = id => !disposed && id !== 0 && id === readSequence
      const isWriteCurrent = id => !disposed && id !== 0
      const dispose = () => {
        disposed = true
        readSequence += 1
        if (readController !== null) readController.abort()
        readController = null
      }
      return { beginRead, beginWrite, isCurrent, isWriteCurrent, dispose }
    }

    function useApiGate() {
      const gateRef = useRef(null)
      if (gateRef.current === null) gateRef.current = createApiGate()
      const gate = gateRef.current
      useEffect(() => () => gate.dispose(), [gate])
      return gate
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
      confirmClass, busy, error, onCancel, onConfirm, t,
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
      }, error !== undefined && error !== null && error !== ''
        ? h('div', null,
          h(Notice, { kind: 'error' }, String(error)),
          children)
        : children)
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
    // drawn by the OS and cannot follow the app theme; this local menu keeps
    // the same material and selected check without depending on a host Client
    // package. State is local so adding a menu never shifts the hook order of
    // the owning tab.
    function MenuSelect({ value, options, onChange, label, variant = 'title' }) {
      const [open, setOpen] = useState(false)
      const rootRef = useRef(null)
      const triggerRef = useRef(null)
      const pendingFocusRef = useRef(null)
      const selected = options.find(option => option.value === value)
      const title = variant === 'title'
      const itemsOf = () => {
        if (rootRef.current === null || typeof rootRef.current.querySelectorAll !== 'function') return []
        return [...rootRef.current.querySelectorAll('.dts-ctl-menu-item')]
      }
      const focusTrigger = () => {
        const trigger = triggerRef.current
        if (trigger !== null && typeof trigger.focus === 'function') trigger.focus()
      }
      useEffect(() => {
        if (!open || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          if (rootRef.current !== null && !rootRef.current.contains(event.target)) setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.defaultPrevented) return
          event.preventDefault()
          setOpen(false)
          focusTrigger()
        }
        document.addEventListener('pointerdown', onPointerDown)
        // Capture so a menu inside a modal consumes Escape before the modal.
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])
      useEffect(() => {
        if (!open || rootRef.current === null) return
        const pending = pendingFocusRef.current
        pendingFocusRef.current = null
        const items = itemsOf()
        const target = pending === 'first'
          ? items[0]
          : pending === 'last'
            ? items[items.length - 1]
            : rootRef.current.querySelector('.dts-ctl-menu-item-active') ?? items[0]
        if (target !== null && target !== undefined && typeof target.focus === 'function') target.focus()
      }, [open])
      const onItemKeyDown = (event) => {
        if (rootRef.current === null) return
        if (event.key === 'Tab') {
          event.preventDefault()
          setOpen(false)
          focusTrigger()
          return
        }
        const items = itemsOf()
        const index = items.indexOf(event.currentTarget)
        if (index < 0) return
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp'
          && event.key !== 'Home' && event.key !== 'End') return
        event.preventDefault()
        let next = index
        if (event.key === 'ArrowDown') next = (index + 1) % items.length
        else if (event.key === 'ArrowUp') next = (index - 1 + items.length) % items.length
        else if (event.key === 'Home') next = 0
        else next = items.length - 1
        if (typeof items[next]?.focus === 'function') items[next].focus()
      }
      const onTriggerKeyDown = (event) => {
        if (event.key === 'Tab') {
          if (open) {
            event.preventDefault()
            setOpen(false)
          }
          return
        }
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        const edge = event.key === 'ArrowUp' ? 'last' : 'first'
        if (!open) {
          pendingFocusRef.current = edge
          setOpen(true)
          return
        }
        const items = itemsOf()
        const target = edge === 'first' ? items[0] : items[items.length - 1]
        if (target !== undefined && typeof target.focus === 'function') target.focus()
      }
      const choose = (next) => {
        setOpen(false)
        focusTrigger()
        if (next !== value && typeof onChange === 'function') onChange(next)
      }
      return h('div', {
        ref: rootRef,
        className: title ? 'dts-title-select-wrap' : 'dts-select-wrap',
      },
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: title ? 'dts-title-select' : 'dts-select',
          'aria-label': label,
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          onKeyDown: onTriggerKeyDown,
          onClick: () => setOpen(current => !current),
        },
          h('span', { className: title ? null : 'dts-select-label' }, selected !== undefined ? selected.label : value),
          h(IconChevronDownOutlineRegular, { size: title ? 15 : 12, className: title ? 'dts-title-select-icon' : 'dts-select-icon' })),
        open
          ? h('div', { className: 'dts-ctl-menu', role: 'menu', 'aria-label': label },
            options.map(option => h('button', {
              key: option.value,
              type: 'button',
              role: 'menuitemradio',
              'aria-checked': option.value === value,
              className: option.value === value
                ? 'dts-ctl-menu-item dts-ctl-menu-item-active'
                : 'dts-ctl-menu-item',
              onKeyDown: onItemKeyDown,
              onClick: () => choose(option.value),
            },
              h('span', { className: 'dts-ctl-menu-label' }, option.label),
              option.value === value
                ? h('span', { className: 'dts-ctl-menu-check', 'aria-hidden': 'true' },
                  h(IconCheckOutlineRegular, { size: 12 }))
                : null)))
          : null)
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

    function nextMcpDraft(server, draft, dirty) {
      return dirty === true ? draft : mcpServerDraft(server)
    }

    /**
     * A preset reset must clear both tools that still exist in the current
     * catalog and historical overrides for tools that were uninstalled. The
     * latter are invisible in the matrix but still counted in savedOverrides.
     */
    function resetPresetTools(allTools, savedOverrides) {
      const tools = {}
      const unsafe = new Set(['__proto__', 'constructor', 'prototype'])
      const add = (name) => {
        if (typeof name !== 'string' || name === '' || unsafe.has(name)) return
        tools[name] = null
      }
      for (const name of Object.keys(savedOverrides ?? {})) {
        add(name)
      }
      for (const tool of Array.isArray(allTools) ? allTools : []) {
        add(tool?.name)
      }
      return tools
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

    function McpServerCard({ server, t, reload, pauseSupported, onDirtyChange, gate }) {
      const [draft, setDraft] = useState(() => {
        const cached = settingsDraftCache.mcp.get(server?.name ?? '')
        return cached !== undefined ? cached : mcpServerDraft(server)
      })
      const [confirmManaged, setConfirmManaged] = useState(false)
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const [toolsOpen, setToolsOpen] = useState(null)
      const [expandedTools, setExpandedTools] = useState({})

      const tools = Array.isArray(server?.tools) ? server.tools : []
      const patchResult = mcpServerPatch(server, draft)
      const dirty = patchResult.error !== undefined || Object.keys(patchResult.patch).length > 0

      // A background refresh must not replace edits the user has not saved yet.
      useEffect(() => {
        setDraft(previous => nextMcpDraft(server, previous, dirty))
      }, [server, dirty])

      useEffect(() => {
        if (typeof onDirtyChange === 'function') onDirtyChange(server?.name ?? '', dirty)
      }, [server?.name, dirty, onDirtyChange])

      useEffect(() => () => {
        if (typeof onDirtyChange === 'function') onDirtyChange(server?.name ?? '', false)
      }, [server?.name, onDirtyChange])

      // Restoring an unsaved draft across plugin-page navigation is useful only
      // while it is still dirty; a clean card follows the server again.
      useEffect(() => {
        const name = server?.name ?? ''
        if (name === '') return
        if (dirty) settingsDraftCache.mcp.set(name, draft)
        else settingsDraftCache.mcp.delete(name)
      }, [server?.name, draft, dirty])

      const allNames = tools.map(tool => tool.name)
      const selected = draft?.selected === undefined ? null : draft.selected
      const checkedOf = name => selected === null || selected.includes(name)
      const statusState = mcpStatusStateOf(server)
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
        const request = gate.beginWrite()
        try {
          await api('/mcp-settings', { method: 'POST', body: { server: server.name, ...result.patch } })
          if (!gate.isWriteCurrent(request.id)) return
          setNotice({ kind: 'success', message: t('common.saved') })
          await reload()
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) setNotice({ kind: 'error', message: err.message })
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

    function McpTab({ data, t, report, reload, onDraftChange, gate }) {
      const [dirtyServers, setDirtyServers] = useState({})
      const [cleanupBusy, setCleanupBusy] = useState(false)
      const [confirmCleanup, setConfirmCleanup] = useState(false)
      const reportDirty = useCallback((name, dirty) => {
        setDirtyServers((previous) => {
          if ((previous[name] === true) === dirty) return previous
          const next = { ...previous }
          if (dirty) next[name] = true
          else delete next[name]
          return next
        })
      }, [])
      const dirtyCount = Object.keys(dirtyServers).length
      useEffect(() => {
        if (typeof onDraftChange === 'function') onDraftChange(dirtyCount > 0)
      }, [dirtyCount, onDraftChange])
      useEffect(() => () => {
        if (typeof onDraftChange === 'function') onDraftChange(false)
      }, [onDraftChange])
      const servers = Array.isArray(data?.mcpServers) ? data.mcpServers : []
      const liveServers = servers.filter(server => server?.stale !== true)
      const staleServers = servers.filter(server => server?.stale === true)
      const managedCount = liveServers.filter(server => server?.managed === true).length
      const managerAvailable = data?.mcpManagerAvailable === true
      const pauseSupported = data?.mcpPauseSupported === true
      const cleanupStale = async () => {
        setCleanupBusy(true)
        const request = gate.beginWrite()
        try {
          const result = await api('/mcp-cleanup', { method: 'POST', body: {} })
          if (!gate.isWriteCurrent(request.id)) return
          if (typeof report === 'function') {
            report('success', t('mcp.cleanupDone', { n: Array.isArray(result?.removed) ? result.removed.length : 0 }))
          }
          await reload()
        } catch (err) {
          if (gate.isWriteCurrent(request.id) && typeof report === 'function') report('error', err.message)
        } finally {
          setCleanupBusy(false)
        }
      }
      return h('div', { className: 'dts-stack' },
        h('div', { className: 'dts-card' },
          h('div', { className: 'dts-card-head' },
            h('div', { className: 'dts-col' },
              h('h3', { className: 'dts-card-title' },
                h(IconSettingsOutlineRegular, { size: 16 }),
                t('mcp.title')),
              h('p', { className: 'dts-card-desc' }, t('mcp.subtitle'))),
            liveServers.length > 0
              ? h(Tag, { tone: managedCount > 0 ? 'info' : 'quiet' },
                t('mcp.serverSummary', { managed: managedCount, total: liveServers.length }))
              : managerAvailable
                ? h(Tag, { tone: 'quiet' }, t('mcp.noServersTag'))
                : null),
          managerAvailable ? null : h(Notice, { kind: 'error' }, t('mcp.managerUnavailable')),
          managerAvailable && !pauseSupported
            ? h(Notice, { kind: 'warning' }, t('mcp.pauseUnavailable'))
            : null),
        managerAvailable && staleServers.length > 0
          ? h('div', { className: 'dts-card' },
            h('div', { className: 'dts-card-head' },
              h('div', { className: 'dts-col' },
                h('h3', { className: 'dts-card-title' },
                  h(IconInfoOutlineRegular, { size: 16 }),
                  t('mcp.staleTitle')),
                h('p', { className: 'dts-card-desc' },
                  t('mcp.staleDesc', {
                    count: staleServers.length,
                    names: staleServers.map(server => server?.name ?? '').filter(name => name !== '').join(', '),
                  }))),
              h(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: cleanupBusy,
                onClick: () => setConfirmCleanup(true),
              }, cleanupBusy ? t('common.saving') : t('mcp.cleanup'))))
          : null,
        managerAvailable
          ? (liveServers.length === 0
              ? (servers.length === 0
              ? h('div', { className: 'dts-card dts-mcp-empty' },
                h('div', { className: 'dts-mcp-empty-icon' }, h(IconSettingsOutlineRegular, { size: 18 })),
                h('div', { className: 'dts-mcp-empty-main' },
                  h('h3', { className: 'dts-card-title' }, t('mcp.empty')),
                  h('p', { className: 'dts-card-desc' }, t('mcp.emptyDesc'))))
                : null)
              : h('div', { className: 'dts-mcp-grid' },
                liveServers.map(server => h(McpServerCard, {
                  key: server.name,
                  server,
                  t,
                  reload,
                  pauseSupported,
                  gate,
                  onDirtyChange: reportDirty,
                }))))
          : null,
        h(ConfirmDialog, {
          open: confirmCleanup,
          title: t('mcp.cleanupConfirm.title'),
          description: t('mcp.cleanupConfirm.body', {
            count: staleServers.length,
            names: staleServers.map(server => server?.name ?? '').filter(name => name !== '').join(', '),
          }),
          tone: 'danger',
          confirmLabel: t('mcp.cleanupConfirm.confirm'),
          confirmClass: 'dts-btn-dangerFill',
          busy: cleanupBusy,
          onCancel: () => { if (!cleanupBusy) setConfirmCleanup(false) },
          onConfirm: () => {
            setConfirmCleanup(false)
            void cleanupStale()
          },
          t,
        }))
    }

    function SettingsCard(props) {
      const t = makeT(props)
      const resolveText = typeof props?.resolveText === 'function' ? props.resolveText : undefined
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [tab, setTab] = useState(() => (
        SETTINGS_TABS.includes(settingsDraftCache.tab) ? settingsDraftCache.tab : 'overview'
      ))
      const [notice, setNotice] = useState(null)
      const [modal, setModal] = useState(null)
      const [immediateEnable, setImmediateEnable] = useState(false)
      const [busy, setBusy] = useState(false)
      const [modalError, setModalError] = useState(null)
      const [pendingTab, setPendingTab] = useState(null)
      const [dirtyTabs, setDirtyTabs] = useState({})
      const gate = useApiGate()
      const { beginRead, beginWrite, isCurrent, isWriteCurrent } = gate
      const reportTabDirty = useCallback((name, dirty) => {
        setDirtyTabs((previous) => {
          if ((previous[name] === true) === dirty) return previous
          const next = { ...previous }
          if (dirty) next[name] = true
          else delete next[name]
          return next
        })
      }, [])
      const reportPresetsDirty = useCallback(dirty => reportTabDirty('presets', dirty), [reportTabDirty])
      const reportRulesDirty = useCallback(dirty => reportTabDirty('rules', dirty), [reportTabDirty])
      const reportMcpDirty = useCallback(dirty => reportTabDirty('mcp', dirty), [reportTabDirty])
      const reportDataDirty = useCallback(dirty => reportTabDirty('data', dirty), [reportTabDirty])
      useEffect(() => { settingsDraftCache.tab = tab }, [tab])

      const reload = useCallback(async () => {
        const request = beginRead()
        try {
          const next = await api('/overview', { signal: request.signal })
          if (!isCurrent(request.id)) return
          if (next?.mcpManagerAvailable === true) pruneMcpDrafts(next.mcpServers)
          setData(next)
          setError(null)
        } catch (err) {
          if (!isCurrent(request.id) || err?.name === 'AbortError') return
          setError(err)
        } finally {
          if (isCurrent(request.id)) setLoading(false)
        }
      }, [beginRead, isCurrent])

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
            h(Notice, { kind: 'error' }, t('common.error') + (error !== null ? ': ' + error.message : '')),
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
        setModalError(null)
        setPendingTab(null)
        setModal(data.enabled ? 'disable' : 'enable')
      }

      const confirmSwitch = async () => {
        const request = beginWrite()
        setBusy(true)
        setModalError(null)
        try {
          const body = data.enabled ? { enabled: false } : { enabled: true, immediate: immediateEnable }
          await api('/settings', { method: 'POST', body })
          if (!isWriteCurrent(request.id)) return
          setModal(null)
          report('success', t('common.saved'))
          setImmediateEnable(false)
          void reload()
        } catch (err) {
          if (isWriteCurrent(request.id)) setModalError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const requestTab = (next) => {
        if (next === tab) return
        const dirty = dirtyTabs[tab] === true
        if (dirty) {
          setNotice(null)
          setModalError(null)
          setPendingTab(next)
          setModal('discardTab')
          return
        }
        setNotice(null)
        setModalError(null)
        setTab(next)
      }

      const confirmModal = async () => {
        if (modal === 'discardTab') {
          const next = pendingTab
          setModal(null)
          setModalError(null)
          setPendingTab(null)
          if (next !== null && next !== tab) {
            clearSettingsDraft(tab)
            setDirtyTabs({})
            setNotice(null)
            setTab(next)
          }
          return
        }
        await confirmSwitch()
      }

      let body = null
      if (tab === 'overview') body = h(OverviewTab, { data, t })
      else if (tab === 'presets') body = h(PresetsTab, {
        data, t, report, reload, resolveText, gate,
        onDraftChange: reportPresetsDirty,
      })
      else if (tab === 'rules') body = h(RulesTab, {
        data, t, report, reload, gate,
        onDraftChange: reportRulesDirty,
      })
      else if (tab === 'mcp') body = h(McpTab, {
        data, t, report, reload, gate,
        onDraftChange: reportMcpDirty,
      })
      else body = h(DataTab, {
        data, t, report, reload, gate,
        onDraftChange: reportDataDirty,
      })

      const noticeNode = error !== null
            ? h(Notice, { kind: 'error' }, t('common.error') + (error.message !== undefined ? ': ' + error.message : ''))
        : notice === null
          ? null
          : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
            notice.kind === 'error'
              ? (notice.message !== '' ? notice.message : t('common.error'))
              : (notice.message !== '' ? notice.message : t('common.saved')))

      const modalOpen = modal === 'disable' || modal === 'enable' || modal === 'discardTab'
      const modalTitle = modal === 'discardTab'
        ? t('settings.discardTab.title')
        : modal === 'disable' ? t('settings.disable.title') : t('settings.enable.title')
      const modalDescription = modal === 'discardTab'
        ? t('settings.discardTab.body')
        : modal === 'disable' ? t('settings.disable.body') : t('settings.enable.body')
      const modalConfirmLabel = modal === 'discardTab'
        ? t('settings.discardTab.confirm')
        : modal === 'disable' ? t('settings.disable.confirm') : t('settings.enable.confirm')
      const persistence = data.persistence ?? null
      const persistenceNotice = persistence?.writesBlocked === true
        ? h(Notice, { kind: 'error' }, persistence.conflict?.copy
          ? t('settings.persistence.conflict', { path: persistence.conflict.copy })
          : t('settings.persistence.blocked'))
        : persistence?.lastWriteError
          ? h(Notice, { kind: 'warning' }, t('settings.persistence.writeFailed', { error: persistence.lastWriteError }))
          : persistence?.origin?.kind === 'recovered'
            ? h(Notice, { kind: 'warning' }, t('settings.persistence.recovered', { backup: persistence.origin.backup ?? '' }))
            : null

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
        h('div', { className: 'dts-tabbar' }, h(Tabs, { tab, onChange: requestTab, t })),
        persistenceNotice,
        noticeNode,
        data.enabled === false ? h(Notice, { kind: 'info' }, t('settings.disabledNote')) : null,
        h('fieldset', {
          className: 'dts-fieldset',
          disabled: data.enabled === false,
          id: 'dts-settings-tabs-' + tab + '-panel',
          role: 'tabpanel',
          'aria-labelledby': 'dts-settings-tabs-' + tab,
          tabIndex: -1,
        }, body),
        h(ConfirmDialog, {
          open: modalOpen,
          title: modalTitle,
          description: modalDescription,
          tone: modal === 'disable' ? 'warning' : undefined,
          confirmLabel: modalConfirmLabel,
          confirmVariant: 'primary',
          confirmClass: modal === 'disable' ? 'dts-btn-dangerFill' : '',
          busy,
          error: modalError,
          onCancel: () => { if (!busy) { setModal(null); setModalError(null); setPendingTab(null) } },
          onConfirm: confirmModal,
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
      const editable = tools.filter(tool => tool.guidance !== true && tool.protected !== true && tool.unmanageable !== true).length
      const calls = sumCalls(data.stats?.totals)
      const last = data.lastRecount
      const rules = data.rules ?? {}
      const ruleMode = rules.mode === 'off' ? t('overview.ruleOff') : t('overview.ruleSuggest')
      const compactionEvery = Number.isInteger(rules.n) && rules.n > 0 ? rules.n : 0
      const turnEvery = Number.isInteger(rules.turnN) && rules.turnN > 0 ? rules.turnN : 0
      const rulesHint = rules.mode === 'off'
        ? t('overview.rulesHintOff')
        : compactionEvery > 0 && turnEvery > 0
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
        }, h(Switch, {
          label: t('presets.allowModelStateDefault'),
          checked: allowModelStateDefault,
          disabled: busy,
          onChange: (next) => { void saveSettings({ allowModelStateDefault: next === true }) },
        })),
        h('p', { className: 'dts-hint' }, t('settings.note.newSessions')))
    }

    function PresetsTab({ data, t, report, reload, resolveText, onDraftChange, gate }) {
      const initialIds = pickPresetIds(data)
      const cached = settingsDraftCache.presets
      const initialScope = cached !== null && (cached.scope === PTC_SCOPE || initialIds.includes(cached.scope))
        ? cached.scope
        : (initialIds[0] ?? PTC_SCOPE)
      const [scope, setScope] = useState(initialScope)
      const [draft, setDraft] = useState(() => (cached !== null && cached.scope === initialScope ? { ...cached.draft } : {}))
      const [query, setQuery] = useState('')
      const [onlyChanged, setOnlyChanged] = useState(false)
      const [busy, setBusy] = useState(false)
      const [confirm, setConfirm] = useState(null)
      const [sortBy, setSortBy] = useState('name')
      const [expanded, setExpanded] = useState({})
      const [pendingScope, setPendingScope] = useState(null)

      const presetIds = useMemo(() => pickPresetIds(data), [data])
      const activeScope = scope === PTC_SCOPE || presetIds.includes(scope)
        ? scope
        : (presetIds[0] ?? PTC_SCOPE)
      const ptcView = activeScope === PTC_SCOPE
      const ptcExperimental = data.ptcExperimental === true

      const lastScopeRef = useRef(activeScope)
      useEffect(() => {
        if (lastScopeRef.current === activeScope) return
        lastScopeRef.current = activeScope
        setDraft({})
        setExpanded({})
        settingsDraftCache.presets = null
      }, [activeScope])
      const draftCount = Object.keys(draft).length
      useEffect(() => {
        settingsDraftCache.presets = draftCount > 0 ? { scope: activeScope, draft } : null
      }, [activeScope, draft, draftCount])
      useEffect(() => {
        if (typeof onDraftChange === 'function') onDraftChange(draftCount > 0)
      }, [draftCount, onDraftChange])
      useEffect(() => () => {
        if (typeof onDraftChange === 'function') onDraftChange(false)
      }, [onDraftChange])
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
      const fixed = scopedTools.filter(tool => tool.guidance === true || tool.protected === true || tool.unmanageable === true)
      const editable = scopedTools.filter(tool => tool.guidance !== true && tool.protected !== true && tool.unmanageable !== true)
      const unmanageable = scopedTools.filter(tool => tool.unmanageable === true)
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
      const switchScope = (next) => {
        setScope(next)
        setDraft({})
        setExpanded({})
        settingsDraftCache.presets = null
      }
      const chooseScope = (next) => {
        if (next === activeScope) return
        if (Object.keys(draft).length > 0) {
          setPendingScope(next)
          setConfirm('switch')
          return
        }
        switchScope(next)
      }
      const sortOptions = [
        { value: 'name', label: t('sort.name') },
        { value: 'source', label: t('sort.source') },
        { value: 'calls', label: t('sort.calls') },
        { value: 'changed', label: t('sort.changed') },
      ]

      const saveSettings = async (body, message) => {
        const request = gate.beginWrite()
        setBusy(true)
        try {
          await api('/settings', { method: 'POST', body })
          if (!gate.isWriteCurrent(request.id)) return false
          report('success', message ?? t('common.saved'))
          await reload()
          return true
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) report('error', err.message)
          return false
        } finally {
          setBusy(false)
        }
      }

      const saveDraft = async () => {
        if (activeScope === '' || Object.keys(draft).length === 0) return
        const ok = await saveSettings({ preset: activeScope, tools: draft })
        if (ok) setDraft({})
      }

      const resetPreset = async () => {
        const tools = resetPresetTools(allTools, savedOverrides)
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
        const request = gate.beginWrite()
        setBusy(true)
        try {
          const result = await api('/apply-all', { method: 'POST', body: { tools: patch } })
          if (!gate.isWriteCurrent(request.id)) return
          report('success', t('presets.applyLiveDone', {
            n: Array.isArray(result?.applied) ? result.applied.length : 0,
          }))
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const dynamicForPreset = data.dynamic?.presets?.[activeScope]
      const presetMeta = (data.availablePresets ?? []).find(preset => preset.id === activeScope)
      const overrideCount = Object.keys(savedOverrides).length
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
          queryText !== ''
            ? t('presets.noMatch')
            : onlyChanged ? t('presets.noChanged') : t('presets.noTools'))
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

      const headerOptions = [
        ...presetIds.map(id => ({ value: id, label: id })),
        { value: PTC_SCOPE, label: t('presets.ptcExperimental') },
      ]
      const headerDescription = ptcView
        ? h('p', { className: 'dts-card-desc' }, t('settings.ptc.desc'))
        : (presetMeta?.description ? h('p', { className: 'dts-card-desc' }, presetMeta.description) : null)
      const headerHead = h('div', { className: 'dts-card-head' },
        h('div', { className: 'dts-col' },
          h('h3', { className: 'dts-card-title' },
            h(IconAgentPresetOutlineRegular, { size: 16 }),
            h('span', null, t('presets.titleLabel')),
            h(MenuSelect, {
              variant: 'title',
              value: activeScope,
              options: headerOptions,
              onChange: chooseScope,
              label: t('presets.selectAria'),
            })),
          headerDescription),
        ptcView
          ? null
          : h(Tag, { tone: overrideCount > 0 ? 'info' : 'outline' },
            overrideCount > 0 ? t('presets.overrideCount', { n: overrideCount }) : t('presets.noOverride')))
      const headerBody = ptcView
        ? [
            h(InfoRow, {
              label: t('settings.ptc.label'),
              hint: ptcExperimental ? t('presets.ptcExperimental.on') : t('presets.ptcExperimental.off'),
              last: true,
            }, h(Switch, {
              label: t('settings.ptc.label'),
              checked: ptcExperimental,
              disabled: busy,
              onChange: (next) => { void saveSettings({ ptcExperimental: next === true }) },
            })),
            h('p', { className: 'dts-hint' }, t('settings.ptc.note')),
          ]
        : [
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
            h('p', { className: 'dts-hint' }, t('settings.excludedNote')),
          ]
      const headerCard = h('div', { className: 'dts-card' }, headerHead, ...headerBody)
      const noPresetCard = presetIds.length === 0
        ? h('div', { className: 'dts-card' },
          h('div', { className: 'dts-empty' },
            h(IconInfoOutlineRegular, { size: 16 }),
            t('presets.noPresets')),
          h('p', { className: 'dts-hint' }, t('settings.excludedNote')))
        : null

      const presetPanel = h('div', { className: 'dts-stack' },
        h(GlobalDefaultsCard, { data, t, busy, saveSettings }),
        headerCard,
        ptcView ? null : h('div', { className: 'dts-card' },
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
          unmanageable.length > 0 ? h('p', { className: 'dts-hint' }, t('presets.unmanageable', { names: unmanageable.map(tool => tool.name).join(', ') })) : null,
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
              }, t('presets.applyLive'))))), noPresetCard)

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
          onCancel: () => { setConfirm(null); setPendingScope(null) },
          onConfirm: resetOpen ? resetPreset : applyLive,
          t,
        }),
        h(ConfirmDialog, {
          open: confirm === 'switch',
          title: t('presets.discardDraft.title'),
          description: t('presets.discardDraft.body'),
          tone: 'warning',
          confirmLabel: t('presets.discardDraft.confirm'),
          confirmVariant: 'primary',
          confirmClass: 'dts-btn-dangerFill',
          busy: false,
          onCancel: () => { setConfirm(null); setPendingScope(null) },
          onConfirm: () => {
            const next = pendingScope
            setConfirm(null)
            setPendingScope(null)
            if (next !== null && next !== activeScope) switchScope(next)
          },
          t,
        }))
    }

    function RulesTab({ data, t, report, reload, onDraftChange, gate }) {
      const initial = data.rules ?? {}
      const cached = settingsDraftCache.rules
      const [mode, setMode] = useState(cached !== null ? cached.mode : (initial.mode === 'off' ? 'off' : 'suggest'))
      const [n, setN] = useState(cached !== null ? cached.n : String(initial.n ?? 3))
      const [turnN, setTurnN] = useState(cached !== null ? cached.turnN : String(initial.turnN ?? 0))
      const [minCalls, setMinCalls] = useState(cached !== null ? cached.minCalls : String(initial.minCalls ?? 5))
      const [windowDays, setWindowDays] = useState(cached !== null ? cached.windowDays : String(initial.windowDays ?? 7))
      const [idleDays, setIdleDays] = useState(cached !== null ? cached.idleDays : String(initial.idleDays ?? 30))
      const [busy, setBusy] = useState(false)
      const savedMode = initial.mode === 'off' ? 'off' : 'suggest'
      const saved = {
        n: String(initial.n ?? 3),
        turnN: String(initial.turnN ?? 0),
        minCalls: String(initial.minCalls ?? 5),
        windowDays: String(initial.windowDays ?? 7),
        idleDays: String(initial.idleDays ?? 30),
      }
      const dirty = mode !== savedMode || n !== saved.n || turnN !== saved.turnN
        || minCalls !== saved.minCalls || windowDays !== saved.windowDays || idleDays !== saved.idleDays

      useEffect(() => {
        settingsDraftCache.rules = dirty
          ? { mode, n, turnN, minCalls, windowDays, idleDays }
          : null
      }, [dirty, mode, n, turnN, minCalls, windowDays, idleDays])
      useEffect(() => {
        if (typeof onDraftChange === 'function') onDraftChange(dirty)
      }, [dirty, onDraftChange])
      useEffect(() => () => {
        if (typeof onDraftChange === 'function') onDraftChange(false)
      }, [onDraftChange])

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
        const request = gate.beginWrite()
        setBusy(true)
        try {
          await api('/settings', { method: 'POST', body: { rules: { mode, ...values } } })
          if (!gate.isWriteCurrent(request.id)) return
          report('success', t('common.saved'))
          await reload()
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) report('error', err.message)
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

    function DataTab({ data, t, report, reload, onDraftChange, gate }) {
      const recount = data.recount ?? {}
      const cached = settingsDraftCache.data
      const [rebuild, setRebuild] = useState(cached !== null ? cached.rebuild : recount.rebuildCompactCount !== false)
      const [onStart, setOnStart] = useState(cached !== null ? cached.onStart : recount.onStart !== false)
      const [pending, setPending] = useState(null)
      const busy = pending !== null
      const dirty = rebuild !== (recount.rebuildCompactCount !== false)
        || onStart !== (recount.onStart !== false)

      useEffect(() => {
        settingsDraftCache.data = dirty ? { rebuild, onStart } : null
      }, [dirty, rebuild, onStart])
      useEffect(() => {
        if (typeof onDraftChange === 'function') onDraftChange(dirty)
      }, [dirty, onDraftChange])
      useEffect(() => () => {
        if (typeof onDraftChange === 'function') onDraftChange(false)
      }, [onDraftChange])

      const top = useMemo(() => Object.entries(data.stats?.totals ?? {})
        .map(([name, row]) => ({ name, calls: Number(row?.calls) || 0 }))
        .sort((left, right) => right.calls - left.calls)
        .slice(0, 12), [data])
      const maxCalls = top.length > 0 ? top[0].calls : 0

      const saveSettings = async () => {
        const request = gate.beginWrite()
        setPending('save')
        try {
          await api('/settings', { method: 'POST', body: { recount: { rebuildCompactCount: rebuild, onStart } } })
          if (!gate.isWriteCurrent(request.id)) return
          report('success', t('common.saved'))
          await reload()
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) report('error', err.message)
        } finally {
          setPending(null)
        }
      }

      const recountNow = async () => {
        const request = gate.beginWrite()
        setPending('recount')
        try {
          const result = await api('/recount', { method: 'POST', body: { scope: 'all', rebuildCompactCount: rebuild } })
          if (!gate.isWriteCurrent(request.id)) return
          report('success', t('overview.recountDone', { sessions: result.recount?.sessions ?? 0, ms: result.recount?.ms ?? 0 }))
          await reload()
        } catch (err) {
          if (gate.isWriteCurrent(request.id)) report('error', err.message)
        } finally {
          setPending(null)
        }
      }

      const last = data.lastRecount
      const recountIssue = last?.ok === false
        ? t('data.recountFailed', { error: last.error ?? '' })
        : (last?.failed ?? 0) > 0
          ? t('data.recountPartial', { failed: last.failed })
          : null
      return h('div', { className: 'dts-stack' },
        recountIssue !== null ? h(Notice, { kind: 'warning' }, recountIssue) : null,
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
              icon: pending === 'save'
                ? h(StateDot, { state: 'ongoing', size: 14 })
                : h(IconSaveOutlineRegular, { size: 14 }),
              disabled: busy,
              'aria-busy': pending === 'save',
              onClick: () => { void saveSettings() },
            }, pending === 'save' ? t('common.saving') : t('data.saveSettings')),
            h(Button, {
              variant: 'primary',
              size: 'sm',
              icon: pending === 'recount'
                ? h(StateDot, { state: 'ongoing', size: 14 })
                : h(IconRefreshOutlineRegular, { size: 14 }),
              disabled: busy,
              'aria-busy': pending === 'recount',
              onClick: () => { void recountNow() },
            }, pending === 'recount' ? t('overview.recounting') : t('overview.recountNow')))))
    }

    /* ----------------------------------------------------------- session view */

    function SessionMcpCard({ data, sessionId, t, onApply, onReload }) {
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState(null)
      const servers = Array.isArray(data?.mcpServers) ? data.mcpServers : []
      const editDisabled = busy || data?.enabled === false
      const post = async (body, message) => {
        setBusy(true)
        try {
          const result = typeof onApply === 'function'
            ? await onApply({ session: sessionId, ...body })
            : { ok: false, error: 'MCP apply is unavailable' }
          if (result?.ok === true) setNotice({ kind: 'success', message })
          else setNotice({ kind: 'error', message: result?.error ?? t('common.error') })
        } catch (err) {
          setNotice({ kind: 'error', message: err.message })
        } finally {
          setBusy(false)
        }
      }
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
                  disabled: editDisabled,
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
      const [modalError, setModalError] = useState(null)
      const { beginRead, beginWrite, isCurrent, isWriteCurrent } = useApiGate()
      const chooseView = (next) => {
        const value = next === 'mcp' ? 'mcp' : 'tools'
        setView(value)
      }

      const reload = useCallback(async () => {
        if (sessionId === '') {
          setError(new Error('session id unavailable'))
          setLoading(false)
          return
        }
        const request = beginRead()
        try {
          const next = await api('/state.json?session=' + encodeURIComponent(sessionId), {
            signal: request.signal,
          })
          if (!isCurrent(request.id)) return
          setData(next)
          setError(null)
        } catch (err) {
          if (!isCurrent(request.id) || err?.name === 'AbortError') return
          setError(err)
        } finally {
          if (isCurrent(request.id)) setLoading(false)
        }
      }, [sessionId, beginRead, isCurrent])

      useEffect(() => { void reload() }, [reload])

      if (loading) {
        return h('div', { className: 'dts-page', 'data-conversation-composer-overlay': '' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h('div', { className: 'dts-loading' },
              h(StateDot, { state: 'ongoing', size: 16 }),
              t('session.loading'))))
      }

      if (data === null) {
        return h('div', { className: 'dts-page', 'data-conversation-composer-overlay': '' },
          h(StyleTag),
          h('div', { className: 'dts-card' },
            h(Notice, { kind: 'error' }, t('session.unavailable') + (error !== null ? ' (' + error.message + ')' : '')),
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
      const residualTools = Array.isArray(data.residualTools) ? data.residualTools : []
      const fixed = tools.filter(tool => tool.guidance === true || tool.protected === true || tool.unmanageable === true)
      const editable = tools.filter(tool => tool.guidance !== true && tool.protected !== true && tool.unmanageable !== true)
      const q = query.trim().toLowerCase()
      const windowDays = Number.isInteger(data.rules?.windowDays) && data.rules.windowDays > 0
        ? data.rules.windowDays
        : 7
      const windowCallsOf = (name) => data.trend?.[name]?.week ?? data.stats?.tools?.[name]?.calls ?? 0
      const editDisabled = busy || data.enabled === false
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
              disabled: editDisabled,
              onClick: () => { setResetImmediate(false); setModalError(null); setModal({ kind: 'reset' }) },
            }, t('session.reset'))
            : null))

      if (!managed) {
        return h('div', { className: 'dts-page', 'data-conversation-composer-overlay': '' },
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
          const delta = windowCallsOf(right.name) - windowCallsOf(left.name)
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
      const filteredResidual = residualTools.filter(tool => {
        if (q !== '' && !(tool.name.toLowerCase().includes(q) || String(tool.description ?? '').toLowerCase().includes(q))) return false
        if (onlyUsed && !used(tool.name)) return false
        return true
      }).sort(compareTools)

      const report = (kind, message) => setNotice({ kind, message: message ?? '' })

      const apply = async (extra, { message } = {}) => {
        const request = beginWrite()
        const body = { session: sessionId, ...(extra ?? {}) }
        setBusy(true)
        setModalError(null)
        try {
          const next = await api('/apply', { method: 'POST', body })
          if (isWriteCurrent(request.id)) {
            setData(next)
            setError(null)
            if (message !== undefined) report('success', message)
            setModal(null)
          } else {
            void reload()
          }
        } catch (err) {
          if (!isWriteCurrent(request.id)) return
          report('error', err.message)
          setModalError(err.message)
        } finally {
          setBusy(false)
        }
      }

      const applyMcp = async (body) => {
        const request = beginWrite()
        setBusy(true)
        try {
          const next = await api('/mcp-apply', { method: 'POST', body })
          if (isWriteCurrent(request.id)) {
            setData(next)
            setError(null)
          } else {
            void reload()
          }
          return { ok: true }
        } catch (err) {
          if (isWriteCurrent(request.id)) report('error', err.message)
          return { ok: false, error: err.message }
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
        const request = beginWrite()
        setBusy(true)
        try {
          const updated = await api('/model-state', {
            method: 'POST',
            body: { session: sessionId, allowModelState: next === true },
          })
          if (isWriteCurrent(request.id)) {
            setData(updated)
            setError(null)
          } else {
            void reload()
          }
        } catch (err) {
          if (!isWriteCurrent(request.id)) return
          report('error', err.message)
        } finally {
          setBusy(false)
        }
      }

      const toggleDynamic = async (next) => {
        const request = beginWrite()
        setBusy(true)
        try {
          const updated = await api('/dynamic', {
            method: 'POST',
            body: { session: sessionId, dynamic: next === true },
          })
          if (isWriteCurrent(request.id)) {
            setData(updated)
            setError(null)
          } else {
            void reload()
          }
        } catch (err) {
          if (!isWriteCurrent(request.id)) return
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

      const rowFor = (tool, readonly = false) => {
        const state = tool.state
        const pending = tool.pendingHide === true
        const pendingLoad = tool.pendingLoad === true
        const pendingNextRemove = tool.pendingNextRemove === true
        const undoable = !readonly && (pending || pendingLoad || pendingNextRemove)
        const targetVisible = state === 'resident' || (state === 'on-demand' && tool.loaded === true)
        return h('div', { key: tool.name, className: readonly ? 'dts-tool-row dts-tool-row-readonly' : 'dts-tool-row' },
          h('div', { className: 'dts-tool-main' },
            h('div', { className: 'dts-tool-name-row' },
              h(ToolName, {
                tool,
                expanded: expanded[tool.name] === true,
                onToggle: () => toggleExpanded(tool.name),
                t,
              }),
              readonly
                ? (typeof tool.mcpServer === 'string' && tool.mcpServer !== ''
                  ? h(Tag, { tone: 'outline' }, t('session.residual.server', { server: tool.mcpServer }))
                  : null)
                : tool.native === true ? h(Tag, { tone: 'neutral' }, t('presets.native'))
                  : tool.native === false ? h(Tag, { tone: 'quiet' }, t('presets.outside')) : null,
              // Pending states describe the difference between the setting and
              // the actual request header. A tool waiting for compaction is not
              // "not loaded" yet; only a settled hidden tool gets that tag.
              // "loaded" is the on-demand loaded setting. A pending load is
              // shown as "next send" instead; after compaction reset no
              // pending flag is shown, and the tool still reads as loaded.
              !readonly && state === 'on-demand' && tool.loaded === true && !undoable
                ? h(Tag, { tone: 'success' }, t('session.loaded')) : null,
              !readonly && state === 'on-demand' && !targetVisible && !pending && !pendingNextRemove
                ? h(Tag, { tone: 'neutral' }, t('session.notLoaded')) : null,
              pending ? h(Tag, { tone: 'warning' }, t('session.pendingHide')) : null,
              pendingNextRemove ? h(Tag, { tone: 'warning' }, t('session.pendingNextRemove')) : null,
              pendingLoad ? h(Tag, { tone: 'info' }, t('session.pendingLoad')) : null,
              undoable
                ? h('button', {
                  type: 'button',
                  className: 'dts-undo',
                  disabled: editDisabled,
                  title: t('session.undoHint'),
                  'aria-label': t('session.undo') + ' ' + tool.name,
                  onClick: () => undo(tool.name),
                }, t('session.undo')) : null,
              h('span', { title: t('session.weekHint', { d: windowDays }) },
                h(Tag, { tone: 'quiet' }, t('session.week', { d: windowDays, n: windowCallsOf(tool.name) })))),
            expanded[tool.name] === true && String(tool.description ?? '').trim() !== ''
              ? h('div', { className: 'dts-tool-desc-open' }, tool.description)
              : null),
          h('div', { className: 'dts-tool-side' },
            readonly
              ? h(Tag, { tone: 'quiet' }, t('session.residual.readonly'))
              : h(ChoicePills, {
                value: state,
                options: stateOptions(t),
                disabled: editDisabled,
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
                disabled: editDisabled,
                t,
              }),
              collapsed ? null : h('div', { className: 'dts-source-body' }, group.tools.map(tool => rowFor(tool))))
          }))
        : h('div', { className: 'dts-tool-list' }, filtered.map(tool => rowFor(tool)))

      const stateForSuggestion = (value) => t(stateLabelKey(value))
      const whyForSuggestion = (item) => {
        if (item.rule === 'hot' && item.windowDays !== undefined) {
          return t('session.suggest.whyHot', { days: item.windowDays, calls: item.calls ?? 0 })
        }
        if (item.rule === 'idle' && item.idleDays !== undefined) {
          return t('session.suggest.whyIdle', { days: item.idleDays })
        }
        return item.why ?? ''
      }

      const pending = data.pendingRemovals ?? []
      const pendingModalOpen = modal !== null && modal.kind === 'pending'
      const resetModalOpen = modal !== null && modal.kind === 'reset'

      const noticeNode = error !== null
        ? h(Notice, { kind: 'error' }, t('common.error') + (error.message !== undefined ? ': ' + error.message : ''))
        : notice === null
          ? null
          : h(Notice, { kind: notice.kind === 'error' ? 'error' : 'success' },
            notice.kind === 'error'
              ? (notice.message !== '' ? notice.message : t('common.error'))
              : (notice.message !== '' ? notice.message : t('session.applied')))

      return h('div', { className: 'dts-page', 'data-conversation-composer-overlay': '' },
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
              disabled: editDisabled,
              onClick: () => { setModalError(null); setModal({ kind: 'pending' }) },
            }, t('session.pending.applyNow')))
          : null,
        !showMcp && filteredResidual.length > 0
          ? h('div', { className: 'dts-card dts-residual-card' },
            h('div', { className: 'dts-card-head' },
              h('div', { className: 'dts-col' },
                h('h3', { className: 'dts-card-title' }, t('session.residual.title', { n: filteredResidual.length })),
                h('p', { className: 'dts-card-desc' }, t('session.residual.note')))),
            h('div', { className: 'dts-tool-list' }, filteredResidual.map(tool => rowFor(tool, true))))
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
                h('p', { className: 'dts-hint' }, whyForSuggestion(item) + ' · ' + (item.rule ?? ''))),
              h('div', { className: 'dts-actions' },
                h(Button, {
                  variant: 'outline',
                  size: 'sm',
                  disabled: editDisabled,
                  onClick: () => applyTools({ [item.tool]: item.to }),
                }, t('session.suggest.add')),
                h(Button, {
                  variant: 'ghost',
                  size: 'sm',
                  disabled: editDisabled,
                  onClick: () => setIgnored(previous => ({ ...previous, [item.tool + ':' + item.rule]: true })),
                }, t('session.suggest.ignore'))))))
          : null,
        showMcp
          ? h(SessionMcpCard, {
            data,
            sessionId,
            t,
            onApply: applyMcp,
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
            disabled: editDisabled,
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
                        tool.unmanageable === true ? h(Tag, { tone: 'quiet' }, t('session.unmanageable')) : null,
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
              q !== '' || group !== 'all' || onlyUsed ? t('session.noMatch') : t('session.noTools'))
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
          error: modalError,
          onCancel: () => { setModal(null); setModalError(null) },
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
          error: modalError,
          onCancel: () => { setModal(null); setModalError(null) },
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
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          ctx.effect(() => {
            const onBeforeUnload = (event) => {
              if (!hasUnsavedDrafts()) return
              event.preventDefault()
              event.returnValue = ''
            }
            window.addEventListener('beforeunload', onBeforeUnload)
            return () => window.removeEventListener('beforeunload', onBeforeUnload)
          }, 'dsh-tools-limit: beforeunload')
        }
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
    if (typeof globalThis !== 'undefined' && globalThis.__DSH_TOOLS_LIMIT_TEST__ === true) {
      Object.defineProperty(exports, '__testing', {
        value: {
          createApiGate,
          mcpServerDraft,
          mcpServerPatch,
          nextMcpDraft,
          resetPresetTools,
          settingsDraftCache,
          clearSettingsDraft,
          pruneMcpDrafts,
          modalTabTarget,
        },
        enumerable: false,
        configurable: true,
      })
    }
    return module.exports
  },
})
