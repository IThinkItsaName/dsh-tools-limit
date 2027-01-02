// Offline harness for the Tool Manager host half (v0.3): loads the real module
// with stubbed framework imports and drives its routes/events.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

const here = dirname(fileURLToPath(import.meta.url))
const libDir = join(here, '..', 'lib')
const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-tools-limit-host-'))
const scratch = name => join(scratchRoot, name)
const cacheStubUrl = pathToFileURL(join(here, 'cache-stub.mjs')).href

const source = readFileSync(join(libDir, 'index.js'), 'utf8')
  .replace("import z from '@deepseek-ai/schemastery'", `
function chain() { const o = {}; o.default = () => o; o.volatile = () => o; return o }
const z = { string() { return chain() }, object(value) { return value } }`)
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = definition => definition')
  .replace("import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'", `
const scopeOf = ctx => ctx?.__scopeKey
const scopeParentOf = key => key?.__scopeParent`)
  .replace("import { isAgentLoopRequest, projectToolUpdates } from '@deepseek-ai/dsh-llm'", `import { isAgentLoopRequest, projectToolUpdates } from '${cacheStubUrl}'`)
  // Shorten the model-issued load wait so the retryable connecting tests do not
  // sleep the production eight seconds.
  .replace('const MCP_LOAD_WAIT_MS = 8000', 'const MCP_LOAD_WAIT_MS = 300')

writeFileSync(scratch('ts-under-test.mjs'), source)
copyFileSync(join(libDir, 'mcp-pause-compat.js'), scratch('mcp-pause-compat.js'))
copyFileSync(join(libDir, 'state-paths.js'), scratch('state-paths.js'))
copyFileSync(join(libDir, 'zstd-frames.js'), scratch('zstd-frames.js'))
const mod = await import(pathToFileURL(scratch('ts-under-test.mjs')).href)
const cacheStub = await import(cacheStubUrl)

const stateFile = scratch('ts-state.json')
rmSync(stateFile, { force: true })
writeFileSync(stateFile, JSON.stringify({
  version: 6,
  enabled: true,
  // dynamic.default is on here so the cache/deferral tests can exercise
  // on-demand/off policies. The fixture keeps the old outside default
  // ("resident") so its many explicit-policy expectations stay stable; the
  // v6 defaults and preset-native split are covered by the defaults harness
  // and the last section below.
  dynamic: { default: true, presets: { slow: false, ptc: false, chat: true, minimal: true } },
  defaults: { unlisted: 'resident' },
  presets: {
    standard: { web_fetch: 'off', web_search: { state: 'on-demand', unloadOnCompact: false } },
    ptc: { read: 'off' },
    chat: { pwsh: 'off' },
    minimal: { pwsh: 'off' },
  },
  recount: { onStart: false },
  sources: { third_party_tool: 'dsh-example-plugin' },
}))

const defs = new Map()
for (const def of [
  { name: 'read', description: 'read a file', guidance: { text: 'use read' } },
  { name: 'pwsh', description: 'run a command' },
  { name: 'web_search', description: 'search the web' },
  { name: 'web_fetch', description: 'fetch a url' },
  { name: 'timeline_tree', description: 'manage a timeline tree' },
]) defs.set(def.name, def)

const agents = new Map()
// Per-Agent registries (AgentToolRegistry) register every tool up front but
// only add some of them to an Agent later. `known` still lists the gated
// names; `visible`/`getAll` include only the ones added to that Agent. Real
// examples: document_* (office skill), exit_plan_mode, team_task_*.
const gatedDefs = new Set()
const mcpRows = []
const mcpLeases = new Map()
const mcpPauseCalls = []
const mcpReleaseCalls = []
const mcpRestartCalls = []
const configEntries = []
let mcpConfigServers = {}
let toolUpdateMode = 'addition-only'

const mcpPausedForTool = name => [...mcpLeases].some(([server, leases]) =>
  leases.size > 0 && name.startsWith(`mcp__${server}__`))

const restrictLog = []
const logs = []
const routes = new Map()
const handlers = {}
const listenerOptions = {}
const scopeEvents = {}
const pluginBundles = []
const effectCleanups = []
const promptSections = new Map()

// Preset generation scopes: the plugin's own plugin tools per preset. Global
// tools (tools_manager, web_fetch, ...) are outside every preset and thus absent.
const presetNatives = {
  standard: new Set(['read', 'pwsh']),
  slow: new Set(['pwsh']),
  legacy: new Set(['read', 'pwsh']),
  'only-name': new Set(['pwsh']),
  ptc: new Set(['read', 'pwsh']),
  'ops-ptc': new Set(['read', 'pwsh']),
}
const presetScopes = new Map()
function presetScope (preset) {
  const id = preset ?? ''
  let scope = presetScopes.get(id)
  if (scope === undefined) {
    scope = { __preset: id, __native: presetNatives[id] ?? new Set() }
    presetScopes.set(id, scope)
  }
  return scope
}

function scopePresetId (scope) {
  if (scope === undefined || scope === null) return undefined
  if (typeof scope.__preset === 'string') return scope.__preset
  const parent = scope.__scopeKey?.__scopeParent
  if (parent !== undefined && typeof parent.__preset === 'string') return parent.__preset
  if (scope.session !== undefined && typeof scope.session.preset === 'string') return scope.session.preset
  return undefined
}

function scopeDefs (scope) {
  const preset = scopePresetId(scope)
  if (preset === undefined) return [...defs.values()]
  return [...defs.values()].filter(def => def.name !== 'run_code' || preset === 'ptc' || preset === 'ops-ptc')
}

function createAgent (id, preset) {
  const deny = new Set()
  const externalDeny = new Set()
  const guards = new Set()
  const own = new Set()
  const added = new Set()
  const api = {
    restrict ({ deny: list }) {
      deny.clear()
      for (const name of list) deny.add(name)
      restrictLog.push({ id, deny: [...list] })
      return () => { deny.clear() }
    },
    guard (guard) {
      guards.add(guard)
      return () => { guards.delete(guard) }
    },
    getAll () {
      return [...defs.values()].filter(def =>
        (!deny.has(def.name) || own.has(def.name)) && !externalDeny.has(def.name) && !mcpPausedForTool(def.name)
        && (!gatedDefs.has(def.name) || own.has(def.name) || added.has(def.name)))
    },
  }
  const agent = {
    id,
    session: { preset },
    ctx: { tools: api, __scopeKey: { __scopeParent: presetScope(preset), __native: own, __agentId: id } },
    _deny: deny,
    _own: own,
    _added: added,
    _externalDeny: externalDeny,
    _guards: guards,
  }
  agents.set(id, agent)
  return agent
}

function upsertMcpRow (name, patch = {}) {
  let row = mcpRows.find(candidate => candidate.name === name)
  if (row === undefined) {
    row = {
      name,
      toolLoading: 'eager',
      enabled: true,
      transport: 'stdio',
      configured: false,
      registered: false,
      status: { state: 'connected', toolCount: 0 },
    }
    mcpRows.push(row)
  }
  Object.assign(row, patch)
  return row
}

function syncMcpRowsFromConfig () {
  for (const entry of configEntries) {
    if (entry.options?.name === '@deepseek-ai/dsh-mcp-manager') {
      const servers = entry.options.config?.servers ?? {}
      for (const [name, config] of Object.entries(servers)) {
        upsertMcpRow(name, {
          toolLoading: config?.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
          enabled: config?.enabled !== false,
          transport: config?.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
          configured: true,
          registered: false,
        })
      }
    }
    if (entry.options?.name === '@deepseek-ai/dsh-mcp-manager/server') {
      const server = entry.options.config?.serverName
      if (typeof server === 'string' && server !== '') {
        upsertMcpRow(server, {
          toolLoading: entry.options.config?.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
          enabled: entry.options.config?.enabled !== false,
          transport: entry.options.config?.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
          configured: false,
          registered: true,
          status: { state: 'connected', toolCount: 0 },
        })
      }
    }
  }
}

const configEditorStub = {
  entries: () => configEntries,
  async edit (entry, change) {
    const next = change(entry.options.config ?? {}, {})
    entry.options.config = next
    if (entry.options.name === '@deepseek-ai/dsh-mcp-manager') {
      mcpConfigServers = next.servers ?? {}
    }
    syncMcpRowsFromConfig()
  },
  async editRow (entry, change) {
    const next = change(entry.options.config ?? {}, {})
    entry.options.config = next
    syncMcpRowsFromConfig()
  },
}

const mcpManagerStub = {
  inventory: () => mcpRows.map(row => ({
    ...row,
    paused: (mcpLeases.get(row.name)?.size ?? 0) > 0,
  })),
  isPaused: name => (mcpLeases.get(name)?.size ?? 0) > 0,
  async restart (name) {
    mcpRestartCalls.push(name)
  },
  config: {
    servers: {
      get: () => mcpConfigServers,
    },
  },
  pause (name) {
    const row = mcpRows.find(candidate => candidate.name === name)
    if (row === undefined || row.enabled === false) throw new Error(`MCP server "${name}" is not available`)
    mcpPauseCalls.push(name)
    let leases = mcpLeases.get(name)
    if (leases === undefined) {
      leases = new Set()
      mcpLeases.set(name, leases)
      row._prePauseStatus = row.status
      row.status = { state: 'disabled' }
    }
    const token = Symbol(name)
    leases.add(token)
    let released = false
    const release = async () => {
      if (released) return
      released = true
      const current = mcpLeases.get(name)
      if (current === undefined || !current.delete(token)) return
      mcpReleaseCalls.push(name)
      if (current.size === 0) {
        mcpLeases.delete(name)
        row.status = row._prePauseStatus ?? { state: 'connected', toolCount: 0 }
        delete row._prePauseStatus
      }
    }
    return { ready: Promise.resolve(), release }
  },
}

const services = {
  agents: { list: () => [...agents.values()], get: id => agents.get(id) },
  systemPrompt: {
    section (definition) {
      promptSections.set(definition.name, definition)
      return () => {
        if (promptSections.get(definition.name) === definition) promptSections.delete(definition.name)
      }
    },
  },
  agentPresets: {
    // DSH records the preset when the first turn starts. Tests leave
    // recordedPreset unset to exercise the pre-record window through the live
    // composition, which is what the host falls back to when it records.
    presetForSession: session => session?.recordedPreset ?? null,
    composedPreset: ctx => scopePresetId(ctx),
    offered: id => id !== 'legacy',
    acquireScope: async id => ({
      key: presetScope(id),
      [Symbol.asyncDispose]: async () => {},
    }),
    inspectCompositions (ctx) {
      if (ctx === undefined) {
        return [
          { id: 'ptc', modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }], leakedServices: [] },
          { id: 'ops-ptc', modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }], leakedServices: [] },
        ]
      }
      const parent = ctx?.__scopeKey?.__scopeParent
      if (parent === undefined || (parent.__preset !== 'ptc' && parent.__preset !== 'ops-ptc')) return []
      return [{ id: parent.__preset, modules: [{ moduleName: '@deepseek-ai/dsh-tool-registry-ptc' }], leakedServices: [] }]
    },
    list: async () => [
      { id: 'standard', name: 'Standard', description: 'built-in preset' },
      { id: 'chat', name: 'Chat' },
      { id: 'minimal', name: 'Minimal' },
      { preset: 'ptc', name: 'PTC' },
      { id: 'slow', name: 'Slow' },
      { key: 'legacy', isDefault: true },
      'not-an-object',
      null,
      { name: 'only-name' },
    ],
  },
  tools: {
    register (def) { defs.set(def.name, def); return () => { defs.delete(def.name) } },
    getAll: scope => scopeDefs(scope).filter(def => !gatedDefs.has(def.name)),
    visible (scope) {
      let entries
      if (scope?.__agentId !== undefined) {
        entries = agents.get(scope.__agentId)?.ctx.tools.getAll() ?? []
      } else {
        entries = scopeDefs(scope).filter(def => !gatedDefs.has(def.name))
      }
      return new Map(entries.map(def => [def.name, def]))
    },
    registered (name, scope) {
      const def = defs.get(name)
      if (def === undefined) return undefined
      if (!gatedDefs.has(name)) return def
      if (scope?.__agentId === undefined) return undefined
      const agent = agents.get(scope.__agentId)
      return agent?.ctx.tools.getAll().some(entry => entry.name === name) === true ? def : undefined
    },
    names (scope) {
      const native = scope?.__native ?? new Set()
      const known = new Set([...scopeDefs(scope).map(def => def.name), ...native])
      const restrictable = new Set([...known].filter(name => !native.has(name)))
      return { known, restrictable }
    },
  },
  pluginManager: {
    listBundles: async () => pluginBundles,
  },
  llm: {
    async resolveModelInfo (provider, model) {
      return { provider, id: model, name: model, ...(toolUpdateMode === undefined ? {} : { toolUpdate: toolUpdateMode }) }
    },
  },
  mcpManager: mcpManagerStub,
  configEditor: configEditorStub,
  webServer: {
    register (route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
  },
}

const ctx = {
  logger: () => ({ info: message => logs.push(message) }),
  on (name, handler, options) { handlers[name] = handler; listenerOptions[name] = options; return () => {} },
  inject (deps, callback) {
    const scope = {
      get: name => services[name],
      on (name, fn) { scopeEvents[name] = fn; return () => {} },
      agents: services.agents,
      tools: services.tools,
      systemPrompt: services.systemPrompt,
      effect (fn, label) { return ctx.effect(fn, label) },
    }
    callback(scope)
  },
  effect (fn, label) {
    const dispose = fn()
    if (typeof dispose === 'function') effectCleanups.push({ label: String(label ?? ''), dispose })
    return () => {}
  },
  get (name) { return services[name] },
}

mod.apply(ctx, { stateFile })

const invoke = (path, { method = 'GET', body, url } = {}) => {
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`no route ${path}`)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.method = method
  req.url = url ?? path
  return new Promise((resolve, reject) => {
    const chunks = []
    const res = {
      status: 200,
      writeHead (status) { res.status = status },
      end (payload) {
        try {
          if (payload) chunks.push(Buffer.from(payload))
          resolve({ status: res.status, body: chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8')) })
        } catch (error) { reject(error) }
      },
    }
    handler(req, res)
  })
}

const view = async id => (await invoke('/plugins/dsh-tools-limit/state.json', { url: `/plugins/dsh-tools-limit/state.json?session=${id}` })).body
const emit = (event, session, payload) => handlers['session/event']({ id: session }, payload)
const stateOf = () => JSON.parse(readFileSync(stateFile, 'utf8'))
const denyOf = id => [...agents.get(id)._deny].sort()
const guardDenialOf = (id, name) => {
  const agent = agents.get(id)
  const execution = { name, agent }
  for (const guard of agent._guards ?? []) {
    const denial = guard(execution)
    if (denial !== undefined) return denial
  }
  return undefined
}
const toolOf = (body, name) => body.tools.find(entry => entry.name === name)
const results = []
const check = (label, condition, detail) => results.push({ label, pass: Boolean(condition), detail })
const pm25 = () => { try { return stateOf() } catch (e) { return undefined } }
void pm25

// 1. initial policy + protected manager
createAgent('A', 'standard')
scopeEvents['agent/created']({ agent: agents.get('A') })
{
  const v = await view('A')
  check('tools_manager registered', defs.has('tools_manager'), [...defs.keys()].join(','))
  {
    const parameters = defs.get('tools_manager')?.parameters ?? {}
    const p = parameters.properties ?? parameters
    check('tools_manager exposes typed array/object load arguments',
      p.names?.type === 'array' && p.names?.items?.type === 'string'
      && p.servers?.type === 'array' && p.servers?.items?.type === 'string'
      && p.tools?.type === 'object' && p.tools?.additionalProperties === true,
      JSON.stringify({ names: p.names, servers: p.servers, tools: p.tools }))
    const definition = defs.get('tools_manager')
    const actions = Array.isArray(p.action?.enum) ? p.action.enum : []
    check('tools_manager advertises only its real actions and safe state values',
      actions.includes('set') && !actions.includes('clear')
      && String(p.tools?.description ?? '').includes('resident|on-demand')
      && !String(p.tools?.description ?? '').includes('off')
      && !String(definition?.description ?? '').includes('prototype')
      && String(p.immediate?.description ?? '').includes('load')
      && String(p.immediate?.description ?? '').includes('unload')
      && String(p.immediate?.description ?? '').includes('set')
      && String(definition?.description ?? '').includes('at most 5 results'),
      JSON.stringify({
        actions,
        tools: p.tools?.description,
        immediate: p.immediate?.description,
        description: definition?.description,
      }))
  }
  check('initial deny from preset', JSON.stringify(denyOf('A')) === JSON.stringify(['web_fetch', 'web_search']), JSON.stringify(denyOf('A')))
  check('manager protected + resident', toolOf(v, 'tools_manager')?.protected === true && toolOf(v, 'tools_manager')?.state === 'resident', JSON.stringify(toolOf(v, 'tools_manager')))
  check('guidance pinned', toolOf(v, 'read')?.state === 'resident' && toolOf(v, 'read')?.guidance === true)
  check('view has no queue field', v.queue === undefined && Array.isArray(v.pendingRemovals), JSON.stringify(Object.keys(v)))
}

// 2. settings change does not touch existing sessions; new sessions get the new snapshot
{
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'standard', tools: { web_fetch: 'resident', web_search: 'resident' } } })
  const v = await view('A')
  check('existing session policy frozen', toolOf(v, 'web_fetch')?.state === 'off' && toolOf(v, 'web_search')?.state === 'on-demand', `${toolOf(v, 'web_fetch')?.state}/${toolOf(v, 'web_search')?.state}`)
  check('existing deny unchanged', JSON.stringify(denyOf('A')) === JSON.stringify(['web_fetch', 'web_search']), JSON.stringify(denyOf('A')))
  createAgent('B', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('B') })
  const vb = await view('B')
  check('new session uses updated preset', denyOf('B').length === 0 && toolOf(vb, 'web_fetch')?.state === 'resident' && toolOf(vb, 'web_search')?.state === 'resident', JSON.stringify(denyOf('B')))
}

// 3. removal is deferred; last write wins; compaction/start does nothing; failed end keeps it; success applies
{
  let r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'off' } } })
  check('removal deferred (deny unchanged)', JSON.stringify(denyOf('A')) === JSON.stringify(['web_fetch', 'web_search']), JSON.stringify(denyOf('A')))
  check('pendingRemovals reports pwsh', r.body.pendingRemovals.includes('pwsh') && toolOf(r.body, 'pwsh')?.pendingHide === true, JSON.stringify(r.body.pendingRemovals))
  r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'resident' } } })
  check('last write wins before compaction', !r.body.pendingRemovals.includes('pwsh') && toolOf(r.body, 'pwsh')?.state === 'resident', JSON.stringify(r.body.pendingRemovals))
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'off' } } })
  emit('session/event', 'A', { type: 'compaction/start', data: {} })
  check('compaction/start does not apply removals', !denyOf('A').includes('pwsh'), JSON.stringify(denyOf('A')))
  emit('session/event', 'A', { type: 'compaction/end', data: { error: 'summary failed' } })
  check('failed compaction keeps pending', !denyOf('A').includes('pwsh') && (await view('A')).pendingRemovals.includes('pwsh'), JSON.stringify(denyOf('A')))
  emit('session/event', 'A', { type: 'compaction/end', data: {} })
  check('successful compaction applies removal', denyOf('A').includes('pwsh') && (await view('A')).pendingRemovals.length === 0, JSON.stringify(denyOf('A')))
  check('compactCount increments once', stateOf().sessions.A.compactCount === 1, stateOf().sessions.A.compactCount)
}

// 4. additions apply immediately; explicit immediate override works
{
  let r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { web_fetch: 'resident' } } })
  check('addition applies immediately', !denyOf('A').includes('web_fetch') && toolOf(r.body, 'web_fetch')?.state === 'resident', JSON.stringify(denyOf('A')))
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'resident' } } })
  r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'off' }, immediate: true } })
  check('immediate override applies removal now', denyOf('A').includes('pwsh') && r.body.pendingRemovals.length === 0, JSON.stringify(denyOf('A')))
}

// 5. unload is deferred only for tools already in the session's request history
{
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { web_search: { state: 'on-demand', unloadOnCompact: false } } } })
  let r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', immediate: true } })
  check('web_search hidden after immediate apply', denyOf('A').includes('web_search'), JSON.stringify(denyOf('A')))
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const agent = agents.get('A')
  const exec = { agent }
  agent.session.toolHistory = () => ({ tools: [], updates: [] })
  emit('session/event', 'A', { type: 'request/header', data: {} })
  await tm.execute({ action: 'load', names: ['web_search'] }, exec)
  check('load makes it visible', !denyOf('A').includes('web_search'), JSON.stringify(denyOf('A')))
  let unload = await tm.execute({ action: 'unload', names: ['web_search'] }, exec)
  check(
    'unload of a tool never sent in a request applies immediately',
    unload.effective === 'next-step' && denyOf('A').includes('web_search') &&
      !(await view('A')).pendingRemovals.includes('web_search'),
    JSON.stringify({ effective: unload.effective, deny: denyOf('A'), pending: (await view('A')).pendingRemovals }),
  )
  agent.session.toolHistory = () => ({ tools: [{ name: 'web_search' }], updates: [] })
  await tm.execute({ action: 'load', names: ['web_search'] }, exec)
  unload = await tm.execute({ action: 'unload', names: ['web_search'] }, exec)
  check(
    'unload of an in-context tool is deferred to compaction',
    unload.effective === 'next-compaction' && !denyOf('A').includes('web_search'),
    JSON.stringify({ effective: unload.effective, deny: denyOf('A') }),
  )
  check('unload shows pending removal', (await view('A')).pendingRemovals.includes('web_search'))
  emit('session/event', 'A', { type: 'compaction/end', data: {} })
  check('compaction applies unload', denyOf('A').includes('web_search'), JSON.stringify(denyOf('A')))
  // The latest request header is the actual loaded set; historical additions
  // retained by toolHistory cannot keep a removed tool in context.
  agent.session.requestHeader = () => ({ tools: [] })
  agent.session.toolHistory = () => ({
    tools: [],
    updates: [{ messageId: 'm1', additions: [{ name: 'web_search' }] }],
  })
  emit('session/event', 'A', { type: 'request/header', data: {} })
  await tm.execute({ action: 'load', names: ['web_search'] }, exec)
  unload = await tm.execute({ action: 'unload', names: ['web_search'] }, exec)
  check(
    'the request header overrides historical additions for unload',
    unload.effective === 'next-step' && denyOf('A').includes('web_search') &&
      !(await view('A')).pendingRemovals.includes('web_search'),
    JSON.stringify({ effective: unload.effective, deny: denyOf('A'), pending: (await view('A')).pendingRemovals }),
  )
  agent.session.toolHistory = () => ({ tools: [], updates: [] })
  agent.session.requestHeader = () => ({ tools: [{ name: 'web_search' }] })
  emit('session/event', 'A', { type: 'request/header', data: {} })
  await tm.execute({ action: 'load', names: ['web_search'] }, exec)
  unload = await tm.execute({ action: 'unload', names: ['web_search'] }, exec)
  check(
    'the request header supplies the in-context set',
    unload.effective === 'next-compaction' && !denyOf('A').includes('web_search') &&
      (await view('A')).pendingRemovals.includes('web_search'),
    JSON.stringify({ effective: unload.effective, deny: denyOf('A'), pending: (await view('A')).pendingRemovals }),
  )
  delete agent.session.requestHeader
  delete agent.session.toolHistory
  void r
}

// 6. reset-to-preset: additions now, removals at compaction
{
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'loose', tools: {} } })
  createAgent('D', 'loose')
  // 'loose' preset does not exist as a key yet; create it properly first
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'loose', tools: { pwsh: 'resident' } } })
  scopeEvents['agent/created']({ agent: agents.get('D') })
  check('loose session starts empty deny', denyOf('D').length === 0, JSON.stringify(denyOf('D')))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'loose', tools: { pwsh: 'off', web_fetch: 'off' } } })
  const r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'D', mode: 'follow' } })
  check('reset defers removals', !denyOf('D').includes('pwsh') && r.body.pendingRemovals.sort().join(',') === 'pwsh,web_fetch', JSON.stringify({ deny: denyOf('D'), pending: r.body.pendingRemovals }))
  emit('session/event', 'D', { type: 'compaction/end', data: {} })
  check('reset removals applied at compaction', denyOf('D').includes('pwsh') && denyOf('D').includes('web_fetch'), JSON.stringify(denyOf('D')))
}

// 7. kill switch: off releases restrictions (additions); on defers new denials
{
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'strict', tools: { pwsh: 'off', web_search: 'on-demand', web_fetch: 'off' } } })
  createAgent('E', 'strict')
  scopeEvents['agent/created']({ agent: agents.get('E') })
  check('strict session denies at creation', JSON.stringify(denyOf('E')) === JSON.stringify(['pwsh', 'web_fetch', 'web_search']), JSON.stringify(denyOf('E')))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: false } })
  check('disable releases all restrictions', denyOf('E').length === 0, JSON.stringify(denyOf('E')))
  const pausedBefore = JSON.stringify(stateOf().sessions.E)
  const pausedApply = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'E', tools: { pwsh: 'resident' } } })
  const pausedModelState = await invoke('/plugins/dsh-tools-limit/model-state', { method: 'POST', body: { session: 'E', allowModelState: true } })
  const pausedApplyAll = await invoke('/plugins/dsh-tools-limit/apply-all', { method: 'POST', body: { tools: { pwsh: 'resident' } } })
  const pausedMcpSettings = await invoke('/plugins/dsh-tools-limit/mcp-settings', { method: 'POST', body: { server: 'gamma', managed: true } })
  const pausedMcpApply = await invoke('/plugins/dsh-tools-limit/mcp-apply', { method: 'POST', body: { session: 'E', server: 'gamma', target: 'on' } })
  for (const [label, result] of [
    ['apply', pausedApply],
    ['model-state', pausedModelState],
    ['apply-all', pausedApplyAll],
    ['mcp-settings', pausedMcpSettings],
    ['mcp-apply', pausedMcpApply],
  ]) {
    check('paused Toolbox rejects direct ' + label,
      result.status === 400 && /paused/i.test(String(result.body?.error ?? '')),
      JSON.stringify({ status: result.status, body: result.body }))
  }
  check('paused-route rejections leave session state unchanged', JSON.stringify(stateOf().sessions.E) === pausedBefore)
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: true } })
  check('enable defers new denials', denyOf('E').length === 0 && (await view('E')).pendingRemovals.length === 3, JSON.stringify({ deny: denyOf('E'), pending: (await view('E')).pendingRemovals }))
  emit('session/event', 'E', { type: 'compaction/end', data: {} })
  check('enable applies at compaction', JSON.stringify(denyOf('E')) === JSON.stringify(['pwsh', 'web_fetch', 'web_search']), JSON.stringify(denyOf('E')))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: false } })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: true, immediate: true } })
  check('enable immediate applies now', denyOf('E').length === 3, JSON.stringify(denyOf('E')))
}

// 8. protected manager cannot be configured; dynamic-off sessions hide it from the start
{
  const r = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { tools_manager: 'off' } } })
  check('protected patch ignored', r.body.pendingRemovals.length === 0 && toolOf(r.body, 'tools_manager')?.state === 'resident' && !denyOf('A').includes('tools_manager'), JSON.stringify(r.body.pendingRemovals))
  createAgent('F', 'slow')
  scopeEvents['agent/created']({ agent: agents.get('F') })
  const vf = await view('F')
  check('dynamic-off session hides manager', denyOf('F').includes('tools_manager') && toolOf(vf, 'tools_manager')?.state === 'off', JSON.stringify({ deny: denyOf('F'), state: toolOf(vf, 'tools_manager')?.state }))
  check('dynamic-off keeps non-off tools resident', toolOf(vf, 'pwsh')?.state === 'resident', toolOf(vf, 'pwsh')?.state)
}

// 9. repeated identical apply does not re-restrict
{
  const before = restrictLog.length
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'off' } } })
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'A', tools: { pwsh: 'off' } } })
  check('no restriction churn on identical policy', restrictLog.length === before, `${before} -> ${restrictLog.length}`)
}

// 10. overview exposes available presets and protected flags; null removes overrides
{
  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  const ids = (overview.availablePresets ?? []).map(preset => preset.id)
  check('overview maps available presets including PTC', JSON.stringify(ids) === JSON.stringify(['standard', 'ptc', 'slow', 'legacy', 'only-name']), JSON.stringify(overview.availablePresets))
  check('overview reports only chat and minimal as excluded presets', JSON.stringify(overview.excludedPresets) === JSON.stringify(['chat', 'minimal']), JSON.stringify(overview.excludedPresets))
  check('overview marks presets DSH does not currently offer', overview.availablePresets?.find(preset => preset.id === 'legacy')?.offered === false && overview.availablePresets?.find(preset => preset.id === 'standard')?.offered === true, JSON.stringify(overview.availablePresets?.map(preset => ({ id: preset.id, offered: preset.offered }))))
  const viewA = await view('A')
  check('session view keeps the preset id and exposes the host display name', viewA.preset === 'standard' && viewA.presetName === 'Standard', JSON.stringify({ preset: viewA.preset, presetName: viewA.presetName }))
  check('overview keeps preset metadata', overview.availablePresets?.find(preset => preset.id === 'standard')?.name === 'Standard' && overview.availablePresets?.find(preset => preset.id === 'legacy')?.default === true, JSON.stringify(overview.availablePresets))
  check('overview marks protected tools', toolOf(overview, 'tools_manager')?.protected === true && toolOf(overview, 'pwsh')?.protected === false && overview.tools?.every(entry => typeof entry.protected === 'boolean'), JSON.stringify(overview.tools?.map(entry => [entry.name, entry.protected])))
  check('overview marks official timeline tools as default resident', toolOf(overview, 'timeline_tree')?.residentByDefault === true && toolOf(overview, 'web_fetch')?.residentByDefault === false, JSON.stringify(overview.tools?.find(entry => entry.name === 'timeline_tree')))

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'standard', tools: { web_fetch: null } } })
  check('null removes one preset override', !Object.hasOwn(stateOf().presets.standard, 'web_fetch') && Object.hasOwn(stateOf().presets.standard, 'web_search'), JSON.stringify(stateOf().presets.standard))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'standard', tools: { tools_manager: null } } })
  check('protected preset override is never added', !Object.hasOwn(stateOf().presets.standard, 'tools_manager'), JSON.stringify(stateOf().presets.standard))

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { dynamicPresets: { standard: false } } })
  check('dynamicPresets sets override', stateOf().dynamic.presets.standard === false && stateOf().dynamic.presets.slow === false, JSON.stringify(stateOf().dynamic))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { dynamicPresets: { standard: null } } })
  check('dynamicPresets null deletes override', !Object.hasOwn(stateOf().dynamic.presets, 'standard') && Object.hasOwn(stateOf().dynamic.presets, 'slow'), JSON.stringify(stateOf().dynamic))

  createAgent('H', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('H') })
  await view('H')
  // Creation alone only schedules a save; an explicit apply persists the snapshot.
  await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'H', tools: {} } })
  check('deleted dynamic override follows global default', stateOf().sessions.H.snapshot?.dynamic === true, JSON.stringify(stateOf().sessions.H.snapshot))
  check('removed preset override falls back to default', stateOf().sessions.H.snapshot?.policy?.web_fetch === undefined && stateOf().sessions.H.snapshot?.unlisted === 'resident', JSON.stringify(stateOf().sessions.H.snapshot))
}

// 11. chat/minimal stay special; PTC presets can be configured and follow the
// ordinary route-capability and dynamic-mode rules without a separate switch.
{
  check('state is version 13 after load', stateOf().version === 13, String(stateOf().version))
  check(
    'chat/minimal config dropped on load while PTC config is preserved',
    !Object.hasOwn(stateOf().presets, 'chat') && !Object.hasOwn(stateOf().presets, 'minimal')
      && !Object.hasOwn(stateOf().dynamic.presets, 'chat') && !Object.hasOwn(stateOf().dynamic.presets, 'minimal')
      && stateOf().presets.ptc?.read === 'off' && stateOf().dynamic.presets.ptc === false,
    JSON.stringify({ presets: Object.keys(stateOf().presets), dynamic: stateOf().dynamic.presets }),
  )

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'ptc', tools: { pwsh: 'off' } } })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { dynamicPresets: { ptc: true, chat: true, minimal: true } } })
  check(
    'PTC preset writes are accepted while chat/minimal writes are ignored',
    stateOf().presets.ptc?.pwsh === 'off' && stateOf().dynamic.presets.ptc === true
      && !Object.hasOwn(stateOf().presets, 'chat') && !Object.hasOwn(stateOf().presets, 'minimal')
      && !Object.hasOwn(stateOf().dynamic.presets, 'chat') && !Object.hasOwn(stateOf().dynamic.presets, 'minimal'),
    JSON.stringify({ presets: Object.keys(stateOf().presets), dynamic: stateOf().dynamic.presets }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'ptc', tools: { read: null, pwsh: null } } })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { dynamicPresets: { ptc: null } } })

  createAgent('X', 'ptc')
  scopeEvents['agent/created']({ agent: agents.get('X') })
  const vx = await view('X')
  check('a fresh PTC session applies its preset before its first route context', vx.managed === true && vx.dynamic === true && toolOf(vx, 'tools_manager')?.state === 'resident', JSON.stringify({ managed: vx.managed, dynamic: vx.dynamic, manager: toolOf(vx, 'tools_manager')?.state }))
  check('a fresh PTC session keeps its native tools resident', toolOf(vx, 'pwsh')?.state === 'resident' && toolOf(vx, 'read')?.state === 'resident' && denyOf('X').length === 0, JSON.stringify({ pwsh: toolOf(vx, 'pwsh')?.state, read: toolOf(vx, 'read')?.state, deny: denyOf('X') }))
  check('PTC preset config can be cleared again', Object.keys(stateOf().presets.ptc ?? {}).length === 0, JSON.stringify(stateOf().presets.ptc))

  // Creation only schedules a save; persist it before inspecting the session row.
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  // A route that turns out not to support in-history releases the provisional
  // surface and returns the session to the unmanaged behavior exercised below.
  const xAgent = agents.get('X')
  xAgent.session.requestContext = () => ({})
  xAgent.session.requestHeader = () => ({ tools: [] })
  emit('session/event', 'X', { type: 'request/context', data: {} })
  const xu = await view('X')
  check('a PTC route without in-history releases the provisional surface', xu.managed === false && xu.dynamic === false && toolOf(xu, 'tools_manager')?.state === 'off', JSON.stringify({ managed: xu.managed, dynamic: xu.dynamic, manager: toolOf(xu, 'tools_manager')?.state }))
  check('a released PTC session keeps native tools resident', toolOf(xu, 'pwsh')?.state === 'resident' && toolOf(xu, 'read')?.state === 'resident' && denyOf('X').join(',') === 'tools_manager', JSON.stringify({ pwsh: toolOf(xu, 'pwsh')?.state, read: toolOf(xu, 'read')?.state, deny: denyOf('X') }))
  const before = JSON.stringify(stateOf().sessions.X.tools ?? {})
  const applied = await invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'X', tools: { pwsh: 'off' } } })
  check('special preset apply is a no-op', toolOf(applied.body, 'pwsh')?.state === 'resident' && JSON.stringify(stateOf().sessions.X.tools ?? {}) === before && stateOf().sessions.X.mode !== 'custom', JSON.stringify({ state: toolOf(applied.body, 'pwsh')?.state, tools: stateOf().sessions.X.tools, mode: stateOf().sessions.X.mode }))

  const all = await invoke('/plugins/dsh-tools-limit/apply-all', { method: 'POST', body: { preset: 'ptc', tools: { pwsh: 'off' } } })
  check('special preset apply-all skips it', Array.isArray(all.body.applied) && !all.body.applied.includes('X'), JSON.stringify(all.body.applied))
  check('special preset suggestions stay empty', (await invoke('/plugins/dsh-tools-limit/suggest', { method: 'POST', body: { session: 'X' } })).body.suggestions?.items?.length === 0)

  const manager = [...defs.values()].find(def => def.name === 'tools_manager')
  const denied = await manager.execute({ action: 'set', tools: { pwsh: 'off' } }, { agent: agents.get('X') })
  check('special preset rejects manager set', denied?.ok === false, JSON.stringify(denied))

  for (const preset of ['chat', 'minimal']) {
    const id = 'U-' + preset
    createAgent(id, preset)
    scopeEvents['agent/created']({ agent: agents.get(id) })
    const vu = await view(id)
    check(`special preset ${preset} session is unmanaged`, vu.managed === false && toolOf(vu, 'tools_manager')?.state === 'off' && toolOf(vu, 'pwsh')?.state === 'resident', JSON.stringify({ managed: vu.managed, pwsh: toolOf(vu, 'pwsh')?.state, deny: denyOf(id) }))
  }
}

// 11b. A new session is classified by its live preset composition until the
// host records agent-preset/selected at the first running turn.
{
  const id = 'PRE_RECORD_CHAT'
  createAgent(id, 'chat')
  scopeEvents['agent/created']({ agent: agents.get(id) })
  const agent = agents.get(id)
  const vu = await view(id)
  check(
    'a chat session is unmanaged before its preset is recorded',
    services.agentPresets.presetForSession(agent.session) === null &&
      services.agentPresets.composedPreset(agent.ctx) === 'chat' &&
      vu.managed === false && toolOf(vu, 'pwsh')?.state === 'resident',
    JSON.stringify({ managed: vu.managed, composed: services.agentPresets.composedPreset(agent.ctx), deny: denyOf(id) }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
}

// 12. Preset-native tools default resident; outside tools use the unlisted default
{
  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'overview reports native tools per managed preset',
    JSON.stringify(overview.presetTools?.standard) === JSON.stringify(['pwsh', 'read']) &&
      JSON.stringify(overview.presetTools?.legacy) === JSON.stringify(['pwsh', 'read']) &&
      JSON.stringify(overview.presetTools?.ptc) === JSON.stringify(['pwsh', 'read']) &&
      !Object.hasOwn(overview.presetTools ?? {}, 'chat'),
    JSON.stringify(overview.presetTools),
  )
  check(
    'overview reports the visible tools of each preset scope',
    Array.isArray(overview.presetVisible?.standard) && overview.presetVisible.standard.includes('pwsh') &&
      overview.presetVisible.standard.includes('web_fetch') && overview.presetVisible.standard.includes('tools_manager') &&
      overview.presetVisible.ptc?.includes('web_search') && overview.presetVisible.ptc?.includes('tools_manager'),
    JSON.stringify(overview.presetVisible),
  )

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { unlisted: 'on-demand' } })
  check('existing session snapshot keeps the old outside default', stateOf().sessions.A?.snapshot?.unlisted === 'resident', JSON.stringify(stateOf().sessions.A?.snapshot))

  createAgent('N', 'legacy')
  scopeEvents['agent/created']({ agent: agents.get('N') })
  const vn = await view('N')
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  check(
    'new session snapshots the new outside default',
    stateOf().sessions.N?.snapshot?.unlisted === 'on-demand' && stateOf().sessions.N?.snapshot?.dynamic === true,
    JSON.stringify(stateOf().sessions.N?.snapshot),
  )
  check(
    'preset-native tools default resident',
    toolOf(vn, 'pwsh')?.native === true && toolOf(vn, 'read')?.native === true &&
      toolOf(vn, 'pwsh')?.state === 'resident' && toolOf(vn, 'read')?.state === 'resident',
    JSON.stringify({ pwsh: toolOf(vn, 'pwsh'), read: toolOf(vn, 'read') }),
  )
  check(
    'outside tools use the on-demand default',
    toolOf(vn, 'web_fetch')?.native === false && toolOf(vn, 'web_fetch')?.state === 'on-demand' &&
      denyOf('N').includes('web_fetch') && denyOf('N').includes('web_search'),
    JSON.stringify({ fetch: toolOf(vn, 'web_fetch'), deny: denyOf('N') }),
  )
  check(
    'official timeline tools default resident despite the outside default',
    toolOf(vn, 'timeline_tree')?.native === false && toolOf(vn, 'timeline_tree')?.residentByDefault === true &&
      toolOf(vn, 'timeline_tree')?.state === 'resident' && !denyOf('N').includes('timeline_tree'),
    JSON.stringify({ timeline: toolOf(vn, 'timeline_tree'), deny: denyOf('N') }),
  )

  defs.set('guide_global', { name: 'guide_global', description: 'global guidance', guidance: { text: 'use it' } })
  createAgent('P', 'only-name')
  scopeEvents['agent/created']({ agent: agents.get('P') })
  const vp = await view('P')
  check(
    'outside guidance tools stay pinned and classified outside',
    toolOf(vp, 'guide_global')?.native === false && toolOf(vp, 'guide_global')?.guidance === true &&
      toolOf(vp, 'guide_global')?.state === 'resident' && toolOf(vp, 'pwsh')?.native === true &&
      toolOf(vp, 'read') === undefined &&
      toolOf(vp, 'web_search')?.state === 'on-demand' && toolOf(vp, 'web_fetch')?.state === 'on-demand',
    JSON.stringify({ guide: toolOf(vp, 'guide_global'), read: toolOf(vp, 'read'), pwsh: toolOf(vp, 'pwsh'), search: toolOf(vp, 'web_search'), fetch: toolOf(vp, 'web_fetch') }),
  )

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'legacy', tools: { pwsh: 'on-demand' } } })
  createAgent('O', 'legacy')
  scopeEvents['agent/created']({ agent: agents.get('O') })
  const vo = await view('O')
  check(
    'explicit preset override beats the native default',
    toolOf(vo, 'pwsh')?.native === true && toolOf(vo, 'pwsh')?.state === 'on-demand' &&
      toolOf(vo, 'web_search')?.state === 'on-demand' && toolOf(vo, 'web_fetch')?.state === 'on-demand' &&
      denyOf('O').includes('pwsh') && denyOf('O').includes('web_fetch'),
    JSON.stringify({ pwsh: toolOf(vo, 'pwsh')?.state, search: toolOf(vo, 'web_search')?.state, fetch: toolOf(vo, 'web_fetch')?.state, deny: denyOf('O') }),
  )
  check(
    'existing sessions still use their frozen snapshot',
    stateOf().sessions.N?.snapshot?.policy?.pwsh === undefined && toolOf(await view('N'), 'pwsh')?.state === 'resident',
    JSON.stringify({ snapshot: stateOf().sessions.N?.snapshot, state: toolOf(await view('N'), 'pwsh')?.state }),
  )

  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { preset: 'legacy', tools: { timeline_tree: 'on-demand' } } })
  createAgent('T', 'legacy')
  scopeEvents['agent/created']({ agent: agents.get('T') })
  const vt = await view('T')
  check(
    'explicit timeline override beats the built-in resident default',
    toolOf(vt, 'timeline_tree')?.state === 'on-demand' && denyOf('T').includes('timeline_tree'),
    JSON.stringify({ timeline: toolOf(vt, 'timeline_tree'), deny: denyOf('T') }),
  )
  check(
    'the earlier session keeps the built-in timeline default from its snapshot',
    toolOf(await view('O'), 'timeline_tree')?.state === 'resident' && !stateOf().sessions.O?.snapshot?.policy?.timeline_tree,
    JSON.stringify({ timeline: toolOf(await view('O'), 'timeline_tree'), snapshot: stateOf().sessions.O?.snapshot }),
  )
}

// 12b. Preset-owned tools stay in the presets that declare them; source labels
{
  defs.set('slow_only', { name: 'slow_only', description: 'slow preset only' })
  defs.set('third_party_tool', { name: 'third_party_tool', description: 'from a third party' })
  defs.set('mcp__demo__ping', { name: 'mcp__demo__ping', description: 'a demo MCP tool' })
  defs.set('plugin_market', { name: 'plugin_market', description: 'official experimental plugin market' })
  presetNatives.slow.add('slow_only')
  const ov = (await invoke('/plugins/dsh-tools-limit/overview')).body
  createAgent('APPLY_SLOW', 'slow')
  scopeEvents['agent/created']({ agent: agents.get('APPLY_SLOW') })
  createAgent('APPLY_STD', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('APPLY_STD') })
  const applyAllResult = await invoke('/plugins/dsh-tools-limit/apply-all', {
    method: 'POST',
    body: { tools: { slow_only: 'off', web_fetch: 'off' } },
  })
  const slowApplied = stateOf().sessions.APPLY_SLOW?.tools ?? {}
  const stdApplied = stateOf().sessions.APPLY_STD?.tools ?? {}
  check(
    'apply-all crosses presets and filters each session by its own tools',
    Array.isArray(applyAllResult.body.applied)
      && applyAllResult.body.applied.includes('APPLY_SLOW')
      && applyAllResult.body.applied.includes('APPLY_STD')
      && slowApplied.slow_only === 'off' && slowApplied.web_fetch === 'off'
      && stdApplied.web_fetch === 'off' && !Object.hasOwn(stdApplied, 'slow_only'),
    JSON.stringify({ applied: applyAllResult.body.applied, slow: slowApplied, standard: stdApplied }),
  )
  for (const id of ['APPLY_SLOW', 'APPLY_STD']) {
    agents.delete(id)
    scopeEvents['agent/disposed']?.({ agent: { id } })
    delete stateOf().sessions[id]
  }
  createAgent('Z', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('Z') })
  const vStd = await view('Z')
  check(
    'preset-owned tool from another preset is not offered',
    toolOf(vStd, 'slow_only') === undefined && denyOf('Z').includes('slow_only'),
    JSON.stringify({ tool: toolOf(vStd, 'slow_only'), deny: denyOf('Z') }),
  )
  check(
    'overview marks preset-owned tools per preset declaration',
    !ov.presetVisible?.standard?.includes('slow_only') && ov.presetVisible?.slow?.includes('slow_only'),
    JSON.stringify({ standard: ov.presetVisible?.standard, slow: ov.presetVisible?.slow }),
  )
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const load = await tm.execute({ action: 'load', names: ['slow_only'] }, { agent: agents.get('Z') })
  check('foreign preset tool cannot be loaded', load.results?.[0]?.status === 'not-available', JSON.stringify(load))
  check(
    'special preset keeps its own surface',
    toolOf(await view('X'), 'slow_only') !== undefined,
    JSON.stringify(toolOf(await view('X'), 'slow_only')),
  )

  check(
    'official tools carry an official source',
    toolOf(vStd, 'read')?.source === '@deepseek-ai/dsh-tool-fs' && toolOf(vStd, 'read')?.official === true &&
      toolOf(vStd, 'read')?.experimental === false &&
      toolOf(vStd, 'timeline_tree')?.source === '@deepseek-ai/dsh-timeline' && toolOf(vStd, 'timeline_tree')?.official === true,
    JSON.stringify({ read: toolOf(vStd, 'read'), timeline: toolOf(vStd, 'timeline_tree') }),
  )
  check(
    'official experimental plugins are flagged for separate grouping',
    toolOf(vStd, 'timeline_tree')?.experimental === true &&
      toolOf(vStd, 'plugin_market')?.source === '@deepseek-ai/dsh-plugin-market' &&
      toolOf(vStd, 'plugin_market')?.official === true && toolOf(vStd, 'plugin_market')?.experimental === true &&
      toolOf(vStd, 'tools_manager')?.experimental === false &&
      toolOf(vStd, 'third_party_tool')?.experimental === false &&
      toolOf(vStd, 'mcp__demo__ping')?.experimental === false,
    JSON.stringify({
      timeline: toolOf(vStd, 'timeline_tree'),
      pluginMarket: toolOf(vStd, 'plugin_market'),
      manager: toolOf(vStd, 'tools_manager'),
    }),
  )
  check(
    'the manager reports its own non-official source',
    toolOf(vStd, 'tools_manager')?.source === 'dsh-tools-limit' && toolOf(vStd, 'tools_manager')?.official === false,
    JSON.stringify(toolOf(vStd, 'tools_manager')),
  )
  check(
    'learned third-party source is exposed',
    toolOf(vStd, 'third_party_tool')?.source === 'dsh-example-plugin' && toolOf(vStd, 'third_party_tool')?.official === false,
    JSON.stringify(toolOf(vStd, 'third_party_tool')),
  )
  check(
    'MCP tools are grouped by their server',
    toolOf(vStd, 'mcp__demo__ping')?.source === 'mcp:demo' && toolOf(vStd, 'mcp__demo__ping')?.official === false,
    JSON.stringify(toolOf(vStd, 'mcp__demo__ping')),
  )
  check(
    'overview tools carry source fields',
    toolOf(ov, 'read')?.official === true && toolOf(ov, 'read')?.experimental === false &&
      toolOf(ov, 'timeline_tree')?.official === true && toolOf(ov, 'timeline_tree')?.experimental === true &&
      toolOf(ov, 'third_party_tool')?.source === 'dsh-example-plugin',
    JSON.stringify({ read: toolOf(ov, 'read'), timeline: toolOf(ov, 'timeline_tree'), third: toolOf(ov, 'third_party_tool') }),
  )

  const probeDir = scratch('source-probe')
  mkdirSync(probeDir, { recursive: true })
  writeFileSync(join(probeDir, 'package.json'), JSON.stringify({ name: 'dsh-source-probe', type: 'module' }))
  writeFileSync(join(probeDir, 'index.mjs'), 'export function contribute(service, definition) { service.register(definition) }\n')
  const fakeService = { register () { return () => {} } }
  const internalGet = handlers['internal/get']
  if (typeof internalGet === 'function') {
    internalGet({ ctx: { fiber: { name: 'root' } } }, 'tools', undefined, () => fakeService)
    const probe = await import(pathToFileURL(join(probeDir, 'index.mjs')).href)
    probe.contribute(fakeService, { name: 'probe_tool', description: 'probe' })
  }
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  check(
    'runtime registration learns a third-party source',
    stateOf().sources?.probe_tool === 'dsh-source-probe',
    JSON.stringify({ internalGet: typeof internalGet, sources: stateOf().sources }),
  )
  const contextService = { register () { return () => {} } }
  const providerService = { register () { return () => {} }, ctx: { fiber: { name: 'tools-provider' } } }
  if (typeof internalGet === 'function') {
    const requested = internalGet({ fiber: { name: 'probe-requester' } }, 'tools', undefined, () => contextService)
    requested.register({ name: 'context_probe_tool', description: 'probe' })
    contextService.register.call({
      [Symbol.for('cordis.caller')]: { fiber: { name: 'probe-caller' } },
      ctx: { fiber: { name: 'tools-provider' } },
    }, { name: 'caller_probe_tool', description: 'probe' })
    internalGet({ fiber: { name: 'root' } }, 'tools', undefined, () => providerService)
    providerService.register({ name: 'provider_probe_tool', description: 'probe' })
  }
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const learned = stateOf().sources ?? {}
  check(
    'a Context-shaped internal/get requester is attributed',
    learned.context_probe_tool === 'probe-requester',
    JSON.stringify(learned.context_probe_tool),
  )
  check(
    'a traceable call attributes to its caller instead of the tools provider',
    learned.caller_probe_tool === 'probe-caller',
    JSON.stringify(learned.caller_probe_tool),
  )
  check(
    'a raw provider receiver is not learned as a third-party source',
    learned.provider_probe_tool === undefined,
    JSON.stringify(learned.provider_probe_tool),
  )
  rmSync(probeDir, { recursive: true, force: true })

  // A second plugin that wraps service.register after Toolbox (the dsh-context
  // pattern) must not steal attribution from the real third-party package.
  // The wrapper runs above Toolbox's wrapper, so the stack walk must skip it.
  const wrapperDir = scratch('source-wrapper')
  mkdirSync(wrapperDir, { recursive: true })
  writeFileSync(join(wrapperDir, 'package.json'), JSON.stringify({ name: 'dsh-source-wrapper', type: 'module' }))
  writeFileSync(join(wrapperDir, 'index.mjs'), [
    'export function monitor(service) {',
    '  const register = service.register',
    '  service.register = function (definition) {',
    '    return Reflect.apply(register, this, [definition])',
    '  }',
    '}',
    '',
  ].join('\n'))
  const nestedProbeDir = scratch('source-probe-nested')
  mkdirSync(nestedProbeDir, { recursive: true })
  writeFileSync(join(nestedProbeDir, 'package.json'), JSON.stringify({ name: 'dsh-source-probe-nested', type: 'module' }))
  writeFileSync(join(nestedProbeDir, 'index.mjs'), 'export function contribute(service, definition) { service.register(definition) }\n')
  const nestedService = { register () { return () => {} } }
  if (typeof internalGet === 'function') {
    const wrapped = internalGet({ fiber: { name: 'root' } }, 'tools', undefined, () => nestedService)
    const wrapper = await import(pathToFileURL(join(wrapperDir, 'index.mjs')).href)
    wrapper.monitor(wrapped)
    const nestedProbe = await import(pathToFileURL(join(nestedProbeDir, 'index.mjs')).href)
    nestedProbe.contribute(wrapped, { name: 'nested_wrapper_tool', description: 'probe' })
  }
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const nestedLearned = stateOf().sources ?? {}
  check(
    'a later attribute wrapper does not replace the registering package',
    nestedLearned.nested_wrapper_tool === 'dsh-source-probe-nested',
    JSON.stringify(nestedLearned.nested_wrapper_tool),
  )
  rmSync(wrapperDir, { recursive: true, force: true })
  rmSync(nestedProbeDir, { recursive: true, force: true })
}

// 13. Per-session model state-change permission (off by default)
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'model', tools: { pwsh: 'resident', web_fetch: 'on-demand', web_search: 'off' } },
  })
  createAgent('M', 'model')
  scopeEvents['agent/created']({ agent: agents.get('M') })
  const vm = await view('M')
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const exec = { agent: agents.get('M') }

  check(
    'model state changes are disabled by default and per session',
    vm.allowModelState === false && (await view('N')).allowModelState === false,
    JSON.stringify({ m: vm.allowModelState, n: (await view('N')).allowModelState }),
  )
  check(
    'tools_manager status reports the session permission',
    (await tm.execute({ action: 'status' }, exec)).allowModelState === false,
    JSON.stringify(await tm.execute({ action: 'status' }, exec)),
  )

  const blocked = await tm.execute({ action: 'set', tools: { pwsh: 'on-demand' } }, exec)
  check(
    'model cannot change states until the session allows it',
    blocked.ok === false && String(blocked.error).includes('disabled in this session') &&
      toolOf(await view('M'), 'pwsh')?.state === 'resident',
    JSON.stringify({ blocked, pwsh: toolOf(await view('M'), 'pwsh')?.state }),
  )

  const toggled = await invoke('/plugins/dsh-tools-limit/model-state', {
    method: 'POST',
    body: { session: 'M', allowModelState: true },
  })
  check(
    'the session switch enables the model permission',
    toggled.status === 200 && toggled.body.allowModelState === true && stateOf().sessions.M.allowModelState === true,
    JSON.stringify({ status: toggled.status, view: toggled.body?.allowModelState, stored: stateOf().sessions.M }),
  )

  const toOnDemand = await tm.execute({ action: 'set', tools: { pwsh: 'on-demand' } }, exec)
  const afterOnDemand = await view('M')
  check(
    'model may move a non-disabled resident tool to on-demand',
    toOnDemand.ok === true && toolOf(afterOnDemand, 'pwsh')?.state === 'on-demand',
    JSON.stringify({ result: toOnDemand, pwsh: toolOf(afterOnDemand, 'pwsh') }),
  )
  const toResident = await tm.execute({ action: 'set', tools: { pwsh: 'resident' } }, exec)
  const afterResident = await view('M')
  check(
    'model may move an on-demand tool back to resident',
    toResident.ok === true && toolOf(afterResident, 'pwsh')?.state === 'resident',
    JSON.stringify({ result: toResident, pwsh: toolOf(afterResident, 'pwsh') }),
  )

  const fetchResident = await tm.execute({ action: 'set', tools: { web_fetch: 'resident' } }, exec)
  check(
    'model may switch an on-demand tool to resident',
    fetchResident.ok === true && toolOf(await view('M'), 'web_fetch')?.state === 'resident',
    JSON.stringify({ result: fetchResident, fetch: toolOf(await view('M'), 'web_fetch') }),
  )

  const targetOff = await tm.execute({ action: 'set', tools: { pwsh: 'off' } }, exec)
  check(
    'model cannot set a tool to off',
    targetOff.ok === false && String(targetOff.error).includes('only resident or on-demand') &&
      toolOf(await view('M'), 'pwsh')?.state === 'resident',
    JSON.stringify(targetOff),
  )
  const disabledTool = await tm.execute({ action: 'set', tools: { web_search: 'resident' } }, exec)
  check(
    'model cannot change a disabled tool',
    disabledTool.ok === false && String(disabledTool.error).includes('disabled tool') &&
      toolOf(await view('M'), 'web_search')?.state === 'off',
    JSON.stringify(disabledTool),
  )
  const guidanceTool = await tm.execute({ action: 'set', tools: { read: 'on-demand' } }, exec)
  check(
    'model cannot change a fixed guidance tool',
    guidanceTool.ok === false && String(guidanceTool.error).includes('fixed tool') &&
      toolOf(await view('M'), 'read')?.state === 'resident',
    JSON.stringify(guidanceTool),
  )
  const protectedTool = await tm.execute({ action: 'set', tools: { tools_manager: 'on-demand' } }, exec)
  check(
    'model cannot change the protected manager',
    protectedTool.ok === false && String(protectedTool.error).includes('fixed tool') &&
      toolOf(await view('M'), 'tools_manager')?.state === 'resident',
    JSON.stringify(protectedTool),
  )
  const unknownTool = await tm.execute({ action: 'set', tools: { no_such_tool: 'resident' } }, exec)
  check('model cannot change an unknown tool', unknownTool.ok === false && String(unknownTool.error).includes('unknown tool'), JSON.stringify(unknownTool))
  const objectState = await tm.execute({ action: 'set', tools: { pwsh: { state: 'on-demand' } } }, exec)
  check(
    'model set accepts only plain resident/on-demand states',
    objectState.ok === false && String(objectState.error).includes('only resident or on-demand') &&
      toolOf(await view('M'), 'pwsh')?.state === 'resident',
    JSON.stringify(objectState),
  )
  const batchInvalid = await tm.execute({ action: 'set', tools: { pwsh: 'on-demand', web_search: 'resident' } }, exec)
  check(
    'an invalid entry rejects the whole model set batch',
    batchInvalid.ok === false && toolOf(await view('M'), 'pwsh')?.state === 'resident' &&
      toolOf(await view('M'), 'web_search')?.state === 'off',
    JSON.stringify({ result: batchInvalid, pwsh: toolOf(await view('M'), 'pwsh')?.state, search: toolOf(await view('M'), 'web_search')?.state }),
  )

  const cleared = await tm.execute({ action: 'clear' }, exec)
  check(
    'model clear is refused even when the session allows state changes',
    cleared.ok === false && String(cleared.error).includes('clear') &&
      toolOf(await view('M'), 'web_fetch')?.state === 'resident',
    JSON.stringify({ result: cleared, fetch: toolOf(await view('M'), 'web_fetch') }),
  )

  const offAgain = await invoke('/plugins/dsh-tools-limit/model-state', {
    method: 'POST',
    body: { session: 'M', allowModelState: false },
  })
  const blockedAgain = await tm.execute({ action: 'set', tools: { pwsh: 'on-demand' } }, exec)
  check(
    'turning the switch off blocks model state changes again',
    offAgain.status === 200 && offAgain.body.allowModelState === false && blockedAgain.ok === false,
    JSON.stringify({ off: offAgain.body?.allowModelState, blocked: blockedAgain }),
  )

  await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'M', tools: { web_fetch: 'on-demand' }, immediate: true },
  })
  const beforeLoad = await view('M')
  const loadResult = await tm.execute({ action: 'load', names: ['web_fetch'] }, exec)
  const afterLoad = await view('M')
  check(
    'on-demand load still works with the model state permission off',
    toolOf(beforeLoad, 'web_fetch')?.state === 'on-demand' && loadResult.ok === true &&
      toolOf(afterLoad, 'web_fetch')?.loaded === true && !denyOf('M').includes('web_fetch'),
    JSON.stringify({ load: loadResult, fetch: toolOf(afterLoad, 'web_fetch'), deny: denyOf('M') }),
  )
  const unloadResult = await tm.execute({ action: 'unload', names: ['web_fetch'] }, exec)
  check(
    'on-demand unload still works with the model state permission off',
    unloadResult.ok === true && unloadResult.effective === 'next-compaction',
    JSON.stringify(unloadResult),
  )
  check(
    'the session switch persists off and unrelated sessions stay unaffected',
    stateOf().sessions.M.allowModelState === false && (await view('N')).allowModelState === false,
    JSON.stringify({ m: stateOf().sessions.M.allowModelState, n: (await view('N')).allowModelState }),
  )

  // The settings page owns the default for new sessions; each session's own
  // switch still overrides it and existing records keep their value.
  const defaultOn = await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { allowModelStateDefault: true },
  })
  check(
    'settings saves the new-session model-state default',
    defaultOn.status === 200 && defaultOn.body.defaults?.allowModelState === true &&
      stateOf().defaults.allowModelState === true &&
      (await invoke('/plugins/dsh-tools-limit/overview')).body.defaults?.allowModelState === true,
    JSON.stringify({ status: defaultOn.status, defaults: defaultOn.body?.defaults }),
  )
  createAgent('MD1', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MD1') })
  createAgent('MD2', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MD2') })
  await invoke('/plugins/dsh-tools-limit/model-state', {
    method: 'POST',
    body: { session: 'MD2', allowModelState: false },
  })
  check(
    'new sessions inherit the settings-page model-state default',
    (await view('MD1')).allowModelState === true && (await view('MD2')).allowModelState === false,
    JSON.stringify({ md1: (await view('MD1')).allowModelState, md2: (await view('MD2')).allowModelState }),
  )
  check(
    'changing the default leaves existing sessions alone',
    (await view('M')).allowModelState === false && (await view('N')).allowModelState === false,
    JSON.stringify({ m: (await view('M')).allowModelState, n: (await view('N')).allowModelState }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { allowModelStateDefault: false },
  })
  createAgent('MD3', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MD3') })
  check(
    'turning the default off affects only later sessions',
    (await view('MD3')).allowModelState === false && (await view('MD1')).allowModelState === true,
    JSON.stringify({ md3: (await view('MD3')).allowModelState, md1: (await view('MD1')).allowModelState }),
  )
}

// 14. v8: no unloadOnCompact option; loaded on-demand tools always unload at compaction
{
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'unload', tools: { web_fetch: 'on-demand' } },
  })
  createAgent('V', 'unload')
  scopeEvents['agent/created']({ agent: agents.get('V') })
  const exec = { agent: agents.get('V') }
  const loaded = await tm.execute({ action: 'load', names: ['web_fetch'] }, exec)
  check(
    'on-demand tool can be loaded before compaction',
    loaded.ok === true && toolOf(await view('V'), 'web_fetch')?.loaded === true,
    JSON.stringify({ loaded, fetch: toolOf(await view('V'), 'web_fetch') }),
  )

  await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'V', tools: { web_fetch: { state: 'on-demand', unloadOnCompact: false } } },
  })
  check(
    'legacy unloadOnCompact false is dropped and not stored',
    stateOf().sessions.V.tools.web_fetch === 'on-demand' && toolOf(await view('V'), 'web_fetch')?.state === 'on-demand',
    JSON.stringify({ tools: stateOf().sessions.V.tools, fetch: toolOf(await view('V'), 'web_fetch') }),
  )

  emit('session/event', 'V', { type: 'compaction/end', data: {} })
  const after = await view('V')
  check(
    'compaction unloads loaded on-demand tools by default',
    toolOf(after, 'web_fetch')?.loaded === false && denyOf('V').includes('web_fetch') &&
      !stateOf().sessions.V.loaded.includes('web_fetch'),
    JSON.stringify({ fetch: toolOf(after, 'web_fetch'), deny: denyOf('V'), loaded: stateOf().sessions.V.loaded }),
  )
}

// 15. usage statistics and rule suggestions are per session
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'stats', tools: { web_search: 'off' } },
  })
  createAgent('P', 'stats')
  scopeEvents['agent/created']({ agent: agents.get('P') })
  createAgent('Q', 'stats')
  scopeEvents['agent/created']({ agent: agents.get('Q') })
  for (let i = 0; i < 5; i += 1) {
    emit('session/event', 'P', { type: 'tool/call', data: { name: 'web_search' } })
  }
  const vp = await view('P')
  const vq = await view('Q')
  check(
    'session view stats and trend only count that session',
    vp.trend?.web_search?.week === 5 && vp.totals?.web_search?.calls === 5 &&
      (vq.trend?.web_search?.week ?? 0) === 0 && (vq.totals?.web_search?.calls ?? 0) === 0,
    JSON.stringify({ p: { trend: vp.trend?.web_search, totals: vp.totals?.web_search }, q: { trend: vq.trend?.web_search, totals: vq.totals?.web_search } }),
  )
  const sp = await invoke('/plugins/dsh-tools-limit/suggest', { method: 'POST', body: { session: 'P' } })
  const sq = await invoke('/plugins/dsh-tools-limit/suggest', { method: 'POST', body: { session: 'Q' } })
  check(
    'rule suggestions only use the session own calls',
    sp.body.suggestions?.items?.some(item => item.tool === 'web_search' && item.rule === 'hot') === true &&
      (sq.body.suggestions?.items?.length ?? 0) === 0,
    JSON.stringify({ p: sp.body.suggestions?.items, q: sq.body.suggestions?.items }),
  )
  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'global settings stats still aggregate across sessions',
    (overview.stats?.totals?.web_search?.calls ?? 0) >= 5,
    JSON.stringify(overview.stats?.totals?.web_search),
  )
  emit('session/event', 'P', {
    type: 'tool/ptc-dispatch-start',
    data: { name: 'read', subCallId: 'ptc-1' },
    time: Date.now(),
  })
  emit('session/event', 'P', {
    type: 'tool/ptc-dispatch-start',
    data: { name: 'web_search', subCallId: 'ptc-2' },
    time: Date.now(),
  })
  emit('session/event', 'P', {
    type: 'tool/ptc-dispatch',
    data: { name: 'web_search', subCallId: 'ptc-2', isError: false },
    time: Date.now(),
  })
  emit('session/event', 'P', {
    type: 'tool/call',
    data: { name: 'run_code' },
    time: Date.now(),
  })
  const ptcView = await view('P')
  check(
    'PTC inner dispatches count by binding name; settlements and the run_code root do not count',
    ptcView.totals?.read?.calls === 1 &&
      ptcView.totals?.web_search?.calls === 6 &&
      ptcView.trend?.web_search?.week === 6 &&
      ptcView.totals?.run_code === undefined,
    JSON.stringify({
      read: ptcView.totals?.read,
      web_search: ptcView.totals?.web_search,
      trend: ptcView.trend?.web_search,
      run_code: ptcView.totals?.run_code,
    }),
  )
}

// 16. automatic suggestions can also trigger after completed conversation turns
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { rules: { mode: 'suggest', n: 0, turnN: 2, minCalls: 5, windowDays: 7, idleDays: 30 } },
  })
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'turnstats', tools: { web_search: 'off' } },
  })
  createAgent('R', 'turnstats')
  scopeEvents['agent/created']({ agent: agents.get('R') })
  for (let i = 0; i < 5; i += 1) {
    emit('session/event', 'R', { type: 'tool/call', data: { name: 'web_search' } })
  }
  emit('session/event', 'R', { type: 'compaction/end', data: {} })
  check(
    'compaction trigger can be disabled while compaction counts still increment',
    (await view('R')).suggestions === null && stateOf().sessions.R.compactCount === 1,
    JSON.stringify({ suggestions: (await view('R')).suggestions, compactCount: stateOf().sessions.R.compactCount }),
  )
  emit('session/event', 'R', { type: 'turn/end', data: {} })
  check(
    'turn count increments and waits for the configured turn interval',
    (await view('R')).turnCount === 1 && (await view('R')).suggestions === null,
    JSON.stringify({ turnCount: (await view('R')).turnCount, suggestions: (await view('R')).suggestions }),
  )
  emit('session/event', 'R', { type: 'turn/end', data: {} })
  const afterTurns = await view('R')
  check(
    'turn trigger evaluates suggestions at every Nth completed turn',
    afterTurns.turnCount === 2 &&
      afterTurns.suggestions?.items?.some(item => item.tool === 'web_search' && item.rule === 'hot') === true &&
      afterTurns.suggestions?.turnCount === 2,
    JSON.stringify({ turnCount: afterTurns.turnCount, suggestions: afterTurns.suggestions }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { rules: { mode: 'suggest', n: 1, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 } },
  })
  createAgent('S', 'turnstats')
  scopeEvents['agent/created']({ agent: agents.get('S') })
  for (let i = 0; i < 5; i += 1) {
    emit('session/event', 'S', { type: 'tool/call', data: { name: 'web_search' } })
  }
  emit('session/event', 'S', { type: 'turn/end', data: {} })
  check(
    'disabled turn trigger leaves the compaction trigger as the automatic path',
    (await view('S')).turnCount === 1 && (await view('S')).suggestions === null,
    JSON.stringify({ turnCount: (await view('S')).turnCount, suggestions: (await view('S')).suggestions }),
  )
  emit('session/event', 'S', { type: 'compaction/end', data: {} })
  check(
    'compaction trigger still evaluates suggestions',
    ((await view('S')).suggestions?.items?.length ?? 0) > 0,
    JSON.stringify({ suggestions: (await view('S')).suggestions }),
  )
}

// 17. bundle-level source groups and newly registered tools
{
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { unlisted: 'on-demand' } })
  pluginBundles.length = 0
  pluginBundles.push({
    name: '@deepseek-ai/dsh-experimental-terminal-bundle',
    enabled: true,
    availability: 'installation',
    meta: { title: { zh: '持久终端', en: 'Persistent terminal' } },
    rows: [
      { rowId: 'terminal-panel', moduleName: '@deepseek-ai/dsh-terminal-panel', entryId: 'terminal-panel' },
      { rowId: 'tool-terminal', moduleName: '@deepseek-ai/dsh-tool-terminal', entryId: 'tool-terminal' },
    ],
  })
  pluginBundles.push({
    name: 'dsh-example-bundle',
    enabled: true,
    availability: 'profile',
    meta: { title: 'Example bundle' },
    rows: [
      { rowId: 'third-party', moduleName: 'dsh-example-plugin', entryId: 'third-party' },
    ],
  })
  defs.set('user_terminal_list', { name: 'user_terminal_list', description: 'list user terminals' })
  defs.set('terminal_open', { name: 'terminal_open', description: 'open a terminal' })
  createAgent('G', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('G') })
  await view('G')
  const ov = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'bundle ownership merges component tool sources',
    toolOf(ov, 'user_terminal_list')?.bundle?.name === '@deepseek-ai/dsh-experimental-terminal-bundle' &&
      toolOf(ov, 'terminal_open')?.bundle?.name === '@deepseek-ai/dsh-experimental-terminal-bundle' &&
      toolOf(ov, 'user_terminal_list')?.source === '@deepseek-ai/dsh-terminal-panel' &&
      toolOf(ov, 'terminal_open')?.source === '@deepseek-ai/dsh-tool-terminal' &&
      JSON.stringify(toolOf(ov, 'user_terminal_list')?.bundle?.title) === JSON.stringify({ zh: '持久终端', en: 'Persistent terminal' }),
    JSON.stringify({ panel: toolOf(ov, 'user_terminal_list'), terminal: toolOf(ov, 'terminal_open') }),
  )
  check(
    'third-party sources map to their profile bundle',
    toolOf(ov, 'third_party_tool')?.bundle?.name === 'dsh-example-bundle',
    JSON.stringify(toolOf(ov, 'third_party_tool')),
  )
  const vg = await view('G')
  check(
    'session view carries bundle fields',
    toolOf(vg, 'user_terminal_list')?.bundle?.name === '@deepseek-ai/dsh-experimental-terminal-bundle' &&
      toolOf(vg, 'terminal_open')?.bundle?.name === '@deepseek-ai/dsh-experimental-terminal-bundle',
    JSON.stringify([toolOf(vg, 'user_terminal_list')?.bundle, toolOf(vg, 'terminal_open')?.bundle]),
  )
  pluginBundles[0].meta.title = { zh: '持久终端 2', en: 'Persistent terminals 2' }
  handlers['plugin-manager/changed']?.()
  await new Promise(resolve => setTimeout(resolve, 20))
  const vgLive = await view('G')
  check(
    'plugin-manager/changed refreshes bundle titles',
    JSON.stringify(toolOf(vgLive, 'user_terminal_list')?.bundle?.title) === JSON.stringify({ zh: '持久终端 2', en: 'Persistent terminals 2' }),
    JSON.stringify(toolOf(vgLive, 'user_terminal_list')?.bundle?.title),
  )

  createAgent('H2', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('H2') })
  await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'H2', tools: { pwsh: 'off' } },
  })
  check(
    'manual removal waits for compaction',
    !denyOf('H2').includes('pwsh') && (await view('H2')).pendingRemovals.includes('pwsh'),
    JSON.stringify({ deny: denyOf('H2'), pending: (await view('H2')).pendingRemovals }),
  )
  defs.set('late_tool', { name: 'late_tool', description: 'registered after the session baseline' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 20))
  const vh = await view('H2')
  check(
    'newly registered hidden tool applies immediately',
    denyOf('H2').includes('late_tool') && toolOf(vh, 'late_tool')?.state === 'on-demand' &&
      toolOf(vh, 'late_tool')?.pendingHide === false && toolOf(vh, 'late_tool')?.loaded === false &&
      !vh.pendingRemovals.includes('late_tool'),
    JSON.stringify({ deny: denyOf('H2'), tool: toolOf(vh, 'late_tool'), pending: vh.pendingRemovals }),
  )
  check(
    'tools/change does not flush an unrelated manual removal',
    !denyOf('H2').includes('pwsh') && vh.pendingRemovals.includes('pwsh'),
    JSON.stringify(vh.pendingRemovals),
  )
  const manager = [...defs.values()].find(def => def.name === 'tools_manager')
  const search = await manager.execute({ action: 'search', query: 'late_tool' }, { agent: agents.get('H2') })
  check(
    'newly hidden tool remains discoverable and loadable through tools_manager',
    search.ok === true && search.results?.some(item => item.name === 'late_tool'),
    JSON.stringify(search),
  )
}

// 18. dynamic mode off makes a newly registered non-disabled tool resident
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { dynamicPresets: { static: false } },
  })
  createAgent('S0', 'static')
  scopeEvents['agent/created']({ agent: agents.get('S0') })
  defs.set('static_new_tool', { name: 'static_new_tool', description: 'registered after a dynamic-off baseline' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 20))
  const v0 = await view('S0')
  check(
    'dynamic mode off loads a new tool immediately',
    !denyOf('S0').includes('static_new_tool') &&
      toolOf(v0, 'static_new_tool')?.state === 'resident' &&
      toolOf(v0, 'static_new_tool')?.pendingHide === false,
    JSON.stringify({ deny: denyOf('S0'), tool: toolOf(v0, 'static_new_tool') }),
  )
}

// 19. MCP ownership, search scopes, server-group load and default tool states
{
  for (const id of [...agents.keys()]) agents.delete(id)
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { unlisted: 'resident' } })
  createAgent('MCP_RESIDENT', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_RESIDENT') })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { unlisted: 'on-demand' } })
  const alphaNames = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'].map(suffix => `mcp__alpha__${suffix}`)
  for (let index = 0; index < alphaNames.length; index += 1) {
    const name = alphaNames[index]
    defs.set(name, { name, description: `alpha tool ${index + 1}` })
  }
  upsertMcpRow('alpha', {
    toolLoading: 'eager',
    enabled: true,
    configured: true,
    transport: 'stdio',
    status: { state: 'connected', toolCount: alphaNames.length },
  })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))

  createAgent('MCP_OLD', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_OLD') })
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', managed: true, autoLoad: false },
  })
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: {
      server: 'alpha',
      tools: {
        [alphaNames[0]]: 'on-demand',
        [alphaNames[1]]: 'on-demand',
        [alphaNames[2]]: 'on-demand',
        [alphaNames[3]]: 'on-demand',
        [alphaNames[4]]: 'on-demand',
        [alphaNames[5]]: 'on-demand',
        [alphaNames[6]]: 'off',
      },
    },
  })
  const oldState = stateOf()
  check(
    'managing an MCP server does not backfill old sessions',
    oldState.mcp?.servers?.alpha?.managed === true &&
      oldState.sessions.MCP_OLD?.mcp?.alpha === undefined &&
      alphaNames.every(name => denyOf('MCP_OLD').includes(name)),
    JSON.stringify({ config: oldState.mcp?.servers?.alpha, session: oldState.sessions.MCP_OLD?.mcp }),
  )
  const residentView = await view('MCP_RESIDENT')
  check(
    'a managed server without a session load hides its tools even under a resident generic default',
    alphaNames.every(name => denyOf('MCP_RESIDENT').includes(name)) &&
      alphaNames.every(name => toolOf(residentView, name) === undefined),
    JSON.stringify({
      deny: denyOf('MCP_RESIDENT'),
      listed: alphaNames.filter(name => toolOf(residentView, name) !== undefined),
    }),
  )
  agents.delete('MCP_RESIDENT')
  scopeEvents['agent/disposed']({ agent: { id: 'MCP_RESIDENT' } })

  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  const alphaOverview = overview.mcpServers?.find(server => server.name === 'alpha')
  check(
    'MCP overview exposes server state and tool defaults',
    overview.mcpManagerAvailable === true && overview.mcpPauseSupported === true &&
      alphaOverview?.managed === true && alphaOverview?.toolLoading === 'eager' &&
      alphaOverview?.status?.state === 'connected' && alphaOverview?.toolCount === 8 &&
      alphaOverview?.consumerCount === 0 && alphaOverview?.selected === null &&
      alphaOverview?.tools?.find(tool => tool.name === alphaNames[6])?.state === 'off' &&
      alphaOverview?.tools?.find(tool => tool.name === alphaNames[7])?.state === 'resident',
    JSON.stringify({ manager: overview.mcpManagerAvailable, pause: overview.mcpPauseSupported, alpha: alphaOverview }),
  )

  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const oldExec = { agent: agents.get('MCP_OLD') }
  const searchMcp = await tm.execute({ action: 'search', query: 'alpha', scope: 'mcp' }, oldExec)
  check(
    'MCP search returns server metadata plus at most five matching tools',
    searchMcp.ok === true && searchMcp.results?.length === 5 && searchMcp.total === 8 &&
      searchMcp.truncated === true &&
      searchMcp.results.every(result => result.server === 'alpha' && result.managedServer === true) &&
      searchMcp.servers?.[0]?.name === 'alpha' &&
      searchMcp.servers?.[0]?.status === 'connected' &&
      searchMcp.servers?.[0]?.toolCount === 8 &&
      searchMcp.servers?.[0]?.tools?.length === 5 &&
      searchMcp.servers?.[0]?.tools?.every(tool => typeof tool.summary === 'string' && tool.summary !== ''),
    JSON.stringify(searchMcp),
  )
  const searchGeneral = await tm.execute({ action: 'search', query: 'alpha', scope: 'general' }, oldExec)
  check(
    'general scope excludes MCP tools and all scope includes them',
    searchGeneral.ok === true && searchGeneral.total === 0 &&
      (await tm.execute({ action: 'search', query: 'alpha' }, oldExec)).results?.length === 5,
    JSON.stringify({ general: searchGeneral.total }),
  )

  createAgent('MCP_LOAD', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_LOAD') })
  const loadExec = { agent: agents.get('MCP_LOAD') }
  const loadServer = await tm.execute({ action: 'load', servers: ['alpha'] }, loadExec)
  const loadedSession = stateOf().sessions.MCP_LOAD
  check(
    'loading a server is not limited by the tool-name cap and marks selected on-demand tools loaded',
    loadServer.ok === true && loadServer.servers?.[0]?.status === 'loaded' &&
      loadServer.servers?.[0]?.server === 'alpha' &&
      loadedSession?.mcp?.alpha?.target === 'on' &&
      loadedSession?.mcp?.alpha?.active === null &&
      alphaNames.slice(0, 6).every(name => loadedSession.loaded.includes(name)) &&
      !denyOf('MCP_LOAD').includes(alphaNames[7]) &&
      denyOf('MCP_LOAD').includes(alphaNames[6]),
    JSON.stringify({ result: loadServer, session: loadedSession }),
  )
  const loadedSearch = await tm.execute({ action: 'search', query: 'alpha', scope: 'mcp', state: 'loaded' }, loadExec)
  const residentSearch = await tm.execute({ action: 'search', query: 'alpha', scope: 'mcp', state: 'resident' }, loadExec)
  const loadableSearch = await tm.execute({ action: 'search', query: 'alpha', scope: 'loadable' }, loadExec)
  check(
    'MCP search state filters follow effective tool state',
    loadedSearch.ok === true && loadedSearch.results?.length === 5 && loadedSearch.total === 6 &&
      residentSearch.ok === true && residentSearch.results?.length === 1 &&
      residentSearch.results?.[0]?.name === alphaNames[7] &&
      loadableSearch.ok === true && loadableSearch.total === 0,
    JSON.stringify({ loaded: loadedSearch.total, resident: residentSearch.results, loadable: loadableSearch.total }),
  )
  const alphaView = await view('MCP_LOAD')
  const serverView = alphaView.mcpServers?.find(server => server.name === 'alpha')
  check(
    'session view reports server targets, counts and consumers',
    serverView?.session?.target === 'on' &&
      serverView?.loadedCount === 6 && serverView?.toolCount === 8 &&
      serverView?.consumerCount === 1,
    JSON.stringify({ view: alphaView, server: serverView }),
  )
  check(
    'auto-stop is off by default and no pause was acquired',
    stateOf().mcp?.servers?.alpha?.autoStopMinutes === 0 &&
      mcpPauseCalls.length === 0,
    JSON.stringify({ pauseCalls: mcpPauseCalls }),
  )
}

// 20. Session server off/on deferral, autoLoad, and selected-tool defaults
{
  const alphaNames = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'].map(suffix => `mcp__alpha__${suffix}`)
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  createAgent('MCP_OFF', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_OFF') })
  await tm.execute({ action: 'load', servers: ['alpha'] }, { agent: agents.get('MCP_OFF') })
  let off = await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_OFF', server: 'alpha', target: 'off' },
  })
  check(
    'server off is pending until a successful compaction',
    off.status === 200 &&
      stateOf().sessions.MCP_OFF.mcp.alpha.target === 'off' &&
      stateOf().sessions.MCP_OFF.mcp.alpha.offApplied === false &&
      off.body.mcpServers?.find(server => server.name === 'alpha')?.session?.pendingOff === true &&
      !denyOf('MCP_OFF').includes(alphaNames[7]),
    JSON.stringify({ status: off.status, session: stateOf().sessions.MCP_OFF.mcp.alpha, deny: denyOf('MCP_OFF') }),
  )
  emit('session/event', 'MCP_OFF', { type: 'compaction/end', data: {} })
  const offApplied = stateOf().sessions.MCP_OFF
  check(
    'compaction applies server off and clears its loaded tools',
    offApplied.mcp.alpha.target === 'off' && offApplied.mcp.alpha.offApplied === true &&
      !offApplied.loaded.some(name => name.startsWith('mcp__alpha__')) &&
      denyOf('MCP_OFF').includes(alphaNames[7]) &&
      denyOf('MCP_OFF').includes(alphaNames[0]),
    JSON.stringify({ session: offApplied.mcp.alpha, loaded: offApplied.loaded, deny: denyOf('MCP_OFF') }),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_OFF', server: 'alpha', target: 'on' },
  })
  await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_OFF', server: 'alpha', target: 'off' },
  })
  await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_OFF', server: 'alpha', target: 'on' },
  })
  emit('session/event', 'MCP_OFF', { type: 'compaction/end', data: {} })
  check(
    'reloading before compaction cancels the pending server removal',
    stateOf().sessions.MCP_OFF.mcp.alpha.target === 'on' &&
      stateOf().sessions.MCP_OFF.mcp.alpha.offApplied === false &&
      !denyOf('MCP_OFF').includes(alphaNames[7]) &&
      stateOf().mcp?.servers?.alpha?.managed === true,
    JSON.stringify({ session: stateOf().sessions.MCP_OFF.mcp.alpha, deny: denyOf('MCP_OFF') }),
  )
  const alphaOverview = (await invoke('/plugins/dsh-tools-limit/overview')).body
    .mcpServers?.find(server => server.name === 'alpha')
  check(
    'session-only off never pauses or reconfigures the official server',
    alphaOverview?.status?.state === 'connected' && alphaOverview?.paused === false &&
      alphaOverview?.managed === true && mcpPauseCalls.length === 0,
    JSON.stringify(alphaOverview),
  )

  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', autoLoad: true },
  })
  createAgent('MCP_AUTO', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_AUTO') })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const autoState = stateOf().sessions.MCP_AUTO
  check(
    'new sessions auto-load an opted-in server and its selected on-demand tools',
    autoState.mcp.alpha?.target === 'on' && autoState.mcp.alpha?.active === null &&
      alphaNames.slice(0, 6).every(name => autoState.loaded.includes(name)) &&
      !denyOf('MCP_AUTO').includes(alphaNames[7]) &&
      stateOf().sessions.MCP_OLD.mcp.alpha === undefined,
    JSON.stringify({ session: autoState, deny: denyOf('MCP_AUTO') }),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', autoLoad: false },
  })

  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', selected: [alphaNames[0], alphaNames[7]] },
  })
  createAgent('MCP_SUBSET', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_SUBSET') })
  await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_SUBSET', server: 'alpha', target: 'on' },
  })
  const subset = stateOf().sessions.MCP_SUBSET
  const subsetSearch = await tm.execute({ action: 'search', query: 'alpha', scope: 'mcp' }, {
    agent: agents.get('MCP_SUBSET'),
  })
  check(
    'server load defaults to the configured selected-tool subset',
    JSON.stringify(subset.mcp.alpha.active) === JSON.stringify([alphaNames[0], alphaNames[7]]) &&
      subset.loaded.includes(alphaNames[0]) &&
      !denyOf('MCP_SUBSET').includes(alphaNames[0]) &&
      !denyOf('MCP_SUBSET').includes(alphaNames[7]) &&
      denyOf('MCP_SUBSET').includes(alphaNames[1]) &&
      denyOf('MCP_SUBSET').includes(alphaNames[6]) &&
      JSON.stringify(subsetSearch.servers?.[0]?.selected) === JSON.stringify([alphaNames[0], alphaNames[7]]),
    JSON.stringify({ session: subset.mcp.alpha, loaded: subset.loaded, deny: denyOf('MCP_SUBSET'), search: subsetSearch }),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', selected: null },
  })
}

// 20b. A managed server with an explicit empty selection has nothing to load.
//      Enabling it for a session (UI toggle or tools_manager) must be rejected
//      rather than creating a record that reads as loaded with zero tools, and
//      autoLoad must skip it instead of creating that dead record.
{
  const alphaNames = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'].map(suffix => `mcp__alpha__${suffix}`)
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', selected: [] },
  })
  createAgent('MCP_EMPTY_SELECTION', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_EMPTY_SELECTION') })
  const rejected = await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_EMPTY_SELECTION', server: 'alpha', target: 'on' },
  })
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const rejectedTool = await tm.execute({ action: 'load', servers: ['alpha'] }, {
    agent: agents.get('MCP_EMPTY_SELECTION'),
  })
  const emptyView = await view('MCP_EMPTY_SELECTION')
  check(
    'loading a server with no selected tools is rejected instead of reporting loaded',
    rejected.status === 400 &&
      /no tools selected/.test(String(rejected.body?.error ?? '')) &&
      stateOf().sessions.MCP_EMPTY_SELECTION?.mcp?.alpha === undefined &&
      alphaNames.every(name => denyOf('MCP_EMPTY_SELECTION').includes(name)) &&
      rejectedTool.servers?.[0]?.status === 'not-available' &&
      /no tools selected/.test(String(rejectedTool.servers?.[0]?.error ?? '')) &&
      stateOf().sessions.MCP_EMPTY_SELECTION?.mcp?.alpha === undefined &&
      emptyView.mcpServers?.find(server => server.name === 'alpha')?.selected?.length === 0 &&
      emptyView.mcpServers?.find(server => server.name === 'alpha')?.session === null,
    JSON.stringify({
      rejected: { status: rejected.status, body: rejected.body },
      tool: rejectedTool,
      session: stateOf().sessions.MCP_EMPTY_SELECTION?.mcp,
      view: emptyView.mcpServers?.find(server => server.name === 'alpha'),
    }),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', autoLoad: true },
  })
  createAgent('MCP_EMPTY_AUTO', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_EMPTY_AUTO') })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  check(
    'autoLoad skips a server whose selection list is empty',
    stateOf().sessions.MCP_EMPTY_AUTO?.mcp?.alpha === undefined &&
      alphaNames.every(name => denyOf('MCP_EMPTY_AUTO').includes(name)),
    JSON.stringify({ session: stateOf().sessions.MCP_EMPTY_AUTO?.mcp, deny: denyOf('MCP_EMPTY_AUTO') }),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', autoLoad: false, selected: null },
  })
}

// 20c. Load failures are state-specific and structured: a connecting server
//      waits briefly, then reports reason/serverState/toolCount/retryAfterMs;
//      name loads carry per-item reasons; failed servers are restarted lazily.
{
  const alphaNames = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'].map(suffix => `mcp__alpha__${suffix}`)
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const row = () => mcpRows.find(candidate => candidate.name === 'alpha')
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', selected: [] },
  })
  createAgent('MCP_REASONS', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_REASONS') })
  const exec = { agent: agents.get('MCP_REASONS') }

  row().status = { state: 'connecting', toolCount: 0 }
  const connecting = await tm.execute({ action: 'load', servers: ['alpha'] }, exec)
  const connectingRow = connecting.servers?.[0]
  check(
    'a still-connecting server load fails with structured retryable details',
    connectingRow?.status === 'not-available' &&
      connectingRow?.reason === 'server-connecting' &&
      connectingRow?.serverState === 'connecting' &&
      connectingRow?.toolCount === 0 &&
      connectingRow?.selectedCount === 0 &&
      connectingRow?.retryable === true &&
      connectingRow?.retryAfterMs === 5000 &&
      /connecting/.test(String(connectingRow?.error ?? '')) &&
      /0 tools selected/.test(String(connectingRow?.error ?? '')) &&
      /names:\[\.\.\.\]/.test(String(connectingRow?.nextAction ?? '')) &&
      stateOf().sessions.MCP_REASONS?.mcp?.alpha === undefined,
    JSON.stringify({ result: connectingRow, session: stateOf().sessions.MCP_REASONS?.mcp }),
  )

  row().status = { state: 'connecting', toolCount: 0 }
  setTimeout(() => {
    row().status = { state: 'connected', toolCount: alphaNames.length }
  }, 60)
  const connectedEmpty = await tm.execute({ action: 'load', servers: ['alpha'] }, exec)
  const emptyRow = connectedEmpty.servers?.[0]
  check(
    'a server that connects during the wait reports no-tools-selected with connected facts',
    emptyRow?.status === 'not-available' &&
      emptyRow?.reason === 'no-tools-selected' &&
      emptyRow?.serverState === 'connected' &&
      emptyRow?.toolCount === alphaNames.length &&
      emptyRow?.selectedCount === 0 &&
      emptyRow?.retryable === false &&
      /load specific tools by name/.test(String(emptyRow?.error ?? '')),
    JSON.stringify(emptyRow),
  )

  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', selected: null },
  })
  row().status = { state: 'connecting', toolCount: 0 }
  setTimeout(() => {
    row().status = { state: 'connected', toolCount: alphaNames.length }
  }, 60)
  const waited = await tm.execute({ action: 'load', servers: ['alpha'] }, exec)
  check(
    'load waits for a connecting server and succeeds once it is ready',
    waited.servers?.[0]?.status === 'loaded' &&
      stateOf().sessions.MCP_REASONS?.mcp?.alpha?.target === 'on' &&
      stateOf().sessions.MCP_REASONS?.mcp?.alpha?.active === null,
    JSON.stringify({ result: waited, session: stateOf().sessions.MCP_REASONS?.mcp?.alpha }),
  )

  row().status = { state: 'connected', toolCount: alphaNames.length }
  await invoke('/plugins/dsh-tools-limit/overview')
  row().status = { state: 'connected', toolCount: 0 }
  const staleKnown = await tm.execute({ action: 'load', servers: ['alpha'] }, exec)
  check(
    'a connected server with no tools loads instead of failing pending',
    staleKnown.servers?.[0]?.status === 'loaded',
    JSON.stringify({
      result: staleKnown.servers?.[0],
      knownTools: stateOf().mcp.servers.alpha?.knownTools,
    }),
  )
  row().status = { state: 'connected', toolCount: alphaNames.length }

  const unknown = await tm.execute({ action: 'load', names: ['mcp__alpha__no_such_tool'] }, exec)
  check(
    'loading an unpublished MCP tool name returns a per-item reason',
    unknown.results?.[0]?.status === 'not-available' &&
      unknown.results?.[0]?.reason === 'tool-not-registered' &&
      unknown.results?.[0]?.retryable === false &&
      unknown.results?.[0]?.server === 'alpha',
    JSON.stringify(unknown.results?.[0]),
  )
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', tools: { [alphaNames[0]]: 'off' } },
  })
  const disabled = await tm.execute({ action: 'load', names: [alphaNames[0]] }, exec)
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'alpha', tools: { [alphaNames[0]]: null } },
  })
  check(
    'loading a disabled/unpublished tool returns tool-disabled',
    disabled.results?.[0]?.status === 'not-available' &&
      disabled.results?.[0]?.reason === 'tool-disabled' &&
      disabled.results?.[0]?.retryable === false,
    JSON.stringify(disabled.results?.[0]),
  )

  createAgent('MCP_WAIT_NAME', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_WAIT_NAME') })
  const execName = { agent: agents.get('MCP_WAIT_NAME') }
  row().status = { state: 'connecting', toolCount: 0 }
  const nameConnecting = await tm.execute({ action: 'load', names: [alphaNames[1]] }, execName)
  check(
    'loading by name while the server stays connecting reports retryable details',
    nameConnecting.results?.[0]?.status === 'not-available' &&
      nameConnecting.results?.[0]?.reason === 'server-connecting' &&
      nameConnecting.results?.[0]?.serverState === 'connecting' &&
      nameConnecting.results?.[0]?.retryable === true &&
      nameConnecting.results?.[0]?.retryAfterMs === 5000,
    JSON.stringify(nameConnecting.results?.[0]),
  )

  const savedDefs = new Map(alphaNames.map(name => [name, defs.get(name)]))
  for (const name of alphaNames) defs.delete(name)
  row().status = { state: 'connecting', toolCount: 0 }
  setTimeout(() => {
    for (const [name, definition] of savedDefs) defs.set(name, definition)
    row().status = { state: 'connected', toolCount: alphaNames.length }
  }, 60)
  const waitedName = await tm.execute({ action: 'load', names: [alphaNames[2]] }, execName)
  check(
    'loading by name waits for reconnection and tool registration, then loads',
    waitedName.results?.[0]?.status === 'loaded',
    JSON.stringify(waitedName.results?.[0]),
  )

  row().status = { state: 'failed', toolCount: 0 }
  const failed = await tm.execute({ action: 'load', servers: ['alpha'] }, exec)
  check(
    'a failed server load triggers a lazy restart and reports server-connect-failed',
    failed.servers?.[0]?.status === 'not-available' &&
      failed.servers?.[0]?.reason === 'server-connect-failed' &&
      failed.servers?.[0]?.retryable === true &&
      mcpRestartCalls.includes('alpha'),
    JSON.stringify({ result: failed.servers?.[0], restarts: mcpRestartCalls }),
  )
  row().status = { state: 'connected', toolCount: alphaNames.length }
  agents.delete('MCP_WAIT_NAME')
  scopeEvents['agent/disposed']({ agent: { id: 'MCP_WAIT_NAME' } })
  agents.delete('MCP_REASONS')
  scopeEvents['agent/disposed']({ agent: { id: 'MCP_REASONS' } })
}

// 21. Named-tool loads are uncapped; old load-limit endpoints are rejected;
//     model server-unload permission still applies.
{
  const betaNames = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8'].map(suffix => `mcp__beta__${suffix}`)
  for (const name of betaNames) defs.set(name, { name, description: name.replace('mcp__beta__', 'beta tool ') })
  upsertMcpRow('beta', {
    toolLoading: 'eager',
    enabled: true,
    configured: true,
    status: { state: 'connected', toolCount: betaNames.length },
  })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'beta', managed: true, autoLoad: false },
  })
  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'beta', tools: Object.fromEntries(betaNames.map(name => [name, 'on-demand'])) },
  })
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')

  createAgent('MCP_NAMES_A', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_NAMES_A') })
  const uncapped = await tm.execute({ action: 'load', names: betaNames }, {
    agent: agents.get('MCP_NAMES_A'),
  })
  const namesState = stateOf().sessions.MCP_NAMES_A
  check(
    'a named-tool load accepts more than the former default limit of five',
    uncapped.ok === true && uncapped.results?.length === betaNames.length &&
      uncapped.results.every(row => row.status === 'loaded') &&
      !Object.hasOwn(uncapped, 'limit') && !Object.hasOwn(uncapped, 'truncated') && !Object.hasOwn(uncapped, 'dropped') &&
      JSON.stringify([...(namesState.mcp.beta.active ?? [])].sort()) === JSON.stringify([...betaNames].sort()) &&
      betaNames.every(name => namesState.loaded.includes(name) && !denyOf('MCP_NAMES_A').includes(name)),
    JSON.stringify({ result: uncapped, active: namesState.mcp.beta, loaded: namesState.loaded, deny: denyOf('MCP_NAMES_A') }),
  )

  const removedGlobal = await invoke('/plugins/dsh-tools-limit/mcp-settings', { method: 'POST', body: { loadLimit: 1 } })
  const removedSession = await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_NAMES_A', loadLimit: 1 },
  })
  check(
    'the removed global and session load-limit settings are rejected',
    removedGlobal.status === 400 && String(removedGlobal.body?.error ?? '').includes('loadLimit has been removed') &&
      removedSession.status === 400 && String(removedSession.body?.error ?? '').includes('loadLimit has been removed'),
    JSON.stringify({ global: removedGlobal, session: removedSession }),
  )

  createAgent('MCP_MODEL', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_MODEL') })
  const modelExec = { agent: agents.get('MCP_MODEL') }
  const permittedLoad = await tm.execute({ action: 'load', servers: ['alpha'] }, modelExec)
  const deniedUnload = await tm.execute({ action: 'unload', servers: ['alpha'] }, modelExec)
  check(
    'the model may load a managed server but needs permission to unload it',
    permittedLoad.ok === true && permittedLoad.servers?.[0]?.status === 'loaded' &&
      deniedUnload.ok === false &&
      stateOf().sessions.MCP_MODEL.mcp.alpha.target === 'on' &&
      stateOf().sessions.MCP_MODEL.allowModelState === false,
    JSON.stringify({ load: permittedLoad, unload: deniedUnload, session: stateOf().sessions.MCP_MODEL }),
  )
  await invoke('/plugins/dsh-tools-limit/model-state', {
    method: 'POST',
    body: { session: 'MCP_MODEL', allowModelState: true },
  })
  const permittedUnload = await tm.execute({ action: 'unload', servers: ['alpha'] }, modelExec)
  check(
    'enabling model state permission allows a session server unload',
    permittedUnload.ok === true && permittedUnload.effective === 'next-compaction' &&
      permittedUnload.servers?.[0]?.status === 'off-pending' &&
      stateOf().sessions.MCP_MODEL.mcp.alpha.target === 'off' &&
      stateOf().sessions.MCP_MODEL.mcp.alpha.offApplied === false,
    JSON.stringify({ result: permittedUnload, session: stateOf().sessions.MCP_MODEL.mcp.alpha }),
  )
  check(
    'server unload output omits load-only undefined fields',
    (() => {
      const lossless = value => {
        if (value === undefined || typeof value === 'function' || typeof value === 'bigint') return false
        if (typeof value === 'number' && !Number.isFinite(value)) return false
        if (Array.isArray(value)) return value.every(lossless)
        if (value !== null && typeof value === 'object') return Object.values(value).every(lossless)
        return true
      }
      return !Object.hasOwn(permittedUnload, 'limit') && lossless(permittedUnload)
    })(),
    JSON.stringify(permittedUnload),
  )
  await tm.execute({ action: 'load', servers: ['alpha'] }, modelExec)
  const immediateUnload = await tm.execute({ action: 'unload', servers: ['alpha'], immediate: true }, modelExec)
  const immediateSession = stateOf().sessions.MCP_MODEL
  check(
    'immediate server unload completes the off boundary and releases its lease',
    immediateUnload.ok === true && immediateUnload.effective === 'next-step' &&
      immediateSession.mcp.alpha.target === 'off' && immediateSession.mcp.alpha.offApplied === true &&
      immediateSession.mcp.alpha.active.length === 0 &&
      !immediateSession.loaded.some(name => name.startsWith('mcp__alpha__')) &&
      denyOf('MCP_MODEL').some(name => name.startsWith('mcp__alpha__')),
    JSON.stringify({ result: immediateUnload, session: immediateSession.mcp.alpha, deny: denyOf('MCP_MODEL') }),
  )
}

// 22. Explicit on-demand -> eager conversion for both official server sources
{
  const gammaTools = ['mcp__gamma__x', 'mcp__gamma__y']
  const epsilonTools = ['mcp__epsilon__z']
  for (const name of [...gammaTools, ...epsilonTools]) {
    defs.set(name, { name, description: `${name} description` })
  }
  const managerEntry = {
    options: {
      id: 'mcp-manager',
      name: '@deepseek-ai/dsh-mcp-manager',
      config: {
        servers: {
          gamma: {
            toolLoading: 'on-demand',
            enabled: true,
            transport: 'stdio',
            command: 'gamma-test',
            args: [],
          },
        },
      },
    },
  }
  configEntries.push(managerEntry)
  mcpConfigServers = managerEntry.options.config.servers
  upsertMcpRow('gamma', {
    toolLoading: 'on-demand',
    enabled: true,
    configured: true,
    registered: false,
    status: { state: 'connected', toolCount: gammaTools.length },
  })
  upsertMcpRow('epsilon', {
    toolLoading: 'on-demand',
    enabled: true,
    configured: false,
    registered: true,
    status: { state: 'connected', toolCount: epsilonTools.length },
  })
  configEntries.push({
    options: {
      id: 'mcp-server-epsilon',
      name: '@deepseek-ai/dsh-mcp-manager/server',
      config: {
        serverName: 'epsilon',
        toolLoading: 'on-demand',
        enabled: true,
        transport: 'stdio',
      },
    },
  })
  upsertMcpRow('delta', {
    toolLoading: 'on-demand',
    enabled: true,
    configured: false,
    registered: true,
    status: { state: 'connected', toolCount: 0 },
  })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))

  await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'gamma', autoStopMinutes: 0 },
  })
  const beforeConversion = (await invoke('/plugins/dsh-tools-limit/overview')).body
    .mcpServers?.find(server => server.name === 'gamma')
  check(
    'merely saving a server setting does not switch the official loading mode',
    managerEntry.options.config.servers.gamma.toolLoading === 'on-demand' &&
      beforeConversion?.toolLoading === 'on-demand' && beforeConversion?.managed === false,
    JSON.stringify({ config: managerEntry.options.config.servers.gamma, view: beforeConversion }),
  )

  const gammaMarked = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'gamma', managed: true },
  })
  const gammaAfter = (await invoke('/plugins/dsh-tools-limit/overview')).body
    .mcpServers?.find(server => server.name === 'gamma')
  check(
    'marking a config-style on-demand server managed converts it to eager',
    gammaMarked.status === 200 &&
      managerEntry.options.config.servers.gamma.toolLoading === 'eager' &&
      gammaAfter?.toolLoading === 'eager' && gammaAfter?.managed === true &&
      stateOf().mcp?.servers?.gamma?.managed === true,
    JSON.stringify({ config: managerEntry.options.config.servers.gamma, view: gammaAfter, status: gammaMarked.status }),
  )

  const epsilonEntry = configEntries.find(entry => entry.options?.config?.serverName === 'epsilon')
  const epsilonMarked = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'epsilon', managed: true },
  })
  const epsilonAfter = (await invoke('/plugins/dsh-tools-limit/overview')).body
    .mcpServers?.find(server => server.name === 'epsilon')
  check(
    'marking a server-row on-demand server managed converts its official row',
    epsilonMarked.status === 200 && epsilonEntry.options.config.toolLoading === 'eager' &&
      epsilonAfter?.toolLoading === 'eager' && epsilonAfter?.managed === true,
    JSON.stringify({ config: epsilonEntry.options.config, view: epsilonAfter, status: epsilonMarked.status }),
  )

  const deltaMarked = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'delta', managed: true },
  })
  check(
    'a plugin-registered on-demand server is not converted behind its owner',
    deltaMarked.status === 400 &&
      stateOf().mcp?.servers?.delta?.managed !== true &&
      deltaMarked.body?.error?.includes('not editable'),
    JSON.stringify({ status: deltaMarked.status, body: deltaMarked.body }),
  )
}

// 23. Auto-stop counts special presets, releases pauses on use/disable, and stays off by default
{
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...args)
  try {
    const tm = [...defs.values()].find(def => def.name === 'tools_manager')
    const gammaNames = ['mcp__gamma__x', 'mcp__gamma__y']
    createAgent('MCP_IDLE', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_IDLE') })
    await invoke('/plugins/dsh-tools-limit/mcp-apply', {
      method: 'POST',
      body: { session: 'MCP_IDLE', server: 'gamma', target: 'on' },
    })
    createAgent('MCP_SPECIAL', 'chat')
    scopeEvents['agent/created']({ agent: agents.get('MCP_SPECIAL') })
    const beforeAutoStop = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'a special preset session counts as an MCP server consumer',
      beforeAutoStop?.consumerCount === 2 &&
        denyOf('MCP_SPECIAL').every(name => !gammaNames.includes(name)) &&
        !denyOf('MCP_IDLE').includes(gammaNames[0]),
      JSON.stringify({ consumers: beforeAutoStop?.consumerCount, specialDeny: denyOf('MCP_SPECIAL'), idleDeny: denyOf('MCP_IDLE') }),
    )

    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    check(
      'auto-stop does not pause while managed or special sessions use the server',
      mcpPauseCalls.filter(name => name === 'gamma').length === 0,
      JSON.stringify(mcpPauseCalls),
    )
    agents.delete('MCP_IDLE')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_IDLE' } })
    await new Promise(resolve => setTimeout(resolve, 120))
    const specialConsumer = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'the special preset alone still prevents auto-stop',
      specialConsumer?.consumerCount === 1 &&
        mcpPauseCalls.filter(name => name === 'gamma').length === 0,
      JSON.stringify({ consumer: specialConsumer?.consumerCount, pauseCalls: mcpPauseCalls }),
    )
    agents.delete('MCP_SPECIAL')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_SPECIAL' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const paused = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    const pausedSearch = await tm.execute({ action: 'search', query: 'gamma', scope: 'mcp' }, {
      agent: agents.get('MCP_LOAD'),
    })
    check(
      'auto-stop pauses an idle managed server and hides its tools from search',
      paused?.paused === true && paused?.status?.state === 'disabled' &&
        mcpPauseCalls.filter(name => name === 'gamma').length === 1 &&
        pausedSearch.ok === true && pausedSearch.total === 0,
      JSON.stringify({ server: paused, pauseCalls: mcpPauseCalls, search: pausedSearch }),
    )

    // A paused server has no registered definitions yet. Loading it must still
    // remember the on-demand tools from its configured defaults, so they show
    // up when the server registers its tools after reconnecting.
    {
      await invoke('/plugins/dsh-tools-limit/mcp-settings', {
        method: 'POST',
        body: { server: 'gamma', tools: { 'mcp__gamma__x': 'on-demand' } },
      })
      const savedDefs = new Map(gammaNames.map(name => [name, defs.get(name)]))
      for (const name of gammaNames) defs.delete(name)
      createAgent('MCP_PAUSED_LOAD', 'standard')
      scopeEvents['agent/created']({ agent: agents.get('MCP_PAUSED_LOAD') })
      const pausedLoad = await tm.execute({ action: 'load', servers: ['gamma'] }, {
        agent: agents.get('MCP_PAUSED_LOAD'),
      })
      const pausedSession = stateOf().sessions.MCP_PAUSED_LOAD
      for (const [name, definition] of savedDefs) defs.set(name, definition)
      handlers['tools/change']?.()
      await new Promise(resolve => setTimeout(resolve, 30))
      const pausedView = await view('MCP_PAUSED_LOAD')
      check(
        'loading a paused server remembers configured on-demand tools',
        pausedLoad.ok === true && pausedLoad.servers?.[0]?.status === 'loaded' &&
          pausedSession?.mcp?.gamma?.target === 'on' &&
          pausedSession?.mcp?.gamma?.active === null &&
          pausedSession?.loaded?.includes('mcp__gamma__x') === true &&
          pausedSession?.loaded?.includes('mcp__gamma__y') === false &&
          toolOf(pausedView, 'mcp__gamma__x')?.state === 'on-demand' &&
          toolOf(pausedView, 'mcp__gamma__x')?.loaded === true &&
          !denyOf('MCP_PAUSED_LOAD').includes('mcp__gamma__x') &&
          toolOf(pausedView, 'mcp__gamma__y')?.state === 'resident',
        JSON.stringify({
          result: pausedLoad,
          session: pausedSession,
          tools: pausedView.tools?.filter(tool => tool.name.startsWith('mcp__gamma__')),
          deny: denyOf('MCP_PAUSED_LOAD'),
        }),
      )
      agents.delete('MCP_PAUSED_LOAD')
      scopeEvents['agent/disposed']({ agent: { id: 'MCP_PAUSED_LOAD' } })
      await invoke('/plugins/dsh-tools-limit/mcp-settings', {
        method: 'POST',
        body: { server: 'gamma', tools: { 'mcp__gamma__x': null } },
      })
    }

    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoLoad: true },
    })
    createAgent('MCP_RESUME', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_RESUME') })
    await new Promise(resolve => setTimeout(resolve, 200))
    const resumed = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    const resumedView = await view('MCP_RESUME')
    check(
      'a new auto-loaded session releases the idle pause',
      resumedView.mcpServers?.find(server => server.name === 'gamma')?.session?.target === 'on' &&
        resumed?.paused === false && resumed?.status?.state === 'connected' &&
        mcpReleaseCalls.filter(name => name === 'gamma').length >= 1,
      JSON.stringify({ session: resumedView.mcpServers?.find(server => server.name === 'gamma')?.session, server: resumed, releases: mcpReleaseCalls }),
    )
    agents.delete('MCP_RESUME')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_RESUME' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const pausedAgain = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    const releaseCountBeforeDisable = mcpReleaseCalls.filter(name => name === 'gamma').length
    const disabled = await invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST',
      body: { enabled: false },
    })
    const afterDisable = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'disabling Toolbox releases its idle pause immediately',
      pausedAgain?.paused === true && disabled.status === 200 && disabled.body.enabled === false &&
        afterDisable?.paused === false && afterDisable?.status?.state === 'connected' &&
        mcpReleaseCalls.filter(name => name === 'gamma').length === releaseCountBeforeDisable + 1,
      JSON.stringify({
        pausedAgain,
        disabled: disabled.body.enabled,
        afterDisable,
        releases: mcpReleaseCalls,
      }),
    )

    await invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST',
      body: { enabled: true },
    })
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0, autoLoad: false },
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    const finalGamma = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'turning auto-stop off leaves the server running',
      finalGamma?.paused === false && finalGamma?.autoStopMinutes === 0 &&
        finalGamma?.autoLoad === false,
      JSON.stringify(finalGamma),
    )
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

// 24. Explicit per-tool policy still overrides the managed server default
{
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const target = 'mcp__alpha__t8'
  const updated = await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'MCP_AUTO', tools: { [target]: 'off' } },
  })
  const beforeCompact = await view('MCP_AUTO')
  check(
    'an explicit session tool override beats the server tool default',
    updated.status === 200 && toolOf(beforeCompact, target)?.state === 'off' &&
      toolOf(beforeCompact, target)?.pendingHide === true,
    JSON.stringify({ tool: toolOf(beforeCompact, target), deny: denyOf('MCP_AUTO') }),
  )
  emit('session/event', 'MCP_AUTO', { type: 'compaction/end', data: {} })
  const filtered = await tm.execute({ action: 'search', query: 'alpha', scope: 'mcp', server: 'alpha' }, {
    agent: agents.get('MCP_LOAD'),
  })
  check(
    'a compacted explicit hide wins and search can be filtered by server',
    denyOf('MCP_AUTO').includes(target) &&
      filtered.ok === true && filtered.results.every(result => result.server === 'alpha') &&
      filtered.scope === 'mcp' && filtered.server === 'alpha',
    JSON.stringify({ deny: denyOf('MCP_AUTO'), search: filtered }),
  )
}

// 25. A manager replacement drops stale Toolbox leases and re-acquires ownership
{
  for (const id of [...agents.keys()]) agents.delete(id)
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...args)
  try {
    createAgent('MCP_RELOAD', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_RELOAD') })
    await invoke('/plugins/dsh-tools-limit/mcp-apply', {
      method: 'POST',
      body: { session: 'MCP_RELOAD', server: 'gamma', target: 'on' },
    })
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    agents.delete('MCP_RELOAD')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_RELOAD' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const firstPause = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')

    // Simulate the old manager stopping: its in-memory leases disappear.
    for (const name of [...mcpLeases.keys()]) {
      const row = mcpRows.find(candidate => candidate.name === name)
      if (row !== undefined) {
        row.status = row._prePauseStatus ?? { state: 'connected', toolCount: 0 }
        delete row._prePauseStatus
      }
    }
    mcpLeases.clear()
    const oldManager = services.mcpManager
    const replacementPauseCalls = []
    const replacement = {
      ...mcpManagerStub,
      pause (name) {
        replacementPauseCalls.push(name)
        return mcpManagerStub.pause(name)
      },
    }
    services.mcpManager = replacement
    handlers['mcp-manager/status']?.('gamma', { state: 'connected' })
    await new Promise(resolve => setTimeout(resolve, 200))
    const reacquired = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'a replaced manager drops stale leases and re-acquires idle ownership',
      firstPause?.paused === true && services.mcpManager === replacement &&
        reacquired?.paused === true && reacquired?.status?.state === 'disabled' &&
        replacementPauseCalls.includes('gamma') && services.mcpManager !== oldManager,
      JSON.stringify({
        first: firstPause?.paused,
        replacement: services.mcpManager === replacement,
        reacquired,
        replacementPauseCalls,
      }),
    )
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0 },
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    const released = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'the replacement-owned pause is released when auto-stop is turned off',
      released?.paused === false && released?.status?.state === 'connected',
      JSON.stringify(released),
    )
    services.mcpManager = mcpManagerStub
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

// 25b. A failed MCP inventory read is not an empty inventory: an existing
// auto-stop pause stays owned by Toolbox and can still be released later.
{
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...args)
  try {
    for (const id of [...agents.keys()]) agents.delete(id)
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', managed: true, autoStopMinutes: 0, autoLoad: false },
    })
    createAgent('MCP_INVENTORY_FAIL', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_INVENTORY_FAIL') })
    await invoke('/plugins/dsh-tools-limit/mcp-apply', {
      method: 'POST',
      body: { session: 'MCP_INVENTORY_FAIL', server: 'gamma', target: 'on' },
    })
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    agents.delete('MCP_INVENTORY_FAIL')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_INVENTORY_FAIL' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const paused = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    const originalInventory = mcpManagerStub.inventory
    mcpManagerStub.inventory = () => { throw new Error('inventory read failed') }
    try {
      handlers['mcp-manager/status']?.('gamma', { state: 'disabled' })
      await new Promise(resolve => setTimeout(resolve, 150))
    } finally {
      mcpManagerStub.inventory = originalInventory
    }
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0 },
    })
    await new Promise(resolve => setTimeout(resolve, 200))
    const released = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'a failed MCP inventory read keeps the pause lease releasable',
      paused?.paused === true && released?.paused === false && released?.status?.state === 'connected',
      JSON.stringify({ paused, released }),
    )
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

// 26. Search all includes fixed guidance/protected tools; loadable does not
{
  createAgent('SEARCH', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('SEARCH') })
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const guidance = await tm.execute({ action: 'search', query: 'read', scope: 'general' }, {
    agent: agents.get('SEARCH'),
  })
  const protectedSearch = await tm.execute({ action: 'search', query: 'tools_manager', scope: 'general' }, {
    agent: agents.get('SEARCH'),
  })
  const loadable = await tm.execute({ action: 'search', query: 'read', scope: 'loadable' }, {
    agent: agents.get('SEARCH'),
  })
  check(
    'search all includes fixed tools while the loadable scope excludes them',
    guidance.ok === true && guidance.results?.some(result => result.name === 'read' && result.guidance === true) &&
      protectedSearch.ok === true &&
      protectedSearch.results?.some(result => result.name === 'tools_manager' && result.protected === true) &&
      loadable.ok === true && loadable.total === 0,
    JSON.stringify({ guidance, protected: protectedSearch, loadable }),
  )
}

// 27. Cordis service access returns a fresh traceable proxy on every call
{
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...args)
  const originalGet = ctx.get
  try {
    for (const id of [...agents.keys()]) agents.delete(id)
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0, autoLoad: false },
    })
    ctx.get = (name) => {
      const value = services[name]
      if (name !== 'mcpManager' || value === undefined) return value
      return new Proxy(value, {
        get (target, prop, receiver) {
          if (prop === Symbol.for('cordis.original')) return target
          return Reflect.get(target, prop, receiver)
        },
      })
    }
    createAgent('MCP_PROXY', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_PROXY') })
    await invoke('/plugins/dsh-tools-limit/mcp-apply', {
      method: 'POST',
      body: { session: 'MCP_PROXY', server: 'gamma', target: 'on' },
    })
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    agents.delete('MCP_PROXY')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_PROXY' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const paused = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    handlers['mcp-manager/status']?.('gamma', { state: 'disabled' })
    await new Promise(resolve => setTimeout(resolve, 100))
    const stillPaused = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0 },
    })
    await new Promise(resolve => setTimeout(resolve, 150))
    const released = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'ephemeral Cordis service proxies do not make a live pause look stale',
      paused?.paused === true && stillPaused?.paused === true &&
        released?.paused === false && released?.status?.state === 'connected',
      JSON.stringify({ paused, stillPaused, released }),
    )
  } finally {
    ctx.get = originalGet
    globalThis.setTimeout = realSetTimeout
  }
}

// 28. Search, the session catalog and settings follow live registrations
{
  const staleNames = ['mcp__stale__one', 'mcp__stale__two']
  for (const name of staleNames) defs.set(name, { name, description: `${name} stale cache` })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  createAgent('CACHE', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('CACHE') })
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const before = await tm.execute({ action: 'search', query: 'stale' }, { agent: agents.get('CACHE') })
  for (const name of staleNames) defs.delete(name)
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  const after = await tm.execute({ action: 'search', query: 'stale' }, { agent: agents.get('CACHE') })
  const cachedView = await view('CACHE')
  const overviewAfter = (await invoke('/plugins/dsh-tools-limit/overview')).body
  const deniedPresent = denyOf('CACHE').find(name => defs.has(name))
  check(
    'search and session catalog follow live registrations, not stale known definitions',
    before.ok === true && before.total === 2 &&
      after.ok === true && after.total === 0 &&
      staleNames.every(name => !cachedView.tools.some(tool => tool.name === name)) &&
      deniedPresent !== undefined &&
      cachedView.tools.some(tool => tool.name === deniedPresent),
    JSON.stringify({
      before: before.total,
      after: after.total,
      deniedPresent,
      cached: cachedView.tools.filter(tool => staleNames.includes(tool.name) || tool.name === deniedPresent),
    }),
  )
  check(
    'settings overview lists only currently contributed tools',
    staleNames.every(name => !(overviewAfter.tools ?? []).some(tool => tool.name === name)) &&
      deniedPresent !== undefined &&
      (overviewAfter.tools ?? []).some(tool => tool.name === deniedPresent),
    JSON.stringify({
      stale: (overviewAfter.tools ?? []).filter(tool => staleNames.includes(tool.name)).map(tool => tool.name),
      deniedPresent,
      overviewCount: overviewAfter.tools?.length,
    }),
  )
}

// 28b. A tool that disappeared is pruned from knownTools; re-adding it hides immediately
{
  const name = 'cycle_tool'
  const id = 'CYCLE'
  defs.set(name, { name, description: 're-enable cycle tool' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  createAgent(id, 'standard')
  scopeEvents['agent/created']({ agent: agents.get(id) })
  const initial = await view(id)
  const initialTool = toolOf(initial, name)
  defs.delete(name)
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  const absent = toolOf(await view(id), name)
  defs.set(name, { name, description: 're-enabled tool' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  const after = await view(id)
  const afterTool = toolOf(after, name)
  check(
    'a re-enabled plugin tool is hidden immediately without a pending removal',
    initialTool !== undefined &&
      absent === undefined &&
      afterTool?.state === 'on-demand' &&
      afterTool?.loaded === false &&
      afterTool?.pendingHide === false &&
      !after.pendingRemovals.includes(name) &&
      denyOf(id).includes(name),
    JSON.stringify({
      initial: initialTool && { state: initialTool.state, pendingHide: initialTool.pendingHide },
      absent: absent === undefined,
      after: afterTool && { state: afterTool.state, loaded: afterTool.loaded, pendingHide: afterTool.pendingHide },
      pending: after.pendingRemovals.includes(name),
      deny: denyOf(id).includes(name),
    }),
  )
}

// 28c. A tool that reappears while still in the latest request header waits for compaction
{
  const name = 'cycle_header_tool'
  const id = 'CYCLE_HEADER'
  defs.set(name, { name, description: 'header cycle tool' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  createAgent(id, 'standard')
  const agent = agents.get(id)
  agent.session.requestHeader = () => ({ tools: [{ name }] })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 30))
  const initial = await view(id)
  defs.delete(name)
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: true } })
  const removed = toolOf(await view(id), name)
  const knownAfterDelete = stateOf().sessions[id]?.knownTools ?? []
  defs.set(name, { name, description: 'header cycle tool re-added' })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  const after = await view(id)
  const afterTool = toolOf(after, name)
  check(
    'a tool reappearing in the latest request header waits for compaction',
    toolOf(initial, name)?.pendingHide === true &&
      removed === undefined &&
      !knownAfterDelete.includes(name) &&
      afterTool?.state === 'on-demand' &&
      afterTool?.pendingHide === true &&
      afterTool?.pendingNextRemove === false &&
      after.pendingRemovals.includes(name) &&
      !after.pendingNextRemovals.includes(name) &&
      !denyOf(id).includes(name),
    JSON.stringify({
      initial: toolOf(initial, name),
      removed: removed === undefined,
      knownAfterDelete,
      after: afterTool,
      pending: after.pendingRemovals,
      pendingNext: after.pendingNextRemovals,
      deny: denyOf(id),
    }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']?.({ agent: { id } })
}

// 28b. Removing an MCP server from the official manager leaves its Toolbox
// state behind until the explicit cleanup route removes it.
{
  const goneNames = ['mcp__gone__one', 'mcp__gone__two']
  for (const name of goneNames) defs.set(name, { name, description: `${name} stale tool` })
  upsertMcpRow('gone', {
    toolLoading: 'eager',
    enabled: true,
    configured: true,
    status: { state: 'connected', toolCount: goneNames.length },
  })
  handlers['tools/change']?.()
  await new Promise(resolve => setTimeout(resolve, 30))
  const managedGone = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'gone', managed: true, autoLoad: false },
  })
  const configuredGone = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'gone', tools: Object.fromEntries(goneNames.map(name => [name, 'on-demand'])) },
  })
  createAgent('MCP_GONE', 'standard')
  scopeEvents['agent/created']({ agent: agents.get('MCP_GONE') })
  const appliedGone = await invoke('/plugins/dsh-tools-limit/mcp-apply', {
    method: 'POST',
    body: { session: 'MCP_GONE', server: 'gone', target: 'on' },
  })
  const before = stateOf()
  check(
    'a managed MCP server has config and session load state before removal',
    managedGone.status === 200 && configuredGone.status === 200 && appliedGone.status === 200 &&
      before.mcp?.servers?.gone?.managed === true &&
      before.sessions.MCP_GONE?.mcp?.gone?.target === 'on' &&
      goneNames.every(name => before.sessions.MCP_GONE.loaded.includes(name)),
    JSON.stringify({
      config: before.mcp?.servers?.gone,
      session: before.sessions.MCP_GONE,
      managedGone,
      configuredGone,
      appliedGone,
    }),
  )
  const policyGone = await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: {
      session: 'MCP_GONE',
      tools: { [goneNames[0]]: 'off', [goneNames[1]]: 'on-demand' },
      immediate: true,
    },
  })
  const seededSession = stateOf().sessions.MCP_GONE
  check(
    'MCP session policy and undo fields exist before cleanup',
    policyGone.status === 200 &&
      seededSession?.tools?.[goneNames[0]] === 'off' &&
      seededSession?.tools?.[goneNames[1]] === 'on-demand' &&
      Array.isArray(seededSession.appliedDeny) &&
      seededSession.appliedDeny.includes(goneNames[0]) &&
      (seededSession.pendingUndo === undefined ||
        (seededSession.pendingUndo !== null &&
          typeof seededSession.pendingUndo === 'object' &&
          goneNames.some(name => Object.hasOwn(seededSession.pendingUndo, name)))),
    JSON.stringify({ status: policyGone.status, tools: seededSession?.tools, appliedDeny: seededSession?.appliedDeny, pendingUndo: seededSession?.pendingUndo }),
  )

  const rowIndex = mcpRows.findIndex(row => row.name === 'gone')
  if (rowIndex >= 0) mcpRows.splice(rowIndex, 1)
  for (const name of goneNames) defs.delete(name)
  const beforeCleanup = stateOf()
  const beforeStats = JSON.stringify(beforeCleanup.stats)
  const staleOverview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  const goneOverview = staleOverview.mcpServers?.find(server => server.name === 'gone')
  check(
    'an MCP server absent from the official inventory is marked stale',
    goneOverview?.stale === true &&
      staleOverview.mcpServers?.find(server => server.name === 'alpha')?.stale === false &&
      stateOf().mcp?.servers?.gone !== undefined,
    JSON.stringify({ gone: goneOverview, alpha: staleOverview.mcpServers?.find(server => server.name === 'alpha') }),
  )

  const manager = services.mcpManager
  services.mcpManager = undefined
  const unavailable = await invoke('/plugins/dsh-tools-limit/mcp-cleanup', { method: 'POST', body: {} })
  services.mcpManager = manager
  check(
    'MCP cleanup refuses to run when the manager is unavailable',
    unavailable.status === 400 &&
      String(unavailable.body?.error ?? '').includes('MCP manager is unavailable') &&
      stateOf().mcp?.servers?.gone !== undefined,
    JSON.stringify(unavailable),
  )

  const originalInventory = manager.inventory
  manager.inventory = () => { throw new Error('inventory read failed') }
  let failedInventory
  try {
    failedInventory = await invoke('/plugins/dsh-tools-limit/mcp-cleanup', { method: 'POST', body: {} })
  } finally {
    manager.inventory = originalInventory
  }
  const afterFailedInventory = stateOf()
  check(
    'MCP cleanup refuses to run when inventory cannot be read',
    failedInventory.status === 503 &&
      String(failedInventory.body?.error ?? '').includes('inventory is unavailable') &&
      afterFailedInventory.mcp?.servers?.gone !== undefined &&
      afterFailedInventory.sessions.MCP_GONE?.mcp?.gone !== undefined,
    JSON.stringify(failedInventory),
  )

  const cleaned = await invoke('/plugins/dsh-tools-limit/mcp-cleanup', { method: 'POST', body: {} })
  const after = stateOf()
  check(
    'MCP cleanup removes stale server config and session state only',
    cleaned.status === 200 &&
      JSON.stringify(cleaned.body?.removed) === JSON.stringify(['gone']) &&
      after.mcp?.servers?.gone === undefined &&
      after.mcp?.servers?.alpha !== undefined &&
      after.sessions.MCP_GONE?.mcp?.gone === undefined &&
      Array.isArray(after.sessions.MCP_GONE?.loaded) &&
      after.sessions.MCP_GONE.loaded.every(name => !goneNames.includes(name)) &&
      Array.isArray(after.sessions.MCP_GONE?.knownTools) &&
      after.sessions.MCP_GONE.knownTools.every(name => !goneNames.includes(name)) &&
      goneNames.every(name => after.sessions.MCP_GONE?.tools === undefined || !Object.hasOwn(after.sessions.MCP_GONE.tools, name)) &&
      goneNames.every(name => after.sessions.MCP_GONE?.pendingUndo === undefined || !Object.hasOwn(after.sessions.MCP_GONE.pendingUndo, name)) &&
      (after.sessions.MCP_GONE?.appliedDeny === undefined ||
        goneNames.every(name => !after.sessions.MCP_GONE.appliedDeny.includes(name))),
    JSON.stringify({
      response: cleaned,
      config: after.mcp?.servers,
      session: after.sessions.MCP_GONE,
    }),
  )
  check(
    'MCP cleanup preserves call statistics',
    JSON.stringify(after.stats) === beforeStats,
    JSON.stringify({ before: beforeStats, after: JSON.stringify(after.stats) }),
  )
  const cleanedOverview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'cleaned MCP state no longer appears in the overview',
    cleanedOverview.mcpServers?.every(server => server.name !== 'gone'),
    JSON.stringify(cleanedOverview.mcpServers?.map(server => server.name)),
  )
  agents.delete('MCP_GONE')
  scopeEvents['agent/disposed']({ agent: { id: 'MCP_GONE' } })
}

// 29. The plugin's own effect cleanup releases Toolbox-owned pauses
{
  const realSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => realSetTimeout(fn, ms === 60000 ? 30 : ms, ...args)
  try {
    for (const id of [...agents.keys()]) agents.delete(id)
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 0, autoLoad: false },
    })
    createAgent('MCP_CLEANUP', 'standard')
    scopeEvents['agent/created']({ agent: agents.get('MCP_CLEANUP') })
    await invoke('/plugins/dsh-tools-limit/mcp-apply', {
      method: 'POST',
      body: { session: 'MCP_CLEANUP', server: 'gamma', target: 'on' },
    })
    await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    agents.delete('MCP_CLEANUP')
    scopeEvents['agent/disposed']({ agent: { id: 'MCP_CLEANUP' } })
    await new Promise(resolve => setTimeout(resolve, 200))
    const paused = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    const index = effectCleanups.findIndex(entry => entry.label === 'dsh-tools-limit: mcp lifecycle')
    const cleanup = index < 0 ? undefined : effectCleanups.splice(index, 1)[0]
    let cleanupError
    try {
      await cleanup?.dispose()
    } catch (error) {
      cleanupError = error
    }
    const released = (await invoke('/plugins/dsh-tools-limit/overview')).body
      .mcpServers?.find(server => server.name === 'gamma')
    check(
      'the plugin lifecycle cleanup releases every Toolbox-owned pause',
      paused?.paused === true && cleanup !== undefined && cleanupError === undefined &&
        released?.paused === false && released?.status?.state === 'connected',
      JSON.stringify({ paused, cleanup: cleanup?.label, cleanupError: String(cleanupError ?? ''), released }),
    )
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
}

// 30. Entering management reconciles a pre-existing conversation from its
// latest request header: no immediate removals; disabled tools are guarded.
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: {
      preset: 'entrybase',
      tools: { web_fetch: 'off', web_search: 'on-demand', pwsh: 'off' },
    },
  })
  createAgent('ENTRY', 'entrybase')
  const agent = agents.get('ENTRY')
  agent.session.requestHeader = () => ({
    tools: [{ name: 'web_fetch' }, { name: 'web_search' }, { name: 'pwsh' }],
  })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 0))
  const v = await view('ENTRY')
  check(
    'pre-existing conversation keeps tools already in its request header',
    !denyOf('ENTRY').includes('web_fetch') &&
      !denyOf('ENTRY').includes('web_search') &&
      !denyOf('ENTRY').includes('pwsh') &&
      v.pendingRemovals.includes('web_fetch') &&
      v.pendingRemovals.includes('web_search') &&
      v.pendingRemovals.includes('pwsh'),
    JSON.stringify({ deny: denyOf('ENTRY'), pending: v.pendingRemovals }),
  )
  const fetchGuard = guardDenialOf('ENTRY', 'web_fetch')
  const searchGuard = guardDenialOf('ENTRY', 'web_search')
  check(
    'disabled in-context tool calls return a disabled error while on-demand tools stay callable',
    typeof fetchGuard === 'string' && /disabled/i.test(fetchGuard) &&
      guardDenialOf('ENTRY', 'pwsh') !== undefined &&
      searchGuard === undefined,
    JSON.stringify({ fetchGuard, searchGuard }),
  )
  const preExecute = handlers['tools/pre-execute']
  const preExecuteOptions = listenerOptions['tools/pre-execute']
  let approvalCalls = 0
  const approvalAsk = () => {
    approvalCalls += 1
    return Promise.resolve({ kind: 'ask', reason: 'needs user approval' })
  }
  const preExecuteDecision = typeof preExecute === 'function'
    ? await preExecute({ name: 'web_fetch', agent: agents.get('ENTRY') }, approvalAsk)
    : undefined
  check(
    'a disabled in-context tool is denied before any approval prompt',
    (preExecuteOptions === true || preExecuteOptions?.prepend === true) &&
      preExecuteDecision?.kind === 'deny' &&
      preExecuteDecision.reason === fetchGuard &&
      approvalCalls === 0,
    JSON.stringify({ options: preExecuteOptions, decision: preExecuteDecision, approvalCalls }),
  )
  approvalCalls = 0
  const delegatedDecision = typeof preExecute === 'function'
    ? await preExecute({ name: 'read', agent: agents.get('ENTRY') }, approvalAsk)
    : undefined
  check(
    'the pre-execute gate still delegates unrelated tools to later approval policy',
    delegatedDecision?.kind === 'ask' && approvalCalls === 1,
    JSON.stringify({ decision: delegatedDecision, approvalCalls }),
  )
  emit('session/event', 'ENTRY', { type: 'compaction/end', data: {} })
  check(
    'successful compaction applies the baseline removals and releases the enabled guards',
    ['pwsh', 'web_fetch', 'web_search'].every(name => denyOf('ENTRY').includes(name)) &&
      guardDenialOf('ENTRY', 'web_fetch') === undefined &&
      guardDenialOf('ENTRY', 'pwsh') === undefined &&
      (await view('ENTRY')).pendingRemovals.length === 0,
    JSON.stringify({ deny: denyOf('ENTRY'), pending: (await view('ENTRY')).pendingRemovals }),
  )
  let afterApprovalCalls = 0
  const afterCompactionDecision = typeof preExecute === 'function'
    ? await preExecute({ name: 'web_fetch', agent: agents.get('ENTRY') }, () => {
      afterApprovalCalls += 1
      return Promise.resolve({ kind: 'ask' })
    })
    : undefined
  check(
    'the pre-execute gate stops denying once compaction clears the pending set',
    afterCompactionDecision?.kind === 'ask' && afterApprovalCalls === 1,
    JSON.stringify({ decision: afterCompactionDecision, approvalCalls: afterApprovalCalls }),
  )
}

// 31. The session dynamic-mode switch enters dynamic mode safely and persists
// only that session's dynamic bit.
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: {
      preset: 'slow',
      tools: { web_fetch: 'off', web_search: 'on-demand' },
    },
  })
  createAgent('DYNENTRY', 'slow')
  const agent = agents.get('DYNENTRY')
  agent.session.requestHeader = () => ({
    tools: [{ name: 'web_fetch' }, { name: 'web_search' }],
  })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 0))
  const before = await view('DYNENTRY')
  check(
    'a dynamic-off session starts with its on-demand tools resident',
    before.dynamic === false &&
      !denyOf('DYNENTRY').includes('web_search') &&
      denyOf('DYNENTRY').includes('web_fetch') === false,
    JSON.stringify({ dynamic: before.dynamic, deny: denyOf('DYNENTRY') }),
  )
  const toggled = await invoke('/plugins/dsh-tools-limit/dynamic', {
    method: 'POST',
    body: { session: 'DYNENTRY', dynamic: true },
  })
  const after = await view('DYNENTRY')
  check(
    'the session dynamic switch defers removals of tools already in context',
    toggled.status === 200 && toggled.body.dynamic === true &&
      after.dynamic === true &&
      stateOf().sessions.DYNENTRY.snapshot.dynamic === true &&
      !denyOf('DYNENTRY').includes('web_search') &&
      !denyOf('DYNENTRY').includes('web_fetch') &&
      after.pendingRemovals.includes('web_search') &&
      after.pendingRemovals.includes('web_fetch') &&
      guardDenialOf('DYNENTRY', 'web_fetch') !== undefined &&
      guardDenialOf('DYNENTRY', 'web_search') === undefined,
    JSON.stringify({
      status: toggled.status,
      dynamic: after.dynamic,
      deny: denyOf('DYNENTRY'),
      pending: after.pendingRemovals,
    }),
  )
}

// 32. A compaction reset does not survive a request that happened while the
// plugin was not listening; the next entry must use the new header baseline.
{
  const ctxPreset = 'ctxreset'
  const lateName = 'late_tool'
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: {
      preset: ctxPreset,
      tools: { [lateName]: 'off' },
      dynamicPresets: { [ctxPreset]: false },
    },
  })
  let headerSeq = 10
  let headerTools = [{ name: 'pwsh' }]
  createAgent('CTXRESET', ctxPreset)
  const agent = agents.get('CTXRESET')
  agent.session.requestHeader = () => ({ tools: headerTools })
  agent.session.readonlyView = () => ({
    getState: key => key === 'toolHistory'
      ? { value: { headers: { seq: headerSeq } }, meta: { seq: headerSeq, error: false } }
      : undefined,
  })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 0))
  emit('session/event', 'CTXRESET', { type: 'compaction/end', data: {} })
  const afterCompaction = stateOf().sessions.CTXRESET
  check(
    'successful compaction records the latest request-header sequence',
    afterCompaction.contextReset === true && afterCompaction.contextResetHeaderSeq === 10,
    JSON.stringify({ reset: afterCompaction.contextReset, seq: afterCompaction.contextResetHeaderSeq }),
  )

  defs.set(lateName, { name: lateName, description: 'registered while the plugin was not listening' })
  headerTools = [{ name: 'pwsh' }, { name: lateName }]
  headerSeq = 20
  const toggle = await invoke('/plugins/dsh-tools-limit/dynamic', {
    method: 'POST',
    body: { session: 'CTXRESET', dynamic: true },
  })
  const afterEntry = await view('CTXRESET')
  const stored = stateOf().sessions.CTXRESET
  check(
    'a header logged while the plugin was offline clears the stale context reset',
    toggle.status === 200 &&
      stored.contextReset !== true &&
      stored.contextResetHeaderSeq === undefined &&
      !denyOf('CTXRESET').includes(lateName) &&
      afterEntry.pendingRemovals.includes(lateName) &&
      guardDenialOf('CTXRESET', lateName) !== undefined,
    JSON.stringify({
      status: toggle.status,
      reset: stored.contextReset,
      seq: stored.contextResetHeaderSeq,
      deny: denyOf('CTXRESET'),
      pending: afterEntry.pendingRemovals,
      guard: guardDenialOf('CTXRESET', lateName),
    }),
  )
}

// 33. Auto-stop reports a missing pause API without the retired host-patch instruction
{
  const originalManager = services.mcpManager
  try {
    services.mcpManager = {
      inventory: mcpManagerStub.inventory,
      config: mcpManagerStub.config,
    }
    const beforeStop = stateOf().mcp?.servers?.gamma?.autoStopMinutes
    const blocked = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
      method: 'POST',
      body: { server: 'gamma', autoStopMinutes: 1 },
    })
    check(
      'auto-stop without the MCP pause API explains the missing host capability',
      blocked.status === 400 &&
        blocked.body?.ok === false &&
        blocked.body.error.includes('pause API') &&
        !blocked.body.error.includes('host patch') &&
        stateOf().mcp?.servers?.gamma?.autoStopMinutes === beforeStop,
      JSON.stringify({ status: blocked.status, body: blocked.body, gamma: stateOf().mcp?.servers?.gamma }),
    )
  } finally {
    services.mcpManager = originalManager
  }
}

// 34. entryState survives agent disposal so a rebuilt same-id Agent keeps an applied deny
{
  const id = 'REBUILD'
  const name = 'web_fetch'
  createAgent(id, 'standard')
  const first = agents.get(id)
  first.session.requestHeader = () => ({ tools: [{ name }] })
  scopeEvents['agent/created']({ agent: first })
  await new Promise(resolve => setTimeout(resolve, 0))
  await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id, tools: { [name]: 'off' }, immediate: true },
  })
  const applied = denyOf(id).includes(name)
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
  createAgent(id, 'standard')
  const rebuilt = agents.get(id)
  rebuilt.session.requestHeader = () => ({ tools: [{ name }] })
  scopeEvents['agent/created']({ agent: rebuilt })
  await new Promise(resolve => setTimeout(resolve, 0))
  const after = await view(id)
  check(
    'a rebuilt same-session Agent keeps an applied deny instead of re-entering the baseline',
    applied === true &&
      denyOf(id).includes(name) &&
      after.pendingNextRemovals.includes(name),
    JSON.stringify({ applied, deny: denyOf(id), pendingNext: after.pendingNextRemovals }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
}

// 35. A tool restricted by another plugin is not listed in this session's Toolbox
{
  const id = 'EXTMASK'
  const name = 'web_fetch'
  createAgent(id, 'standard')
  const agent = agents.get(id)
  agent.session.requestHeader = () => ({ tools: [{ name }] })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 0))
  await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id, tools: { [name]: 'resident' }, immediate: true },
  })
  const listed = toolOf(await view(id), name)
  const ownDenied = stateOf().sessions[id]?.appliedDeny ?? []
  const before = {
    listed: listed !== undefined,
    state: listed?.state,
    ownDenied: ownDenied.includes(name),
  }
  agent._externalDeny.add(name)
  const masked = (await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id },
  })).body
  check(
    'a tool masked by another plugin is not listed in the session Toolbox',
    before.listed && before.state === 'resident' && before.ownDenied === false &&
      toolOf(masked, name) === undefined &&
      !masked.pendingLoads.includes(name) &&
      !masked.pendingRemovals.includes(name) &&
      !masked.pendingNextRemovals.includes(name) &&
      !(stateOf().sessions[id]?.appliedDeny ?? []).includes(name),
    JSON.stringify({
      before,
      tool: toolOf(masked, name),
      pendingLoads: masked.pendingLoads,
      pendingRemovals: masked.pendingRemovals,
      pendingNextRemovals: masked.pendingNextRemovals,
      appliedDeny: stateOf().sessions[id]?.appliedDeny ?? [],
    }),
  )
  agent._externalDeny.delete(name)
  const restored = toolOf((await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id },
  })).body, name)
  check(
    'the tool returns when the external mask is removed',
    restored?.state === 'resident' &&
      !(stateOf().sessions[id]?.appliedDeny ?? []).includes(name),
    JSON.stringify({
      tool: restored,
      appliedDeny: stateOf().sessions[id]?.appliedDeny ?? [],
    }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
}

// 36. A tool in the Agent's own scope is unmanageable: Toolbox must stop
// denying it and must not report pending load/hide states for it.
{
  defs.set('cua_run_code', { name: 'cua_run_code', description: 'CUA program tool' })
  const id = 'OWNTOOL'
  createAgent(id, 'standard')
  const agent = agents.get(id)
  agent._own.add('cua_run_code')
  agent.session.requestHeader = () => ({ tools: [{ name: 'cua_run_code' }, { name: 'read' }, { name: 'pwsh' }] })
  scopeEvents['agent/created']({ agent })
  await new Promise(resolve => setTimeout(resolve, 0))

  const initial = await view(id)
  const initialEntry = toolOf(initial, 'cua_run_code')
  check(
    'Agent-own tool is listed as unmanageable and resident without pending state',
    initialEntry?.unmanageable === true &&
      initialEntry?.state === 'resident' &&
      !initial.pendingLoads.includes('cua_run_code') &&
      !initial.pendingRemovals.includes('cua_run_code') &&
      !initial.pendingNextRemovals.includes('cua_run_code') &&
      !denyOf(id).includes('cua_run_code'),
    JSON.stringify({
      entry: initialEntry,
      pendingLoads: initial.pendingLoads,
      pendingRemovals: initial.pendingRemovals,
      pendingNextRemovals: initial.pendingNextRemovals,
      deny: denyOf(id),
    }),
  )

  const asked = await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id, tools: { cua_run_code: 'on-demand' }, immediate: true },
  })
  const askedEntry = toolOf(asked.body, 'cua_run_code')
  check(
    'a session policy write cannot make an Agent-own tool on-demand',
    askedEntry?.state === 'resident' &&
      askedEntry?.unmanageable === true &&
      !(stateOf().sessions[id]?.appliedDeny ?? []).includes('cua_run_code') &&
      !denyOf(id).includes('cua_run_code') &&
      !asked.body.pendingNextRemovals.includes('cua_run_code'),
    JSON.stringify({
      entry: askedEntry,
      appliedDeny: stateOf().sessions[id]?.appliedDeny ?? [],
      deny: denyOf(id),
      pendingNextRemovals: asked.body.pendingNextRemovals,
    }),
  )

  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'the overview marks the Agent-own tool as unmanageable',
    toolOf(overview, 'cua_run_code')?.unmanageable === true &&
      toolOf(overview, 'pwsh')?.unmanageable === false,
    JSON.stringify(overview.tools?.filter(entry => entry.name === 'cua_run_code' || entry.name === 'pwsh')),
  )

  await invoke('/plugins/dsh-tools-limit/model-state', {
    method: 'POST',
    body: { session: id, allowModelState: true },
  })
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const search = await tm.execute({ action: 'search', query: 'cua' }, { agent })
  const load = await tm.execute({ action: 'load', names: ['cua_run_code'] }, { agent })
  const modelSet = await tm.execute({ action: 'set', tools: { cua_run_code: 'on-demand' } }, { agent })
  check(
    'tools_manager search reports unmanageable; load and set are rejected',
    search.results?.some(row => row.name === 'cua_run_code' && row.unmanageable === true) === true &&
      load.results?.some(row => row.name === 'cua_run_code' && row.status === 'not-available') === true &&
      modelSet.ok === false && String(modelSet.error).includes('fixed tool'),
    JSON.stringify({ search: search.results, load: load.results, modelSet }),
  )

  agent._own.delete('cua_run_code')
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
  defs.delete('cua_run_code')
}

// PTC: the root exposes only run_code; every managed tool is a binding in the
// tools:sdk system section. There is no separate opt-in: PTC presets follow the
// ordinary dynamic-mode rules once the route can append that section as an
// in-history system update.
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { dynamicDefault: true, unlisted: 'on-demand' },
  })
  const opsId = 'OPS1'
  const opsAgent = createAgent(opsId, 'ops-ptc')
  opsAgent.session.requestContext = () => ({ systemPromptUpdate: 'in-history' })
  opsAgent.session.requestHeader = () => ({ tools: [{ name: 'run_code' }] })
  scopeEvents['agent/created']({ agent: opsAgent })
  emit('session/event', opsId, { type: 'request/context', data: { systemPromptUpdate: 'in-history' } })
  check(
    'ops-ptc is managed on an in-history route without a PTC opt-in',
    (await view(opsId)).managed === true
      && denyOf(opsId).includes('web_search') && !denyOf(opsId).includes('run_code'),
    JSON.stringify({ managed: (await view(opsId)).managed, deny: denyOf(opsId) }),
  )
  defs.set('run_code', { name: 'run_code', description: 'PTC program entry' })
  const ptcOverview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'overview exposes a PTC preset binding list without run_code',
    ptcOverview.availablePresets?.some(preset => preset.id === 'ptc' && preset.ptc === true)
      && ptcOverview.presetVisible?.ptc?.includes('web_search')
      && ptcOverview.presetVisible?.ptc?.includes('read')
      && !ptcOverview.presetVisible?.ptc?.includes('run_code')
      && ptcOverview.presetTools?.ptc?.includes('read')
      && !ptcOverview.presetTools?.ptc?.includes('run_code'),
    JSON.stringify({
      meta: ptcOverview.availablePresets?.find(preset => preset.id === 'ptc'),
      visible: ptcOverview.presetVisible?.ptc,
      native: ptcOverview.presetTools?.ptc,
    }),
  )
  const id = 'PTC1'
  const agent = createAgent(id, 'ptc')
  scopeEvents['agent/created']({ agent })
  check(
    'a fresh PTC session applies its preset before its first route context',
    denyOf(id).includes('web_search') && denyOf(id).includes('web_fetch')
      && !denyOf(id).includes('run_code') && (await view(id)).managed === true,
    JSON.stringify({ deny: denyOf(id), view: await view(id) }),
  )
  let context = { systemPromptUpdate: 'in-history' }
  agent.session.requestContext = () => context
  agent.session.requestHeader = () => ({ tools: [{ name: 'run_code' }] })
  emit('session/event', id, { type: 'request/context', data: context })
  let v = await view(id)
  const names = new Set(v.tools.map(entry => entry.name))
  check(
    'in-history PTC becomes managed and lists bindings without run_code',
    v.managed === true && v.dynamic === true && names.has('web_search') && !names.has('run_code'),
    JSON.stringify({ managed: v.managed, dynamic: v.dynamic, names: [...names] }),
  )
  check(
    'PTC hides outside on-demand bindings but keeps native ones resident',
    denyOf(id).includes('web_search') && denyOf(id).includes('web_fetch')
      && !denyOf(id).includes('read') && !denyOf(id).includes('run_code'),
    JSON.stringify(denyOf(id)),
  )
  check(
    'PTC initial restrict never names the root run_code',
    restrictLog.filter(row => row.id === id).every(row => !row.deny.includes('run_code')),
    JSON.stringify(restrictLog.filter(row => row.id === id)),
  )
  const tm = [...defs.values()].find(def => def.name === 'tools_manager')
  const listed = await tm.execute({ action: 'list' }, { agent })
  check(
    'PTC tools_manager list omits run_code',
    listed.ok === true && listed.tools.every(row => row.name !== 'run_code')
      && listed.tools.some(row => row.name === 'web_search'),
    JSON.stringify(listed),
  )
  const loaded = await tm.execute({ action: 'load', names: ['web_search'] }, { agent })
  check(
    'PTC load releases the binding for the next step',
    loaded.ok === true && loaded.effective === 'next-step' && !denyOf(id).includes('web_search'),
    JSON.stringify({ loaded, deny: denyOf(id) }),
  )
  const unloaded = await tm.execute({ action: 'unload', names: ['web_search'] }, { agent })
  check(
    'PTC unload restores the binding mask for the next step',
    unloaded.ok === true && unloaded.effective === 'next-step' && denyOf(id).includes('web_search'),
    JSON.stringify({ unloaded, deny: denyOf(id) }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'ptc', tools: { web_search: 'resident' } },
  })
  const configuredId = 'PTC_CFG'
  const configured = createAgent(configuredId, 'ptc')
  configured.session.requestContext = () => ({ systemPromptUpdate: 'in-history' })
  configured.session.requestHeader = () => ({ tools: [{ name: 'run_code' }] })
  scopeEvents['agent/created']({ agent: configured })
  emit('session/event', configuredId, { type: 'request/context', data: { systemPromptUpdate: 'in-history' } })
  const configuredView = await view(configuredId)
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  check(
    'a PTC preset default is frozen into a new PTC session only',
    configuredView.managed === true && denyOf(id).includes('web_search')
      && stateOf().sessions[configuredId]?.snapshot?.policy?.web_search === 'resident'
      && !denyOf(configuredId).includes('web_search'),
    JSON.stringify({
      managed: configuredView.managed,
      oldDeny: denyOf(id),
      snapshot: stateOf().sessions[configuredId]?.snapshot,
      newDeny: denyOf(configuredId),
    }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'ptc', tools: { web_search: null } },
  })
  agents.delete(configuredId)
  scopeEvents['agent/disposed']({ agent: { id: configuredId } })
  delete stateOf().sessions[configuredId]
  context = {}
  emit('session/event', id, { type: 'request/context', data: context })
  check(
    'a PTC route leaving in-history releases the binding mask',
    !denyOf(id).includes('web_search') && !denyOf(id).includes('web_fetch')
      && !denyOf(id).includes('run_code'),
    JSON.stringify(denyOf(id)),
  )
  context = { systemPromptUpdate: 'in-history' }
  emit('session/event', id, { type: 'request/context', data: context })
  // DSH 0.4 renamed tools.registered() to tools.getRegistration(): PTC binding
  // definitions must still resolve so guidance/description survive the catalog.
  {
    const savedRegistered = services.tools.registered
    const savedGetRegistration = services.tools.getRegistration
    delete services.tools.registered
    services.tools.getRegistration = (name, scope) => scopeDefs(scope).find(def => def.name === name)
    const modernId = 'PTC_040'
    const modern = createAgent(modernId, 'ptc')
    modern.session.requestContext = () => ({ systemPromptUpdate: 'in-history' })
    modern.session.requestHeader = () => ({ tools: [{ name: 'run_code' }] })
    scopeEvents['agent/created']({ agent: modern })
    emit('session/event', modernId, { type: 'request/context', data: { systemPromptUpdate: 'in-history' } })
    const modernView = await view(modernId)
    const modernRead = toolOf(modernView, 'read')
    check(
      'PTC bindings resolve definitions through 0.4 tools.getRegistration',
      modernView.managed === true
        && modernRead?.guidance === true && modernRead?.state === 'resident'
        && modernRead?.description === 'read a file',
      JSON.stringify(modernRead),
    )
    agents.delete(modernId)
    scopeEvents['agent/disposed']({ agent: { id: modernId } })
    delete stateOf().sessions[modernId]
    services.tools.registered = savedRegistered
    if (savedGetRegistration === undefined) delete services.tools.getRegistration
    else services.tools.getRegistration = savedGetRegistration
  }
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { ptcExperimental: false } })
  check(
    'a legacy PTC opt-out field no longer disables management',
    denyOf(id).includes('web_search') && denyOf(id).includes('web_fetch')
      && !denyOf(id).includes('run_code') && (await view(id)).managed === true,
    JSON.stringify(denyOf(id)),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
  agents.delete(opsId)
  scopeEvents['agent/disposed']({ agent: { id: opsId } })
  defs.delete('run_code')
}

// 29. PTC catalogs follow the resolved binding surface, not every name the
// scope knows. Per-Agent registries (office document tools, plan mode, agent
// team) register their tools up front and add them to an Agent only when the
// skill/feature activates. `names().known` lists them for every Agent, but
// they are not bindings until added; the Toolbox must not show them with an
// empty description or persist them in knownTools / deny.
{
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { dynamicDefault: true, unlisted: 'on-demand' },
  })
  defs.set('document_convert', { name: 'document_convert', description: 'Convert a document' })
  gatedDefs.add('document_convert')
  const id = 'PTC_GATED'
  const agent = createAgent(id, 'ptc')
  agent.session.requestContext = () => ({ systemPromptUpdate: 'in-history' })
  agent.session.requestHeader = () => ({ tools: [{ name: 'run_code' }] })
  scopeEvents['agent/created']({ agent })
  emit('session/event', id, { type: 'request/context', data: { systemPromptUpdate: 'in-history' } })
  const before = await view(id)
  const beforeKnown = stateOf().sessions[id]?.knownTools ?? []
  check(
    'a PTC catalog omits per-Agent registry tools that were never added',
    before.managed === true && toolOf(before, 'document_convert') === undefined
      && !denyOf(id).includes('document_convert')
      && !beforeKnown.includes('document_convert'),
    JSON.stringify({ managed: before.managed, names: before.tools.map(entry => entry.name), deny: denyOf(id), known: beforeKnown }),
  )
  const overview = (await invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'a PTC preset matrix omits per-Agent registry tools never added to it',
    overview.presetVisible?.ptc?.includes('read') === true
      && overview.presetVisible?.ptc?.includes('document_convert') !== true,
    JSON.stringify({ visible: overview.presetVisible?.ptc }),
  )
  agent._added.add('document_convert')
  emit('session/event', id, { type: 'request/context', data: { systemPromptUpdate: 'in-history' } })
  const after = await view(id)
  const added = toolOf(after, 'document_convert')
  check(
    'a PTC catalog lists and manages a per-Agent registry tool once added',
    added?.description === 'Convert a document' && added?.state === 'on-demand'
      && denyOf(id).includes('document_convert'),
    JSON.stringify(added && { description: added.description, state: added.state, deny: denyOf(id) }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
  defs.delete('document_convert')
  gatedDefs.delete('document_convert')
}

// 30. The dsh-ops coordination prompt is visible only while both discovery
// surfaces are actually admitted in the viewing scope.
{
  const section = promptSections.get('dsh-tools-limit:ops-coordination')
  check(
    'dsh-ops coordination system prompt section is registered',
    section !== undefined && section.order === 3050 && section.interpolate === false
      && typeof section.text === 'function'
      && String(section.retirement ?? '').includes('tools_manager'),
    JSON.stringify(section && { order: section.order, interpolate: section.interpolate, retirement: section.retirement }),
  )
  const id = 'OPS_HINT'
  const agent = createAgent(id, 'standard')
  scopeEvents['agent/created']({ agent })
  const context = () => ({ scope: agent.ctx.__scopeKey })
  check(
    'dsh-ops coordination prompt stays silent when ops tools are absent',
    section?.text(context()) === '',
    section?.text(context()),
  )
  defs.set('ops_discover_tools', { name: 'ops_discover_tools', description: 'discover dsh-ops tools' })
  check(
    'dsh-ops coordination prompt states the split when both entries are visible',
    String(section?.text(context())).includes('tools_manager')
      && String(section?.text(context())).includes('ops_*')
      && String(section?.text(context())).includes('not by `tools_manager`'),
    section?.text(context()),
  )
  const hideManager = agent.ctx.tools.restrict({ deny: ['tools_manager'] })
  check(
    'dsh-ops coordination prompt disappears when tools_manager is hidden',
    section?.text(context()) === '',
    section?.text(context()),
  )
  hideManager()
  const hideOps = agent.ctx.tools.restrict({ deny: ['ops_discover_tools'] })
  check(
    'dsh-ops coordination prompt disappears when the ops discovery entry is hidden',
    section?.text(context()) === '',
    section?.text(context()),
  )
  hideOps()
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
  defs.delete('ops_discover_tools')
}

// 31. Reserved object-prototype names are refused at Toolbox routes and never
// materialize in persisted state maps.
{
  const beforeManaged = Object.prototype.managed
  const reservedPreset = await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: '__proto__', tools: { read: 'off' } },
  })
  const reservedDynamic = await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { dynamicPresets: JSON.parse('{"__proto__": true}') },
  })
  const reservedTool = await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'standard', tools: JSON.parse('{"__proto__": "off"}') },
  })
  check(
    'reserved preset and tool names are rejected before touching state',
    reservedPreset.status === 400 && reservedDynamic.status === 400 && reservedTool.status === 400 &&
      beforeManaged === undefined && Object.prototype.managed === undefined,
    JSON.stringify({ preset: reservedPreset.status, dynamic: reservedDynamic.status, tool: reservedTool.status, managed: Object.prototype.managed }),
  )
  upsertMcpRow('__proto__', { enabled: true, toolLoading: 'eager', transport: 'stdio' })
  const reservedServer = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: '__proto__', managed: true },
  })
  const reservedMcpTool = await invoke('/plugins/dsh-tools-limit/mcp-settings', {
    method: 'POST',
    body: { server: 'gamma', tools: JSON.parse('{"__proto__": "off"}') },
  })
  const rowIndex = mcpRows.findIndex(row => row.name === '__proto__')
  if (rowIndex >= 0) mcpRows.splice(rowIndex, 1)
  check(
    'reserved MCP server and tool names are rejected without polluting Object.prototype',
    reservedServer.status === 400 && reservedMcpTool.status === 400 &&
      Object.prototype.managed === undefined,
    JSON.stringify({ server: reservedServer.status, tool: reservedMcpTool.status, managed: Object.prototype.managed }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: true } })
  const state = stateOf()
  const maps = [state.presets, state.dynamic?.presets, state.mcp?.servers, state.sources, state.suggestions]
  check(
    'reserved names never persist in state maps',
    maps.every(map => map === undefined ||
      !Object.hasOwn(map, '__proto__') && !Object.hasOwn(map, 'constructor') && !Object.hasOwn(map, 'toString')),
    JSON.stringify({ presets: state.presets, servers: state.mcp?.servers }),
  )
}

// 32. Rule values are validated on the server before any part of the settings
// body is applied; the client's bounds match the persisted shape.
{
  const initial = stateOf().rules
  const badMode = await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { rules: { mode: 'apply' } } })
  const badDays = await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { rules: { windowDays: 1000000000000 } } })
  const badCount = await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { rules: { minCalls: 0 } } })
  const badTriggers = await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { rules: { n: 0, turnN: 0 } } })
  check(
    'invalid rules are rejected without mutating state',
    badMode.status === 400 && badDays.status === 400 && badCount.status === 400 && badTriggers.status === 400 &&
      JSON.stringify(stateOf().rules) === JSON.stringify(initial),
    JSON.stringify({ statuses: [badMode.status, badDays.status, badCount.status, badTriggers.status], rules: stateOf().rules }),
  )
  const good = await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { rules: { mode: 'suggest', n: 2, turnN: 4, minCalls: 6, windowDays: 14, idleDays: 30 } },
  })
  check(
    'valid rules patch is applied',
    good.status === 200 && stateOf().rules.n === 2 && stateOf().rules.turnN === 4 && stateOf().rules.windowDays === 14,
    JSON.stringify({ status: good.status, rules: stateOf().rules }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { rules: initial } })
}

// 33. A paused Toolbox refuses model-initiated tool-state changes but keeps
// read-only discovery available.
{
  const id = 'PAUSED_TM'
  const agent = createAgent(id, 'standard')
  scopeEvents['agent/created']({ agent })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: false } })
  try {
    const manager = [...defs.values()].find(def => def.name === 'tools_manager')
    const pausedLoad = await manager.execute({ action: 'load', names: ['web_search'] }, { agent })
    const pausedSet = await manager.execute({ action: 'set', tools: { pwsh: 'off' } }, { agent })
    const pausedStatus = await manager.execute({ action: 'status' }, { agent })
    check(
      'paused Toolbox rejects tools_manager mutations but serves status',
      pausedLoad.ok === false && pausedSet.ok === false && pausedStatus.ok === true &&
        String(pausedLoad.error ?? '').includes('paused') &&
        pausedStatus.tools.find(entry => entry.name === 'web_search')?.loaded !== true,
      JSON.stringify({ load: pausedLoad, set: pausedSet, status: pausedStatus.ok }),
    )
  } finally {
    await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: true } })
    agents.delete(id)
    scopeEvents['agent/disposed']({ agent: { id } })
  }
}

// 34. The host re-emits agent-preset/selected when the first turn records the
// already-composed preset. That duplicate must not replace the snapshot the
// session captured when it was created.
{
  const id = 'SNAP_KEEP'
  const agent = createAgent(id, 'standard')
  scopeEvents['agent/created']({ agent })
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const before = JSON.stringify(stateOf().sessions[id]?.snapshot)
  const previousUnlisted = stateOf().sessions[id]?.snapshot?.unlisted
  agent.session.recordedPreset = 'standard'
  await invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { unlisted: previousUnlisted === 'resident' ? 'on-demand' : 'resident' },
  })
  const handler = handlers['agent-preset/selected']
  if (typeof handler === 'function') handler(id)
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const after = JSON.stringify(stateOf().sessions[id]?.snapshot)
  check(
    'a repeated first-turn preset event keeps the earlier snapshot',
    typeof handler === 'function' && before === after,
    JSON.stringify({ before, after }),
  )
  await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { unlisted: previousUnlisted } })
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
}

// 35. tools_manager must not report a successful model-initiated change
// without exposing a persistence failure, and must reject further mutations
// while writes are paused by a foreign state-file change.
{
  const id = 'MODEL_SAVE'
  const agent = createAgent(id, 'standard')
  scopeEvents['agent/created']({ agent })
  const manager = [...defs.values()].find(def => def.name === 'tools_manager')
  writeFileSync(stateFile, JSON.stringify({ version: 13, enabled: true, recount: { onStart: false }, foreign: true }))
  const first = await manager.execute({ action: 'load', names: ['web_search'] }, { agent })
  check(
    'tools_manager reports an unpersisted change with persistence metadata',
    first.ok === true && first.persistence?.persisted === false && first.persistence?.writesBlocked === true &&
      String(first.persistence?.error ?? '').includes('state file conflict') &&
      String(first.warning ?? '').includes('state was not persisted'),
    JSON.stringify(first),
  )
  const second = await manager.execute({ action: 'load', names: ['web_search'] }, { agent })
  check(
    'tools_manager rejects mutations while state writes are paused',
    second.ok === false && String(second.error ?? '').includes('state file conflict') &&
      second.persistence?.writesBlocked === true,
    JSON.stringify(second),
  )
  const beforeSettings = await invoke('/plugins/dsh-tools-limit/overview')
  const rejectedSettings = await invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: false } })
  const afterSettings = await invoke('/plugins/dsh-tools-limit/overview')
  check(
    'HTTP write routes reject before mutating state while writes are paused',
    rejectedSettings.status === 409 && rejectedSettings.body?.ok === false &&
      String(rejectedSettings.body?.error ?? '').includes('state file conflict') &&
      rejectedSettings.body?.persistence?.writesBlocked === true &&
      beforeSettings.body?.enabled === true && afterSettings.body?.enabled === true,
    JSON.stringify({
      status: rejectedSettings.status,
      body: rejectedSettings.body,
      beforeEnabled: beforeSettings.body?.enabled,
      afterEnabled: afterSettings.body?.enabled,
    }),
  )
  const beforeView = await view(id)
  const rejectedApply = await invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: id, tools: { web_search: 'off' } },
  })
  const afterView = await view(id)
  check(
    'HTTP apply is rejected before mutating a session while writes are paused',
    rejectedApply.status === 409 && rejectedApply.body?.ok === false &&
      String(rejectedApply.body?.error ?? '').includes('state file conflict') &&
      JSON.stringify(afterView?.tools ?? null) === JSON.stringify(beforeView?.tools ?? null) &&
      afterView?.mode === beforeView?.mode,
    JSON.stringify({
      status: rejectedApply.status,
      body: rejectedApply.body,
      beforeMode: beforeView?.mode,
      afterMode: afterView?.mode,
    }),
  )
  agents.delete(id)
  scopeEvents['agent/disposed']({ agent: { id } })
}

const failed = results.filter(item => !item.pass)
for (const item of results) console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.label}${item.pass ? '' : `  -> ${item.detail}`}`)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exitCode = 1
rmSync(scratchRoot, { recursive: true, force: true })
