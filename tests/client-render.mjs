// Offline render smoke test for the Toolbox client views.
// No browser or real React needed: a tiny hook runtime feeds scripted state so
// every tab and session mode is rendered once, catching reference errors in
// the JSX tree. The plugin's own controls, dictionaries and helpers are the
// real ones; only React is replaced by the tiny hook runtime.
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const scratchRoot = fs.mkdtempSync(join(tmpdir(), 'dsh-tools-limit-render-'))
const fixture = join(scratchRoot, 'dsh-client-render-under-test.mjs')
fs.writeFileSync(fixture, fs.readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8'))

let captured = null
globalThis.window = { __ModuleLoader__: { load (def) { captured = def } } }
await import(pathToFileURL(fixture).href)

let currentInstance = null
let currentSeeds = {}

function createElement (type, props, ...children) {
  const merged = { ...(props ?? {}) }
  if (children.length > 0) merged.children = children.length === 1 ? children[0] : children
  return { type, props: merged }
}

function useState (initial) {
  if (currentInstance === null) throw new Error('hook called outside render')
  const index = currentInstance.index++
  const seeds = currentInstance.seeds
  const value = index < seeds.length ? seeds[index] : (typeof initial === 'function' ? initial() : initial)
  return [value, () => {}]
}

function useRef (initial) {
  return { current: initial }
}

const React = {
  createElement,
  useState,
  useRef,
  useEffect () {},
  useCallback (fn) { return fn },
  useMemo (fn) { return fn() },
}

/* ----------------------------------------------------- module + registration */
let dicts = null
const registrations = {}
const ctx = {
  effect (fn) { return fn() },
  locale: {
    register (_ns, value) { dicts = value; return () => {} },
    bind () { return (key) => key },
  },
  slots: {
    inject (_name, fn) { return fn() },
    register (options, component) { registrations[options.name] = component; return () => {} },
  },
}
const exported = captured.factory((name) => {
  if (name === 'react') return React
  if (name === 'react-dom') return { createPortal: (node) => node }
  throw new Error('unexpected require ' + name)
})
exported.apply(ctx)

const SettingsCard = registrations['plugins.bundle.config']
const ToolboxView = registrations['conversation.view']
if (typeof SettingsCard !== 'function' || typeof ToolboxView !== 'function') {
  throw new Error('expected both slots to be registered')
}

const t = (key) => (dicts?.zh?.[key] ?? key)
const enT = (key) => (dicts?.en?.[key] ?? key)

/* ----------------------------------------------------- renderer */
let collected = []

function renderNode (node) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') { collected.push(String(node)); return }
  if (Array.isArray(node)) { for (const child of node) renderNode(child); return }
  if (typeof node !== 'object') return
  const type = node.type
  const props = node.props ?? {}
  if (typeof type === 'string') {
    if (type === 'style' || type === 'input') return
    const className = typeof props.className === 'string' ? props.className : ''
    if (type === 'button' && props.role === 'switch') {
      collected.push(String(props['aria-label'] ?? ''), props['aria-checked'] === true ? '[on]' : '[off]')
      if (props.disabled === true) collected.push('[disabled]')
      return
    }
    if (className.includes('dts-restore')) {
      collected.push(props.disabled === true ? '[restore-disabled]' : '[restore]')
    }
    if (type === 'button' && (className.includes('dts-title-select') || className.includes('dts-select'))
      && typeof props['aria-label'] === 'string') {
      collected.push(props['aria-label'])
    }
    if (className.includes('dts-ctl-pill') && typeof props.children === 'string') {
      const active = className.includes('dts-ctl-pill-active') || props['aria-pressed'] === true
      collected.push((active ? '●' : '○') + props.children)
      return
    }
    renderNode(props.children)
    return
  }
  if (typeof type === 'function') {
    const name = type.name || 'Anonymous'
    const previous = currentInstance
    currentInstance = { index: 0, seeds: Array.isArray(currentSeeds[name]) ? currentSeeds[name] : [] }
    let output
    try {
      output = type(props)
    } catch (error) {
      throw new Error(name + ': ' + (error && error.stack ? error.stack : error))
    } finally {
      currentInstance = previous
    }
    renderNode(output)
    return
  }
  throw new Error('unsupported element type ' + String(type))
}

function renderCase (name, component, props, seeds, expectations, inOrder, absent) {
  currentSeeds = seeds
  collected = []
  try {
    renderNode(createElement(component, props))
    const text = collected.join(' | ')
    for (const expected of expectations ?? []) {
      if (!text.includes(expected)) throw new Error('expected rendered text not found: ' + JSON.stringify(expected))
    }
    if (Array.isArray(inOrder)) {
      let cursor = -1
      for (const part of inOrder) {
        const next = text.indexOf(part, cursor + 1)
        if (next < 0) throw new Error('expected rendered order not found: ' + JSON.stringify(inOrder))
        cursor = next
      }
    }
    for (const part of absent ?? []) {
      if (text.includes(part)) throw new Error('unexpected rendered text found: ' + JSON.stringify(part))
    }
    console.log('PASS  ' + name)
    return true
  } catch (error) {
    console.log('FAIL  ' + name + '\n' + String(error?.stack ?? error))
    return false
  }
}

/* ----------------------------------------------------- fixtures */
const rawData = {
  ok: true,
  enabled: true,
  dynamic: { default: false, presets: {} },
  defaults: { unlisted: 'resident', allowModelState: false },
  rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
  recount: { scope: 'all', rebuildCompactCount: true },
  lastRecount: { at: Date.now(), scope: 'all', sessions: 3, calls: 42, ms: 2040 },
  presets: { standard: { web_fetch: 'off' }, cordis: {} },
  availablePresets: [{ id: 'standard', name: 'Standard' }, { id: 'cordis', name: 'Cordis' }],
  excludedPresets: ['chat', 'minimal'],
  mcpManagerAvailable: true,
  mcpPauseSupported: true,
  mcpServers: [
    {
      name: 'demo',
      managed: true,
      selected: null,
      autoLoad: true,
      autoStopMinutes: 10,
      enabled: true,
      toolLoading: 'eager',
      transport: 'stdio',
      configured: true,
      registered: true,
      paused: false,
      status: { state: 'connected' },
      tools: [
        { name: 'mcp__demo__ping', description: 'Ping the demo server.', state: 'resident', selected: true },
        { name: 'mcp__demo__echo', description: 'Echo a message.', state: 'on-demand', selected: true },
      ],
      toolCount: 2,
      consumerCount: 1,
    },
    {
      name: 'remote',
      managed: false,
      selected: ['mcp__remote__search'],
      autoLoad: false,
      autoStopMinutes: 0,
      enabled: false,
      toolLoading: 'on-demand',
      transport: 'http',
      configured: true,
      registered: true,
      paused: true,
      status: { state: 'failed' },
      tools: [
        { name: 'mcp__remote__search', description: 'Search remote.', state: 'resident', selected: true },
        { name: 'mcp__remote__fetch', description: '', state: 'off', selected: false },
      ],
      toolCount: 2,
      consumerCount: 3,
    },
  ],
  presetTools: { standard: ['pwsh', 'read'], cordis: ['pwsh', 'read'] },
  presetVisible: {
    standard: ['read', 'pwsh', 'tools_manager', 'web_fetch', 'web_search'],
    cordis: ['read', 'pwsh', 'tools_manager', 'web_fetch', 'web_search'],
  },
  tools: [
    { name: 'read', description: 'Read a file from the workspace.', guidance: true, protected: false },
    { name: 'pwsh', description: 'Run a PowerShell command.', guidance: false, protected: false },
    { name: 'tools_manager', description: 'Discover and load tools.', guidance: false, protected: true },
    { name: 'web_fetch', description: 'Fetch a URL.', guidance: false, protected: false },
    { name: 'web_search', description: 'Search the web.', guidance: false, protected: false },
  ],
  stats: {
    totals: {
      read: { calls: 20, lastAt: Date.now() },
      pwsh: { calls: 12, lastAt: Date.now() },
      web_search: { calls: 10, lastAt: Date.now() },
    },
    days: {},
  },
}
const enabledData = { ...rawData, enabled: false }
const onDemandData = { ...rawData, defaults: { unlisted: 'on-demand', allowModelState: false }, presets: {} }
const noPresetsData = {
  ...rawData,
  presets: {},
  presetTools: {},
  presetVisible: {},
  availablePresets: [],
  dynamic: { default: false, presets: {} },
}
const ptcPresetData = {
  ...rawData,
  presets: { ...rawData.presets, ptc: { web_search: 'resident' } },
  availablePresets: [...rawData.availablePresets, { id: 'ptc', name: 'PTC', ptc: true }],
  presetTools: { ...rawData.presetTools, ptc: ['pwsh', 'read'] },
  presetVisible: {
    ...rawData.presetVisible,
    ptc: ['read', 'pwsh', 'tools_manager', 'web_fetch', 'web_search'],
  },
}
const filteredData = {
  ...rawData,
  presetVisible: {
    ...rawData.presetVisible,
    standard: ['read', 'pwsh', 'tools_manager', 'web_fetch'],
  },
}
const timelineData = {
  ...rawData,
  defaults: { unlisted: 'on-demand', allowModelState: false },
  tools: [
    { name: 'timeline_tree', description: 'Manage a timeline tree.', guidance: false, protected: false, residentByDefault: true },
  ],
  presets: {},
  presetTools: { standard: [] },
  presetVisible: { standard: ['timeline_tree'] },
  stats: { totals: {}, days: {} },
}
const pluginManagerData = {
  ...rawData,
  presets: {},
  presetTools: { standard: ['plugin_manager'], cordis: ['plugin_manager'] },
  presetVisible: { standard: ['plugin_manager'], cordis: ['plugin_manager'] },
  presetToolDefaults: { standard: { plugin_manager: 'on-demand' } },
  tools: [
    { name: 'plugin_manager', description: 'Manage plugins.', guidance: false, protected: false },
  ],
  stats: { totals: {}, days: {} },
}
const error = new Error('network down')

const sessionData = {
  ok: true,
  sessionId: 'session-1',
  preset: 'cordis',
  managed: true,
  dynamic: true,
  enabled: true,
  mode: 'follow',
  allowModelState: false,
  pendingRemovals: ['web_search'],
  pendingLoads: [],
  pendingNextRemovals: [],
  compactCount: 2,
  turnCount: 4,
  rules: rawData.rules,
  suggestions: {
    computedAt: Date.now(),
    compactCount: 2,
    turnCount: 4,
    items: [{ tool: 'web_search', rule: 'hot', from: 'off', to: 'resident', calls: 12, why: '7d 内 12 次调用请求' }],
  },
  tools: [
    { name: 'read', description: 'Read a file.', guidance: true, protected: false, native: true, state: 'resident', loaded: false, inContext: true, dynamic: true, pendingHide: false, pendingLoad: false, pendingNextRemove: false },
    { name: 'tools_manager', description: 'Manager.', guidance: false, protected: true, native: false, state: 'resident', loaded: false, inContext: true, dynamic: true, pendingHide: false, pendingLoad: false, pendingNextRemove: false },
    { name: 'pwsh', description: 'Run a command.', guidance: false, protected: false, native: true, state: 'resident', loaded: false, inContext: true, dynamic: true, pendingHide: false, pendingLoad: false, pendingNextRemove: false },
    { name: 'web_fetch', description: 'Fetch URL.', guidance: false, protected: false, native: false, state: 'off', loaded: false, inContext: false, dynamic: true, pendingHide: false, pendingLoad: false, pendingNextRemove: false },
    { name: 'web_search', description: 'Search.', guidance: false, protected: false, native: true, state: 'off', loaded: false, inContext: true, dynamic: true, pendingHide: true, pendingLoad: false, pendingNextRemove: false },
    { name: 'skill', description: 'Skill.', guidance: false, protected: false, native: true, state: 'on-demand', loaded: true, inContext: true, dynamic: true, pendingHide: false, pendingLoad: false, pendingNextRemove: false },
  ],
  stats: { tools: { read: { calls: 20 }, pwsh: { calls: 5 }, web_search: { calls: 12 }, skill: { calls: 1 } } },
  trend: { read: { week: 2 }, pwsh: { week: 5 }, web_search: { week: 12 }, skill: { week: 20 } },
  totals: {},
  presetsConfig: { standard: { web_fetch: 'off' } },
  defaults: { unlisted: 'resident' },
  mcpPauseSupported: true,
  mcpServers: [
    {
      name: 'demo',
      managed: true,
      toolLoading: 'eager',
      enabled: true,
      transport: 'stdio',
      configured: true,
      registered: true,
      paused: false,
      status: { state: 'connected' },
      selected: null,
      autoLoad: true,
      autoStopMinutes: 0,
      toolCount: 3,
      activeCount: 2,
      loadedCount: 1,
      consumerCount: 2,
      session: { target: 'on', active: ['mcp__demo__ping', 'mcp__demo__echo'], offApplied: false, pendingOff: false },
    },
    {
      name: 'pending',
      managed: true,
      toolLoading: 'eager',
      enabled: true,
      transport: 'stdio',
      configured: true,
      registered: true,
      paused: true,
      status: { state: 'connected' },
      selected: ['mcp__pending__alpha'],
      autoLoad: false,
      autoStopMinutes: 15,
      toolCount: 1,
      activeCount: 0,
      loadedCount: 0,
      consumerCount: 1,
      session: { target: 'off', active: null, offApplied: false, pendingOff: true },
    },
  ],
}
const specialData = { ...sessionData, preset: 'ptc', managed: false, dynamic: false, pendingRemovals: [], suggestions: null }
const customPresetSessionData = { ...sessionData, preset: 'ops-ptc', presetName: '运维助手' }
const legacyOffData = {
  ...rawData,
  availablePresets: [{ id: 'standard', name: 'Legacy mode', offered: false }, { id: 'ptc' }],
}
const dynamicOffData = { ...sessionData, dynamic: false, pendingRemovals: [], suggestions: null, tools: sessionData.tools.map(tool => ({ ...tool, state: tool.state === 'off' ? 'off' : 'resident', loaded: false, pendingHide: false })) }
const unmanageableSessionData = {
  ...sessionData,
  pendingRemovals: [],
  suggestions: null,
  tools: [
    ...sessionData.tools,
    {
      name: 'cua_run_code',
      description: 'Run a TypeScript CUA program.',
      guidance: false,
      protected: false,
      unmanageable: true,
      native: false,
      state: 'resident',
      loaded: false,
      inContext: true,
      dynamic: true,
      pendingHide: false,
      pendingLoad: false,
      pendingNextRemove: false,
    },
  ],
}

const sourcePresetTools = [
  { name: 'alpha_official', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-web' },
  { name: 'zeta_official', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-fs' },
  { name: 'vendor_a_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: 'vendor-a' },
  { name: 'vendor_b_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: 'vendor-b' },
  { name: 'mcp__demo__echo', description: '', guidance: false, protected: false, residentByDefault: false, official: false, experimental: false, source: 'mcp:demo', mcpServer: 'demo' },
  { name: 'mcp__demo__ping', description: '', guidance: false, protected: false, residentByDefault: false, official: false, experimental: false, source: 'mcp:demo', mcpServer: 'demo' },
  { name: 'mcp__other__pong', description: '', guidance: false, protected: false, residentByDefault: false, official: false, experimental: false, source: 'mcp:other', mcpServer: 'other' },
  { name: 'mystery_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: null },
]
const sourcePresetData = {
  ...rawData,
  presets: { standard: {} },
  presetTools: { standard: ['zeta_official'] },
  presetVisible: { standard: sourcePresetTools.map(tool => tool.name) },
  tools: sourcePresetTools,
}
const sourcePresetMixedData = {
  ...sourcePresetData,
  presets: { standard: { alpha_official: 'off' } },
}
const experimentalPresetTools = [
  { name: 'read', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-fs' },
  { name: 'stagehand_act', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native' },
  { name: 'stagehand_tabs', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native' },
  { name: 'plugin_market', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-plugin-market' },
  { name: 'timeline_tree', description: '', guidance: false, protected: false, residentByDefault: true, official: true, experimental: true, source: '@deepseek-ai/dsh-timeline' },
  { name: 'vendor_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, experimental: false, source: 'vendor-a' },
]
const experimentalPresetData = {
  ...rawData,
  presets: { standard: {} },
  presetTools: { standard: ['read'] },
  presetVisible: { standard: experimentalPresetTools.map(tool => tool.name) },
  tools: experimentalPresetTools,
}
const sourceSessionTools = [
  { name: 'alpha_official', description: '', guidance: false, protected: false, native: true, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-web' },
  { name: 'beta_official', description: '', guidance: false, protected: false, native: true, state: 'on-demand', loaded: false, dynamic: true, pendingHide: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-fs' },
  { name: 'vendor_tool', description: '', guidance: false, protected: false, native: false, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: false, source: 'vendor-x' },
  { name: 'mcp__demo__echo', description: '', guidance: false, protected: false, native: false, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: false, experimental: false, source: 'mcp:demo', mcpServer: 'demo' },
  { name: 'mcp__demo__ping', description: '', guidance: false, protected: false, native: false, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: false, experimental: false, source: 'mcp:demo', mcpServer: 'demo' },
  { name: 'mcp__other__pong', description: '', guidance: false, protected: false, native: false, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: false, experimental: false, source: 'mcp:other', mcpServer: 'other' },
  { name: 'zeta_unknown', description: '', guidance: false, protected: false, native: false, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: false, source: null },
]
const sourceSessionData = {
  ...sessionData,
  pendingRemovals: [],
  suggestions: null,
  tools: sourceSessionTools,
  stats: { tools: {} },
  trend: {},
  totals: {},
}

const bundleTerminal = { name: '@deepseek-ai/dsh-experimental-terminal-bundle', title: { zh: '持久终端', en: 'Persistent terminal' } }
const bundleTimeline = { name: '@deepseek-ai/dsh-timeline', title: { zh: '时间线', en: 'Timeline' } }
const bundleVendor = { name: 'vendor-bundle', title: 'Vendor Bundle' }
const bundlePresetTools = [
  { name: 'read', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-fs' },
  { name: 'terminal_close', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-tool-terminal', bundle: bundleTerminal },
  { name: 'terminal_open', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-tool-terminal', bundle: bundleTerminal },
  { name: 'user_terminal_list', description: '', guidance: false, protected: false, residentByDefault: false, official: true, experimental: true, source: '@deepseek-ai/dsh-terminal-panel', bundle: bundleTerminal },
  { name: 'timeline_tree', description: '', guidance: false, protected: false, residentByDefault: true, official: true, experimental: true, source: '@deepseek-ai/dsh-timeline', bundle: bundleTimeline },
  { name: 'vendor_a_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: 'vendor-a', bundle: bundleVendor },
  { name: 'vendor_b_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: 'vendor-b', bundle: bundleVendor },
  { name: 'mystery_tool', description: '', guidance: false, protected: false, residentByDefault: false, official: false, source: null },
]
const bundlePresetData = {
  ...rawData,
  presets: { standard: {} },
  presetTools: { standard: ['read'] },
  presetVisible: { standard: bundlePresetTools.map(tool => tool.name) },
  tools: bundlePresetTools,
}
const bundleSessionTools = [
  { name: 'read', description: '', guidance: false, protected: false, native: true, state: 'resident', loaded: false, dynamic: true, pendingHide: false, official: true, experimental: false, source: '@deepseek-ai/dsh-tool-fs' },
  { name: 'terminal_open', description: '', guidance: false, protected: false, native: false, state: 'on-demand', loaded: false, dynamic: true, pendingHide: false, official: true, experimental: true, source: '@deepseek-ai/dsh-tool-terminal', bundle: bundleTerminal },
  { name: 'user_terminal_list', description: '', guidance: false, protected: false, native: false, state: 'on-demand', loaded: false, dynamic: true, pendingHide: false, official: true, experimental: true, source: '@deepseek-ai/dsh-terminal-panel', bundle: bundleTerminal },
]
const bundleSessionData = {
  ...sessionData,
  pendingRemovals: [],
  suggestions: null,
  tools: bundleSessionTools,
  stats: { tools: {} },
  trend: {},
  totals: {},
}

const cardProps = { t, view: 'page' }
const enCardProps = { t: enT, view: 'page' }
const resolveZhText = text => typeof text === 'string'
  ? text
  : (text !== null && typeof text === 'object' ? (text.zh ?? text.en ?? '') : '')
const cardPropsResolved = { ...cardProps, resolveText: resolveZhText }
let failures = 0
const test = (...args) => { if (!renderCase(...args)) failures += 1 }

/* ----------------------------------------------------- settings card */
test('settings overview tab shows summary and navigation', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'overview', null, null, false, false],
}, ['工具面管理', '运行中', '概览', '工具', '总调用请求', '上次重算', '规则', '「策略」管默认与预设覆盖'], null, ['Toolbox · 工具管理', '预设外工具默认', '新会话允许模型修改工具状态', '立即重算'])

test('settings tabs place data after MCP', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'overview', null, null, false, false],
}, ['概览'], ['概览', '策略', '规则', 'MCP', '数据'])

test('settings policy has no separate PTC switch above the preset dynamic mode', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, [
  '全局默认', '以上默认只影响之后新建的会话', '此预设的动态模式', '预设覆盖',
], ['以上默认只影响之后新建的会话', '此预设的动态模式'], ['PTC 动态工具', '启用 PTC 动态工具', '切换会立即重新应用到活动 PTC 会话'])

test('PTC preset renders a binding matrix like other presets', SettingsCard, cardProps, {
  SettingsCard: [ptcPresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['ptc', {}, '', false, false, null, 'name', {}, null, true],
  MenuSelect: [true],
}, [
  '预设', '智能体模式（ptc）', 'web_search', 'read', '保存预设', '重置该预设', '应用到所有活动会话',
  '极简模式与聊天模式不参与管理', '智能体模式类预设（PTC 系）仅在路由支持 in-history 更新时受管',
], null, ['PTC 动态工具（实验）'])

test('settings preset menu labels built-in modes and marks a disabled Legacy mode', SettingsCard, cardProps, {
  SettingsCard: [legacyOffData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
  MenuSelect: [true],
}, [
  '预设', '传统模式（standard）', '需在 DSH「设置 → 会话模式」中启用', '智能体模式（ptc）',
], null, ['PTC 动态工具（实验）'])

test('settings policy with no manageable presets keeps only defaults and the empty notice', SettingsCard, cardProps, {
  SettingsCard: [noPresetsData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['', {}, '', false, false, null, 'name', {}],
}, [
  '全局默认',
  '没有可管理的预设', '极简模式与聊天模式不参与管理', '智能体模式类预设（PTC 系）仅在路由支持 in-history 更新时受管',
], null, ['此预设的动态模式', '保存预设', 'PTC 动态工具'])

test('preset menu does not contain the old PTC sentinel option', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
  MenuSelect: [true],
}, ['预设', 'cordis', 'standard'], null, ['PTC 动态工具（实验）'])

test('settings policy: preset title dropdown', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, ['预设', '此预设的动态模式', '跟随全局', 'cordis', '预设覆盖', '极简模式与聊天模式不参与管理'])

test('settings policy: preset without overrides says no overrides', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, ['预设覆盖', '无覆盖'])

test('settings policy: preset menu opens with available presets', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
  MenuSelect: [true],
}, ['预设', '排序', 'cordis', 'standard'], null, ['PTC 动态工具（实验）'])

test('settings policy: preset standard with overrides and draft', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', { web_fetch: 'off', web_search: 'on-demand' }, '', false, false, null, 'name', {}],
}, ['预设', '预设覆盖', 'web_fetch', 'web_search', '保存预设', '重置该预设', '应用到所有活动会话'])

test('settings policy: only-changed empty view', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', true, false, null, 'name', {}],
}, ['没有改动'])

test('settings policy: hidden description expands on click', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', { web_fetch: true }],
}, ['预设覆盖', 'Fetch a URL.'])

test('settings policy: sort by calls', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'calls', {}],
}, ['预设覆盖'], ['pwsh', 'web_search', 'web_fetch'])

test('settings policy: sort by source groups official tools', SettingsCard, cardProps, {
  SettingsCard: [sourcePresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'source', {}],
}, [
  'DSH 官方', '统一设置', 'alpha_official', 'zeta_official',
  'vendor-a', '统一设置', 'vendor_a_tool',
  'vendor-b', '统一设置', 'vendor_b_tool',
  'MCP · demo', '统一设置', 'mcp__demo__echo', 'mcp__demo__ping',
  'MCP · other', '统一设置', 'mcp__other__pong',
  '未知来源', '统一设置', 'mystery_tool',
], ['DSH 官方', '统一设置', 'alpha_official', 'zeta_official', 'vendor-a', '统一设置', 'vendor_a_tool', 'vendor-b', '统一设置', 'vendor_b_tool', 'MCP · demo', '统一设置', 'mcp__demo__echo', 'mcp__demo__ping', 'MCP · other', '统一设置', 'mcp__other__pong', '未知来源', '统一设置', 'mystery_tool'])

test('settings policy: mixed source group leaves uniform pills unselected', SettingsCard, cardProps, {
  SettingsCard: [sourcePresetMixedData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'source', {}],
}, [
  'DSH 官方', '统一设置', '○常驻', '○按需', '○禁用', 'alpha_official', 'zeta_official',
  'vendor-a', '统一设置', '●常驻', 'vendor_a_tool',
])

test('settings policy: source groups can collapse', SettingsCard, cardProps, {
  SettingsCard: [sourcePresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'source', { 'source-collapsed:official': true }],
}, [], ['DSH 官方', 'vendor-a', 'vendor_a_tool'], ['alpha_official', 'zeta_official'])

test('settings policy: official experimental plugins group separately', SettingsCard, cardProps, {
  SettingsCard: [experimentalPresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'source', {}],
}, [], [
  'DSH 官方', '统一设置', 'read',
  'DSH 实验性 · @deepseek-ai/dsh-experimental-browser-use-stagehand-native', '统一设置', 'stagehand_act', 'stagehand_tabs',
  'DSH 实验性 · @deepseek-ai/dsh-plugin-market', '统一设置', 'plugin_market',
  'DSH 实验性 · @deepseek-ai/dsh-timeline', '统一设置', 'timeline_tree',
  'vendor-a', '统一设置', 'vendor_tool',
], ['DSH 官方实验性', '第三方插件'])

test('settings policy: bundle groups merge components and use plugin titles', SettingsCard, cardPropsResolved, {
  SettingsCard: [bundlePresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'source', {}],
}, [
  'DSH 官方', 'read',
  'DSH 实验性 · 持久终端', '3 个工具',
  'terminal_close', 'terminal_open', 'user_terminal_list',
  'DSH 实验性 · 时间线', '1 个工具', 'timeline_tree',
  'Vendor Bundle', '2 个工具', 'vendor_a_tool', 'vendor_b_tool',
  '未知来源', 'mystery_tool',
], [
  'DSH 官方', 'read',
  'DSH 实验性 · 持久终端', '3 个工具',
  'terminal_close', 'terminal_open', 'user_terminal_list',
  'DSH 实验性 · 时间线', '1 个工具', 'timeline_tree',
  'Vendor Bundle', '2 个工具', 'vendor_a_tool', 'vendor_b_tool',
  '未知来源', 'mystery_tool',
], [
  '@deepseek-ai/dsh-terminal-panel', '@deepseek-ai/dsh-tool-terminal',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
])

test('settings policy: native tools stay resident, outside tools follow on-demand', SettingsCard, cardProps, {
  SettingsCard: [onDemandData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}, null, true],
}, ['预设内', '预设外', '固定 2 个（guidance / 受保护 / 不可管理）', '无法隐藏，按常驻显示'],
['pwsh', '[restore-disabled]', '●常驻', 'web_fetch', '[restore-disabled]', '○常驻', '●按需', 'web_search', '[restore-disabled]', '○常驻', '●按需'])

test('settings policy: fixed tools collapse into one disclosure row', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
}, ['固定 2 个（guidance / 受保护 / 不可管理）'], null, ['无法隐藏，按常驻显示', 'Read a file from the workspace.'])

test('settings policy: restore icon is gray only when at default', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
}, ['预设内', '预设外'], ['pwsh', '[restore-disabled]', 'web_fetch', '[restore]', 'web_search', '[restore-disabled]'])

test('settings policy: tool list is limited to the active preset', SettingsCard, cardProps, {
  SettingsCard: [filteredData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
}, ['预设覆盖', '预设内', '预设外'], ['pwsh', 'web_fetch'], ['web_search'])

test('settings policy: official timeline tools default resident', SettingsCard, cardProps, {
  SettingsCard: [timelineData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
}, ['timeline_tree', '预设外', '官方时间线工具', '[restore-disabled]'],
['timeline_tree', '预设外', '默认', '[restore-disabled]', '●常驻', '○按需', '○禁用'],
['压缩后卸载'])

test('settings policy: standard defaults plugin_manager to on-demand', SettingsCard, cardProps, {
  SettingsCard: [pluginManagerData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['standard', {}, '', false, false, null, 'name', {}],
}, ['预设内', 'plugin_manager'], ['plugin_manager', '●按需'])

test('settings policy: cordis keeps plugin_manager resident', SettingsCard, cardProps, {
  SettingsCard: [pluginManagerData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, ['预设内', 'plugin_manager'], ['plugin_manager', '●常驻'], ['●按需'])

test('settings rules tab', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'rules', null, null, false, false],
  RulesTab: ['suggest', '3', '0', '5', '7', '30', false],
}, ['自动规则', '每 N 次压缩评估', '每 N 轮对话评估', '窗口天数', '只建议（不自动应用）'],
  ['评估时机', '每 N 次压缩评估', '每 N 轮对话评估', '建议阈值', '窗口天数', '最少调用请求次数', '闲置天数'])

test('settings rules: overview names both trigger intervals', SettingsCard, cardProps, {
  SettingsCard: [{ ...rawData, rules: { ...rawData.rules, turnN: 5 } }, false, null, 'overview', null, null, false, false],
}, ['每 3 次压缩或每 5 轮评估'])

test('settings policy: model-state default for new sessions', SettingsCard, cardProps, {
  SettingsCard: [{ ...rawData, defaults: { unlisted: 'resident', allowModelState: true } }, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, ['新会话允许模型修改工具状态', '模型可在常驻 / 按需间切换未禁用的可配置工具', '新会话允许模型修改工具状态 | [on]'])

test('settings data tab', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'data', null, null, false, false],
  DataTab: [true, null],
}, ['调用请求统计', '按调用请求次数排序（前 12 个）；包含被拒绝或未执行的调用，PTC 内部调用按实际工具名计入；不含已归档和已删除的会话', '从会话日志重算', '从日志重算压缩次数与对话轮数', '立即重算'], null, ['启动时自动重算', '保存重算设置'])

test('settings data tab shows the pending recount operation', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'data', null, null, false, false],
  DataTab: [true, 'recount'],
}, ['重算中…'], null, ['立即重算'])

test('settings disabled state explains which settings remain editable', SettingsCard, cardProps, {
  SettingsCard: [enabledData, false, null, 'overview', null, null, false, false],
}, ['已暂停：默认策略、规则与统计仍可编辑', '会立即作用于活动会话的操作保持禁用'])

test('settings disabled state keeps new-session defaults editable after the PTC switch is retired', SettingsCard, cardProps, {
  SettingsCard: [enabledData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, ['动态模式默认', '以上默认只影响之后新建的会话'], null, ['PTC 动态工具', '启用 PTC 动态工具'])

test('settings rules card reports when evaluation is off', SettingsCard, cardProps, {
  SettingsCard: [{
    ...rawData,
    rules: { ...rawData.rules, mode: 'off' },
  }, false, null, 'overview', null, null, false, false],
}, ['不自动评估'], null, ['每 3 次压缩评估'])

test('settings enable modal', SettingsCard, cardProps, {
  SettingsCard: [enabledData, false, null, 'overview', null, 'enable', false, false],
}, [
  '恢复工具管理？',
  '不在最新请求头中的工具会立即隐藏',
  '仍在请求头中的会在各自下次成功压缩后移除',
  '等待期间目标为禁用的工具已不可调用',
  '立即应用到现有会话',
  '恢复',
  '取消',
], null, ['新的限制将在各自下次压缩成功后生效'])

test('settings enable modal explains the immediate-apply option when checked', SettingsCard, cardProps, {
  SettingsCard: [enabledData, false, null, 'overview', null, 'enable', true, false],
}, [
  '恢复工具管理？',
  '仍在请求头中的移除也会立即应用',
  '可能让这些会话重新读取整段上下文',
])

test('settings disable modal', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'overview', null, 'disable', false, false],
}, ['暂停工具管理？', '暂停后，所有工具恢复默认常驻'])

test('settings loading state', SettingsCard, cardProps, {
  SettingsCard: [null, true, null, 'overview', null, null, false, false],
}, ['加载中…'])

test('settings error state', SettingsCard, cardProps, {
  SettingsCard: [null, false, error, 'overview', null, null, false, false],
}, ['出错', 'network down', '重试'])

/* ----------------------------------------------------- session view */
test('session managed view with pending/suggestions/fixed', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, true, {}, false, null, null, false, 'name', {}],
}, ['工具管理', '预设 cordis', '动态模式 开', '动态模式 | [on]', '已对话 4 轮', '待压缩后移除', '仍在模型上下文里', '建议', '固定 2 个', '预设内', '预设外', '撤销'],
['pwsh', '预设内', 'skill', '预设内', '○常驻', '●按需', 'web_fetch', '预设外', 'web_search', '预设内'], ['待应用', '丢弃', '立即应用移除', '草稿', '· hot'])

test('session call frequency sits after tool tags and before state pills', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['本会话 7 天 5 次'], ['pwsh', '预设内', '本会话 7 天 5 次', '●常驻', '○按需', '○禁用'])

test('session shows an Agent-own tool as fixed and unmanageable', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [unmanageableSessionData, false, null, '', 'all', false, true, {}, false, null, null, false, 'name', {}],
}, ['固定 3 个（guidance / 受保护 / 不可管理）', 'cua_run_code', 'Agent 自有 · 无法隐藏', '无法隐藏，按常驻显示'])

test('session model state permission is off by default', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['允许模型修改工具状态', '默认跟随「策略 → 全局默认」的同名开关', '允许模型修改工具状态 | [off]'])

test('session model state permission can be switched on', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{ ...sessionData, allowModelState: true }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['允许模型修改工具状态', '按需工具的加载/卸载不受影响', '允许模型修改工具状态 | [on]'])

test('session model state permission is disabled and explained while dynamic mode is off', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{ ...sessionData, dynamic: false }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, [
  '当前动态模式关闭，此开关不会生效',
  '允许模型修改工具状态 | [off] | [disabled]',
])

const pendingOnlyData = {
  ...sessionData,
  pendingRemovals: ['skill'],
  suggestions: null,
  tools: sessionData.tools.map(tool => tool.name === 'skill'
    ? { ...tool, state: 'on-demand', loaded: false, pendingHide: true }
    : tool.name === 'web_search' ? { ...tool, pendingHide: false } : tool),
}
test('a tool still in context shows the removal tag instead of not-loaded', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [pendingOnlyData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['压缩后移除', '待压缩后移除', '撤销'], null, ['未加载', '待应用', '丢弃'])

const hiddenOnlyData = {
  ...sessionData,
  pendingRemovals: [],
  suggestions: null,
  tools: sessionData.tools.map(tool => tool.name === 'skill'
    ? { ...tool, state: 'on-demand', loaded: false, pendingHide: false }
    : tool.name === 'web_search' ? { ...tool, pendingHide: false } : tool),
}
test('a tool hidden from the next step shows not-loaded', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [hiddenOnlyData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['未加载'], null, ['压缩后移除', '待应用'])

const loadedAfterResetData = {
  ...hiddenOnlyData,
  tools: hiddenOnlyData.tools.map(tool => tool.name === 'skill'
    ? { ...tool, state: 'on-demand', loaded: true, inContext: false, pendingHide: false, pendingLoad: false, pendingNextRemove: false }
    : tool),
}
test('a loaded on-demand tool keeps the loaded tag while no request is in context', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [loadedAfterResetData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['已加载'], null, ['未加载', '压缩后移除', '下次发送加载'])

const pendingLoadData = {
  ...sessionData,
  pendingRemovals: [],
  pendingLoads: ['web_search'],
  pendingNextRemovals: [],
  suggestions: null,
  tools: sessionData.tools.map(tool => tool.name === 'web_search'
    ? { ...tool, state: 'resident', loaded: false, inContext: false, pendingHide: false, pendingLoad: true, pendingNextRemove: false }
    : tool),
}
test('a target-visible tool absent from the header shows next-send load and undo', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [pendingLoadData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['下次发送加载', '撤销'], null, ['压缩后移除', '未加载', '下次发送移除'])

const pendingNextRemoveData = {
  ...sessionData,
  pendingRemovals: [],
  pendingLoads: [],
  pendingNextRemovals: ['web_search'],
  suggestions: null,
  tools: sessionData.tools.map(tool => tool.name === 'web_search'
    ? { ...tool, state: 'off', loaded: false, inContext: true, pendingHide: false, pendingLoad: false, pendingNextRemove: true }
    : tool),
}
test('an immediately applied removal shows the next-send removal tag and undo', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [pendingNextRemoveData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['下次发送移除', '撤销'], null, ['压缩后移除', '未加载', '下次发送加载'])

test('session pending immediate confirmation', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, { kind: 'pending' }, null, false, 'name', {}],
}, ['立即应用这 1 项移除？', 'web_search'])

const residualSessionData = {
  ...sessionData,
  pendingRemovals: ['mcp__demo__ping'],
  suggestions: null,
  tools: [],
  residualTools: [
    {
      name: 'mcp__demo__ping',
      description: 'Ping the demo server.',
      mcpServer: 'demo',
      serverHidden: true,
      inContext: true,
      state: 'resident',
      loaded: false,
      native: false,
      guidance: false,
      protected: false,
      unmanageable: false,
      pendingHide: true,
      pendingLoad: false,
      pendingNextRemove: false,
    },
  ],
  stats: { tools: {} },
  trend: {},
}
test('header-resident managed MCP tools render as a read-only residue group', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [residualSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['MCP 受管残留（1）', '仍在模型请求头中', 'mcp__demo__ping', 'MCP：demo', '压缩后移除', '只读'], null, ['●常驻', '撤销'])

test('session reset confirmation', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, { kind: 'reset' }, null, true, 'name', {}],
}, ['重置为预设', '立即应用移除（可能整段重读）'])

test('session dynamic off notice', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [dynamicOffData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['动态模式 关', '动态模式 | [off]', '动态模式关闭：未禁用的工具保持常驻'])

test('session special preset read-only notice', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [specialData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['未纳入管理', '此预设不参与工具管理', '智能体模式（ptc）', '智能体模式类预设（PTC 系）需路由支持 in-history 更新'])

test('session header shows a custom preset display name and its id', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [customPresetSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['预设 运维助手（ops-ptc）'])

test('session loading state', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [null, true, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['加载本会话的工具面'])

test('session error state', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [null, false, error, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['无法读取本会话的工具面', 'network down', '重试'])

test('session descriptions expand on click', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, true, {}, false, null, null, false, 'name', { pwsh: true, read: true }],
}, ['Run a command.', 'Read a file.'])

test('session sort by calls', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'calls', {}],
}, ['工具管理'], ['skill', 'pwsh', 'web_fetch'])

test('session sort by source groups official tools', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sourceSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'source', {}],
}, [
  'DSH 官方', '统一设置', '○常驻', '○按需', '○禁用', 'alpha_official', 'beta_official',
  'vendor-x', '统一设置', '●常驻', 'vendor_tool',
  'MCP · demo', '统一设置', '●常驻', 'mcp__demo__echo', 'mcp__demo__ping',
  'MCP · other', '统一设置', '●常驻', 'mcp__other__pong',
  '未知来源', '统一设置', '●常驻', 'zeta_unknown',
], ['DSH 官方', '统一设置', '○常驻', '○按需', '○禁用', 'alpha_official', 'beta_official', 'vendor-x', '统一设置', '●常驻', 'vendor_tool', 'MCP · demo', '统一设置', '●常驻', 'mcp__demo__echo', 'mcp__demo__ping', 'MCP · other', '统一设置', '●常驻', 'mcp__other__pong', '未知来源', '统一设置', '●常驻', 'zeta_unknown'])

test('session bundle groups merge component sources and use plugin titles', ToolboxView, { t, sessionId: 'session-1', resolveText: resolveZhText }, {
  ToolboxView: [bundleSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'source', {}],
}, [
  'DSH 官方', 'read',
  'DSH 实验性 · 持久终端', '2 个工具',
  'terminal_open', 'user_terminal_list',
], [
  'DSH 官方', 'read',
  'DSH 实验性 · 持久终端', '2 个工具',
  'terminal_open', 'user_terminal_list',
], [
  '@deepseek-ai/dsh-terminal-panel', '@deepseek-ai/dsh-tool-terminal',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
])

test('session source groups can collapse', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sourceSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'source', { 'source-collapsed:official': true }],
}, [], ['DSH 官方', 'vendor-x', 'vendor_tool'], ['alpha_official', 'beta_official'])

/* ----------------------------------------------------- MCP settings */
test('settings MCP tab shows localized server metadata and hints without a load limit', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'mcp', null, null, false, false],
}, [
  'MCP 服务器', '受管 1 / 共 2',
  'demo', 'remote', '已连接', '连接失败', '已暂停', '已禁用',
  '传输 stdio', '加载方式 预加载', '加载方式 按需', '活跃会话 1', '活跃会话 3',
  '加载时包含的工具', '勾选决定加载此服务器时拉取哪些工具', '由 Toolbox 管理', '保存服务器',
  '新会话默认加载此服务器', '闲置后自动停止（分钟）',
  '工具选择与默认状态', '已选 2/2', '已选 1/2', '全选', '全不选',
  '回退默认', '显式覆盖优先', '旧会话不会被追溯加载', '自动停止默认关闭',
  '尚未由 Toolbox 管理', '开启托管前不生效',
], [], [
  '工具加载 eager', '工具加载 on-demand', '消费者', '单次 load 的工具名上限', '保存上限',
  'Ping the demo server.', 'Search remote.', '已移除的 MCP 服务器',
])

const manyMcpTools = ['one', 'two', 'three', 'four', 'five'].map(name => ({
  name: 'mcp__demo__' + name,
  description: 'Description ' + name,
  state: 'resident',
  selected: true,
}))
const manyMcpToolsData = {
  ...rawData,
  mcpServers: [{
    ...rawData.mcpServers[0],
    tools: manyMcpTools,
    toolCount: manyMcpTools.length,
    selected: null,
  }],
}
test('settings MCP: large tool lists start collapsed', SettingsCard, cardProps, {
  SettingsCard: [manyMcpToolsData, false, null, 'mcp', null, null, false, false],
}, ['demo', '工具选择与默认状态', '已选 5/5'], null, ['Description one', 'Description five', '全选', '全不选'])

const expandedMcpToolsData = {
  ...rawData,
  mcpServers: [rawData.mcpServers[0]],
}
test('settings MCP: tool name expands its description', SettingsCard, cardProps, {
  SettingsCard: [expandedMcpToolsData, false, null, 'mcp', null, null, false, false],
  McpServerCard: [
    { managed: true, autoLoad: true, autoStop: '10', selected: null, tools: {} },
    false, false, null, true, { 'mcp__demo__ping': true },
  ],
}, ['Ping the demo server.', 'mcp__demo__ping'], null, ['Echo a message.'])

test('settings MCP: edits show an unsaved state', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'mcp', null, null, false, false],
  McpServerCard: [{ managed: true, autoLoad: true, autoStop: '10', selected: ['mcp__demo__ping'], tools: {} }, false, false, null],
}, ['待保存', '保存服务器'])

const noMcpManagerData = { ...rawData, mcpManagerAvailable: false, mcpPauseSupported: false, mcpServers: [] }
test('settings MCP tab without manager shows a clear notice', SettingsCard, cardProps, {
  SettingsCard: [noMcpManagerData, false, null, 'mcp', null, null, false, false],
}, ['宿主没有可用的 MCP 管理器', 'MCP 服务器'], null, ['暂时没有 MCP 服务器', '暂无服务器'])

const noMcpServersData = { ...rawData, mcpServers: [] }
test('settings MCP tab with a manager and no servers shows a guided empty state', SettingsCard, cardProps, {
  SettingsCard: [noMcpServersData, false, null, 'mcp', null, null, false, false],
}, [
  'MCP 服务器', '暂无服务器', '暂时没有 MCP 服务器',
  '在官方 MCP 管理器中启用服务器后会出现在这里',
])

const noMcpPauseData = { ...rawData, mcpPauseSupported: false }
test('settings MCP tab without pause API warns about auto-stop', SettingsCard, cardProps, {
  SettingsCard: [noMcpPauseData, false, null, 'mcp', null, null, false, false],
}, ['宿主未提供 MCP 暂停接口', '自动停止不可用', 'demo', 'remote'])

test('settings MCP: managing on-demand server asks for eager conversion', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'mcp', null, null, false, false],
  McpServerCard: [{ managed: false, autoLoad: false, autoStop: '0', selected: null, tools: {} }, true, false, null],
}, ['保存时将转换并托管？', 'toolLoading 改为 eager', '继续编辑', '保存服务器'])

test('settings MCP: server save errors are shown', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'mcp', null, null, false, false],
  McpServerCard: [{ managed: true, autoLoad: true, autoStop: '10', selected: null, tools: {} }, false, false, { kind: 'error', message: 'conversion failed: mcp config locked' }],
}, ['conversion failed: mcp config locked'])

test('settings MCP: an empty selection warns that nothing will load', SettingsCard, cardProps, {
  SettingsCard: [rawData, false, null, 'mcp', null, null, false, false],
  McpServerCard: [{ managed: true, autoLoad: false, autoStop: '0', selected: [], tools: {} }, false, false, null],
}, ['已选 0/2', '没有选中任何工具：保存后加载此服务器不会提供任何工具'])

const staleMcpData = {
  ...rawData,
  mcpServers: [
    ...rawData.mcpServers,
    {
      ...rawData.mcpServers[0],
      name: 'ghost',
      stale: true,
      managed: false,
      paused: false,
      enabled: true,
      status: null,
      tools: [],
      toolCount: 0,
      consumerCount: 0,
    },
  ],
}
test('settings MCP: removed servers are separated and offer cleanup', SettingsCard, cardProps, {
  SettingsCard: [staleMcpData, false, null, 'mcp', null, null, false, false],
}, [
  '已移除的 MCP 服务器', 'ghost', '清理已移除服务器', '历史统计保留',
  '受管 1 / 共 2',
], [], ['暂无服务器'])

/* ----------------------------------------------------- MCP session */
test('session default view focuses on tools and hides the MCP card', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, [
  '工具管理', '工具', '允许模型修改工具状态', '只看有调用', '固定 2 个',
], null, ['MCP 服务器', '本会话单次加载上限', '没有由 Toolbox 托管的 MCP 服务器。'])

test('session MCP view hides the tools card and shows only MCP controls', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, [
  '工具管理', 'MCP', 'MCP 服务器',
], null, ['刷新状态', '允许模型修改工具状态', '只看有调用', '固定 2 个'])

test('session view menu opens with the shared Menu items', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
  MenuSelect: [true],
}, [
  '工具管理', '工具', 'MCP',
], null, ['MCP工具'])

test('session MCP card shows localized statuses and targets', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, [
  'MCP 服务器', 'demo', 'pending', '已加载', '待压缩后移除',
  '已连接', '活跃会话 2',
  '已暂停：开启即可恢复使用。',
  '使用中 2 / 已加载 1 / 工具 3', '全局活跃会话 2',
  '在本会话加载此服务器的选中工具', '在下次成功压缩后移除',
], null, ['connected', '消费者', '使用全局默认', '本会话单次加载上限'])

const emptySelectionSessionData = {
  ...sessionData,
  mcpServers: [{
    ...sessionData.mcpServers[0],
    selected: [],
    paused: false,
    activeCount: 0,
    loadedCount: 0,
    session: null,
  }],
}
test('session MCP card blocks loading a server with no selected tools and explains why', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [emptySelectionSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, [
  'demo', '未加载', '使用中 0 / 已加载 0 / 工具 3',
  '在本会话加载此服务器的选中工具（关闭后将在下次成功压缩时移除） | [off] | [disabled]',
  '此服务器在 Toolbox 设置中没有选中任何工具，本会话无法加载它',
], null, ['本会话加载此服务器的选中工具（关闭后将在下次成功压缩时移除） | [on]'])

test('session MCP view ignores stale load-limit fields', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{ ...sessionData, loadLimit: 9, loadLimitOverride: true }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, ['MCP 服务器'], null, ['本会话单次加载上限', '当前生效 9', '本会话覆盖', '使用全局默认'])

const noMcpSessionData = { ...sessionData, mcpServers: [] }
test('session MCP card shows a compact empty state with no load-limit field', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [noMcpSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, [
  'MCP 服务器',
  '没有由 Toolbox 托管的 MCP 服务器。', '在设置页的 MCP 分区开启托管后',
], null, ['开启：在本会话加载此服务器的选中工具', '本会话单次加载上限'])

test('session MCP card marks an applied removal', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{
    ...sessionData,
    mcpServers: [{
      ...sessionData.mcpServers[0],
      paused: false,
      session: { target: 'off', active: null, offApplied: true, pendingOff: false },
    }],
  }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, ['demo', '已移除'])

test('session special preset hides the MCP card', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [specialData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}, 'mcp'],
}, ['未纳入管理', '此预设不参与工具管理'], null, ['MCP 服务器', 'MCP'])

test('settings overview renders in English', SettingsCard, enCardProps, {
  SettingsCard: [rawData, false, null, 'overview', null, null, false, false],
}, [
  'Tool management', 'Overview', 'Policy', 'Rules', 'MCP', 'Data', 'Tools', 'Total call requests', 'Last recount',
  'Policy holds defaults and preset overrides',
])

test('PTC preset renders a binding matrix in English', SettingsCard, enCardProps, {
  SettingsCard: [ptcPresetData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['ptc', {}, '', false, false, null, 'name', {}, null, true],
  MenuSelect: [true],
}, [
  'Agent Mode (ptc)', 'web_search', 'read', 'Apply to all live sessions',
  'Minimal mode and Chat mode are never managed', 'Agent Mode–based presets (PTC-derived) are managed only when the route supports in-history updates',
], null, ['PTC dynamic tools (experimental)'])

test('settings policy has no separate PTC switch in English', SettingsCard, enCardProps, {
  SettingsCard: [rawData, false, null, 'presets', null, null, false, false],
  PresetsTab: ['cordis', {}, '', false, false, null, 'name', {}],
}, [
  'Global defaults', 'Dynamic mode for this preset',
], null, ['PTC dynamic tools', 'Enable PTC dynamic tools'])

test('session view renders controls and states in English', ToolboxView, { t: enT, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, '', 'all', false, true, {}, false, null, null, false, 'name', {}],
}, [
  'Toolbox', 'Switch Toolbox view', 'Tools', 'Resident', 'On demand', 'Disabled',
  'Only with requests', '2 fixed (guidance / protected / unmanageable)',
], null, ['工具管理', '常驻', '按需', '禁用'])

test('session call window follows the configured rule window', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{
    ...sessionData,
    rules: { ...sessionData.rules, windowDays: 14 },
  }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['本会话 14 天 5 次调用请求'])

test('session search shows a no-match message', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [sessionData, false, null, 'no-such-tool', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['没有匹配的工具。'], null, ['没有可显示的工具。'])

test('session disabled state tells the user to re-enable before editing', ToolboxView, { t, sessionId: 'session-1' }, {
  ToolboxView: [{ ...sessionData, enabled: false }, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['工具面管理已暂停；恢复后才能调整本会话的工具面。'])

test('header-resident managed MCP residue renders in English', ToolboxView, { t: enT, sessionId: 'session-1' }, {
  ToolboxView: [residualSessionData, false, null, '', 'all', false, false, {}, false, null, null, false, 'name', {}],
}, ['Managed MCP residue (1)', 'Still in the model request header', 'MCP: demo', 'read-only', 'removed after compaction'], null, ['●Resident', 'Undo'])

console.log('\n' + (failures === 0 ? 'ALL RENDER CASES PASSED' : failures + ' case(s) FAILED'))
if (failures > 0) process.exitCode = 1
fs.rmSync(scratchRoot, { recursive: true, force: true })
