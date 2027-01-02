// Offline checks for the current defaults (preset-native tools resident,
// outside tools on-demand) and the v4/v5 -> v6 state migrations. Runs the
// real host module against independent worlds.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'

const here = dirname(fileURLToPath(import.meta.url))
const libDir = join(here, '..', 'lib')
const cacheStubUrl = pathToFileURL(join(here, 'cache-stub.mjs')).href
const scratchRoot = mkdtempSync(join(tmpdir(), 'dsh-tools-limit-defaults-'))
const scratch = name => join(scratchRoot, name)
const ENV_KEYS = ['DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'USERPROFILE', 'HOME']
const snapshotEnv = () => Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))
const restoreEnv = (saved) => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

const source = readFileSync(join(libDir, 'index.js'), 'utf8')
  .replace("import z from '@deepseek-ai/schemastery'", `
function chain() { const o = {}; o.default = () => o; o.volatile = () => o; return o }
const z = { string() { return chain() }, object(value) { return value } }`)
  .replace("import { defineTool } from '@deepseek-ai/dsh-tools'", 'const defineTool = definition => definition')
  .replace("import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'", `
const scopeOf = ctx => ctx?.__scopeKey
const scopeParentOf = key => key?.__scopeParent`)
  .replace("import { isAgentLoopRequest, projectToolUpdates } from '@deepseek-ai/dsh-llm'", `import { isAgentLoopRequest, projectToolUpdates } from '${cacheStubUrl}'`)

writeFileSync(scratch('ts-under-test-defaults.mjs'), source)
copyFileSync(join(libDir, 'mcp-pause-compat.js'), scratch('mcp-pause-compat.js'))
copyFileSync(join(libDir, 'state-paths.js'), scratch('state-paths.js'))
copyFileSync(join(libDir, 'zstd-frames.js'), scratch('zstd-frames.js'))
const mod = await import(pathToFileURL(scratch('ts-under-test-defaults.mjs')).href)
const cacheStub = await import(cacheStubUrl)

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
  const logs = []
  const disposers = []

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
      presetForSession: session => session?.recordedPreset ?? null,
      composedPreset: ctx => ctx?.__scopeKey?.__scopeParent?.__preset,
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
    llm: {
      async resolveModelInfo (provider, model) {
        return { provider, id: model, name: model, toolUpdate: 'addition-only' }
      },
    },
  }
  if (options.webServer === false) delete services.webServer

  const ctx = {
    logger: () => ({ info (message) { logs.push(String(message)) } }),
    on (name, handler) { handlers[name] = handler; return () => {} },
    inject (deps, callback) {
      callback({
        get: name => services[name],
        on (name, fn) { scopeEvents[name] = fn; return () => {} },
        agents: services.agents,
        tools: services.tools,
      })
    },
    effect (fn) {
      const dispose = fn()
      if (typeof dispose === 'function' || (dispose !== null && typeof dispose === 'object' && typeof dispose.then === 'function')) {
        disposers.push(dispose)
      }
      return () => {}
    },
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
  const dispose = async () => {
    for (const release of disposers.splice(0)) await release()
  }
  return { ctx, services, createAgent, invoke, view, emit, stateOf, denyOf, toolOf, created, routes, handlers, restrictLog, logs, dispose }
}

function writeStateWith (file, extra = {}) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({
    version: 13,
    enabled: true,
    recount: { scope: 'all', rebuildCompactCount: true, onStart: false },
    ...extra,
  }))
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
  check('fresh available presets include PTC but not chat/minimal', JSON.stringify(ids) === JSON.stringify(['standard', 'cordis', 'ptc']), JSON.stringify(ids))
  check('fresh overview marks chat/minimal as excluded', JSON.stringify(overview.excludedPresets) === JSON.stringify(['chat', 'minimal']), JSON.stringify(overview.excludedPresets))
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
  check('fresh state persists version 13 with the MCP defaults', state.version === 13 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand' && state.defaults?.allowModelState === false && !Object.hasOwn(state.defaults ?? {}, 'loadLimit') && state.mcp?.servers !== null && typeof state.mcp?.servers === 'object' && state.sources !== null && typeof state.sources === 'object', JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults, mcp: state.mcp, sources: state.sources }))
  check('fresh rules disable the turn trigger and sessions start at zero turns', state.rules?.n === 3 && state.rules?.turnN === 0 && state.sessions?.S1?.turnCount === 0, JSON.stringify({ rules: state.rules, session: state.sessions?.S1 }))
  check('fresh session snapshot captures dynamic and outside default', state.sessions?.S1?.snapshot?.dynamic === true && JSON.stringify(state.sessions?.S1?.snapshot?.policy ?? {}) === '{}' && state.sessions?.S1?.snapshot?.unlisted === 'on-demand', JSON.stringify(state.sessions?.S1?.snapshot))
}

// A2. Built-in standard-specific default: plugin_manager is on-demand in
// standard and resident in other presets; explicit preset overrides still win.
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
    'other presets keep native plugin_manager resident by default',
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
  check('v4 migration adopts current defaults', state.version === 13 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand', JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults }))
  check('v4 migration keeps PTC config and drops chat/minimal', Object.hasOwn(state.presets, 'ptc') && !Object.hasOwn(state.presets, 'chat') && !Object.hasOwn(state.presets, 'minimal') && state.dynamic.presets.ptc === false, JSON.stringify({ presets: Object.keys(state.presets), dynamic: state.dynamic.presets }))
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
  check('v5 migration adopts current defaults', state.version === 13 && state.dynamic?.default === true && state.defaults?.unlisted === 'on-demand', JSON.stringify({ version: state.version, dynamic: state.dynamic, defaults: state.defaults }))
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
      legacy: { timeline_tasks: 'resident', timeline_reply: 'on-demand' },
      cordis: { timeline_reply: 'off' },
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
  check('v6 migration bumps to version 13', state.version === 13, JSON.stringify({ version: state.version }))
  check(
    'v6 migration drops only resident Timeline preset overrides',
    !Object.hasOwn(state.presets.standard, 'timeline_tree') &&
      !Object.hasOwn(state.presets.standard, 'timeline_pull') &&
      state.presets.standard.timeline_read === 'off' &&
      state.presets.standard.web_fetch === 'off' &&
      !Object.hasOwn(state.presets.legacy, 'timeline_tasks') &&
      state.presets.legacy.timeline_reply === 'on-demand' &&
      !Object.hasOwn(state.presets, 'cordis'),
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
  check('v7 migration bumps to version 13', state.version === 13, JSON.stringify({ version: state.version }))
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
    'v8 migration bumps to version 13 and adds the turn trigger default',
    state.version === 13 && state.rules?.turnN === 0 && state.sessions?.old?.turnCount === 0,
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
    'v9 migration bumps to version 13 and normalizes the source map',
    state.version === 13 && state.sources?.old_tool === 'dsh-example-plugin' &&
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
    'v10 migration bumps to version 13 and records known tools',
    state.version === 13 && Array.isArray(state.sessions?.old?.knownTools) &&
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
//    lease. The v12 migration added a per-call load limit; v13 removes it.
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
    state.version === 13 &&
      state.mcp?.servers?.demo?.managed === true &&
      state.mcp?.servers?.demo?.autoLoad === true &&
      state.mcp?.servers?.demo?.autoStopMinutes === 0 &&
      JSON.stringify(state.sessions?.old?.mcp) === '{}' &&
      state.defaults?.loadLimit === undefined &&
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
// I2. A version-12 state persisted the per-call tool-name load limit at both
//     the global and session level. v13 removes both fields.
{
  const stateFile = scratch('ts-defaults-v12.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 12,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false, loadLimit: 7 },
    presets: {},
    sessions: {
      old: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 0,
        turnCount: 0,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
        knownTools: [],
        mcp: {},
        loadLimit: 3,
      },
    },
    mcp: { servers: {} },
    stats: { sessions: {} },
    rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  check(
    'v12 migration removes the global and session load-limit fields',
    state.version === 13 &&
      !Object.hasOwn(state.defaults ?? {}, 'loadLimit') &&
      !Object.hasOwn(state.sessions?.old ?? {}, 'loadLimit'),
    JSON.stringify({ version: state.version, defaults: state.defaults, session: state.sessions?.old }),
  )
}

// ---------------------------------------------------------------------------
// I3. The PTC root `run_code` only orchestrates bindings, so it is no longer a
//     counted tool. Legacy stats rows must drop it when the state loads.
{
  const stateFile = scratch('ts-defaults-run-code-stats.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 13,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    presets: {},
    sessions: {},
    mcp: { servers: {} },
    stats: { sessions: {
      S1: {
        tools: { run_code: { calls: 4, lastAt: 1 }, read: { calls: 2, lastAt: 2 } },
        days: { '2026-12-04': { run_code: 4, read: 2 }, '2026-12-05': { run_code: 1 } },
      },
      S2: { tools: { run_code: { calls: 1, lastAt: 1 } }, days: { '2026-12-04': { run_code: 1 } } },
    } },
    rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  const s1 = state.stats?.sessions?.S1
  const s2 = state.stats?.sessions?.S2
  check(
    'legacy run_code stats are dropped on load',
    s1?.tools?.read?.calls === 2 &&
      s1?.tools?.run_code === undefined &&
      JSON.stringify(s1?.days) === JSON.stringify({ '2026-12-04': { read: 2 } }) &&
      s2?.tools?.run_code === undefined &&
      JSON.stringify(s2?.days) === '{}',
    JSON.stringify({ s1, s2 }),
  )
}

// ---------------------------------------------------------------------------
// I4. A session MCP record with target "on" but an empty active list never
//     exposed any tool (the server's selection list was empty when it was
//     enabled). Loading such a state keeps it as "not loaded" so the session
//     view cannot claim a load that never happened.
{
  const stateFile = scratch('ts-defaults-mcp-empty-selection.json')
  writeFileSync(stateFile, JSON.stringify({
    version: 13,
    enabled: true,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'on-demand', allowModelState: false },
    presets: {},
    sessions: {
      dead: {
        mode: 'follow',
        tools: {},
        loaded: [],
        compactCount: 0,
        turnCount: 2,
        allowModelState: false,
        snapshot: { preset: 'standard', dynamic: true, policy: {}, unlisted: 'on-demand' },
        appliedDeny: [],
        knownTools: [],
        mcp: {
          comfy: { target: 'on', active: [], offApplied: false },
          demo: { target: 'on', active: null, offApplied: false },
        },
      },
    },
    mcp: { servers: {} },
    stats: { sessions: {} },
    rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    recount: { onStart: false },
  }))
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
  const state = world.stateOf()
  const dead = state.sessions?.dead?.mcp?.comfy
  const all = state.sessions?.dead?.mcp?.demo
  check(
    'a target-on MCP record with no active tools normalizes to not loaded',
    dead?.target === 'off' && dead?.offApplied === true &&
      Array.isArray(dead?.active) && dead.active.length === 0 &&
      all?.target === 'on' && all?.active === null,
    JSON.stringify({ dead, all }),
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

// ---------------------------------------------------------------------------
// N. A deferred removal is promoted to immediate only when the projected
//    result is a signature this session has already sent in the same series.
{
  const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  const setupContext = (world, id, provider, model) => {
    const agent = world.createAgent(id, 'standard')
    world.created(id)
    let headerSeq = 100
    let baselineSeq = 100
    let headerTools = [...agent.ctx.tools.getAll()].sort(byName)
    let history = { tools: [...headerTools], updates: [] }
    let messages = []
    agent.session.requestHeader = () => ({ config: { provider, model }, tools: headerTools })
    agent.session.toolHistory = () => history
    agent.session.deriveMessages = () => messages
    agent.session.readonlyView = () => ({
      getState: key => key === 'toolHistory'
        ? { value: { headers: { seq: headerSeq }, baselineSeq }, meta: { seq: headerSeq, error: false } }
        : undefined,
    })
    const send = async (nextMessages, nextTools, nextHistory) => {
      const options = cacheStub.markAgentLoopRequest({
        provider, model, sessionId: id,
        messages: nextMessages, tools: nextTools, toolHistory: nextHistory,
      })
      const stream = world.handlers['llm/stream'](options, () => (async function* () {
        yield { type: 'text', text: 'test' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })())
      for await (const _chunk of stream) {}
    }
    return {
      agent, send,
      get headerTools () { return headerTools },
      set headerTools (value) { headerTools = value },
      get headerSeq () { return headerSeq },
      set headerSeq (value) { headerSeq = value },
      get baselineSeq () { return baselineSeq },
      set baselineSeq (value) { baselineSeq = value },
      get history () { return history },
      set history (value) { history = value },
      get messages () { return messages },
      set messages (value) { messages = value },
    }
  }

  const stateFile = scratch('ts-seen-immediate.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  const ctxA = setupContext(world, 'SEEN_A', 'seen-test', 'model-a')
  await ctxA.send(ctxA.messages, ctxA.headerTools, ctxA.history)

  const visibleNames = new Set(ctxA.headerTools.map(tool => tool.name))
  const hiddenDef = world.services.tools.getAll().find(tool => !visibleNames.has(tool.name))
  check('seen-immediate fixture has a hidden tool to load', hiddenDef !== undefined, JSON.stringify([...visibleNames]))
  const hiddenName = hiddenDef.name
  let response = await world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'SEEN_A', tools: { [hiddenName]: 'resident' } },
  })
  check(
    'seen-immediate fixture loads the hidden tool as an addition',
    response.status === 200 && !world.denyOf('SEEN_A').includes(hiddenName),
    JSON.stringify({ status: response.status, deny: world.denyOf('SEEN_A') }),
  )
  const beforeLoadCount = ctxA.headerTools.length
  ctxA.headerTools.push(hiddenDef)
  ctxA.headerTools = [...ctxA.headerTools].sort(byName)
  ctxA.messages = [{
    role: 'developer',
    id: 'seen-add-1',
    content: [{ type: 'tool-addition', toolName: hiddenName }],
  }]
  ctxA.history = {
    tools: ctxA.history.tools,
    updates: [{ messageId: 'seen-add-1', additions: [hiddenDef] }],
  }
  ctxA.headerSeq += 1
  await ctxA.send(ctxA.messages, ctxA.headerTools, ctxA.history)

  response = await world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'SEEN_A', tools: { [hiddenName]: 'off' } },
  })
  const viewAfterAuto = await world.view('SEEN_A')
  check(
    'seen removal return promotes the deferred removal to immediate without immediate:true',
    response.status === 200 &&
      world.denyOf('SEEN_A').includes(hiddenName) &&
      !response.body.pendingRemovals.includes(hiddenName) &&
      viewAfterAuto.pendingNextRemovals.includes(hiddenName) &&
      beforeLoadCount + 1 === ctxA.headerTools.length,
    JSON.stringify({
      deny: world.denyOf('SEEN_A'),
      pendingRemovals: response.body.pendingRemovals,
      pendingNextRemovals: response.body.pendingNextRemovals,
      hiddenName,
    }),
  )

  // The same signature seen before a series reset must not authorize the
  // removal in the new series.
  const resetStateFile = scratch('ts-seen-series-reset.json')
  rmSync(resetStateFile, { force: true })
  const resetWorld = makeWorld(resetStateFile)
  mod.apply(resetWorld.ctx, { stateFile: resetStateFile })
  const ctxR = setupContext(resetWorld, 'SEEN_C', 'seen-test', 'model-c')
  await ctxR.send(ctxR.messages, ctxR.headerTools, ctxR.history)
  const resetVisible = new Set(ctxR.headerTools.map(tool => tool.name))
  const resetHidden = resetWorld.services.tools.getAll().find(tool => !resetVisible.has(tool.name))
  await resetWorld.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'SEEN_C', tools: { [resetHidden.name]: 'resident' } },
  })
  ctxR.headerTools.push(resetHidden)
  ctxR.headerTools = [...ctxR.headerTools].sort(byName)
  ctxR.messages = [{
    role: 'developer',
    id: 'seen-reset-add',
    content: [{ type: 'tool-addition', toolName: resetHidden.name }],
  }]
  ctxR.history = { tools: ctxR.history.tools, updates: [{ messageId: 'seen-reset-add', additions: [resetHidden] }] }
  ctxR.headerSeq += 1
  // A new series rebases on the current full declaration; the old S0 exists
  // only in the previous series bucket.
  ctxR.baselineSeq = 300
  ctxR.headerSeq = 300
  ctxR.history = { tools: [...ctxR.headerTools], updates: [] }
  ctxR.messages = []
  await ctxR.send(ctxR.messages, ctxR.headerTools, ctxR.history)
  const resetResponse = await resetWorld.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'SEEN_C', tools: { [resetHidden.name]: 'off' } },
  })
  check(
    'a seen signature from the previous series does not authorize immediate removal',
    resetResponse.status === 200 &&
      !resetWorld.denyOf('SEEN_C').includes(resetHidden.name) &&
      resetResponse.body.pendingRemovals.includes(resetHidden.name),
    JSON.stringify({
      deny: resetWorld.denyOf('SEEN_C'),
      pendingRemovals: resetResponse.body.pendingRemovals,
      name: resetHidden.name,
    }),
  )
}

// ---------------------------------------------------------------------------
// O. An unseen projected result keeps the existing deferred-removal rule.
{
  const stateFile = scratch('ts-seen-unseen.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  const agent = world.createAgent('SEEN_B', 'standard')
  world.created('SEEN_B')
  let headerSeq = 200
  const headerTools = [...agent.ctx.tools.getAll()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const history = { tools: [...headerTools], updates: [] }
  agent.session.requestHeader = () => ({ config: { provider: 'seen-test', model: 'model-b' }, tools: headerTools })
  agent.session.toolHistory = () => history
  agent.session.deriveMessages = () => []
  agent.session.readonlyView = () => ({
    getState: key => key === 'toolHistory'
      ? { value: { headers: { seq: headerSeq }, baselineSeq: 200 }, meta: { seq: headerSeq, error: false } }
      : undefined,
  })
  const options = cacheStub.markAgentLoopRequest({
    provider: 'seen-test', model: 'model-b', sessionId: 'SEEN_B',
    messages: [], tools: headerTools, toolHistory: history,
  })
  const stream = world.handlers['llm/stream'](options, () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  for await (const _chunk of stream) {}

  const target = headerTools.find(tool => tool.name === 'pwsh') ?? headerTools.find(tool => !['read', 'tools_manager'].includes(tool.name))
  check('seen-unseen fixture has an editable loaded tool', target !== undefined, JSON.stringify(headerTools.map(tool => tool.name)))
  const response = await world.invoke('/plugins/dsh-tools-limit/apply', {
    method: 'POST',
    body: { session: 'SEEN_B', tools: { [target.name]: 'off' } },
  })
  check(
    'an unseen removal candidate stays pending until compaction',
    response.status === 200 &&
      !world.denyOf('SEEN_B').includes(target.name) &&
      response.body.pendingRemovals.includes(target.name),
    JSON.stringify({
      target: target.name,
      deny: world.denyOf('SEEN_B'),
      pendingRemovals: response.body.pendingRemovals,
    }),
  )
}

// ---------------------------------------------------------------------------
// 0.7.11: profile-isolated state, legacy migration, corrupt-file protection.
// ---------------------------------------------------------------------------
{
  const savedEnv = snapshotEnv()
  const home = scratch('state-home')
  const fakeUser = scratch('state-user')
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'profile-one'
  delete process.env.DSH_PROFILE_DIR
  process.env.USERPROFILE = fakeUser
  process.env.HOME = fakeUser
  const stateFile = join(home, 'storages', 'dsh-tools-limit', 'profile-one', 'state.json')
  writeStateWith(stateFile, {
    defaults: { unlisted: 'off', allowModelState: false },
    presets: { standard: { web_search: 'off' } },
  })
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, {})
    const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
    check(
      'default state path uses DSH_HOME and the active profile',
      overview.defaults?.unlisted === 'off' && overview.presets?.standard?.web_search === 'off',
      JSON.stringify({ defaults: overview.defaults, presets: overview.presets }),
    )
    check(
      'the profile state path is not treated as a legacy migration',
      world.logs.every(line => !line.includes('migrated legacy state')),
      JSON.stringify(world.logs),
    )
  } finally {
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

{
  const savedEnv = snapshotEnv()
  const savedCwd = process.cwd()
  const home = scratch('cwd-home')
  const profileDir = join(home, 'profiles', 'cwd-profile')
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-cwd-profile',
    private: true,
    dsh: { profile: { bundles: [] } },
  }))
  delete process.env.DSH_HOME
  delete process.env.DSH_PROFILE
  delete process.env.DSH_PROFILE_DIR
  process.env.USERPROFILE = scratch('cwd-user')
  process.env.HOME = scratch('cwd-user')
  const stateFile = join(home, 'storages', 'dsh-tools-limit', 'cwd-profile', 'state.json')
  writeStateWith(stateFile, { defaults: { unlisted: 'off', allowModelState: false } })
  process.chdir(profileDir)
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, {})
    const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
    check(
      'a profile launched without env vars is detected from the host working directory',
      overview.defaults?.unlisted === 'off',
      JSON.stringify({ cwd: process.cwd(), defaults: overview.defaults, logs: world.logs }),
    )
  } finally {
    await world.dispose()
    process.chdir(savedCwd)
    restoreEnv(savedEnv)
  }
}

{
  const savedEnv = snapshotEnv()
  const home = scratch('migrate-home')
  const fakeUser = scratch('migrate-user')
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'migrated'
  delete process.env.DSH_PROFILE_DIR
  process.env.USERPROFILE = fakeUser
  process.env.HOME = fakeUser
  const legacyFile = join(fakeUser, '.dsh', 'dsh-tools-limit', 'state.json')
  writeStateWith(legacyFile, {
    defaults: { unlisted: 'resident', allowModelState: false },
    presets: { standard: { web_search: 'resident' } },
  })
  const stateFile = join(home, 'storages', 'dsh-tools-limit', 'migrated', 'state.json')
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, {})
    const migrated = JSON.parse(readFileSync(stateFile, 'utf8'))
    check(
      'legacy shared state migrates into the profile path',
      migrated.defaults?.unlisted === 'resident' && migrated.presets?.standard?.web_search === 'resident',
      JSON.stringify({ defaults: migrated.defaults, presets: migrated.presets }),
    )
    check('migration keeps the legacy file', existsSync(legacyFile), legacyFile)
    check(
      'migration is logged',
      world.logs.some(line => line.includes('migrated legacy state')),
      JSON.stringify(world.logs),
    )
  } finally {
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

{
  const savedEnv = snapshotEnv()
  process.env.DSH_HOME = scratch('corrupt-home')
  process.env.DSH_PROFILE = 'corrupt'
  delete process.env.DSH_PROFILE_DIR
  const stateFile = scratch('ts-corrupt.json')
  writeFileSync(stateFile, '{"version": 13, broken')
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, { stateFile })
    const backups = readdirSync(scratchRoot).filter(name => name.startsWith('ts-corrupt.json.corrupt-'))
    check(
      'an invalid state file is preserved as a corrupt backup',
      backups.length === 1 && readFileSync(scratch(backups[0]), 'utf8') === '{"version": 13, broken',
      JSON.stringify(backups),
    )
    check(
      'the corrupt state is reported and the original path is free for a fresh save',
      world.logs.some(line => line.includes('invalid file preserved')) && !existsSync(stateFile),
      JSON.stringify(world.logs),
    )
    await world.dispose()
    const fresh = JSON.parse(readFileSync(stateFile, 'utf8'))
    check(
      'a fresh state is written after quarantining the invalid file',
      fresh.version === 13 && fresh.enabled === true,
      JSON.stringify({ version: fresh.version, enabled: fresh.enabled }),
    )
  } finally {
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

// ---------------------------------------------------------------------------
// 0.7.11: recount follows DSH_HOME, handles formats, and yields to the loop.
// ---------------------------------------------------------------------------
{
  const savedEnv = snapshotEnv()
  const home = scratch('recount-home')
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'recount'
  delete process.env.DSH_PROFILE_DIR
  const workspace = join(home, 'sessions', 'workspace-one')
  const frame = events => zlib.zstdCompressSync(
    Buffer.from(`${events.map(event => JSON.stringify(event)).join('\n')}\n`),
  )

  const dirA = join(workspace, 'S-A')
  mkdirSync(dirA, { recursive: true })
  writeFileSync(join(dirA, 'session.v4.jsonl.zstd'), Buffer.concat([
    frame([
      { type: 'tool/call', data: { name: 'read' }, time: 1000 },
      { type: 'tool/call', data: { name: 'read' }, time: 1100 },
      { type: 'turn/end', time: 1200 },
    ]),
    frame([
      { type: 'tool/call', data: { name: 'pwsh' }, time: 1300 },
      { type: 'compaction/end', data: {}, time: 1400 },
    ]),
  ]))

  const dirB = join(workspace, 'S-B')
  mkdirSync(dirB, { recursive: true })
  writeFileSync(join(dirB, 'session.v4.jsonl.zstd'), frame([
    { type: 'tool/call', data: { name: 'stale_read' }, time: 1900 },
  ]))
  writeFileSync(join(dirB, 'session.v5.jsonl'), `${[
    { type: 'tool/call', data: { name: 'grep' }, time: 2000 },
    { type: 'turn/end', time: 2100 },
  ].map(event => JSON.stringify(event)).join('\n')}\n`)

  const dirC = join(workspace, 'S-C')
  mkdirSync(dirC, { recursive: true })
  writeFileSync(join(dirC, 'session.v4.jsonl'), `${[
    { type: 'tool/call', data: { name: 'web_search' }, time: 3000 },
    { type: 'compaction/end', data: { error: 'failed' }, time: 3100 },
  ].map(event => JSON.stringify(event)).join('\n')}\n`)

  const stateFile = scratch('recount-state.json')
  writeStateWith(stateFile, {
    sessions: {
      'S-A': { turnCount: 0, compactCount: 0 },
      'S-B': { turnCount: 0, compactCount: 0 },
      'S-C': { turnCount: 0, compactCount: 0 },
    },
    stats: { sessions: {} },
  })
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, { stateFile })
    const response = await world.invoke('/plugins/dsh-tools-limit/recount', {
      method: 'POST',
      body: { scope: 'all' },
    })
    const state = world.stateOf()
    check(
      'recount scans the DSH_HOME session tree and picks the newest log format',
      response.status === 200 &&
        response.body?.ok === true &&
        response.body.recount.sessions === 3 &&
        response.body.recount.logs === 3 &&
        response.body.recount.calls === 5 &&
        response.body.recount.compactions === 1,
      JSON.stringify(response.body),
    )
    check(
      'recount merges multi-frame zstd, uncompressed jsonl and newer versions',
      state.stats?.sessions?.['S-A']?.tools?.read?.calls === 2 &&
        state.stats.sessions['S-A']?.tools?.pwsh?.calls === 1 &&
        state.stats.sessions['S-B']?.tools?.grep?.calls === 1 &&
        state.stats.sessions['S-B']?.tools?.stale_read === undefined &&
        state.stats.sessions['S-C']?.tools?.web_search?.calls === 1,
      JSON.stringify(state.stats),
    )
    check(
      'recount rebuilds compactCount and turnCount',
      state.sessions?.['S-A']?.compactCount === 1 &&
        state.sessions['S-A']?.turnCount === 1 &&
        state.sessions['S-B']?.turnCount === 1 &&
        state.sessions['S-C']?.turnCount === 0,
      JSON.stringify({ A: state.sessions?.['S-A'], B: state.sessions?.['S-B'], C: state.sessions?.['S-C'] }),
    )
  } finally {
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

{
  const savedEnv = snapshotEnv()
  const home = scratch('recount-live-home')
  process.env.DSH_HOME = home
  process.env.DSH_PROFILE = 'recount-live'
  delete process.env.DSH_PROFILE_DIR
  const sessionDir = join(home, 'sessions', 'workspace-live', 'S-LIVE')
  mkdirSync(sessionDir, { recursive: true })
  const frames = []
  let scannedCalls = 0
  let scannedSeq = 0
  let lastScannedTime = 0
  for (let frameIndex = 0; frameIndex < 600; frameIndex += 1) {
    const events = []
    for (let offset = 0; offset < 20; offset += 1) {
      const time = 1000 + frameIndex * 20 + offset
      events.push({
        type: 'tool/call',
        seq: scannedSeq,
        data: { name: 'scan_tool' },
        time,
      })
      scannedSeq += 1
      scannedCalls += 1
      lastScannedTime = time
    }
    frames.push(zlib.zstdCompressSync(Buffer.from(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)))
  }
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), Buffer.concat(frames))
  const stateFile = scratch('recount-live-state.json')
  writeStateWith(stateFile, {
    sessions: { 'S-LIVE': { turnCount: 0, compactCount: 0 } },
    stats: { sessions: {} },
  })
  const world = makeWorld(stateFile)
  try {
    mod.apply(world.ctx, { stateFile })
    const pending = world.invoke('/plugins/dsh-tools-limit/recount', {
      method: 'POST',
      body: { scope: 'all' },
    }).then(res => ({ kind: 'recount', res }))
    const timer = new Promise(resolve => setTimeout(() => resolve({ kind: 'timer' }), 5))
    const winner = await Promise.race([pending, timer])
    if (winner.kind === 'timer') {
      world.emit('session/event', 'S-LIVE', {
        type: 'tool/call',
        seq: scannedSeq,
        time: lastScannedTime,
        data: { name: 'scan_tool' },
      })
      world.emit('session/event', 'S-LIVE', {
        type: 'tool/call',
        seq: scannedSeq + 1,
        time: lastScannedTime,
        data: { name: 'live_tool' },
      })
    }
    const result = await pending
    const state = world.stateOf()
    check(
      'async recount yields to the event loop before it finishes',
      winner.kind === 'timer',
      JSON.stringify({ winner: winner.kind, ms: result.res?.body?.recount?.ms }),
    )
    check(
      'live tool calls during a recount are merged by sequence even at the same millisecond',
      result.res?.body?.ok === true &&
        result.res.body.recount.calls === scannedCalls + 2 &&
        state.stats?.sessions?.['S-LIVE']?.tools?.scan_tool?.calls === scannedCalls + 1 &&
        state.stats.sessions['S-LIVE']?.tools?.live_tool?.calls === 1,
      JSON.stringify({
        recount: result.res?.body?.recount,
        scannedCalls,
        tools: state.stats?.sessions?.['S-LIVE']?.tools,
      }),
    )
  } finally {
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

// ---------------------------------------------------------------------------
// 0.7.11: unload releases the save and route-retry timers; the old startup
// recount timer is intentionally gone.
// ---------------------------------------------------------------------------
{
  const savedEnv = snapshotEnv()
  process.env.DSH_HOME = scratch('timer-home')
  process.env.DSH_PROFILE = 'timer-profile'
  delete process.env.DSH_PROFILE_DIR
  const stateFile = scratch('timer-state.json')
  writeStateWith(stateFile, {
    recount: { scope: 'all', rebuildCompactCount: true, onStart: true },
  })
  const world = makeWorld(stateFile, [], { webServer: false })

  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const originalSetInterval = globalThis.setInterval
  const originalClearInterval = globalThis.clearInterval
  const active = new Map()
  globalThis.setTimeout = (fn, ms, ...args) => {
    let handle
    handle = originalSetTimeout(() => {
      active.delete(handle)
      fn(...args)
    }, ms)
    active.set(handle, { kind: 'timeout', ms })
    return handle
  }
  globalThis.clearTimeout = (handle) => {
    active.delete(handle)
    return originalClearTimeout(handle)
  }
  globalThis.setInterval = (fn, ms, ...args) => {
    const handle = originalSetInterval(fn, ms, ...args)
    active.set(handle, { kind: 'interval', ms })
    return handle
  }
  globalThis.clearInterval = (handle) => {
    active.delete(handle)
    return originalClearInterval(handle)
  }
  try {
    mod.apply(world.ctx, { stateFile })
    world.emit('session/event', 'timer-session', {
      type: 'tool/call',
      time: Date.now(),
      data: { name: 'timer_tool' },
    })
    const before = [...active.values()]
    check(
      'save and route retry timers are pending before unload; startup recount is not scheduled',
      before.some(timer => timer.kind === 'timeout' && timer.ms === 3000) &&
        !before.some(timer => timer.kind === 'timeout' && timer.ms === 1500) &&
        before.some(timer => timer.kind === 'interval' && timer.ms === 500),
      JSON.stringify(before),
    )
    await world.dispose()
    check(
      'unload clears every timer created by the plugin',
      active.size === 0,
      JSON.stringify([...active.values()]),
    )
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.clearTimeout = originalClearTimeout
    globalThis.setInterval = originalSetInterval
    globalThis.clearInterval = originalClearInterval
    await world.dispose()
    restoreEnv(savedEnv)
  }
}

// ---------------------------------------------------------------------------
// P. Managed MCP tools still present in the latest request header stay visible
//    as read-only residue. Their pending removal must not disappear with the
//    adjustable tool list; once the header drops them they clear normally.
// ---------------------------------------------------------------------------
{
  const alphaNames = ['mcp__alpha__one', 'mcp__alpha__two']
  const stateFile = scratch('ts-mcp-residual.json')
  writeStateWith(stateFile, {
    enabled: false,
    dynamic: { default: true, presets: {} },
    defaults: { unlisted: 'resident', allowModelState: false },
    presets: {},
    sessions: {},
    mcp: {
      servers: {
        alpha: {
          managed: true,
          selected: null,
          autoLoad: false,
          autoStopMinutes: 0,
          tools: {},
          knownTools: [...alphaNames],
        },
      },
    },
  })
  const world = makeWorld(stateFile, [], {
    defs: alphaNames.map(name => ({ name, description: `alpha ${name}` })),
  })
  mod.apply(world.ctx, { stateFile })
  try {
    const agent = world.createAgent('MCP_RESIDUAL', 'standard')
    agent.session.requestHeader = () => ({ tools: alphaNames.map(name => ({ name })) })
    world.created('MCP_RESIDUAL')
    await world.invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST',
      body: { enabled: true },
    })
    const view = await world.view('MCP_RESIDUAL')
    const residue = view.residualTools ?? []
    check(
      'managed MCP tools still in the request header appear as read-only residue and pending removals',
      alphaNames.every(name =>
        residue.some(entry => entry.name === name && entry.serverHidden === true
          && entry.inContext === true && entry.pendingHide === true)
        && view.pendingRemovals.includes(name)
        && !view.tools.some(entry => entry.name === name)
        && !world.denyOf('MCP_RESIDUAL').includes(name)),
      JSON.stringify({
        residual: residue.map(entry => ({ name: entry.name, pendingHide: entry.pendingHide })),
        pending: view.pendingRemovals,
        tools: view.tools.map(entry => entry.name),
        deny: world.denyOf('MCP_RESIDUAL'),
      }),
    )

    const immediate = await world.invoke('/plugins/dsh-tools-limit/apply', {
      method: 'POST',
      body: { session: 'MCP_RESIDUAL', immediate: true },
    })
    const immediateView = immediate.body
    check(
      'immediate apply removes header-resident managed MCP residue and reports next-send removal',
      alphaNames.every(name =>
        immediateView.pendingNextRemovals.includes(name)
        && immediateView.residualTools.some(entry => entry.name === name
          && entry.pendingHide !== true && entry.pendingNextRemove === true)
        && world.denyOf('MCP_RESIDUAL').includes(name)),
      JSON.stringify({
        residual: immediateView.residualTools,
        pendingNext: immediateView.pendingNextRemovals,
        deny: world.denyOf('MCP_RESIDUAL'),
      }),
    )

    agent.session.requestHeader = () => ({ tools: [] })
    await world.invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST',
      body: { enabled: true },
    })
    const cleared = await world.view('MCP_RESIDUAL')
    check(
      'header-resident managed MCP residue clears once the request header drops it',
      (cleared.residualTools ?? []).length === 0 &&
        cleared.pendingRemovals.length === 0 &&
        alphaNames.every(name => world.denyOf('MCP_RESIDUAL').includes(name)),
      JSON.stringify({
        residual: cleared.residualTools,
        pending: cleared.pendingRemovals,
        deny: world.denyOf('MCP_RESIDUAL'),
      }),
    )
  } finally {
    await world.dispose()
  }
}

// X. live_compact_context is resident by default but explicit overrides still win.
{
  const stateFile = scratch('ts-defaults-live-compact.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile, [], {
    defs: [{ name: 'live_compact_context', description: 'compact the context' }],
  })
  mod.apply(world.ctx, { stateFile })
  try {
    world.createAgent('LCC', 'standard')
    world.created('LCC')
    const view = await world.view('LCC')
    const tool = world.toolOf(view, 'live_compact_context')
    check(
      'live_compact_context defaults resident despite the outside on-demand default',
      view.managed === true && tool?.native === false && tool?.state === 'resident' &&
        tool?.residentByDefault === true && !world.denyOf('LCC').includes('live_compact_context') &&
        world.toolOf(view, 'web_fetch')?.state === 'on-demand',
      JSON.stringify({ tool, deny: world.denyOf('LCC'), fetch: world.toolOf(view, 'web_fetch')?.state }),
    )
    const overview = (await world.invoke('/plugins/dsh-tools-limit/overview')).body
    check(
      'overview marks live_compact_context as resident by default',
      overview.tools?.find(entry => entry.name === 'live_compact_context')?.residentByDefault === true,
      JSON.stringify(overview.tools?.find(entry => entry.name === 'live_compact_context')),
    )
    await world.invoke('/plugins/dsh-tools-limit/settings', {
      method: 'POST',
      body: { preset: 'standard', tools: { live_compact_context: 'on-demand' } },
    })
    world.createAgent('LCC2', 'standard')
    world.created('LCC2')
    const overridden = await world.view('LCC2')
    check(
      'explicit on-demand override still wins over the built-in default',
      world.toolOf(overridden, 'live_compact_context')?.state === 'on-demand' &&
        world.denyOf('LCC2').includes('live_compact_context'),
      JSON.stringify({ tool: world.toolOf(overridden, 'live_compact_context'), deny: world.denyOf('LCC2') }),
    )
  } finally {
    await world.dispose()
  }
}

// CUA tools are attributed to the 0.4.1-alpha.1 provider package.
{
  const stateFile = scratch('ts-defaults-cua-source.json')
  rmSync(stateFile, { force: true })
  const world = makeWorld(stateFile, [], {
    defs: [{ name: 'cua_run_code', description: 'CUA program tool' }],
    presetNatives: { standard: ['cua_run_code'] },
  })
  mod.apply(world.ctx, { stateFile })
  world.createAgent('CUA_STD', 'standard')
  world.created('CUA_STD')
  const view = await world.view('CUA_STD')
  const tool = world.toolOf(view, 'cua_run_code')
  check(
    'CUA tools attribute to @deepseek-ai/dsh-tool-cua',
    tool?.source === '@deepseek-ai/dsh-tool-cua' && tool?.official === true,
    JSON.stringify(tool),
  )
  await world.dispose()
}

// Y. Reserved object-prototype keys in a persisted state are dropped instead
// of becoming own entries or prototypes of Toolbox's name-keyed maps.
{
  const stateFile = scratch('ts-defaults-reserved-keys.json')
  const reserved = JSON.parse('{"__proto__": {"managed": false, "read": "off"}, "constructor": {"managed": true}, "toString": {"managed": true}}')
  writeStateWith(stateFile, {
    presets: reserved,
    dynamic: { default: true, presets: reserved },
    mcp: { servers: reserved },
    sessions: reserved,
    stats: { sessions: reserved },
    sources: reserved,
    suggestions: reserved,
  })
  const world = makeWorld(stateFile)
  const before = Object.prototype.managed
  mod.apply(world.ctx, { stateFile })
  try {
    await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
    const state = world.stateOf()
    const maps = [
      state.presets,
      state.dynamic?.presets,
      state.mcp?.servers,
      state.sessions,
      state.stats?.sessions,
      state.sources,
      state.suggestions,
    ]
    check(
      'persisted reserved names are dropped without polluting Object.prototype',
      before === undefined && Object.prototype.managed === undefined &&
        maps.every(map => map === undefined ||
          ['__proto__', 'constructor', 'toString'].every(key => !Object.hasOwn(map, key))),
      JSON.stringify({
        managed: Object.prototype.managed,
        presets: state.presets,
        servers: state.mcp?.servers,
        sessions: Object.keys(state.sessions ?? {}),
      }),
    )
  } finally {
    await world.dispose()
  }
}

// Z. Persisted rule values outside the editable bounds are normalized on load
// instead of making statistics views throw.
{
  const stateFile = scratch('ts-defaults-rules.json')
  writeStateWith(stateFile, {
    rules: { mode: 'bogus', n: -1, turnN: 'many', minCalls: 0, windowDays: 1000000000000, idleDays: null },
  })
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  try {
    const overview = await world.invoke('/plugins/dsh-tools-limit/overview')
    await world.invoke('/plugins/dsh-tools-limit/settings', { method: 'POST', body: {} })
    const rules = world.stateOf().rules
    check(
      'persisted invalid rules are normalized to safe defaults',
      overview.status === 200 && JSON.stringify(overview.body?.rules) === JSON.stringify(rules) &&
        rules.mode === 'suggest' && rules.n === 3 && rules.turnN === 0 &&
        rules.minCalls === 5 && rules.windowDays === 7 && rules.idleDays === 30,
      JSON.stringify({ status: overview.status, rules }),
    )
  } finally {
    await world.dispose()
  }
}

// Z2. A UTF-8 BOM prefix is accepted instead of being treated as corrupt JSON.
{
  const stateFile = scratch('ts-defaults-bom.json')
  writeFileSync(stateFile, '\uFEFF' + JSON.stringify({
    version: 13,
    enabled: true,
    rules: { mode: 'off', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
    sessions: {},
    stats: { sessions: {} },
  }))
  const world = makeWorld(stateFile)
  mod.apply(world.ctx, { stateFile })
  try {
    const overview = await world.invoke('/plugins/dsh-tools-limit/overview')
    check(
      'a state file with a UTF-8 BOM loads normally',
      overview.status === 200 && overview.body?.ok === true && overview.body?.enabled === true &&
        overview.body?.rules?.mode === 'off',
      JSON.stringify({ status: overview.status, body: overview.body?.rules }),
    )
  } finally {
    await world.dispose()
  }
}

// Z3. A stored custom snapshot without a policy map must not crash a view.
{
  const stateFile = scratch('ts-defaults-bad-snapshot.json')
  writeStateWith(stateFile, {
    sessions: {
      BAD: {
        mode: 'custom',
        tools: null,
        snapshot: { preset: 'standard', dynamic: true, unlisted: 'resident' },
        mcp: {},
        allowModelState: false,
        turnCount: 0,
      },
    },
    stats: { sessions: {} },
  })
  const world = makeWorld(stateFile, [['BAD', 'standard']])
  mod.apply(world.ctx, { stateFile })
  try {
    const response = await world.invoke('/plugins/dsh-tools-limit/state.json', {
      url: '/plugins/dsh-tools-limit/state.json?session=BAD',
    })
    check(
      'a malformed stored snapshot does not crash a session view',
      response.status === 200 && response.body?.ok === true,
      JSON.stringify({ status: response.status, body: response.body?.error }),
    )
  } finally {
    await world.dispose()
  }
}

const failed = results.filter(item => !item.pass)
for (const item of results) console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.label}${item.pass ? '' : `  -> ${item.detail}`}`)
console.log(`\n${results.length - failed.length}/${results.length} passed`)
if (failed.length > 0) process.exitCode = 1
rmSync(scratchRoot, { recursive: true, force: true })
