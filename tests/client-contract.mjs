// Contract tests for the client's host-independent controls and its
// request/draft guards. The source is loaded with the same module-loader
// wrapper the browser uses, with a deliberately test-only hook surface.
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const scratchRoot = fs.mkdtempSync(join(tmpdir(), 'dsh-tools-limit-contract-'))
const fixture = join(scratchRoot, 'dsh-client-contract-under-test.mjs')
const source = fs.readFileSync(join(root, 'lib', 'client.js'), 'utf8')
fs.writeFileSync(fixture, source)

let captured = null
const windowListeners = new Map()
globalThis.__DSH_TOOLS_LIMIT_TEST__ = true
globalThis.window = {
  __ModuleLoader__: { load (def) { captured = def } },
  addEventListener (type, listener) {
    const list = windowListeners.get(type) ?? []
    list.push(listener)
    windowListeners.set(type, list)
  },
  removeEventListener (type, listener) {
    const list = windowListeners.get(type) ?? []
    windowListeners.set(type, list.filter(item => item !== listener))
  },
}
await import(pathToFileURL(fixture).href)

const React = {
  createElement () { return null },
  useState (value) { return [typeof value === 'function' ? value() : value, () => {}] },
  useRef (value) { return { current: value } },
  useEffect () {},
  useCallback (fn) { return fn },
  useMemo (fn) { return fn() },
}
const exported = captured.factory((name) => {
  if (name === 'react') return React
  if (name === 'react-dom') return { createPortal: (node) => node }
  throw new Error('unexpected require ' + name)
})
const testing = exported.__testing

let failures = 0
function test (name, fn) {
  try {
    fn()
    console.log('PASS  ' + name)
  } catch (error) {
    failures += 1
    console.log('FAIL  ' + name + '\n' + String(error?.stack ?? error))
  }
}
function assert (condition, message) {
  if (!condition) throw new Error(message)
}

test('source no longer requires the host primitives package', () => {
  assert(!source.includes("require('@deepseek-ai/dsh-client-ui-primitives')"), 'client still requires ui-primitives')
  const manifest = JSON.parse(fs.readFileSync(join(root, 'package.json'), 'utf8'))
  assert(manifest.dependencies?.['@deepseek-ai/dsh-client-ui-primitives'] === undefined, 'dependency still present')
  assert(manifest.peerDependencies?.['@deepseek-ai/dsh-client-ui-primitives'] === undefined, 'peer dependency still present')
  assert(!(manifest.dsh?.client?.inject ?? []).includes('@deepseek-ai/dsh-client-ui-primitives'), 'client inject still lists ui-primitives')
})

test('settings control bar keeps its row layout over the card stack', () => {
  assert(source.includes('.dts-card.dts-controlbar { flex-direction: row;'), 'control bar selector lost specificity to .dts-card')
})

test('host DOM access is limited to the composer-hide CSS rule', () => {
  assert(!source.includes('document.querySelector'), 'document.querySelector remains')
  assert(!source.includes('data-width-handle'), 'host width-handle selector remains')
  const rule = "[data-conversation-content]:has(.dts-page) [data-conversation-region='composer'] { display: none; }"
  assert(source.includes(rule), 'composer hide rule missing')
  assert(source.split('data-conversation-content').length - 1 === 1, 'unexpected host content selector')
  assert(source.split('data-conversation-region').length - 1 === 1, 'unexpected host composer selector')
})

test('session page uses the scrollport-migration layout instead of the removed overlay mark', () => {
  assert(!source.includes('data-conversation-composer-overlay'), 'removed host overlay mark remains')
  const page = source.split(/\r?\n/).find(line => line.startsWith('.dts-page {'))
  assert(page !== undefined, 'page rule missing')
  for (const decl of [
    'flex: 1 1 0;',
    'min-height: 0;',
    'z-index: 1;',
    'margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px));',
    'overflow-y: auto;',
  ]) {
    assert(page.includes(decl), 'page rule missing ' + decl)
  }
  assert(!page.includes('height: 100%'), 'page rule keeps the old height: 100%')
})

test('MCP draft survives a server refresh while it is dirty', () => {
  const server = {
    name: 'demo',
    managed: false,
    autoLoad: false,
    autoStopMinutes: 0,
    selected: null,
    tools: [{ name: 'mcp__demo__ping', state: 'resident' }],
  }
  const draft = {
    managed: true,
    autoLoad: false,
    autoStop: '0',
    selected: null,
    tools: {},
  }
  assert(testing.nextMcpDraft(server, draft, true) === draft, 'dirty draft was replaced')
  const refreshed = testing.nextMcpDraft(server, draft, false)
  assert(refreshed !== draft, 'clean draft was not refreshed')
  assert(refreshed.managed === false, 'clean draft did not adopt the refreshed server')
})

test('MCP draft comparison reports the expected save patch', () => {
  const server = {
    name: 'demo',
    managed: false,
    autoLoad: false,
    autoStopMinutes: 0,
    selected: null,
    tools: [],
  }
  const patch = testing.mcpServerPatch(server, {
    managed: true,
    autoLoad: true,
    autoStop: '15',
    selected: [],
    tools: {},
  }).patch
  assert(patch.managed === true, 'managed change missing')
  assert(patch.autoLoad === true, 'autoLoad change missing')
  assert(patch.autoStopMinutes === 15, 'autoStop change missing')
  assert(Array.isArray(patch.selected) && patch.selected.length === 0, 'selected change missing')
  assert(testing.mcpServerPatch(server, {
    managed: false,
    autoLoad: false,
    autoStop: '-1',
    selected: null,
    tools: {},
  }).error === 'autoStop', 'invalid autoStop was accepted')
  assert(testing.mcpServerPatch(server, {
    managed: false,
    autoLoad: false,
    autoStop: '10081',
    selected: null,
    tools: {},
  }).error === 'autoStop', 'autoStop above the host limit was accepted')
  assert(testing.mcpServerPatch(server, {
    managed: false,
    autoLoad: false,
    autoStop: '',
    selected: null,
    tools: {},
  }).error === 'autoStop', 'empty autoStop was silently saved as zero')
})

test('MCP auto-stop input reads the event value before scheduling the draft update', () => {
  assert(
    !/setDraft\(previous => \(\{[^}]*autoStop: event\.currentTarget\.value/.test(source),
    'autoStop must not read event.currentTarget inside the state updater',
  )
  assert(
    /const value = event\.currentTarget\.value[\s\S]{0,400}?setDraft\(previous => \(\{ \.\.\.previous, autoStop: value \}\)\)/.test(source),
    'autoStop must capture the input value before setDraft',
  )
})

test('every full-round shape opts out of the host superellipse', () => {
  const lines = source.split(/\r?\n/)
  const rounded = lines.filter(line => /border-radius:\s*(?:999px|50%)\b/.test(line))
  assert(rounded.length > 0, 'expected full-round plugin shapes')
  for (const line of rounded) {
    assert(/corner-shape:\s*round\b/.test(line), 'full-round shape missing corner-shape: round: ' + line.trim())
  }
})

test('a read refresh does not invalidate an in-flight write', () => {
  const gate = testing.createApiGate()
  const first = gate.beginRead()
  assert(gate.isCurrent(first.id), 'first read is not current')
  assert(first.signal.aborted === false, 'first read aborted immediately')
  const second = gate.beginRead()
  assert(first.signal.aborted === true, 'superseded read was not aborted')
  assert(!gate.isCurrent(first.id), 'superseded read still current')
  assert(gate.isCurrent(second.id), 'second read is not current')
  const write = gate.beginWrite()
  assert(second.signal.aborted === true, 'write did not abort the pending read')
  assert(!gate.isCurrent(second.id), 'read survived a newer write')
  assert(gate.isWriteCurrent(write.id), 'write is not current')
  const refresh = gate.beginRead()
  assert(gate.isWriteCurrent(write.id), 'refresh invalidated the in-flight write')
  assert(gate.isCurrent(refresh.id), 'refresh read is not current')
  const nextWrite = gate.beginWrite()
  assert(!gate.isWriteCurrent(write.id), 'a newer write left the first write current')
  assert(gate.isWriteCurrent(nextWrite.id), 'newer write is not current')
  assert(!gate.isCurrent(refresh.id), 'write did not invalidate the refresh read')
  gate.dispose()
  assert(!gate.isWriteCurrent(write.id), 'dispose did not invalidate the first write')
  assert(!gate.isWriteCurrent(nextWrite.id), 'dispose did not invalidate the last write')
})

test('every client POST is guarded by a write gate', () => {
  const lines = source.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    if (!lines[index].includes("method: 'POST'")) continue
    const context = lines.slice(Math.max(0, index - 20), index + 1).join('\n')
    assert(context.includes('beginWrite()'), 'ungated POST near line ' + (index + 1))
  }
})

test('modal Tab target handles container focus and both wrap edges', () => {
  const first = { name: 'first', closest: () => null }
  const middle = { name: 'middle', closest: () => null }
  const last = { name: 'last', closest: () => null }
  const hidden = { name: 'hidden', closest: () => ({ inert: true }) }
  const items = [hidden, first, middle, last]
  const dialog = {
    querySelectorAll: () => items,
    contains: element => element === dialog || items.includes(element),
    focus () {},
  }
  assert(testing.modalTabTarget(dialog, dialog, false) === first, 'Tab from the container did not enter at the first control')
  assert(testing.modalTabTarget(dialog, dialog, true) === last, 'Shift+Tab from the container did not enter at the last control')
  assert(testing.modalTabTarget(dialog, last, false) === first, 'Tab from the last control did not wrap')
  assert(testing.modalTabTarget(dialog, first, true) === last, 'Shift+Tab from the first control did not wrap')
  assert(testing.modalTabTarget(dialog, middle, false) === null, 'Tab from a middle control was intercepted')
  assert(testing.modalTabTarget({ querySelectorAll: () => [], contains: () => true }, null, false) !== null, 'empty dialog had no Tab target')
})

test('settings draft cache clears the discarded tab only', () => {
  const cache = testing.settingsDraftCache
  cache.tab = 'presets'
  cache.presets = { scope: 'standard', draft: { read: 'off' } }
  cache.rules = { mode: 'suggest' }
  cache.mcp.set('demo', { managed: true })
  testing.clearSettingsDraft('presets')
  assert(cache.presets === null, 'preset draft was not discarded')
  assert(cache.rules !== null && cache.mcp.size === 1, 'another tab draft was cleared')
  testing.clearSettingsDraft('mcp')
  assert(cache.mcp.size === 0, 'MCP drafts were not discarded')
  testing.clearSettingsDraft('rules')
  assert(cache.rules === null, 'rules drafts were not discarded')
  assert(cache.data === undefined, 'the data tab still keeps a draft cache')
})

test('preset reset clears historical overrides outside the current catalog', () => {
  const overrides = JSON.parse('{"read":"off","removed_tool":"on-demand","__proto__":"off"}')
  const tools = testing.resetPresetTools(
    [{ name: 'read' }, { name: 'pwsh' }],
    overrides,
  )
  assert(tools.read === null && tools.pwsh === null, 'current catalog tools were not reset')
  assert(tools.removed_tool === null, 'historical override for an uninstalled tool was not reset')
  assert(!Object.hasOwn(tools, '__proto__'), 'unsafe historical key was not skipped')
  assert(Object.getPrototypeOf(tools) === Object.prototype, 'reset payload changed its prototype')
  assert(!Object.hasOwn(tools, 'toString'), 'Object.prototype name was treated as a tool')
  assert(!Object.hasOwn(tools, 'hasOwnProperty'), 'Object.prototype helper was treated as a tool')
  assert(
    JSON.stringify(testing.resetPresetTools([], { removed_tool: 'resident' })) === '{"removed_tool":null}',
    'empty catalog did not produce the historical reset payload',
  )
})

test('MCP drafts are pruned only for servers that no longer have a card', () => {
  const cache = testing.settingsDraftCache
  cache.mcp.clear()
  cache.mcp.set('keep', { managed: true })
  cache.mcp.set('gone', { managed: true })
  cache.mcp.set('stale', { managed: true })
  const changed = testing.pruneMcpDrafts([
    { name: 'keep' },
    { name: 'stale', stale: true },
  ], true)
  assert(changed === true, 'unreachable MCP drafts were not pruned')
  assert(cache.mcp.has('keep'), 'active MCP draft was removed')
  assert(!cache.mcp.has('gone'), 'removed server draft survived')
  assert(!cache.mcp.has('stale'), 'stale server draft survived')
  const before = cache.mcp.size
  assert(testing.pruneMcpDrafts([{ name: 'keep' }], false) === false, 'unavailable manager pruned drafts')
  assert(cache.mcp.size === before, 'unavailable manager changed the draft cache')
  assert(testing.pruneMcpDrafts([{ name: 'keep' }], true, false) === false, 'unavailable inventory pruned drafts')
  assert(cache.mcp.size === before, 'unavailable inventory changed the draft cache')
  cache.mcp.clear()
})

test('preset labels use the current DSH mode names and keep the stable id', () => {
  const dict = {
    'preset.name.ptc': '智能体模式',
    'preset.name.standard': '传统模式',
    'preset.name.chat': '聊天模式',
    'preset.name.minimal': '极简模式',
    'preset.withId': '{name}（{id}）',
    'preset.notOffered': '{label} · 需在 DSH「设置 → 会话模式」中启用',
  }
  const t = (key, vars) => {
    let text = dict[key] ?? key
    for (const [name, value] of Object.entries(vars ?? {})) text = text.split('{' + name + '}').join(String(value))
    return text
  }
  assert(testing.presetLabelOf('ptc', t) === '智能体模式（ptc）', 'Agent Mode label')
  assert(testing.presetLabelOf({ id: 'standard' }, t) === '传统模式（standard）', 'Legacy mode label')
  assert(testing.presetLabelOf({ id: 'standard', offered: false }, t).endsWith('需在 DSH「设置 → 会话模式」中启用'), 'disabled Legacy annotation')
  assert(testing.presetLabelOf({ id: 'ops-ptc', name: '运维助手' }, t) === '运维助手（ops-ptc）', 'custom preset name')
  assert(testing.presetLabelOf({ id: 'ops-ptc' }, t) === 'ops-ptc', 'custom preset id fallback')
  assert(testing.presetLabelOf({ id: 'ops-ptc', name: 'ops-ptc' }, t) === 'ops-ptc', 'same custom name and id')
  assert(testing.presetLabelOf('', t) === '—', 'missing preset label')
})

test('preset menu keeps the host order and appends stale overrides', () => {
  const ids = testing.pickPresetIds({
    availablePresets: [{ id: 'ptc' }, { id: 'standard' }, { id: 'chat' }, { id: 'minimal' }, { id: 'zeta' }],
    excludedPresets: ['chat', 'minimal'],
    presets: { standard: {}, alpha: {} },
    dynamic: { presets: { beta: {} } },
  })
  assert(
    JSON.stringify(ids) === JSON.stringify(['ptc', 'standard', 'zeta', 'alpha', 'beta']),
    'unexpected preset order: ' + JSON.stringify(ids),
  )
})

test('host errors are mapped to localized messages with fallback', () => {
  const t = (key, vars) => {
    if (key === 'error.stateWriteFailed') return '状态写入失败：' + (vars?.error ?? '')
    if (key === 'error.mcpServerNotManaged') return 'MCP 服务器「' + (vars?.server ?? '') + '」未由 Toolbox 托管'
    if (key === 'mcp.pauseUnavailable') return '宿主未提供 MCP 暂停 API'
    return key
  }
  assert(testing.describeError(t, 'state write failed: disk full') === '状态写入失败：disk full', 'state write error')
  assert(testing.describeError(t, 'MCP server "demo" is not managed by Toolbox') === 'MCP 服务器「demo」未由 Toolbox 托管', 'MCP server error')
  assert(testing.describeError(t, 'auto-stop needs the host MCP pause API; the current host does not provide it') === '宿主未提供 MCP 暂停 API', 'MCP pause error')
  assert(testing.describeError(t, 'HTTP 503') === 'error.httpStatus', 'HTTP fallback error')
  assert(testing.describeError(t, 'some other host error') === 'some other host error', 'unknown error should stay verbatim')
})

test('plugin lifecycle owns the beforeunload listener', () => {
  const cache = testing.settingsDraftCache
  cache.presets = null
  cache.rules = null
  cache.mcp.clear()
  const cleanups = []
  const ctx = {
    effect (fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    locale: {
      register () { return () => {} },
      bind () { return key => key },
    },
    slots: {
      inject () { return undefined },
      register () { return undefined },
    },
  }
  exported.apply(ctx)
  const listeners = windowListeners.get('beforeunload') ?? []
  const listener = listeners[listeners.length - 1]
  assert(typeof listener === 'function', 'beforeunload listener was not registered')
  let prevented = 0
  const idle = { preventDefault () { prevented += 1 }, returnValue: undefined }
  listener(idle)
  assert(prevented === 0 && idle.returnValue === undefined, 'prompted without cached drafts')
  cache.rules = { mode: 'suggest' }
  const dirty = { preventDefault () { prevented += 1 }, returnValue: undefined }
  listener(dirty)
  assert(prevented === 1 && dirty.returnValue === '', 'cached draft was not protected')
  cache.rules = null
  for (const dispose of cleanups) dispose()
  assert((windowListeners.get('beforeunload') ?? []).length === 0, 'beforeunload listener survived disposal')
})

console.log('')
if (failures > 0) {
  console.log(failures + ' client contract test(s) FAILED')
  process.exitCode = 1
} else {
  console.log('ALL CLIENT CONTRACT TESTS PASSED')
}
fs.rmSync(scratchRoot, { recursive: true, force: true })
