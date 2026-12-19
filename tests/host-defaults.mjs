// Offline checks for the current defaults (preset-native tools resident,
// outside tools on-demand) and the v4/v5 -> v6 state migrations. Runs the
// real host module against independent worlds.
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'

const here = dirname(fileURLToPath(import.meta.url))
const libDir = join(here, '..', 'lib')
const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-tools-limit-defaults-'))
const scratch = name => join(scratchRoot, name)

const source = readFileSync(join(libDir, 'index.js'), 'utf8')
  .replace("import z from '@deepseek-ai/schemastery'", `
function chain() { const o = {}; o.default = () => o; o.volatile = () => o; return o }
const z = { string() { return chain() }, object(value) { return value } }`)
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = definition => definition')
  .replace("import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'", `
const scopeOf = ctx => ctx?.__scopeKey
const scopeParentOf = key => key?.__scopeParent`)

writeFileSync(scratch('ts-under-test-defaults.mjs'), source)
copyFileSync(join(libDir, 'mcp-pause-compat.js'), scratch('mcp-pause-compat.js'))
const mod = await import(pathToFileURL(scratch('ts-under-test-defaults.mjs')).href)

const results = []
const check = (label, condition, detail) => results.push({ label, pass: Boolean(condition), detail })

const BASE_DEFS = [
  { name: 'read', description: 'read a file', guidance: { text: 'use read' } },
  { name: 'pwsh', description: 'run a command' },
  { name: 'web_search', description: 'search the web' },
  { name: 'web_fetch', description: 'fetch a url' },
  { name: 'timeline_tree', description: 'manage a timeline tree' },
  { name: 'timeline_tasks', description: 'update timeline tasks' },
  { name: 'timeline_pull', description: 'pull timeline work' },
  { name: 'timeline_read', description: 'read a timeline' },
  { name: 'timeline_reply', description: 'reply to a timeline discussion' },
]

const presetNatives = {
  standard: new Set(['read', 'pwsh']),
  cordis: new Set(['read', 'pwsh']),
}

function makeWorld (stateFile, initialAgents = [], options = {}) {
  const defs = new Map([...BASE_DEFS, ...(options.defs ?? [])].map(def => [def.name, def]))
  const agents = new Map()
  const routes = new Map()
  const handlers = {}
  const scopeEvents = {}
  const restrictLog = []
  const presetScopes = new Map()

  function presetScope (preset) {
    const id = preset ?? ''
    let scope = presetScopes.get(id)
    if (scope === undefined) {
      scope = {
        __preset: id,
        __native: new Set([...(presetNatives[id] ?? []), ...(options.presetNatives?.[id] ?? [])]),
      }
      presetScopes.set(id, scope)
    }
    return scope
  }

  const services = {
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
    agentPresets: {
      presetForSession: session => session?.preset ?? null,
      acquireScope: async id => ({
        key: presetScope(id),
        [Symbol.asyncDispose]: async () => {},
      }),
      list: async () => [
        { id: 'standard', name: 'Standard' },
        { id: 'cordis', name: 'Cordis' },
        { id: 'chat', name: 'Chat' },
        { id: 'minimal', name: 'Minimal' },
        { id: 'ptc', name: 'PTC' },
      ],
    },
    tools: {
      register (def) { defs.set(def.name, def); return () => { defs.delete(def.name) } },
      getAll: () => [...defs.values()],
      names (scope) {
        const native = scope?.__native ?? new Set()
        const known = new Set([...defs.keys(), ...native])
        const restrictable = new Set([...known].filter(name => !native.has(name)))
        return { known, restrictable }
      },
    },
    webServer: {
      register (route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) },
    },
  }

  const ctx = {
    logger: () => ({ info () {} }),
    on (name, handler) { handlers[name] = handler; return () => {} },
    inject (deps, callback) {
      callback({
        get: name => services[name],
        on (name, fn) { scopeEvents[name] = fn; return () => {} },
        agents: services.agents,
        tools: services.tools,
      })
    },
    effect (fn) { fn(); return () => {} },
    get: name => services[name],
  }

  function createAgent (id, preset) {
    const deny = new Set()
    const api = {
      restrict ({ deny: list }) {
        deny.clear()
        for (const name of list) deny.add(name)
        restrictLog.push({ id, deny: [...list] })
        return () => { deny.clear() }
      },
      getAll () { return [...defs.values()].filter(def => !deny.has(def.name)) },
    }
    const agent = {
      id,
      session: { preset },
      ctx: { tools: api, __scopeKey: { __scopeParent: presetScope(preset) } },
      _deny: deny,
    }
    agents.set(id, agent)
    return agent
  }

  for (const [id, preset] of initialAgents) createAgent(id, preset)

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
  const toolOf = (body, name) => body.tools.find(entry => entry.name === name)
  const created = id => scopeEvents['agent/created']({ agent: agents.get(id) })
  return { ctx, services, createAgent, invoke, view, emit, stateOf, denyOf, toolOf, created, routes, handlers, restrictLog }
}

// ---------------------------------------------------------------------------
// A. A fresh install defaults to preset-native resident / outside on-demand.
{
  const stateFile = scratch('ts-defaults-fresh.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })

  const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
  check('fresh default dynamic mode is on', overview.dynamic?.default === true, JSON.stringify(overview.dynamic))
  check('fresh default outside-preset tools are on-demand', overview.defaults?.unlisted === 'on-demand' && Object.keys(overview.presets ?? {}).length === 0, JSON.stringify({ defaults: overview.defaults, presets: overview.presets }))
  const ids = (overview.availablePresets ?? []).map(preset => preset.id)
  check('fresh available presets exclude special ones', JSON.stringify(ids) === JSON.stringify(['standard', 'cordis']), JSON.stringify(ids))
  check('fresh overview marks excluded presets', JSON.stringify(overview.excludedPresets) === JSON.stringify(['chat', 'minimal', 'ptc']), JSON.stringify(overview.excludedPresets))
  check('fresh overview exposes native tools per preset', JSON.stringify(overview.presetTools?.standard) === JSON.stringify(['pwsh', 'read']) && JSON.stringify(overview.presetTools?.cordis) === JSON.stringify(['pwsh', 'read']), JSON.stringify(overview.presetTools))

  world.createAgent('S1', 'standard')
  world.created('S1')
  const v = await world.view('S1')
  check(
    'fresh standard session keeps native tools and hides outside tools',
    v.managed === true && v.dynamic === true &&
      world.toolOf(v, 'tools_manager')?.state === 'resident' &&
      world.toolOf(v, 'read')?.state === 'resident' && world.toolOf(v, 'read')?.native === true &&
      world.toolOf(v, 'pwsh')?.state === 'resident' && world.toolOf(v, 'pwsh')?.native === true &&
      world.toolOf(v, 'web_search')?.state === 'on-demand' && world.toolOf(v, 'web_search')?.native === false &&
      world.toolOf(v, 'web_fetch')?.state === 'on-demand' && world.toolOf(v, 'web_fetch')?.native === false &&
      world.toolOf(v, 'timeline_tree')?.state === 'resident' && world.toolOf(v, 'timeline_tree')?.native === false &&
      world.toolOf(v, 'timeline_tree')?.residentByDefault === true &&
      world.denyOf('S1').join(',') === 'web_fetch,web_search' && v.pendingRemovals.length === 0,
    JSON.stringify({ managed: v.managed, dynamic: v.dynamic, deny: world.denyOf('S1'), pending: v.pendingRemovals }),
  )
  check(
    'fresh sessions disallow model tool-state changes by default',
    v.allowModelState === false,
    JSON.stringify({ allowModelState: v.allowModelState }),
  )

  await world.invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'S1', tools: {} } })
  const state = world.stateOf()
  check('fresh state persists version 12 with the MCP defaults', state.version === 12 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand' && state.defaults?.allowModelState === false && state.defaults?.loadLimit === 5 && state.mcp?.servers !== null && typeof state.mcp?.servers === 'object' && state.sources !== null && typeof state.sources === 'object', JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults, mcp: state.mcp, sources: state.sources }))
  check('fresh rules disable the turn trigger and sessions start at zero turns', state.rules?.n === 3 && state.rules?.turnN === 0 && state.sessions?.S1?.turnCount === 0, JSON.stringify({ rules: state.rules, session: state.sessions?.S1 }))
  check('fresh session snapshot captures dynamic and outside default', state.sessions?.S1?.snapshot?.dynamic === true && JSON.stringify(state.sessions?.S1?.snapshot?.policy ?? {}) === '{}' && state.sessions?.S1?.snapshot?.unlisted === 'on-demand', JSON.stringify(state.sessions?.S1?.snapshot))
}

// A2. Built-in standard-specific default: plugin_manager is on-demand in
// standard and resident in cordis; explicit preset overrides still win.
{
  const stateFile = scratch('ts-defaults-plugin-manager.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile, [], {
    defs: [{ name: 'plugin_manager', description: 'Manage plugins.' }],
    presetNatives: { standard: ['plugin_manager'], cordis: ['plugin_manager'] },
  })
  mod.apply(world.ctx, { stateFile })

  const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'overview exposes the built-in standard plugin_manager default only',
    overview.presetToolDefaults?.standard?.plugin_manager === 'on-demand' &&
      overview.presetToolDefaults?.cordis === undefined,
    JSON.stringify(overview.presetToolDefaults),
  )

  world.createAgent('PM_STD', 'standard')
  world.created('PM_STD')
  const standardView = await world.view('PM_STD')
  check(
    'standard defaults plugin_manager to on-demand over the native fallback',
    world.toolOf(standardView, 'plugin_manager')?.native === true &&
      world.toolOf(standardView, 'plugin_manager')?.state === 'on-demand' &&
      world.denyOf('PM_STD').includes('plugin_manager'),
    JSON.stringify({
      tool: world.toolOf(standardView, 'plugin_manager'),
      deny: world.denyOf('PM_STD'),
    }),
  )

  world.createAgent('PM_CORDIS', 'cordis')
  world.created('PM_CORDIS')
  const cordisView = await world.view('PM_CORDIS')
  check(
    'cordis/Creator keeps native plugin_manager resident by default',
    world.toolOf(cordisView, 'plugin_manager')?.native === true &&
      world.toolOf(cordisView, 'plugin_manager')?.state === 'resident' &&
      !world.denyOf('PM_CORDIS').includes('plugin_manager'),
    JSON.stringify({
      tool: world.toolOf(cordisView, 'plugin_manager'),
      deny: world.denyOf('PM_CORDIS'),
    }),
  )

  await world.invoke('/plugins/dsh-tools-limit/settings', {
    method: 'POST',
    body: { preset: 'standard', tools: { plugin_manager: 'resident' } },
  })
  world.createAgent('PM_STD_OVERRIDE', 'standard')
  world.created('PM_STD_OVERRIDE')
  const overrideView = await world.view('PM_STD_OVERRIDE')
  check(
    'an explicit standard preset override still beats the built-in default',
    world.toolOf(overrideView, 'plugin_manager')?.native === true &&
      world.toolOf(overrideView, 'plugin_manager')?.state === 'resident' &&
      !world.denyOf('PM_STD_OVERRIDE').includes('plugin_manager'),
    JSON.stringify({
      tool: world.toolOf(overrideView, 'plugin_manager'),
      deny: world.denyOf('PM_STD_OVERRIDE'),
    }),
  )
}

// ---------------------------------------------------------------------------
// B. A version-4 state keeps deliberate overrides, drops special presets,
//    adopts v6 defaults, and treats their existing sessions as unmanaged.
{
  const stateFile = scratch('ts-defaults-v4.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 4,
    enabled: true,
    dynamic: { default: true, presets: { ptc: false, slow: false } },
    defaults: { unlisted: 'resident' },
    presets: {
      ptc: { pwsh: 'off' },
      chat: { pwsh: 'off' },
      minimal: { read: 'off' },
      standard: { web_fetch: 'off' },
    },
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 2,
        snapshot: { preset: 'ptc', dynamic: true, policy: { pwsh: 'off' }, unlisted: 'resident' },
        appliedDeny: [],
      },
    },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'ptc']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })

  const state = world.stateOf()
  check('v4 migration adopts current defaults', state.version === 12 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand' && state.defaults?.loadLimit === 5, JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults }))
  check('v4 migration drops special preset config', !Object.hasOwn(state.presets, 'ptc') && !Object.hasOwn(state.presets, 'chat') && !Object.hasOwn(state.presets, 'minimal') && !Object.hasOwn(state.dynamic.presets, 'ptc'), JSON.stringify({ presets: Object.keys(state.presets), dynamic: state.dynamic.presets }))
  check('v4 migration keeps normal overrides', state.presets.standard?.web_fetch === 'off' && state.dynamic.presets.slow === false, JSON.stringify({ standard: state.presets.standard, dynamic: state.dynamic.presets }))
  check('v4 migration keeps existing session snapshots', state.sessions.old?.snapshot?.dynamic === true && state.sessions.old?.snapshot?.unlisted === 'resident', JSON.stringify(state.sessions.old?.snapshot))

  const v = await world.view('old')
  check('existing special session becomes unmanaged', v.managed === false && v.dynamic === false && world.toolOf(v, 'pwsh')?.state === 'resident' && v.pendingRemovals.includes('tools_manager'), JSON.stringify({ managed: v.managed, dynamic: v.dynamic, pwsh: world.toolOf(v, 'pwsh')?.state, pending: v.pendingRemovals }))
  check('existing special session removal waits for compaction', world.denyOf('old').length === 0, JSON.stringify(world.denyOf('old')))
  await world.emit('session/event', 'old', { type: 'compaction/end', data: {} })
  check('existing special session hides manager at compaction', world.denyOf('old').join(',') === 'tools_manager', JSON.stringify(world.denyOf('old')))

  world.createAgent('S2', 'standard')
  world.created('S2')
  const v2 = await world.view('S2')
  check(
    'migrated standard session adopts v6 defaults and keeps the override',
    v2.managed === true && v2.dynamic === true &&
      world.toolOf(v2, 'web_fetch')?.state === 'off' && world.toolOf(v2, 'web_fetch')?.native === false &&
      world.toolOf(v2, 'web_search')?.state === 'on-demand' && world.toolOf(v2, 'web_search')?.native === false &&
      world.toolOf(v2, 'pwsh')?.state === 'resident' && world.toolOf(v2, 'pwsh')?.native === true &&
      world.denyOf('S2').sort().join(',') === 'web_fetch,web_search',
    JSON.stringify({ managed: v2.managed, dynamic: v2.dynamic, fetch: world.toolOf(v2, 'web_fetch')?.state, search: world.toolOf(v2, 'web_search')?.state, pwsh: world.toolOf(v2, 'pwsh')?.state, deny: world.denyOf('S2') }),
  )
}

// ---------------------------------------------------------------------------
// C. A version-5 state (dynamic off, outside resident) adopts v6 defaults for
//    new sessions while existing snapshots stay frozen.
{
  const stateFile = scratch('ts-defaults-v5.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 5,
    enabled: true,
    dynamic: { default: false, presets: {} },
    defaults: { unlisted: 'resident' },
    presets: { standard: { web_search: 'off' } },
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 1,
        snapshot: { preset: 'standard', dynamic: false, policy: { web_search: 'off' }, unlisted: 'resident' },
        appliedDeny: ['web_search'],
      },
    },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check('v5 migration adopts current defaults', state.version === 12 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand' && state.defaults?.loadLimit === 5, JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults }))
  check('v5 migration keeps old snapshot frozen', state.sessions.old?.snapshot?.dynamic === false && state.sessions.old?.snapshot?.unlisted === 'resident' && JSON.stringify(state.sessions.old?.snapshot?.policy) === JSON.stringify({ web_search: 'off' }), JSON.stringify(state.sessions.old?.snapshot))

  const oldView = await world.view('old')
  check('v5 existing session stays dynamic-off', oldView.managed === true && oldView.dynamic === false && world.toolOf(oldView, 'pwsh')?.state === 'resident' && world.denyOf('old').join(',') === 'web_search', JSON.stringify({ dynamic: oldView.dynamic, deny: world.denyOf('old') }))

  world.createAgent('S3', 'standard')
  world.created('S3')
  const v3 = await world.view('S3')
  check(
    'v5 migration gives new sessions native resident / outside on-demand',
    v3.dynamic === true &&
      world.toolOf(v3, 'pwsh')?.state === 'resident' && world.toolOf(v3, 'pwsh')?.native === true &&
      world.toolOf(v3, 'web_search')?.state === 'off' &&
      world.toolOf(v3, 'web_fetch')?.state === 'on-demand' &&
      world.denyOf('S3').sort().join(',') === 'web_fetch,web_search',
    JSON.stringify({ dynamic: v3.dynamic, pwsh: world.toolOf(v3, 'pwsh')?.state, search: world.toolOf(v3, 'web_search')?.state, fetch: world.toolOf(v3, 'web_fetch')?.state, deny: world.denyOf('S3') }),
  )
  await world.invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'S3', tools: {} } })
  const saved = world.stateOf()
  check('v5 migration new snapshot uses the new outside default', saved.sessions.S3?.snapshot?.dynamic === true && saved.sessions.S3?.snapshot?.unlisted === 'on-demand', JSON.stringify(saved.sessions.S3?.snapshot))
}

// ---------------------------------------------------------------------------
// D. A version-6 state drops resident overrides that repeat the new built-in
//    Timeline default, but keeps deliberate Timeline on-demand/off choices and
//    does not rewrite unrelated settings. The tools stay visible without a new
//    preset override.
{
  const stateFile = scratch('ts-defaults-v6.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 6,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand' },
    presets: {
      standard: {
        timeline_tree: 'resident',
        timeline_read: { state: 'off' },
        timeline_pull: { state: 'resident' },
        web_fetch: 'off',
      },
      cordis: { timeline_tasks: 'resident', timeline_reply: 'on-demand' },
    },
    sessions: {
      old: {
        mode: 'custom',
        tools: { timeline_tasks: 'resident', web_search: 'off' },
        loaded: ['timeline_tree', 'web_search'],
        compactCount: 1,
        snapshot: {
          preset: 'standard',
          dynamic: true,
          policy: { timeline_read: 'resident', timeline_reply: 'on-demand' },
          unlisted: 'on-demand',
        },
        appliedDeny: ['timeline_read'],
      },
      empty: {
        mode: 'custom',
        tools: { timeline_tree: 'resident' },
        loaded: ['timeline_tree'],
        compactCount: 0,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
      },
    },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check('v6 migration bumps to version 12', state.version === 12, JSON.stringify({ version: state.version }))
  check(
    'v6 migration drops only resident Timeline preset overrides',
    !Object.hasOwn(state.presets.standard, 'timeline_tree') &&
      !Object.hasOwn(state.presets.standard, 'timeline_pull') &&
      state.presets.standard.timeline_read === 'off' &&
      state.presets.standard.web_fetch === 'off' &&
      !Object.hasOwn(state.presets.cordis, 'timeline_tasks') &&
      state.presets.cordis.timeline_reply === 'on-demand',
    JSON.stringify(state.presets),
  )
  check(
    'v6 migration leaves session overrides and snapshots untouched',
    state.sessions.old.tools.timeline_tasks === 'resident' &&
      state.sessions.old.tools.web_search === 'off' &&
      state.sessions.old.snapshot.policy.timeline_read === 'resident' &&
      state.sessions.old.snapshot.policy.timeline_reply === 'on-demand' &&
      JSON.stringify(state.sessions.old.loaded) === JSON.stringify(['timeline_tree', 'web_search']) &&
      state.sessions.empty.mode === 'custom' &&
      state.sessions.empty.tools.timeline_tree === 'resident',
    JSON.stringify({ old: state.sessions.old, empty: state.sessions.empty }),
  )

  const oldView = await world.view('old')
  check(
    'v6 migration keeps the builtin Timeline default while preserving session choices',
    world.toolOf(oldView, 'timeline_tree')?.state === 'resident' &&
      world.toolOf(oldView, 'timeline_pull')?.state === 'resident' &&
      world.toolOf(oldView, 'timeline_read')?.state === 'resident' &&
      world.toolOf(oldView, 'timeline_reply')?.state === 'on-demand' &&
      world.toolOf(oldView, 'timeline_tree')?.residentByDefault === true &&
      !world.denyOf('old').includes('timeline_tree'),
    JSON.stringify({ tools: oldView.tools.filter(entry => entry.name.startsWith('timeline')), deny: world.denyOf('old') }),
  )
  world.createAgent('S4', 'standard')
  world.created('S4')
  const v4 = await world.view('S4')
  check(
    'new standard session uses the builtin Timeline default and keeps explicit Timeline off',
    world.toolOf(v4, 'timeline_tree')?.state === 'resident' &&
      world.toolOf(v4, 'timeline_pull')?.state === 'resident' &&
      world.toolOf(v4, 'timeline_read')?.state === 'off' &&
      world.denyOf('S4').includes('timeline_read') &&
      !world.denyOf('S4').includes('timeline_tree') &&
      world.toolOf(v4, 'web_fetch')?.state === 'off',
    JSON.stringify({ tools: v4.tools.filter(entry => entry.name.startsWith('timeline')), deny: world.denyOf('S4') }),
  )
}

// ---------------------------------------------------------------------------
// E. A version-7 state containing legacy `unloadOnCompact` objects is
//    normalized to bare state strings; loaded on-demand tools unload at the
//    next compaction like the old default true.
{
  const stateFile = scratch('ts-defaults-v7.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 7,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand' },
    presets: {
      standard: {
        web_search: { state: 'on-demand', unloadOnCompact: false },
        web_fetch: { state: 'off' },
      },
    },
    sessions: {
      old: {
        mode: 'custom',
        tools: {
          web_search: { state: 'on-demand', unloadOnCompact: false },
          web_fetch: { state: 'off' },
        },
        loaded: ['web_search'],
        compactCount: 0,
        snapshot: {
          preset: 'standard',
          dynamic: true,
          policy: {
            web_search: { state: 'on-demand', unloadOnCompact: false },
            web_fetch: { state: 'off' },
          },
          unlisted: 'on-demand',
        },
        appliedDeny: [],
      },
    },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check('v7 migration bumps to version 12', state.version === 12, JSON.stringify({ version: state.version }))
  check(
    'v7 migration converts preset, session and snapshot policies to state strings',
    state.presets.standard.web_search === 'on-demand' &&
      state.presets.standard.web_fetch === 'off' &&
      state.sessions.old.tools.web_search === 'on-demand' &&
      state.sessions.old.tools.web_fetch === 'off' &&
      state.sessions.old.snapshot.policy.web_search === 'on-demand' &&
      state.sessions.old.snapshot.policy.web_fetch === 'off',
    JSON.stringify({ presets: state.presets, tools: state.sessions.old.tools, snapshot: state.sessions.old.snapshot.policy }),
  )

  const before = await world.view('old')
  world.emit('session/event', 'old', { type: 'compaction/end', data: {} })
  const after = await world.view('old')
  check(
    'v7 migration drops unloadOnCompact:false and compaction unloads the tool',
    world.toolOf(before, 'web_search')?.loaded === true &&
      world.toolOf(after, 'web_search')?.loaded === false &&
      !world.stateOf().sessions.old.loaded.includes('web_search') &&
      world.denyOf('old').includes('web_search'),
    JSON.stringify({ before: world.toolOf(before, 'web_search'), after: world.toolOf(after, 'web_search'), loaded: world.stateOf().sessions.old.loaded, deny: world.denyOf('old') }),
  )
}

// ---------------------------------------------------------------------------
// F. A version-8 state (before the turn trigger) loads with the new defaults:
//    rules.turnN is off, turnCount starts at 0, and existing counts stay intact.
{
  const stateFile = scratch('ts-defaults-v8.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 8,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    presets: {},
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 2,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
      },
    },
    rules: { mode: 'suggest', n: 3, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check(
    'v8 migration bumps to version 12 and adds the turn trigger default',
    state.version === 12 && state.rules?.turnN === 0 && state.sessions?.old?.turnCount === 0,
    JSON.stringify({ version: state.version, rules: state.rules, session: state.sessions?.old }),
  )
  const oldView = await world.view('old')
  check(
    'v8 session keeps its compaction count and starts with zero turns',
    oldView.compactCount === 2 && oldView.turnCount === 0 && oldView.rules?.turnN === 0,
    JSON.stringify({ compactCount: oldView.compactCount, turnCount: oldView.turnCount, rules: oldView.rules }),
  )
}

// ---------------------------------------------------------------------------
// G. A version-9 state (before the learned source map) loads with an empty
//    source map; valid string sources already present survive normalization.
{
  const stateFile = scratch('ts-defaults-v9.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 9,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    presets: {},
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 1,
        turnCount: 3,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
      },
    },
    rules: { mode: 'suggest', n: 3, turnN: 2, minCalls: 5, windowDays: 7, idleDays: 30 },
    sources: { old_tool: 'dsh-example-plugin', broken: 42, empty: '' },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check(
    'v9 migration bumps to version 12 and normalizes the source map',
    state.version === 12 && state.sources?.old_tool === 'dsh-example-plugin' &&
      !Object.hasOwn(state.sources ?? {}, 'broken') && !Object.hasOwn(state.sources ?? {}, 'empty'),
    JSON.stringify({ version: state.version, sources: state.sources }),
  )
  check(
    'v9 migration keeps its session counts and saved rules',
    state.sessions?.old?.compactCount === 1 && state.sessions?.old?.turnCount === 3 &&
      state.rules?.turnN === 2 && state.rules?.n === 3,
    JSON.stringify({ session: state.sessions?.old, rules: state.rules }),
  )
}

// ---------------------------------------------------------------------------
// H. A version-10 state has no per-session known-tool baseline. The v11
//    migration seeds one and immediately reconciles target hides on the next
//    apply, clearing old "not loaded, pending removal" rows.
{
  const stateFile = scratch('ts-defaults-v10.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 10,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    presets: {},
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 4,
        turnCount: 7,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
      },
    },
    rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check(
    'v10 migration bumps to version 12 and records known tools',
    state.version === 12 && Array.isArray(state.sessions?.old?.knownTools) &&
      state.sessions.old.knownTools.includes('web_search') &&
      state.sessions.old.knownTools.includes('web_fetch'),
    JSON.stringify({ version: state.version, knownTools: state.sessions?.old?.knownTools }),
  )
  const oldView = await world.view('old')
  check(
    'v10 migration applies pending on-demand hides immediately',
    world.denyOf('old').includes('web_search') && world.denyOf('old').includes('web_fetch') &&
      oldView.pendingRemovals.length === 0,
    JSON.stringify({ deny: world.denyOf('old'), pending: oldView.pendingRemovals }),
  )
}

// ---------------------------------------------------------------------------
// I. A version-11 state has no MCP layer. Existing sessions must not be
//    backfilled; server settings survive and each session starts without a
//    lease. The v12 migration also adds the 5-tool default load limit.
{
  const stateFile = scratch('ts-defaults-v11.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 11,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 2,
        turnCount: 3,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
        knownTools: ['read', 'pwsh', 'web_search', 'web_fetch'],
        mcp: { demo: { target: 'on', active: null, offApplied: false } },
      },
    },
    mcp: {
      servers: {
        demo: {
          managed: true,
          selected: null,
          tools: { 'mcp__demo__ping': 'resident' },
          autoLoad: true,
          autoStopMinutes: 0,
          knownTools: ['mcp__demo__ping'],
        },
      },
    },
    rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile, [['old', 'standard']])
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check(
    'v11 migration adds MCP defaults without backfilling existing sessions',
    state.version === 12 && state.defaults?.loadLimit === 5 &&
      state.mcp?.servers?.demo?.managed === true &&
      state.mcp?.servers?.demo?.autoLoad === true &&
      state.mcp?.servers?.demo?.autoStopMinutes === 0 &&
      JSON.stringify(state.sessions?.old?.mcp) === '{}' &&
      state.sessions?.old?.loadLimit === undefined,
    JSON.stringify({ version: state.version, defaults: state.defaults, mcp: state.mcp, session: state.sessions?.old }),
  )
  world.createAgent('fresh', 'standard')
  world.created('fresh')
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const next = world.stateOf()
  check(
    'v11 migration lets only newly created sessions adopt MCP autoLoad',
    next.sessions?.fresh?.mcp?.demo?.target === 'on' &&
      next.sessions?.fresh?.mcp?.demo?.active === null &&
      next.sessions?.fresh?.mcp?.demo?.offApplied === false &&
      JSON.stringify(next.sessions?.old?.mcp) === '{}',
    JSON.stringify({ fresh: next.sessions?.fresh?.mcp, old: next.sessions?.old?.mcp }),
  )
}

// ---------------------------------------------------------------------------
// J. A tool that has never been declared in the current request series can be
//    hidden again immediately (no pending removal); tools already declared to
//    the model wait for compaction. A successful compaction resets the series
//    until the next request header.
{
  const stateFile = scratch('ts-defaults-context.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  const agent = world.createAgent('C1', 'standard')
  let history = { tools: [], updates: [] }
  agent.session.toolHistory = () => history
  world.created('C1')
  const apply = (tools, extra = {}) => world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'C1', tools, ...extra },
  })

  // The reported sequence: an on-demand, unloaded tool is clicked to resident
  // and back to on-demand without any request in between.
  const initial = await world.view('C1')
  check(
    'on-demand unloaded tool starts hidden',
    world.denyOf('C1').includes('web_search') &&
      world.toolOf(initial, 'web_search')?.state === 'on-demand' &&
      world.toolOf(initial, 'web_search')?.loaded === false,
    JSON.stringify({ deny: world.denyOf('C1'), tool: world.toolOf(initial, 'web_search') }),
  )
  let r = await apply({ web_search: 'resident' })
  check(
    'resident makes a not-yet-requested tool visible',
    !world.denyOf('C1').includes('web_search') &&
      world.toolOf(r.body, 'web_search')?.state === 'resident',
    JSON.stringify({ deny: world.denyOf('C1'), tool: world.toolOf(r.body, 'web_search') }),
  )
  r = await apply({ web_search: 'on-demand' })
  check(
    'resident → on-demand before a request leaves no pending removal',
    world.denyOf('C1').includes('web_search') &&
      !r.body.pendingRemovals.includes('web_search') &&
      world.toolOf(r.body, 'web_search')?.pendingHide === false &&
      world.toolOf(r.body, 'web_search')?.state === 'on-demand',
    JSON.stringify({ deny: world.denyOf('C1'), pending: r.body.pendingRemovals, tool: world.toolOf(r.body, 'web_search') }),
  )
  r = await apply({ web_search: 'resident' })
  check(
    'clicking back to resident removes the deny immediately',
    !world.denyOf('C1').includes('web_search') &&
      world.toolOf(r.body, 'web_search')?.state === 'resident',
    JSON.stringify({ deny: world.denyOf('C1'), tool: world.toolOf(r.body, 'web_search') }),
  )

  // A tool declared by an in-history addition has entered context, so its
  // removal waits for the next successful compaction.
  history = {
    tools: [],
    updates: [{ messageId: 'm1', additions: [{ name: 'web_search', description: 'search' }] }],
  }
  r = await apply({ web_search: 'off' })
  check(
    'in-history additions count as in context',
    !world.denyOf('C1').includes('web_search') &&
      r.body.pendingRemovals.includes('web_search') &&
      world.toolOf(r.body, 'web_search')?.pendingHide === true,
    JSON.stringify({ deny: world.denyOf('C1'), pending: r.body.pendingRemovals }),
  )
  world.emit('session/event', 'C1', { type: 'compaction/end', data: {} })
  check(
    'compaction applies the in-context removal',
    world.denyOf('C1').includes('web_search') && (await world.view('C1')).pendingRemovals.length === 0,
    JSON.stringify({ deny: world.denyOf('C1'), pending: (await world.view('C1')).pendingRemovals }),
  )

  // After compaction the next request starts a new series: old-series tools
  // can be hidden until that request is built.
  history = { tools: [{ name: 'pwsh' }, { name: 'web_search' }], updates: [] }
  r = await apply({ pwsh: 'off' })
  check(
    'post-compaction removal applies before the next request',
    world.denyOf('C1').includes('pwsh') && !r.body.pendingRemovals.includes('pwsh'),
    JSON.stringify({ deny: world.denyOf('C1'), pending: r.body.pendingRemovals }),
  )

  // A request/header event clears the reset and records the new series.
  world.emit('session/event', 'C1', { type: 'request/header', data: { header: { tools: [{ name: 'pwsh' }] } } })
  await apply({ pwsh: 'resident' })
  history = { tools: [{ name: 'pwsh' }], updates: [] }
  r = await apply({ pwsh: 'off' })
  check(
    'a declared tool waits for compaction again',
    !world.denyOf('C1').includes('pwsh') && r.body.pendingRemovals.includes('pwsh'),
    JSON.stringify({ deny: world.denyOf('C1'), pending: r.body.pendingRemovals }),
  )
}

// ---------------------------------------------------------------------------
// K. The latest request header is the actual loaded set. Settings are compared
//    with that set: additions are pending until the next send; removals are
//    pending until compaction while the tool is in context. Undo restores the
//    target that existed before the click.
{
  const stateFile = scratch('ts-defaults-context-header.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  const agent = world.createAgent('H1', 'standard')
  const baseHeader = [
    { name: 'read' },
    { name: 'pwsh' },
    { name: 'timeline_tree' },
    { name: 'timeline_tasks' },
    { name: 'timeline_pull' },
    { name: 'timeline_read' },
    { name: 'timeline_reply' },
  ]
  let header = { tools: [...baseHeader] }
  agent.session.requestHeader = () => header
  agent.session.toolHistory = () => ({
    tools: [{ name: 'pwsh' }, { name: 'web_search' }, { name: 'web_fetch' }],
    updates: [{ messageId: 'm1', additions: [{ name: 'web_search' }, { name: 'web_fetch' }] }],
  })
  world.created('H1')
  const apply = (tools, extra = {}) => world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'H1', tools, ...extra },
  })
  const undo = name => world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'H1', undo: [name] },
  })

  // web_search is present in toolHistory but absent from the actual header.
  let r = await apply({ web_search: 'resident' })
  check(
    'a target-visible tool absent from the header is a pending load',
    r.body.pendingLoads.includes('web_search')
      && r.body.pendingRemovals.length === 0
      && world.toolOf(r.body, 'web_search')?.pendingLoad === true
      && world.toolOf(r.body, 'web_search')?.pendingHide === false
      && world.toolOf(r.body, 'web_search')?.inContext === false
      && !world.denyOf('H1').includes('web_search'),
    JSON.stringify({ pendingLoads: r.body.pendingLoads, pendingRemovals: r.body.pendingRemovals, tool: world.toolOf(r.body, 'web_search'), deny: world.denyOf('H1') }),
  )
  r = await apply({ web_search: 'on-demand' })
  check(
    'history-only additions do not make an absent tool in-context',
    world.denyOf('H1').includes('web_search')
      && r.body.pendingRemovals.length === 0
      && r.body.pendingLoads.length === 0
      && r.body.pendingNextRemovals.length === 0
      && world.toolOf(r.body, 'web_search')?.pendingHide === false
      && world.toolOf(r.body, 'web_search')?.pendingLoad === false,
    JSON.stringify({ pending: r.body.pendingRemovals, deny: world.denyOf('H1'), tool: world.toolOf(r.body, 'web_search') }),
  )

  // The header now contains web_search: a target of resident matches it.
  header = { tools: [...baseHeader, { name: 'web_search' }] }
  r = await apply({ web_search: 'resident' })
  check(
    'a target that matches the actual header has no pending flags',
    !world.denyOf('H1').includes('web_search')
      && world.toolOf(r.body, 'web_search')?.inContext === true
      && r.body.pendingLoads.length === 0
      && r.body.pendingRemovals.length === 0
      && r.body.pendingNextRemovals.length === 0,
    JSON.stringify({ pending: { loads: r.body.pendingLoads, removals: r.body.pendingRemovals, next: r.body.pendingNextRemovals }, tool: world.toolOf(r.body, 'web_search') }),
  )
  r = await apply({ web_search: 'on-demand' })
  check(
    'a resident tool that is actually loaded becomes on-demand loaded',
    world.toolOf(r.body, 'web_search')?.state === 'on-demand'
      && world.toolOf(r.body, 'web_search')?.loaded === true
      && world.toolOf(r.body, 'web_search')?.pendingHide === false
      && r.body.pendingRemovals.length === 0
      && r.body.pendingLoads.length === 0
      && r.body.pendingNextRemovals.length === 0
      && !world.denyOf('H1').includes('web_search'),
    JSON.stringify({ tool: world.toolOf(r.body, 'web_search'), pending: r.body.pendingRemovals, deny: world.denyOf('H1') }),
  )
  // Disabling is the removal path: a tool in the actual header waits for
  // compaction instead of being removed immediately.
  await apply({ web_search: 'resident' })
  r = await apply({ web_search: 'off' })
  check(
    'disabling a tool that is in the actual header waits for compaction',
    r.body.pendingRemovals.includes('web_search')
      && world.toolOf(r.body, 'web_search')?.pendingHide === true
      && world.toolOf(r.body, 'web_search')?.inContext === true
      && !world.denyOf('H1').includes('web_search'),
    JSON.stringify({ pending: r.body.pendingRemovals, tool: world.toolOf(r.body, 'web_search'), deny: world.denyOf('H1') }),
  )
  r = await undo('web_search')
  check(
    'undo restores the target that existed before the pending removal',
    world.toolOf(r.body, 'web_search')?.state === 'resident'
      && world.toolOf(r.body, 'web_search')?.pendingHide === false
      && r.body.pendingRemovals.length === 0
      && !world.denyOf('H1').includes('web_search'),
    JSON.stringify({ tool: world.toolOf(r.body, 'web_search'), pending: r.body.pendingRemovals, deny: world.denyOf('H1') }),
  )

  r = await apply({ web_search: 'off' }, { immediate: true })
  check(
    'an immediate removal is a next-send state while the old header still has the tool',
    world.denyOf('H1').includes('web_search')
      && r.body.pendingRemovals.length === 0
      && r.body.pendingNextRemovals.includes('web_search')
      && world.toolOf(r.body, 'web_search')?.pendingNextRemove === true
      && world.toolOf(r.body, 'web_search')?.inContext === true,
    JSON.stringify({ pending: r.body.pendingNextRemovals, tool: world.toolOf(r.body, 'web_search'), deny: world.denyOf('H1') }),
  )
  r = await undo('web_search')
  check(
    'undoing an immediately applied removal restores the previous target and lifts the deny',
    world.toolOf(r.body, 'web_search')?.state === 'resident'
      && !world.denyOf('H1').includes('web_search')
      && r.body.pendingRemovals.length === 0
      && r.body.pendingNextRemovals.length === 0,
    JSON.stringify({ tool: world.toolOf(r.body, 'web_search'), pending: r.body.pendingNextRemovals, deny: world.denyOf('H1') }),
  )
  r = await apply({ web_search: 'off' }, { immediate: true })
  header = { tools: [...baseHeader] }
  let v = await world.view('H1')
  check(
    'a new request header clears the next-send removal state',
    v.pendingNextRemovals.length === 0
      && world.toolOf(v, 'web_search')?.pendingNextRemove === false
      && world.toolOf(v, 'web_search')?.inContext === false,
    JSON.stringify({ pending: v.pendingNextRemovals, tool: world.toolOf(v, 'web_search') }),
  )

  // Undo a pending addition: the recorded hidden target is restored and the
  // deny applies immediately because the header does not contain the tool.
  r = await apply({ web_search: 'resident' })
  check(
    'a resident target absent from the header appears as a pending load',
    r.body.pendingLoads.includes('web_search') && !world.denyOf('H1').includes('web_search'),
    JSON.stringify({ pending: r.body.pendingLoads, deny: world.denyOf('H1') }),
  )
  r = await undo('web_search')
  check(
    'undoing a pending load returns to the hidden target immediately',
    world.denyOf('H1').includes('web_search')
      && world.toolOf(r.body, 'web_search')?.state === 'off'
      && r.body.pendingLoads.length === 0
      && world.toolOf(r.body, 'web_search')?.pendingLoad === false,
    JSON.stringify({ tool: world.toolOf(r.body, 'web_search'), pending: r.body.pendingLoads, deny: world.denyOf('H1') }),
  )

  // Compaction applies a real pending removal even though toolHistory retains
  // the old addition definition.
  header = { tools: [...baseHeader, { name: 'web_search' }] }
  await apply({ web_search: 'resident' })
  r = await apply({ web_search: 'off' })
  check(
    'the in-context removal is pending before compaction',
    r.body.pendingRemovals.includes('web_search'),
    JSON.stringify({ pending: r.body.pendingRemovals }),
  )
  world.emit('session/event', 'H1', { type: 'compaction/end', data: {} })
  check(
    'compaction applies it and clears the pending state',
    world.denyOf('H1').includes('web_search') && (await world.view('H1')).pendingRemovals.length === 0,
    JSON.stringify({ deny: world.denyOf('H1'), pending: (await world.view('H1')).pendingRemovals }),
  )

  // After compaction a new request header starts the next series. The old
  // toolHistory additions must not make a never-sent tool in-context.
  header = { tools: [...baseHeader] }
  world.emit('session/event', 'H1', { type: 'request/header', data: { header: { tools: [...baseHeader] } } })
  r = await apply({ web_fetch: 'resident' })
  check(
    'post-compaction addition is still a pending next-send state',
    r.body.pendingLoads.includes('web_fetch') && !world.denyOf('H1').includes('web_fetch'),
    JSON.stringify({ pending: r.body.pendingLoads, deny: world.denyOf('H1') }),
  )
  r = await apply({ web_fetch: 'on-demand' })
  check(
    'post-compaction removal of a never-sent tool is immediate despite toolHistory',
    world.denyOf('H1').includes('web_fetch')
      && r.body.pendingRemovals.length === 0
      && r.body.pendingLoads.length === 0,
    JSON.stringify({ deny: world.denyOf('H1'), pending: r.body.pendingRemovals, loads: r.body.pendingLoads }),
  )
}

// ---------------------------------------------------------------------------
// L. After a successful compaction no tool is in the next request yet, but a
//    previously declared resident tool switched to on-demand must remain a
//    loaded on-demand tool until the following compaction. A never-declared
//    tool still becomes unloaded immediately. Stale undo baselines are pruned
//    from the session view.
{
  const stateFile = scratch('ts-defaults-reset-transition.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  const agent = world.createAgent('R1', 'standard')
  const header = { tools: [{ name: 'read' }, { name: 'pwsh' }] }
  agent.session.requestHeader = () => header
  agent.session.toolHistory = () => ({ tools: [], updates: [] })
  world.created('R1')
  const apply = (tools, extra = {}) => world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'R1', tools, ...extra },
  })

  let v = await world.view('R1')
  check(
    'the reset test starts with pwsh actually loaded',
    world.toolOf(v, 'pwsh')?.inContext === true && world.toolOf(v, 'pwsh')?.state === 'resident',
    JSON.stringify(world.toolOf(v, 'pwsh')),
  )
  world.emit('session/event', 'R1', { type: 'compaction/end', data: {} })
  v = await world.view('R1')
  check(
    'a compaction resets the actual context before the next request',
    world.toolOf(v, 'pwsh')?.inContext === false,
    JSON.stringify(world.toolOf(v, 'pwsh')),
  )
  let r = await apply({ pwsh: 'on-demand' })
  check(
    'resident → on-demand after compaction keeps a previously loaded tool as on-demand loaded',
    world.toolOf(r.body, 'pwsh')?.state === 'on-demand'
      && world.toolOf(r.body, 'pwsh')?.loaded === true
      && world.toolOf(r.body, 'pwsh')?.pendingHide === false
      && r.body.pendingRemovals.length === 0
      && r.body.pendingLoads.length === 0
      && r.body.pendingNextRemovals.length === 0
      && !world.denyOf('R1').includes('pwsh'),
    JSON.stringify({ tool: world.toolOf(r.body, 'pwsh'), pending: r.body.pendingRemovals, deny: world.denyOf('R1') }),
  )
  world.emit('session/event', 'R1', { type: 'request/header', data: {} })
  v = await world.view('R1')
  check(
    'the next request keeps that on-demand tool loaded',
    world.toolOf(v, 'pwsh')?.inContext === true
      && world.toolOf(v, 'pwsh')?.loaded === true
      && world.toolOf(v, 'pwsh')?.pendingLoad === false
      && world.toolOf(v, 'pwsh')?.pendingHide === false,
    JSON.stringify(world.toolOf(v, 'pwsh')),
  )
  world.emit('session/event', 'R1', { type: 'compaction/end', data: {} })
  v = await world.view('R1')
  check(
    'the following compaction unloads the loaded on-demand tool',
    world.toolOf(v, 'pwsh')?.loaded === false
      && world.denyOf('R1').includes('pwsh'),
    JSON.stringify({ tool: world.toolOf(v, 'pwsh'), deny: world.denyOf('R1') }),
  )

  r = await apply({ web_search: 'resident' })
  check(
    'a never-declared tool added after compaction has no visible pending flag yet',
    world.toolOf(r.body, 'web_search')?.state === 'resident'
      && world.toolOf(r.body, 'web_search')?.pendingLoad === false
      && r.body.pendingLoads.length === 0,
    JSON.stringify(world.toolOf(r.body, 'web_search')),
  )
  v = await world.view('R1')
  // sessionView prunes lazily; force the deferred save so the file reflects it.
  await world.invoke('/plugins/dsh-tools-limit/apply', { method: 'POST', body: { session: 'R1' } })
  check(
    'the session view prunes an undo baseline that no longer backs a pending difference',
    v.tools.find(tool => tool.name === 'web_search')?.pendingLoad === false
      && (world.stateOf().sessions.R1.pendingUndo?.web_search === undefined),
    JSON.stringify({ pendingUndo: world.stateOf().sessions.R1.pendingUndo, tool: world.toolOf(v, 'web_search') }),
  )
  r = await apply({ web_search: 'on-demand' })
  check(
    'a never-declared resident tool switched back to on-demand after compaction is unloaded immediately',
    world.toolOf(r.body, 'web_search')?.state === 'on-demand'
      && world.toolOf(r.body, 'web_search')?.loaded === false
      && world.toolOf(r.body, 'web_search')?.pendingHide === false
      && r.body.pendingRemovals.length === 0
      && world.denyOf('R1').includes('web_search'),
    JSON.stringify({ tool: world.toolOf(r.body, 'web_search'), pending: r.body.pendingRemovals, deny: world.denyOf('R1') }),
  )
}

// ---------------------------------------------------------------------------
// M. Plugin Config no longer exposes an enabled switch. A stale config key must
//    not override the persisted Toolbox state, and /settings remains the only
//    writer of state.enabled.
{
  const stateFile = scratch('ts-defaults-config-enabled.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { enabled: false, stateFile })
  const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
  check(
    'a legacy Config.enabled value cannot disable Toolbox',
    overview.enabled === true && !Object.hasOwn(mod.Config, 'enabled') && Object.hasOwn(mod.Config, 'stateFile'),
    JSON.stringify({ enabled: overview.enabled, config: Object.keys(mod.Config) }),
  )
  const changed = await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: { enabled: false } })
  check(
    'the settings route remains the only Toolbox enabled switch',
    changed.body.enabled === false && world.stateOf().enabled === false,
    JSON.stringify({ response: changed.body.enabled, state: world.stateOf().enabled }),
  )
}

const failed = results.filter(item => !item.pass)
for (const item of results) console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.label}${item.pass ? '' : `  -> ${item.detail}`}`)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exitCode = 1
rmSync(scratchRoot, { recursive: true, force: true })
