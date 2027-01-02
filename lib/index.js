import {
  closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { readFile as readFileAsync } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { scopeOf, scopeParentOf } from '@deepseek-ai/dsh-scope'
import { isAgentLoopRequest, projectToolUpdates } from '@deepseek-ai/dsh-llm'
import { installMcpPauseCompat, uninstallMcpPauseCompat } from './mcp-pause-compat.js'
import { pluginDshHome, profileContextOf, resolveStatePaths } from './state-paths.js'
import { decodeZstdFrames } from './zstd-frames.js'

export const name = 'dsh-tools-limit'
const SELF_PACKAGE = name

/**
 * Tool Manager (host half).
 *
 * - Policy: per-preset defaults + per-session overrides, persisted in
 *   `<DSH_HOME>/storages/dsh-tools-limit/<profile>/state.json`.
 * - Tools whose definition carries `guidance` change the system prompt when
 *   they appear or disappear, so they are pinned resident and never managed.
 * - Tools whose preset composition provides them ("inside the preset") default
 *   to resident; tools inherited from global plugins ("outside") use the
 *   global `unlisted` default. By default that default is on-demand, with
 *   dynamic mode on so it takes effect.
 * - `chat` and `minimal` are special presets: they are never listed or
 *   configured, and their sessions are left as if this plugin were absent.
 *   PTC-derived presets (including `ptc` itself) apply their preset before the
 *   first request, then stay managed only while the route supports in-history
 *   system prompt updates.
 * - Settings are a target; the latest committed request header is what the
 *   model actually has loaded. Additions are applied to the tool surface at
 *   once and enter the context on the next send. Entering Toolbox management
 *   (install/load/enable, re-enabling, or a session entering dynamic mode) first
 *   reconciles against that current header, so a conversation's existing tools
 *   are never removed immediately. A removal is immediate when the tool is not
 *   in that header (or after a successful compaction starts a new series);
 *   otherwise it waits for the next successful compaction unless immediate
 *   execution is explicitly requested. Disabled tools that are still in the
 *   header are denied from `tools/pre-execute`, before any approval prompt; a
 *   `tools.guard()` remains as the monotonic final backstop. The session panel
 *   compares those two layers and only shows a pending state while they differ.
 */
/**
 * Host plugin configuration only selects where Toolbox persists its state.
 * The on/off switch is `state.enabled`, written by the Toolbox settings route;
 * a Config `enabled` field would be a second, inert switch.
 */
export const Config = z.object({
  stateFile: z.string().default(''),
})

const DEFAULTS = {
  version: 13,
  enabled: true,
  // Dynamic mode is on so the outside-preset default (on-demand) takes effect;
  // preset-native tools remain resident unless explicitly overridden.
  dynamic: { default: true, presets: {} },
  defaults: { unlisted: 'on-demand', allowModelState: false },
  presets: {},
  sessions: {},
  // Toolbox's MCP layer. `servers` holds the per-server management settings;
  // actual server connections and their entries stay owned by `mcpManager`.
  mcp: { servers: {} },
  // Per-session rows are the source of truth: `tools` = calls/lastAt,
  // `days` = per-day buckets. `totals`/`days` under stats are derived caches.
  stats: { sessions: {} },
  // n = every N successful compactions; turnN = every N completed turns.
  // Either interval can be 0 to disable that trigger.
  rules: { mode: 'suggest', n: 3, turnN: 0, minCalls: 5, windowDays: 7, idleDays: 30 },
  recount: { scope: 'all', rebuildCompactCount: true },
  lastRecount: null,
  suggestions: {},
  /** Best-effort tool -> source package attribution, learned at runtime. */
  sources: {},
  audits: [],
}

const RULE_MAX_COUNT = 1000000000
const RULE_MAX_DAYS = 365000

function isRuleInteger(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

/** Coerce persisted rule values into the shape the UI can edit and the stats scan can safely use. */
function normalizeRules(input) {
  const source = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const mode = source.mode === 'off' ? 'off' : 'suggest'
  let n = isRuleInteger(source.n, 0, RULE_MAX_COUNT) ? source.n : DEFAULTS.rules.n
  let turnN = isRuleInteger(source.turnN, 0, RULE_MAX_COUNT) ? source.turnN : DEFAULTS.rules.turnN
  if (n === 0 && turnN === 0) {
    n = DEFAULTS.rules.n
    turnN = DEFAULTS.rules.turnN
  }
  return {
    mode,
    n,
    turnN,
    minCalls: isRuleInteger(source.minCalls, 1, RULE_MAX_COUNT) ? source.minCalls : DEFAULTS.rules.minCalls,
    windowDays: isRuleInteger(source.windowDays, 1, RULE_MAX_DAYS) ? source.windowDays : DEFAULTS.rules.windowDays,
    idleDays: isRuleInteger(source.idleDays, 1, RULE_MAX_DAYS) ? source.idleDays : DEFAULTS.rules.idleDays,
  }
}

/** Validate a partial /settings rules patch before any part of it is mutated. */
function validateRulesPatch(input, current) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, error: 'rules must be a JSON object' }
  }
  const next = { ...normalizeRules(current) }
  if (Object.hasOwn(input, 'mode')) {
    if (input.mode !== 'off' && input.mode !== 'suggest') {
      return { ok: false, error: 'rules.mode must be "off" or "suggest"' }
    }
    next.mode = input.mode
  }
  const fields = [
    ['n', 0, RULE_MAX_COUNT],
    ['turnN', 0, RULE_MAX_COUNT],
    ['minCalls', 1, RULE_MAX_COUNT],
    ['windowDays', 1, RULE_MAX_DAYS],
    ['idleDays', 1, RULE_MAX_DAYS],
  ]
  for (const [name, min, max] of fields) {
    if (!Object.hasOwn(input, name)) continue
    if (!isRuleInteger(input[name], min, max)) {
      return { ok: false, error: `rules.${name} must be an integer between ${min} and ${max}` }
    }
    next[name] = input[name]
  }
  if (next.n === 0 && next.turnN === 0) {
    return { ok: false, error: 'rules must keep at least one of n or turnN above zero' }
  }
  return { ok: true, rules: next }
}

/**
 * Presets left to their own tool design unless the PTC gate explicitly opens.
 * PTC-derived runtime presets are recognised by composition, not by this set.
 */
const EXCLUDED_PRESETS = new Set(['chat', 'minimal'])
/** Presets that must stay unmanaged unless the PTC gate explicitly opens. */
const ALWAYS_UNMANAGED_PRESETS = new Set(['chat', 'minimal', 'ptc'])
/**
 * State maps are plain objects keyed by names supplied outside Toolbox
 * (presets, MCP servers, tools). A key inherited from Object.prototype would
 * read or write that prototype member instead of an own entry, so Toolbox
 * rejects and drops such names at its API and state boundaries.
 */
const RESERVED_MAP_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  ...Object.getOwnPropertyNames(Object.prototype),
])
const isReservedMapKey = (name) => typeof name === 'string' && RESERVED_MAP_KEYS.has(name)
/**
 * A PTC preset is recognised by its composition, not by its id: third-party
 * presets such as dsh-ops' `ops-ptc` reuse the host's PTC root. The old
 * executor module name is kept for compatibility with older DSH bundles.
 */
const PTC_ROOT_MODULES = new Set([
  '@deepseek-ai/dsh-tool-registry-ptc',
  '@deepseek-ai/dsh-tool-executor-ptc',
])
/** The only entry a PTC root exposes to the model; never a binding/deny name. */
const PTC_ENTRY = 'run_code'
/**
 * One model tool-call request. PTC bindings never emit `tool/call`; their
 * pre-dispatch marker `tool/ptc-dispatch-start` pairs one-to-one with the
 * settled `tool/ptc-dispatch`, which is ignored here so a binding counts once.
 * The PTC root `run_code` only orchestrates those bindings, so its own request
 * is excluded to avoid counting the same work twice.
 */
const TOOL_REQUEST_EVENTS = new Set(['tool/call', 'tool/ptc-dispatch-start'])
const compositionHasPtcRoot = (row) => Array.isArray(row?.modules)
  && row.modules.some(module => PTC_ROOT_MODULES.has(module?.moduleName))

/**
 * Resolve one tool definition for a scope across host API generations.
 * DSH 0.3 exposed the private `tools.registered(name, scope)`; DSH 0.4 renamed
 * it to the public `tools.getRegistration(name, scope)` with identical
 * semantics. Both return the visible ToolDefinition (restricted tools read as
 * absent), which is what PTC binding catalogs need for guidance/description.
 */
const toolDefinitionOf = (tools, name, scope) => {
  if (tools === undefined || tools === null) return undefined
  const lookup = typeof tools.getRegistration === 'function'
    ? tools.getRegistration
    : typeof tools.registered === 'function'
      ? tools.registered
      : null
  if (lookup === null) return undefined
  return lookup.call(tools, name, scope)
}
/**
 * Whether one named tool is visible to a scope after restrictions. Prefer the
 * public `tools.visible(scope)` map; fall back to a registration lookup when
 * the host or a test double lacks it.
 */
const toolVisibleInScope = (tools, name, scope) => {
  if (scope === undefined) return false
  if (tools !== undefined && tools !== null && typeof tools.visible === 'function') {
    try {
      const visible = tools.visible(scope)
      if (visible !== null && visible !== undefined && typeof visible.has === 'function') {
        return visible.has(name)
      }
    } catch {}
  }
  return toolDefinitionOf(tools, name, scope) !== undefined
}
/**
 * Binding names a PTC root actually offers to one scope. The root includes
 * `tools.visible(scope)`, so that is the real binding surface (after scoped
 * restrictions). It is narrower than `tools.names(scope).known`, which also
 * lists entries of per-Agent registries (document, plan-mode, agent-team
 * tools) that were never added to this Agent and are therefore not bindings.
 * Returns null when the host has no `visible()` (older hosts, test doubles).
 */
const ptcVisibleBindingNames = (tools, scope) => {
  if (tools === undefined || tools === null || scope === undefined) return null
  if (typeof tools.visible !== 'function') return null
  try {
    const visible = tools.visible(scope)
    if (visible === null || visible === undefined || typeof visible.keys !== 'function') return null
    return new Set([...visible.keys()].filter(name => name !== PTC_ENTRY))
  } catch {
    return null
  }
}
const MAX_AUTO_STOP_MINUTES = 10080

/**
 * Tools of the official Timeline plugin (@deepseek-ai/dsh-timeline). Timeline
 * injects reminders and plan updates while it is enabled, so its tools default
 * to resident even though the plugin sits outside the presets' own composition.
 * Explicit preset/session overrides still win.
 */
const TIMELINE_PLUGIN_TOOLS = new Set([
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
])

/**
 * Tools of companion plugins that default to resident even though they sit
 * outside every preset. dsh-live-compact's prompt tells the model to call
 * live_compact_context; the global outside default (on-demand) hid it from the
 * model in dynamic mode. Explicit preset/session overrides still win.
 */
const DEFAULT_RESIDENT_PLUGIN_TOOLS = new Set(['live_compact_context'])

/**
 * Native and PTC discovery entries dsh-ops publishes. The coordination note is
 * model-facing and only useful while one of these is visible alongside
 * `tools_manager`; tools_manager does not manage dsh-ops's own `ops_*` tools.
 */
const OPS_DISCOVERY_TOOL_NAMES = [
  'ops_discover_tools',
  'ops_discover_tool',
  'ops_tool_info',
  'ops_load_sdk',
]
const OPS_COORDINATION_SECTION = 'dsh-tools-limit:ops-coordination'
const OPS_COORDINATION_TEXT = '`tools_manager` manages host, plugin, and MCP tools (resident, on-demand, or off); dsh-ops\'s own `ops_*` capabilities are provided and discovered by dsh-ops, not by `tools_manager`.'

/** Whether a tool is resident by default for every preset and session. */
const isResidentByDefault = (name) => TIMELINE_PLUGIN_TOOLS.has(name) || DEFAULT_RESIDENT_PLUGIN_TOOLS.has(name)

/**
 * Built-in per-preset tool defaults. DSH 0.4.1-alpha.1 makes `ptc` the default
 * agent mode and keeps `standard` as the legacy general coding preset; the
 * built-in Creator preset (`cordis`) was removed. Both `ptc` and `standard`
 * enable plugin_manager when the profile is editable. Because plugin_manager
 * is normally needed only for DSH work, standard defaults it to on-demand;
 * other presets keep the native resident default. Explicit preset/session
 * overrides still win.
 */
const PRESET_TOOL_DEFAULTS = Object.freeze({
  standard: Object.freeze({ plugin_manager: 'on-demand' }),
})

/**
 * Shipped DSH tools (including official experimental packages) and the package
 * that provides them. Generated from the DSH 0.3.0-rc.2 tool catalog plus the
 * official experimental Timeline and CUA tools (0.4.1-alpha.1 serves CUA tools
 * from `@deepseek-ai/dsh-tool-cua`). Tools outside this table are attributed
 * from runtime registrations; any package in the `@deepseek-ai/` namespace is
 * also treated as official.
 */
const OFFICIAL_TOOL_PACKAGES = new Map(Object.entries({
  apply_patch: '@deepseek-ai/dsh-tool-fs',
  ask_user_question: '@deepseek-ai/dsh-tool-ask-user',
  bash: '@deepseek-ai/dsh-tool-bash-persistent',
  change_host: '@deepseek-ai/dsh-tool-exec-host',
  cordis_inspect: '@deepseek-ai/dsh-tool-cordis',
  create_goal: '@deepseek-ai/dsh-tool-goal',
  cua: '@deepseek-ai/dsh-tool-cua',
  cua_run_code: '@deepseek-ai/dsh-tool-cua',
  document_convert: '@deepseek-ai/dsh-tool-document',
  document_recalculate: '@deepseek-ai/dsh-tool-document',
  document_render: '@deepseek-ai/dsh-tool-document',
  edit: '@deepseek-ai/dsh-tool-fs',
  enter_worktree: '@deepseek-ai/dsh-experimental-tool-worktree',
  exit_plan_mode: '@deepseek-ai/dsh-plan-mode',
  exit_worktree: '@deepseek-ai/dsh-experimental-tool-worktree',
  get_goal: '@deepseek-ai/dsh-tool-goal',
  glob: '@deepseek-ai/dsh-tool-fs-search',
  grep: '@deepseek-ai/dsh-tool-fs-search',
  im_history: '@deepseek-ai/dsh-im',
  im_members: '@deepseek-ai/dsh-im',
  im_read: '@deepseek-ai/dsh-im',
  im_read_file: '@deepseek-ai/dsh-im',
  im_read_image: '@deepseek-ai/dsh-im',
  im_reply: '@deepseek-ai/dsh-im',
  im_send: '@deepseek-ai/dsh-im',
  im_send_file: '@deepseek-ai/dsh-im',
  interrupt_agent: '@deepseek-ai/dsh-tool-subagent-control',
  job_kill: '@deepseek-ai/dsh-tool-jobs',
  job_list: '@deepseek-ai/dsh-tool-jobs',
  job_output: '@deepseek-ai/dsh-tool-jobs',
  list_agents: '@deepseek-ai/dsh-tool-subagent-control',
  list_host: '@deepseek-ai/dsh-tool-exec-host',
  list_mcp_resource_templates: '@deepseek-ai/dsh-mcp-resources',
  list_mcp_resources: '@deepseek-ai/dsh-mcp-resources',
  list_session: '@deepseek-ai/dsh-tool-session-list',
  list_subagent_models: '@deepseek-ai/dsh-tool-subagent',
  list_workspace: '@deepseek-ai/dsh-tool-session-list',
  load_workspace_dependencies: '@deepseek-ai/dsh-tool-workspace-dependencies',
  lsp: '@deepseek-ai/dsh-tool-lsp',
  plan: '@deepseek-ai/dsh-plan-mode',
  plugin_manager: '@deepseek-ai/dsh-plugin-manager',
  plugin_market: '@deepseek-ai/dsh-plugin-market',
  present: '@deepseek-ai/dsh-tool-present',
  pwsh: '@deepseek-ai/dsh-tool-pwsh-persistent',
  ralph: '@deepseek-ai/dsh-tool-ralph',
  read: '@deepseek-ai/dsh-tool-fs',
  read_image: '@deepseek-ai/dsh-tool-fs',
  read_mcp_resource: '@deepseek-ai/dsh-mcp-resources',
  run_code: '@deepseek-ai/dsh-tools',
  schedule_create: '@deepseek-ai/dsh-tool-schedule',
  schedule_delete: '@deepseek-ai/dsh-tool-schedule',
  schedule_edit: '@deepseek-ai/dsh-tool-schedule',
  schedule_list: '@deepseek-ai/dsh-tool-schedule',
  schedule_update: '@deepseek-ai/dsh-tool-schedule',
  schedule_view: '@deepseek-ai/dsh-tool-schedule',
  send_message: '@deepseek-ai/dsh-tool-subagent-control',
  session_event_read: '@deepseek-ai/dsh-tool-session-query',
  session_event_search: '@deepseek-ai/dsh-tool-session-query',
  session_event_trace: '@deepseek-ai/dsh-tool-session-query',
  session_search: '@deepseek-ai/dsh-tool-session-query',
  session_send_message: '@deepseek-ai/dsh-tool-session-control',
  session_trace: '@deepseek-ai/dsh-tool-session-query',
  skill: '@deepseek-ai/dsh-tool-skill',
  stagehand_act: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  stagehand_extract: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  stagehand_navigate: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  stagehand_observe: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  stagehand_screenshot: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  stagehand_tabs: '@deepseek-ai/dsh-experimental-browser-use-stagehand-native',
  str_replace_editor: '@deepseek-ai/dsh-tool-str-replace-editor',
  subagent: '@deepseek-ai/dsh-tool-subagent',
  subagent_fork: '@deepseek-ai/dsh-tool-subagent',
  subagent_oar: '@deepseek-ai/dsh-experimental-tool-subagent-oar',
  team_task_create: '@deepseek-ai/dsh-tool-agent-team',
  team_task_get: '@deepseek-ai/dsh-tool-agent-team',
  team_task_list: '@deepseek-ai/dsh-tool-agent-team',
  team_task_update: '@deepseek-ai/dsh-tool-agent-team',
  terminal_close: '@deepseek-ai/dsh-tool-terminal',
  terminal_list: '@deepseek-ai/dsh-tool-terminal',
  terminal_open: '@deepseek-ai/dsh-tool-terminal',
  terminal_read: '@deepseek-ai/dsh-tool-terminal',
  terminal_send: '@deepseek-ai/dsh-tool-terminal',
  terminal_signal: '@deepseek-ai/dsh-tool-terminal',
  timeline_pull: '@deepseek-ai/dsh-timeline',
  timeline_read: '@deepseek-ai/dsh-timeline',
  timeline_reply: '@deepseek-ai/dsh-timeline',
  timeline_tasks: '@deepseek-ai/dsh-timeline',
  timeline_tree: '@deepseek-ai/dsh-timeline',
  todo_write: '@deepseek-ai/dsh-tool-todo',
  update_goal: '@deepseek-ai/dsh-tool-goal',
  user_terminal_list: '@deepseek-ai/dsh-terminal-panel',
  user_terminal_read: '@deepseek-ai/dsh-terminal-panel',
  wait_agent: '@deepseek-ai/dsh-tool-subagent-control',
  web_fetch: '@deepseek-ai/dsh-tool-web',
  web_search: '@deepseek-ai/dsh-tool-web',
  workflow: '@deepseek-ai/dsh-tool-workflow',
  working_directory: '@deepseek-ai/dsh-tool-working-directory',
  write: '@deepseek-ai/dsh-tool-fs',
}))

/** Whether a plugin package belongs to the official DSH namespace. */
function isOfficialSource(source) {
  return typeof source === 'string' && source.startsWith('@deepseek-ai/')
}

/**
 * Official experimental tool source packages whose names do not carry the
 * `dsh-experimental-` prefix. Generated for DSH 0.3.0-rc.2 from the shipped
 * tool catalog and package metadata: packages under `packages/experimental/`,
 * official experimental bundles whose tool package lives elsewhere (the
 * official plugin-market bundle), and the optional Timeline package. Newer
 * `@deepseek-ai/dsh-experimental-*` packages are recognized by prefix.
 */
const OFFICIAL_EXPERIMENTAL_PACKAGES = new Set([
  '@deepseek-ai/dsh-im',
  '@deepseek-ai/dsh-plugin-market',
  '@deepseek-ai/dsh-terminal-panel',
  '@deepseek-ai/dsh-timeline',
  '@deepseek-ai/dsh-tool-exec-host',
  '@deepseek-ai/dsh-tool-ralph',
  '@deepseek-ai/dsh-tool-session-query',
  '@deepseek-ai/dsh-tool-terminal',
])

/** Whether an official source package is an official experimental plugin. */
function isOfficialExperimentalSource(source) {
  if (typeof source !== 'string' || !isOfficialSource(source)) return false
  return source.startsWith('@deepseek-ai/dsh-experimental-') || OFFICIAL_EXPERIMENTAL_PACKAGES.has(source)
}

/** The MCP server behind an `mcp__<server>__<tool>` tool name, if any. */
function mcpSourceOf(toolName) {
  const match = /^mcp__(.+?)__/.exec(toolName)
  return match === null ? null : `mcp:${match[1]}`
}

const PACKAGE_NAME_CACHE = new Map()
/** Framework packages a registration helper may run through; prefer the caller. */
const ATTRIBUTION_INTERNAL_PACKAGES = new Set([
  '@deepseek-ai/cordis',
  '@deepseek-ai/cordis-plugin-loader',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-tools',
])

/** Read the package name that owns one absolute source file, cached by file. */
function packageNameOfFile(file) {
  if (PACKAGE_NAME_CACHE.has(file)) return PACKAGE_NAME_CACHE.get(file)
  let found
  let dir = dirname(file)
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (typeof parsed?.name === 'string' && parsed.name !== '') {
        found = parsed.name
        break
      }
    } catch {
      // Keep walking up.
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  if (PACKAGE_NAME_CACHE.size > 2000) PACKAGE_NAME_CACHE.clear()
  PACKAGE_NAME_CACHE.set(file, found)
  return found
}

/**
 * Attribute one registration to the external package on its call stack.
 * The wrapper calls this before forwarding to the real tools.register, so the
 * stack still contains the plugin that is contributing the tool. A plugin that
 * wraps `register` after this one adds its own package frame above the real
 * caller; `skipExternal` skips that many leading external packages.
 */
function sourceFromStack(stack, selfPackage = SELF_PACKAGE, skipExternal = 0) {
  if (typeof stack !== 'string') return undefined
  let remaining = Number.isInteger(skipExternal) && skipExternal > 0 ? skipExternal : 0
  for (const raw of stack.split('\n').slice(1)) {
    let line = raw.trim()
    if (!line.startsWith('at ')) continue
    line = line.slice(3)
    if (line.startsWith('async ')) line = line.slice(6)
    // Node prints `at fn (location)` or `at location`. Find the matching
    // opening parenthesis for a trailing `)` instead of taking the last `(`:
    // Windows paths such as `Program Files (x86)` contain parentheses too.
    let locationText = line
    if (locationText.endsWith(')')) {
      let depth = 0
      let open = -1
      for (let index = locationText.length - 1; index >= 0; index -= 1) {
        const char = locationText[index]
        if (char === ')') depth += 1
        else if (char === '(') {
          depth -= 1
          if (depth === 0) {
            open = index
            break
          }
        }
      }
      if (open >= 0) locationText = locationText.slice(open + 1, -1)
    }
    const location = /:\d+:\d+$/.exec(locationText)
    if (location === null) continue
    let file = locationText.slice(0, -location[0].length)
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file)
      } catch {
        continue
      }
    } else if (!/^[A-Za-z]:[\\/]/.test(file) && !file.startsWith('/') && !file.startsWith('\\\\')) {
      continue
    }
    const pkg = packageNameOfFile(file)
    if (typeof pkg === 'string' && pkg !== selfPackage && !ATTRIBUTION_INTERNAL_PACKAGES.has(pkg)) {
      if (remaining > 0) {
        remaining -= 1
        continue
      }
      return pkg
    }
  }
  return undefined
}

/**
 * Names a scope contributes itself, excluding everything it inherits.
 * The tools service returns both sets from `names(scope)`; the difference is
 * exactly the preset generation's own composition (its plugin tools).
 */
function ownToolNames(tools, scope) {
  if (tools === undefined || tools === null || typeof tools.names !== 'function') return null
  try {
    const view = tools.names(scope)
    if (view === null || typeof view !== 'object' || view.known === undefined || view.known === null) return null
    const known = view.known instanceof Set ? view.known : new Set(view.known)
    const inherited = view.restrictable instanceof Set
      ? view.restrictable
      : new Set(view.restrictable ?? [])
    const own = new Set()
    for (const name of known) {
      if (typeof name === 'string' && !inherited.has(name)) own.add(name)
    }
    return own
  } catch {
    return null
  }
}

/** Every name a scope knows about, including names it inherits. */
function knownToolNames(tools, scope) {
  if (tools === undefined || tools === null || typeof tools.names !== 'function') return null
  try {
    const view = tools.names(scope)
    if (view === null || typeof view !== 'object' || view.known === undefined || view.known === null) return null
    return view.known instanceof Set ? new Set(view.known) : new Set(view.known)
  } catch {
    return null
  }
}

/** Release an agent-preset scope lease without masking the caller's result. */
async function disposeScopeLease(lease) {
  if (lease === undefined || lease === null) return
  try {
    if (Symbol.asyncDispose !== undefined && typeof lease[Symbol.asyncDispose] === 'function') {
      await lease[Symbol.asyncDispose]()
      return
    }
    if (typeof lease.dispose === 'function') await lease.dispose()
  } catch {
    // Best effort.
  }
}

function normalizeState(parsed) {
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const version = Number.isInteger(parsed.version) ? parsed.version : 4
      const dynamic = { ...DEFAULTS.dynamic, ...(parsed.dynamic ?? {}) }
      const dynamicPresets = { ...(dynamic.presets ?? {}) }
      const presets = { ...(parsed.presets ?? {}) }
      const defaults = { ...DEFAULTS.defaults, ...(parsed.defaults ?? {}) }
      for (const map of [presets, dynamicPresets]) {
        for (const key of Object.keys(map)) {
          if (isReservedMapKey(key)) delete map[key]
        }
      }
      for (const id of EXCLUDED_PRESETS) {
        delete presets[id]
        delete dynamicPresets[id]
      }
      // DSH 0.4.1-alpha.1 removed the built-in `cordis` Creator preset. Drop
      // its stale preset/dynamic overrides; a custom `cordis` preset declared
      // later starts from the current defaults.
      delete presets.cordis
      delete dynamicPresets.cordis
      // v5 changes the default to "as if the plugin were not installed":
      // dynamic mode off for every preset that used to inherit it.
      if (version < 5) dynamic.default = false
      // v6 splits preset-native tools (resident by default) from outside tools
      // (the global `unlisted` default). Its default is on-demand, which needs
      // dynamic mode on. Existing session snapshots stay frozen.
      if (version < 6) {
        dynamic.default = true
        defaults.unlisted = 'on-demand'
      }
      // The PTC root only dispatches bindings and is no longer a counted tool.
      // Drop legacy run_code rows so existing stats match the new rule on load.
      const rows = {}
      for (const [id, row] of Object.entries(parsed?.stats?.sessions ?? {})) {
        if (isReservedMapKey(id)) continue
        if (row === null || typeof row !== 'object') continue
        const tools = {}
        if (row.tools !== null && typeof row.tools === 'object' && !Array.isArray(row.tools)) {
          for (const [name, value] of Object.entries(row.tools)) {
            if (name === PTC_ENTRY || isReservedMapKey(name)) continue
            tools[name] = value
          }
        }
        const days = {}
        for (const [day, bucket] of Object.entries(row.days ?? {})) {
          if (isReservedMapKey(day)) continue
          if (bucket === null || typeof bucket !== 'object' || Array.isArray(bucket)) continue
          const clean = {}
          for (const [name, count] of Object.entries(bucket)) {
            if (name === PTC_ENTRY || isReservedMapKey(name)) continue
            clean[name] = count
          }
          if (Object.keys(clean).length > 0) days[day] = clean
        }
        rows[id] = { tools, days }
      }
      // v3 queued removals become the target policy. Visibility is derived
      // again from the session's applied deny set, so nothing is lost.
      const sessions = {}
      for (const [id, row] of Object.entries(parsed?.sessions ?? {})) {
        if (isReservedMapKey(id)) continue
        if (row === null || typeof row !== 'object') continue
        sessions[id] = row.queue !== null && typeof row.queue === 'object'
          ? { ...row, mode: 'custom', tools: { ...(row.tools ?? {}), ...row.queue } }
          : { ...row }
        delete sessions[id].queue
        sessions[id].allowModelState = sessions[id].allowModelState === true
        sessions[id].turnCount = Number.isInteger(sessions[id].turnCount) && sessions[id].turnCount >= 0
          ? sessions[id].turnCount
          : 0
        if (sessions[id].contextReset !== true) {
          delete sessions[id].contextReset
          delete sessions[id].contextResetHeaderSeq
        } else if (!Number.isInteger(sessions[id].contextResetHeaderSeq) || sessions[id].contextResetHeaderSeq < -1) {
          delete sessions[id].contextResetHeaderSeq
        }
      }
      // v11 remembers which tools each Session has already processed, so a tool
      // first seen from a newly enabled plugin can be hidden immediately. v10
      // had no such baseline; seed an empty set for managed v10 sessions so
      // their next apply reconciles the old pending-hide state once.
      for (const row of Object.values(sessions)) {
        if (row === null || typeof row !== 'object') continue
        if (version === 10) {
          if (!EXCLUDED_PRESETS.has(row.snapshot?.preset)) row.knownTools = []
        } else if (version >= 11) {
          const knownTools = normalizeKnownTools(row.knownTools)
          if (knownTools === undefined) delete row.knownTools
          else row.knownTools = knownTools
        } else {
          delete row.knownTools
        }
      }
      // v7 makes the official Timeline tools default resident. Drop preset
      // overrides that merely repeat that new default; deliberate on-demand/off
      // preset choices, session overrides and frozen session snapshots stay
      // intact. The built-in default is a code-level rule, not a setting.
      if (version < 7) {
        const stripResident = (map) => {
          if (map === null || typeof map !== 'object') return
          for (const name of TIMELINE_PLUGIN_TOOLS) {
            if (!Object.hasOwn(map, name)) continue
            const value = map[name]
            const state = typeof value === 'string' ? value : value?.state
            if (state === 'resident') delete map[name]
          }
        }
        for (const policy of Object.values(presets)) stripResident(policy)
      }
      // v8 removes the per-tool unloadOnCompact option: loaded on-demand tools
      // always unload at the next compaction. Normalize stored policies to
      // bare state strings so old objects cannot keep the hidden flag alive.
      if (version < 8) {
        const simplifyPolicy = (map) => {
          if (map === null || typeof map !== 'object') return
          for (const [name, value] of Object.entries(map)) {
            if (value === null || typeof value !== 'object') continue
            if (STATES.has(value.state)) map[name] = value.state
          }
        }
        for (const policy of Object.values(presets)) simplifyPolicy(policy)
        for (const row of Object.values(sessions)) {
          simplifyPolicy(row?.tools)
          if (row?.snapshot !== null && typeof row?.snapshot === 'object') simplifyPolicy(row.snapshot.policy)
        }
      }
      // v12 adds Toolbox's opt-in MCP server layer. Existing sessions get no
      // server state, so their MCP tools keep their previous generic policy
      // until the user or model explicitly loads a server in that session.
      // Special presets are never managed by this plugin.
      for (const row of Object.values(sessions)) {
        if (row === null || typeof row !== 'object') continue
        if (EXCLUDED_PRESETS.has(row.snapshot?.preset)) row.mcp = {}
        else if (version < 12) row.mcp = {}
        else row.mcp = normalizeMcpSessionMap(row.mcp)
      }
      // v13 removes the per-call tool-name load limit. Drop its persisted
      // global and per-session settings; every name passed to load/unload is
      // accepted (empty strings and duplicates are still filtered).
      delete defaults.loadLimit
      for (const row of Object.values(sessions)) delete row.loadLimit
      // v9 adds the per-session completed-turn count and the optional
      // every-N-turns suggestion trigger. Both are additive; older states use
      // the defaults above (turnN: 0 = off, turnCount: 0) without rewriting
      // policies, snapshots, loaded tools or compaction counts.
      // v10 adds the learned tool-source map; it is additive and never touches
      // preset, session or statistics data.
      const suggestions = { ...(parsed.suggestions ?? {}) }
      for (const key of Object.keys(suggestions)) {
        if (isReservedMapKey(key)) delete suggestions[key]
      }
      const state = {
        ...structuredClone(DEFAULTS),
        ...parsed,
        version: DEFAULTS.version,
        sessions,
        dynamic: { ...dynamic, presets: dynamicPresets },
        presets,
        defaults,
        mcp: normalizeMcp(parsed.mcp),
        stats: { sessions: rows },
        rules: normalizeRules(parsed.rules),
        // Only the known setting keys survive: older versions stored the last
        // run's counters under `recount` too, and those must not linger here.
        recount: {
          scope: parsed?.recount?.scope === 'workspace' ? 'workspace' : 'all',
          rebuildCompactCount: parsed?.recount?.rebuildCompactCount !== false,
        },
        lastRecount: parsed.lastRecount
          ?? (typeof parsed?.recount?.at === 'number' ? parsed.recount : null),
        suggestions,
        sources: normalizeSources(parsed.sources),
      }
      // The retired PTC experimental opt-in is not carried forward. PTC-derived
      // presets now follow the same rules as every other preset.
      delete state.ptc
      return state
  }
  throw new Error('state root is not an object')
}

/**
 * Read and validate one state file. A missing file is an empty state; parse
 * failures are reported separately so the caller can preserve the original
 * before a save replaces it.
 */
function readStateFile(file) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, missing: true, state: structuredClone(DEFAULTS), revision: null }
    return { ok: false, missing: false, invalid: false, state: structuredClone(DEFAULTS), error, revision: null }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { ok: false, missing: false, invalid: true, state: structuredClone(DEFAULTS), error, revision: hashText(text) }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      missing: false,
      invalid: true,
      state: structuredClone(DEFAULTS),
      error: new Error('state root is not an object'),
      revision: hashText(text),
    }
  }
  return { ok: true, missing: false, state: normalizeState(parsed), revision: hashText(text) }
}

/** Move an unparseable state file aside so a fresh save cannot destroy it. */
function quarantineStateFile(file) {
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}`
  try {
    renameSync(file, backup)
    return { ok: true, backup }
  } catch (error) {
    return { ok: false, error }
  }
}

/**
 * Load the active state, migrating the old shared file once when the new
 * per-profile path is still absent. Unreadable files disable writes instead of
 * silently replacing something this plugin cannot parse.
 */
function loadState(paths, log) {
  const primary = readStateFile(paths.file)
  if (primary.ok === true) {
    if (primary.missing !== true) {
      return { state: primary.state, writesBlocked: false, revision: primary.revision }
    }
    for (const legacyFile of paths.legacy ?? []) {
      const legacy = readStateFile(legacyFile)
      if (legacy.ok === true && legacy.missing !== true) {
        log(`state: migrated legacy state from ${legacyFile}`)
        return { state: legacy.state, writesBlocked: false, migratedFrom: legacyFile, revision: null }
      }
      if (legacy.ok !== true) {
        log(`state: legacy file could not be read (${String(legacy.error?.message ?? legacy.error)})`)
      }
    }
    return { state: primary.state, writesBlocked: false, revision: null }
  }
  if (primary.invalid === true) {
    const preserved = quarantineStateFile(paths.file)
    if (preserved.ok === true) {
      log(`state: invalid file preserved as ${preserved.backup}; starting with defaults`)
      return {
        state: primary.state,
        writesBlocked: false,
        revision: null,
        recovered: { reason: 'invalid', backup: preserved.backup },
      }
    }
    log(`state: invalid file could not be preserved (${String(preserved.error?.message ?? preserved.error)}); state writes disabled`)
    return { state: primary.state, writesBlocked: true, revision: null }
  }
  log(`state: cannot read ${paths.file} (${String(primary.error?.message ?? primary.error)}); state writes disabled`)
  return { state: primary.state, writesBlocked: true, revision: null }
}

/** Keep only the string -> string entries of the learned source map. */
function normalizeSources(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const next = {}
  for (const [tool, source] of Object.entries(value)) {
    if (typeof tool !== 'string' || tool === '' || isReservedMapKey(tool)) continue
    if (typeof source === 'string' && source !== '') next[tool] = source
  }
  return next
}

/** Keep only the tool names a Session has already processed; absence stays absent. */
function normalizeKnownTools(value) {
  if (!Array.isArray(value)) return undefined
  const next = []
  const seen = new Set()
  for (const name of value) {
    if (typeof name !== 'string' || name === '' || seen.has(name)) continue
    seen.add(name)
    next.push(name)
  }
  return next.sort()
}

function uniqueStrings(value) {
  if (!Array.isArray(value)) return []
  const next = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string' || item === '' || seen.has(item)) continue
    seen.add(item)
    next.push(item)
  }
  return next
}

/**
 * Normalize one Toolbox-side MCP server configuration. These fields are
 * Toolbox policy only; server URLs, credentials and connection options stay in
 * the official mcpManager configuration.
 */
function normalizeMcpServer(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const tools = {}
  if (value.tools !== null && typeof value.tools === 'object' && !Array.isArray(value.tools)) {
    for (const [name, state] of Object.entries(value.tools)) {
      if (typeof name === 'string' && name !== '' && !isReservedMapKey(name) && typeof state === 'string' && STATES.has(state)) {
        tools[name] = state
      }
    }
  }
  const selected = Array.isArray(value.selected)
    ? uniqueStrings(value.selected)
    : value.selected === null
      ? null
      : null
  const rawMinutes = Number(value.autoStopMinutes)
  const autoStopMinutes = Number.isFinite(rawMinutes)
    ? Math.max(0, Math.min(MAX_AUTO_STOP_MINUTES, Math.floor(rawMinutes)))
    : 0
  return {
    managed: value.managed === true,
    selected,
    tools,
    autoLoad: value.autoLoad === true,
    autoStopMinutes,
    knownTools: uniqueStrings(value.knownTools).sort(),
  }
}

function normalizeMcpServers(value) {
  const next = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return next
  for (const [name, row] of Object.entries(value)) {
    if (typeof name !== 'string' || name === '' || isReservedMapKey(name)) continue
    const normalized = normalizeMcpServer(row)
    if (normalized !== undefined) next[name] = normalized
  }
  return next
}

/** Normalize one session's explicit MCP server state. Absence means "not loaded". */
function normalizeMcpSession(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const target = value.target === 'on' || value.target === 'off' ? value.target : undefined
  if (target === undefined) return undefined
  const active = value.active === null || value.active === undefined
    ? null
    : Array.isArray(value.active)
      ? uniqueStrings(value.active)
      : null
  // A session enabled while the server's selection list was empty has no tools
  // to expose. Such a record never loaded anything, so keep it as "not loaded"
  // instead of reporting a load that never happened.
  if (target === 'on' && Array.isArray(active) && active.length === 0) {
    return { target: 'off', active: [], offApplied: true }
  }
  return {
    target,
    active,
    offApplied: target === 'off' && value.offApplied === true,
  }
}

function normalizeMcpSessionMap(value) {
  const next = {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return next
  for (const [name, row] of Object.entries(value)) {
    if (typeof name !== 'string' || name === '' || isReservedMapKey(name)) continue
    const normalized = normalizeMcpSession(row)
    if (normalized !== undefined) next[name] = normalized
  }
  return next
}

/** Normalize one server's MCP session state and its known tool names. */
function normalizeMcp(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { servers: {} }
  return { servers: normalizeMcpServers(value.servers) }
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex')
}

function currentStateRevision(file) {
  try {
    return { exists: true, revision: hashText(readFileSync(file, 'utf8')) }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, revision: null }
    throw error
  }
}

const STATE_LOCK_STALE_MS = 30000

function lockedStateError() {
  const error = new Error('state file is locked by another writer')
  error.code = 'STATE_LOCKED'
  return error
}

function conflictStateError(message) {
  const error = new Error(message)
  error.code = 'STATE_CONFLICT'
  return error
}

function acquireStateLock(file) {
  const lock = `${file}.lock`
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lock, 'wx')
      try {
        writeFileSync(fd, token)
      } finally {
        closeSync(fd)
      }
      return { lock, token }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let stale = false
      try {
        stale = Date.now() - statSync(lock).mtimeMs > STATE_LOCK_STALE_MS
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (!stale) throw lockedStateError()
      try {
        unlinkSync(lock)
      } catch (unlinkError) {
        if (unlinkError?.code !== 'ENOENT') throw unlinkError
      }
    }
  }
  throw lockedStateError()
}

function releaseStateLock(lock) {
  try {
    if (readFileSync(lock.lock, 'utf8') !== lock.token) return
  } catch {
    return
  }
  try {
    unlinkSync(lock.lock)
  } catch {
    // A stale-lock sweep may already have removed it.
  }
}

/** Atomic replace only: a failed rename never truncates the previous file. */
function writeStateAtomic(file, state) {
  mkdirSync(dirname(file), { recursive: true })
  const text = `${JSON.stringify(state, null, 2)}\n`
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // The temporary file may not exist.
    }
    throw error
  }
  return { revision: hashText(text), text }
}

/**
 * Lock, verify the file still matches what this Host last read or wrote, then
 * atomically replace it. A concurrent writer's changes are never overwritten
 * silently: the caller gets a STATE_CONFLICT and can preserve its own state.
 */
function writeState(file, state, expectedRevision) {
  mkdirSync(dirname(file), { recursive: true })
  const lock = acquireStateLock(file)
  try {
    const current = currentStateRevision(file)
    if (expectedRevision === null) {
      if (current.exists) throw conflictStateError('state file was created by another writer')
    } else if (!current.exists || current.revision !== expectedRevision) {
      throw conflictStateError('state file changed since this Host last read or wrote it')
    }
    return writeStateAtomic(file, state)
  } finally {
    releaseStateLock(lock)
  }
}

const STATES = new Set(['resident', 'on-demand', 'off'])

function readBody(req, limit = 262144) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function send(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

export function apply(ctx, config) {
  const log = (message) => {
    try {
      ctx.logger?.('dsh-tools-limit')?.info?.(message)
    } catch {
      // Logging must never take the plugin down.
    }
  }
  const profile = profileContextOf(ctx)
  const home = pluginDshHome(profile)
  const paths = resolveStatePaths(config, profile, home)
  const loaded = loadState(paths, log)
  const file = paths.file
  const state = loaded.state
  let stateWritesBlocked = loaded.writesBlocked === true
  let stateFileRevision = loaded.revision ?? null
  let lastWriteError = null
  let stateConflict = null
  const stateOrigin = loaded.migratedFrom !== undefined
    ? { kind: 'migrated', from: loaded.migratedFrom }
    : loaded.recovered !== undefined
      ? { kind: 'recovered', ...loaded.recovered }
      : null
  let disposed = false
  const disposers = new Map()
  /**
   * Call-time denials for tools that are disabled but still declared in the
   * latest request header. They wait for the next successful compaction instead
   * of being removed from the tool list right away.
   */
  const disabledGuards = new Map()
  /**
   * Last active/dynamic state seen per session in this plugin lifetime. The
   * first apply after a plugin load/enable, and any transition from off to on,
   * uses the current request header as the baseline instead of immediately
   * applying persisted denials.
   *
   * Deliberately not cleared on `agent/disposed`: a same-session Agent can be
   * rebuilt while this plugin is still loaded and enforcing. Treating that as
   * a fresh management entry would trust the old request header and could lift
   * a denial that was already applied (for example an explicit immediate
   * removal) until compaction. This map is process-local, so a plugin reload
   * or Host restart naturally starts a fresh baseline.
   */
  const entryState = new Map()
  /** Definitions last seen per session, so a denied tool stays visible to the manager. */
  const known = new Map()
  /**
   * Actual projected tool signatures seen in the current tool series, by
   * session and route. Memory-only: after a reload each new request seeds it
   * again before the response runs. Used only to promote a deferred removal
   * to immediate when it returns to a known signature.
   */
  const seenToolSignatures = new Map()
  const toolUpdateModes = new Map()
  const pendingToolUpdateModes = new Map()
  let discoveryDispose = undefined
  let saveTimer = undefined
  /** webServer registration retries, cleared together on unload. */
  const routeRetryTimers = new Set()
  /** Live events observed while an async recount is scanning. */
  let recountLive = null
  let recountQueue = Promise.resolve()
  let statsDirty = false
  let stateDirty = false
  /** Auto-stop pause handles, by server. Kept only in memory. */
  const mcpPauseHandles = new Map()
  const mcpPauseManagers = new Map()
  /** Idle timers for auto-stop, by server. */
  const mcpIdleTimers = new Map()
  let mcpLifecycleTimer
  let mcpLifecycleBusy = false
  let mcpLifecyclePending = false
  let mcpDisposed = false
  /** Manager instances already checked for the runtime pause compatibility layer. */
  const mcpPauseCompatChecked = new WeakSet()
  /** Managers whose compatibility installation failure was already logged. */
  const mcpPauseCompatFailureLogged = new WeakSet()
  /** Raw manager instances whose pause capability this plugin instance installed. */
  const mcpPauseCompatInstalled = new Set()

  /**
   * DSH updates replace app.asar, so the previous dsh-mcp-manager patch was
   * lost. Install the same Host-only pause capability on the live manager
   * instead; the linked Toolbox plugin survives those updates. This is
   * best-effort: an incompatible future manager still leaves Toolbox's
   * degraded path intact.
   */
  const ensureMcpPauseCompat = (manager) => {
    try {
      const raw = manager?.[Symbol.for('cordis.original')] ?? manager
      if (raw === null || typeof raw !== 'object' || mcpPauseCompatChecked.has(raw)) return
      const result = installMcpPauseCompat(manager)
      if (result.installed) {
        mcpPauseCompatChecked.add(raw)
        mcpPauseCompatInstalled.add(raw)
        mcpPauseCompatFailureLogged.delete(raw)
        log('MCP manager: installed runtime pause capability')
      } else if (result.native === true || result.alreadyInstalled === true) {
        mcpPauseCompatChecked.add(raw)
        if (result.alreadyInstalled === true && result.version !== undefined) {
          log(`MCP manager: runtime pause compatibility already installed (v${result.version})`)
        }
      } else if (!mcpPauseCompatFailureLogged.has(raw)) {
        mcpPauseCompatFailureLogged.add(raw)
        log(`MCP manager: runtime pause compatibility unavailable (${result.reason})`)
      }
    } catch (error) {
      const raw = manager?.[Symbol.for('cordis.original')] ?? manager
      const tracked = raw !== null && typeof raw === 'object'
      if (!tracked || !mcpPauseCompatFailureLogged.has(raw)) {
        if (tracked) mcpPauseCompatFailureLogged.add(raw)
        log(`MCP manager: runtime pause compatibility failed: ${String(error?.message ?? error)}`)
      }
    }
  }

  const dayKey = timestamp => new Date(timestamp).toISOString().slice(0, 10)

  const workspaceRegistryService = () => {
    try {
      return ctx.get('workspaceRegistry')
    } catch {
      return undefined
    }
  }

  /** Session ids hidden by the official Workspace archive set. */
  const archivedSessionIds = () => {
    try {
      const ids = workspaceRegistryService()?.archivedSessionIds
      return new Set(Array.isArray(ids) ? ids.map(String) : [])
    } catch {
      return new Set()
    }
  }

  const sessionIsArchived = (sessionId) => {
    try {
      const ids = workspaceRegistryService()?.archivedSessionIds
      return Array.isArray(ids) && ids.includes(sessionId)
    } catch {
      return false
    }
  }

  /** Session headers accompanying a recount listing. */
  const sessionHeaderMap = (entries) => {
    const headers = new Map()
    for (const entry of entries ?? []) {
      const header = entry?.header
      if (header !== null && typeof header === 'object'
        && typeof header.id === 'string' && header.id !== '') {
        headers.set(header.id, header)
      }
    }
    return headers
  }

  /**
   * Directly archived sessions plus subagent descendants of them, matching
   * DSH's ArchivedSessionGate. Side/fork children are independent sessions and
   * stop the walk.
   */
  const archivedSessionScope = (headers) => {
    const direct = archivedSessionIds()
    const excluded = new Set(direct)
    for (const id of headers.keys()) {
      const visited = new Set()
      let cursor = id
      let header = headers.get(cursor)
      while (cursor !== undefined && !visited.has(cursor)) {
        if (direct.has(cursor)) {
          excluded.add(id)
          break
        }
        visited.add(cursor)
        if (header === undefined || header.origin !== 'subagent'
          || typeof header.parentSession !== 'string' || header.parentSession === '') break
        cursor = header.parentSession
        header = headers.get(cursor)
      }
    }
    return excluded
  }

  /** Live session ids and headers kept when reconciling stored listings. */
  const liveSessionInfo = () => {
    const ids = new Set()
    const headers = new Map()
    try {
      for (const agent of ctx.get('agents')?.list?.() ?? []) {
        if (typeof agent?.id === 'string' && agent.id !== '') ids.add(agent.id)
        const header = agent?.session?.header
        if (header !== null && typeof header === 'object'
          && typeof header.id === 'string' && header.id !== '') headers.set(header.id, header)
      }
    } catch {
      // No Agent registry.
    }
    try {
      for (const session of ctx.get('sessions')?.list?.() ?? []) {
        if (typeof session?.id === 'string' && session.id !== '') ids.add(session.id)
        const header = session?.header
        if (header !== null && typeof header === 'object'
          && typeof header.id === 'string' && header.id !== '') headers.set(header.id, header)
      }
    } catch {
      // No Session store.
    }
    return { ids, headers }
  }

  /** Fold per-session rows into the settings overview's totals. */
  const foldStats = (excludedSessions = null) => {
    const totals = {}
    const days = {}
    for (const [sessionId, row] of Object.entries(state.stats.sessions)) {
      if (excludedSessions !== null && excludedSessions.has(sessionId)) continue
      for (const [tool, record] of Object.entries(row?.tools ?? {})) {
        const total = totals[tool] ?? { calls: 0, lastAt: 0 }
        total.calls += record?.calls ?? 0
        if ((record?.lastAt ?? 0) > total.lastAt) total.lastAt = record.lastAt
        totals[tool] = total
      }
      for (const [day, bucket] of Object.entries(row?.days ?? {})) {
        const target = days[day] ?? {}
        for (const [tool, count] of Object.entries(bucket ?? {})) target[tool] = (target[tool] ?? 0) + count
        days[day] = target
      }
    }
    return { totals, days }
  }

  const windowCalls = (days, tool, windowDays) => {
    const from = dayKey(Date.now() - windowDays * 86400000)
    let sum = 0
    for (const [day, bucket] of Object.entries(days ?? {})) {
      if (day >= from) sum += bucket?.[tool] ?? 0
    }
    return sum
  }

  /** A policy is a state string; legacy `{ state, unloadOnCompact }` still normalizes. */
  const normalizePolicy = (value, fallbackState) => {
    if (typeof value === 'string' && STATES.has(value)) return { state: value }
    if (value !== null && typeof value === 'object' && STATES.has(value.state)) return { state: value.state }
    return { state: fallbackState }
  }

  const policyValue = value => {
    if (typeof value === 'string' && STATES.has(value)) return value
    if (value === null || typeof value !== 'object' || !STATES.has(value.state)) return undefined
    return value.state
  }

  const persistenceView = () => ({
    writesBlocked: stateWritesBlocked,
    lastWriteError,
    conflict: stateConflict === null ? null : { at: stateConflict.at, copy: stateConflict.copy ?? null },
    origin: stateOrigin,
  })

  /** HTTP failure used by routes when their state write did not persist. */
  const statePersistFailure = () => {
    if (stateConflict !== null) {
      return { status: 409, error: 'state file conflict: another Host changed the state file; writes are paused' }
    }
    if (stateWritesBlocked) {
      return { status: 503, error: 'state file writes are paused' }
    }
    return { status: 503, error: `state write failed: ${lastWriteError ?? 'unknown error'}` }
  }

  const save = ({ final = false } = {}) => {
    if (disposed && final !== true) return false
    if (stateWritesBlocked) return false
    try {
      state.version = DEFAULTS.version
      const result = writeState(file, state, stateFileRevision)
      stateFileRevision = result.revision
      lastWriteError = null
      stateDirty = false
      statsDirty = false
      return true
    } catch (error) {
      lastWriteError = String(error?.message ?? error)
      log(`state write failed: ${lastWriteError}`)
      if (error?.code === 'STATE_CONFLICT' && stateConflict === null) {
        const at = Date.now()
        let copy = null
        try {
          const conflictFile = `${file}.conflict-${at}-${process.pid}.json`
          writeStateAtomic(conflictFile, state)
          copy = conflictFile
        } catch (copyError) {
          log(`state conflict copy failed: ${String(copyError?.message ?? copyError)}`)
        }
        stateConflict = { at, copy }
        stateWritesBlocked = true
        log(`state: another writer changed ${file}; writes paused${copy === null ? '' : `, local state preserved at ${copy}`}`)
      } else if (error?.code !== 'STATE_CONFLICT' && disposed !== true) {
        // The in-memory state is ahead of the file again. Mark it dirty so the
        // normal save timer retries even when the caller (recount success or
        // legacy migration) did not set a dirty flag before calling save().
        stateDirty = true
        scheduleSave()
      }
      return false
    }
  }

  const scheduleSave = () => {
    if (disposed || stateWritesBlocked || saveTimer !== undefined) return
    saveTimer = setTimeout(() => {
      saveTimer = undefined
      if (stateDirty || statsDirty) save()
    }, 3000)
    saveTimer.unref?.()
  }

  // ---------------------------------------------------------------------------
  // Source → bundle grouping.
  //
  // Tools are contributed by component packages, but the user thinks of a
  // bundle as one plugin (for example the terminal bundle owns both the panel
  // and tool-terminal packages). Read the plugin manager's bundle rows and
  // localized titles when available, falling back to the package source.
  // ---------------------------------------------------------------------------

  const BUNDLE_INDEX_TTL_MS = 5000
  let bundleSourceIndex = new Map()
  let bundleSourceLoadedAt = 0
  let bundleSourceRequest

  /** Package name of a module specifier; relative modules belong to their bundle. */
  const packageNameOfSpecifier = (specifier) => {
    if (typeof specifier !== 'string') return undefined
    const value = specifier.trim()
    if (value === '' || value.startsWith('.') || value.startsWith('/') || value.startsWith('file:')) return undefined
    const parts = value.split('/')
    if (value.startsWith('@')) return parts.length >= 2 ? parts.slice(0, 2).join('/') : undefined
    return parts[0]
  }

  /** Keep only a bundle's display title, not its full localized metadata. */
  const bundleTitleOf = (title) => {
    if (typeof title === 'string') return title.trim() === '' ? undefined : title
    if (title === null || typeof title !== 'object' || Array.isArray(title)) return undefined
    const next = {}
    for (const [locale, text] of Object.entries(title)) {
      if (typeof text === 'string' && text !== '') next[locale] = text
    }
    return Object.keys(next).length === 0 ? undefined : next
  }

  const buildBundleSourceIndex = (bundles) => {
    const index = new Map()
    const add = (source, bundle) => {
      if (typeof source !== 'string' || source === '') return
      let list = index.get(source)
      if (list === undefined) {
        list = []
        index.set(source, list)
      }
      if (!list.some(item => item.name === bundle.name)) list.push(bundle)
    }
    if (!Array.isArray(bundles)) return index
    for (const row of bundles) {
      if (row === null || typeof row !== 'object' || row.enabled !== true) continue
      const name = typeof row.name === 'string' ? row.name.trim() : ''
      if (name === '') continue
      const bundle = {
        name,
        title: bundleTitleOf(row.meta?.title) ?? null,
        availability: row.availability === 'profile' ? 'profile' : 'installation',
        experimental: isOfficialExperimentalSource(name),
      }
      // A bundle can own its own tool module (Timeline) as well as component rows.
      add(name, bundle)
      for (const component of Array.isArray(row.rows) ? row.rows : []) {
        if (component === null || typeof component !== 'object') continue
        const source = packageNameOfSpecifier(component.moduleName)
        if (source !== undefined) add(source, bundle)
      }
    }
    return index
  }

  /** Refresh the bundle index; a short TTL avoids reading packages on each call. */
  const refreshBundleIndex = async (force = false) => {
    if (disposed) return bundleSourceIndex
    if (!force && bundleSourceLoadedAt > 0 && Date.now() - bundleSourceLoadedAt < BUNDLE_INDEX_TTL_MS) {
      return bundleSourceIndex
    }
    if (bundleSourceRequest !== undefined) {
      await bundleSourceRequest
      if (disposed) return bundleSourceIndex
      if (!force) return bundleSourceIndex
    }
    let manager
    try {
      manager = typeof ctx.get === 'function' ? ctx.get('pluginManager') : undefined
    } catch {
      manager = undefined
    }
    if (manager === undefined || manager === null || typeof manager.listBundles !== 'function') {
      bundleSourceLoadedAt = Date.now()
      return bundleSourceIndex
    }
    const request = Promise.resolve()
      .then(() => manager.listBundles())
      .then((bundles) => {
        if (disposed) return
        bundleSourceIndex = buildBundleSourceIndex(bundles)
        bundleSourceLoadedAt = Date.now()
      })
      .catch((error) => {
        bundleSourceLoadedAt = Date.now()
        log(`bundle index refresh failed: ${String(error?.message ?? error)}`)
      })
      .finally(() => {
        if (bundleSourceRequest === request) bundleSourceRequest = undefined
      })
    bundleSourceRequest = request
    await request
    return bundleSourceIndex
  }

  const bundleForSource = (source, official, experimental) => {
    if (typeof source !== 'string' || source === '') return null
    if (official && !experimental) return null
    const candidates = bundleSourceIndex.get(source)
    if (candidates === undefined || candidates.length === 0) return null
    let matching
    if (experimental) matching = candidates.filter(bundle => bundle.experimental)
    else if (!official) matching = candidates.filter(bundle => bundle.availability === 'profile')
    else matching = []
    if (matching.length === 0) return null
    matching.sort((left, right) => left.name.localeCompare(right.name))
    return { name: matching[0].name, title: matching[0].title }
  }

  /**
   * Resolve one tool's source for display. Runtime-learned attribution wins
   * over the shipped map, so a plugin that replaces a same-named official tool
   * is still shown as the real provider. MCP tools are grouped by server, and
   * the manager's own discovery tool is never "DSH official".
   */
  const sourceInfoOf = (toolName) => {
    if (typeof toolName !== 'string' || toolName === '') {
      return { source: null, official: false, experimental: false, bundle: null }
    }
    const mcp = mcpSourceOf(toolName)
    if (mcp !== null) return { source: mcp, official: false, experimental: false, bundle: null }
    if (toolName === 'tools_manager') {
      return {
        source: SELF_PACKAGE,
        official: false,
        experimental: false,
        bundle: bundleForSource(SELF_PACKAGE, false, false),
      }
    }
    const learned = state.sources?.[toolName]
    const source = typeof learned === 'string' && learned !== ''
      ? learned
      : (OFFICIAL_TOOL_PACKAGES.get(toolName) ?? null)
    const official = isOfficialSource(source)
    const experimental = official && isOfficialExperimentalSource(source)
    return {
      source,
      official,
      experimental,
      bundle: bundleForSource(source, official, experimental),
    }
  }

  const agentsTools = (agent) => {
    try {
      const direct = agent?.ctx?.tools
      if (direct !== undefined && typeof direct.restrict === 'function') return direct
    } catch {
      // Fall through.
    }
    try {
      const tools = agent?.ctx?.get?.('tools')
      return tools !== undefined && typeof tools.restrict === 'function' ? tools : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Names currently contributed to an Agent's scope, before Toolbox's own
   * restrictions. A hidden tool still has a contribution; a tool whose plugin
   * was disabled does not. This is the freshness gate for the known-definition
   * cache, not a restriction-aware visibility list.
   */
  const contributedToolNames = (agent) => {
    try {
      const tools = ctx.get('tools')
      const scope = scopeOf(agent?.ctx)
      if (tools === undefined || tools === null || typeof tools.names !== 'function' || scope === undefined) return null
      if (isPtcCandidate(agent)) {
        // A PTC root's known set also carries per-Agent registry entries that
        // were never added to this Agent. Use the resolved binding surface and
        // keep bindings Toolbox itself hides, so they stay manageable.
        const surface = ptcVisibleBindingNames(tools, scope)
        if (surface !== null) {
          const record = state.sessions[agent.id]
          const ownDenied = new Set(Array.isArray(record?.appliedDeny) ? record.appliedDeny : [])
          for (const [name, cached] of known.get(agent.id) ?? []) {
            if (ownDenied.has(name) && cached?.binding === true) surface.add(name)
          }
          return surface
        }
      }
      const view = tools.names(scope)
      if (view === null || typeof view !== 'object' || view.known === undefined || view.known === null) return null
      return view.known instanceof Set ? view.known : new Set(view.known)
    } catch {
      return null
    }
  }

  /**
   * Names contributed by the Agent's own scope rather than inherited from its
   * parents. Agent-owned tools are outside `tools.restrict` (the restriction
   * only filters inherited tools), so Toolbox cannot hide them. `known -
   * restrictable` is the official split already used above for preset scopes.
   * A null result means the classification is unavailable; callers then keep
   * the previous policy instead of guessing that a tool is unmanageable.
   */
  const agentOwnToolNames = (agent) => {
    try {
      const tools = ctx.get('tools')
      if (tools === undefined || tools === null || typeof tools.names !== 'function') return null
      const key = scopeOf(agent?.ctx)
      if (key === undefined) return null
      return ownToolNames(tools, key)
    } catch {
      return null
    }
  }

  /**
   * Current tool names for an Agent: everything still contributed to its
   * scope, plus root-owned entries visible through getAll (for example a PTC
   * program entry). `visible` is the current post-restriction name set.
   */
  const currentToolNames = (agent, visible) => {
    const contributed = contributedToolNames(agent)
    if (contributed === null) return null
    const current = new Set(contributed)
    if (visible instanceof Set) for (const name of visible) current.add(name)
    return current
  }

  /**
   * The host records the Session's preset when its first turn starts. Before
   * that the log names none, so read the live composition the host itself
   * would record; otherwise chat/minimal would look managed until turn one.
   */
  const presetOf = (agent) => {
    try {
      const recorded = ctx.get('agentPresets')?.presetForSession?.(agent?.session) ?? null
      if (typeof recorded === 'string' && recorded !== '') return recorded
    } catch {
      // Fall through to the live composition.
    }
    try {
      const composed = ctx.get('agentPresets')?.composedPreset?.(agent?.ctx)
      return typeof composed === 'string' && composed !== '' ? composed : null
    } catch {
      return null
    }
  }

  // Custom presets can declare a display name; built-ins do not, and the
  // client maps their ids to DSH's localized mode names itself.
  const presetNameOf = (id) => {
    if (typeof id !== 'string' || id === '') return null
    const meta = presetCatalog.metadata.find(preset => preset.id === id)
    return typeof meta?.name === 'string' && meta.name !== '' ? meta.name : null
  }

  /**
   * Detached active modules of the exact preset generation this Agent joined.
   * A runtime-registered preset has no declaration row in the profile, so its
   * composition is the only reliable way to recognise a PTC-derived preset.
   */
  const ptcCompositionOf = (agent) => {
    try {
      const registry = ctx.get('agentPresets')
      if (registry === undefined || registry === null || typeof registry.inspectCompositions !== 'function') return null
      const rows = registry.inspectCompositions(agent?.ctx)
      return Array.isArray(rows) ? rows : null
    } catch {
      return null
    }
  }

  const isPtcComposed = (agent) => {
    const rows = ptcCompositionOf(agent)
    if (rows === null || rows.length === 0) return false
    return rows.some(compositionHasPtcRoot)
  }

  const isPtcCandidate = (agent) => isPtcComposed(agent)

  /**
   * The model route must opt into in-history system prompt updates before a
   * changed PTC SDK can be appended without rewriting the leading prompt.
   */
  const ptcRouteSupportsInHistory = (agent) => {
    try {
      return agent?.session?.requestContext?.()?.systemPromptUpdate === 'in-history'
    } catch {
      return false
    }
  }

  /**
   * A fresh PTC session has neither a recorded route nor a request header until
   * its first request. Its initial system prompt is a fresh snapshot, so applying
   * the preset before that request cannot invalidate a prompt prefix. Once the
   * first `request/context` is recorded, the route decides whether management
   * continues (only in-history routes keep it). A session that already has a
   * request header is not treated as fresh even if its route context is missing.
   */
  const ptcAwaitingFirstRequest = (agent) => {
    try {
      const session = agent?.session
      if (session === undefined || session === null) return false
      const context = typeof session.requestContext === 'function' ? session.requestContext() : undefined
      if (context !== undefined && context !== null) return false
      const header = typeof session.requestHeader === 'function' ? session.requestHeader() : undefined
      return header === undefined || header === null
    } catch {
      return false
    }
  }

  const isPtcActive = (agent) => isPtcCandidate(agent)
    && (ptcRouteSupportsInHistory(agent) || ptcAwaitingFirstRequest(agent))

  /**
   * Binding names currently visible to a PTC root. `tools.visible(scope)`
   * returns registrations after restrictions; the fallback is only for test
   * doubles that do not expose it.
   */
  const ptcBindingNames = (agent, record) => {
    try {
      const tools = ctx.get('tools')
      const scope = scopeOf(agent?.ctx)
      if (tools === undefined || tools === null || scope === undefined) return null
      const bindings = ptcVisibleBindingNames(tools, scope)
      if (bindings !== null) return bindings
      if (typeof tools.names === 'function') {
        const view = tools.names(scope)
        const known = view?.known
        if (known !== undefined && known !== null) {
          const denied = new Set(Array.isArray(record?.appliedDeny) ? record.appliedDeny : [])
          return new Set([...known].filter(name => name !== PTC_ENTRY && !denied.has(name)))
        }
      }
    } catch {
      // The next caller keeps the request-header fallback.
    }
    return null
  }

  /**
   * Special presets keep their own tool design; the plugin leaves them alone.
   * PTC-derived presets are detected by composition even when their id is not
   * known (for example a runtime-registered `ops-ptc`). They apply their preset
   * before the first route context; after it is recorded they stay managed only
   * when the route's in-history capability is present.
   */
  const managed = (agent) => isPtcActive(agent)
    || (!isPtcComposed(agent) && !ALWAYS_UNMANAGED_PRESETS.has(presetOf(agent)))

  /**
   * Tools the agent's current preset composition contributes itself. Tools
   * inherited from the preset's ancestors (the global layer: timeline,
   * worklog, relay, this manager's discovery tool, ...) are outside it.
   * `null` means the classification is unavailable; callers then fall back to
   * resident rather than unexpectedly hiding tools.
   */
  const nativeToolsForAgent = (agent) => {
    try {
      const tools = ctx.get('tools')
      if (tools === undefined || tools === null || typeof tools.names !== 'function') return null
      const key = scopeOf(agent?.ctx)
      if (key === undefined) return null
      const parent = scopeParentOf(key)
      if (parent === undefined) return new Set()
      return ownToolNames(tools, parent)
    } catch {
      return null
    }
  }

  /**
   * Preset-owned tool names across every declared preset, including the
   * special presets this manager does not edit. A tool owned by another
   * preset is preset-scoped: it must not be exposed in a different preset
   * merely because a host-layer registration makes it inheritable there.
   * Tools that no preset owns (global plugins, Timeline, MCP, this manager's
   * discovery tool, ...) keep the existing outside-preset default.
   */
  const presetCatalog = {
    loadedAt: 0,
    metadata: [],
    own: new Map(),
    rawVisible: new Map(),
    visible: new Map(),
    allOwn: new Set(),
    definitions: new Map(),
    inflight: undefined,
  }
  const PRESET_CATALOG_TTL_MS = 10000

  const presetIdOf = (preset) => {
    if (preset === null || typeof preset !== 'object') return null
    const id = preset.id ?? preset.preset ?? preset.key ?? preset.name
    return typeof id === 'string' && id !== '' ? id : null
  }

  const sameNameSet = (left, right) => {
    if (left.size !== right.size) return false
    for (const name of left) if (!right.has(name)) return false
    return true
  }

  const sameNameMap = (left, right) => {
    if (left.size !== right.size) return false
    for (const [id, set] of left) {
      const other = right.get(id)
      if (other === undefined || !sameNameSet(set, other)) return false
    }
    return true
  }

  const computePresetCatalog = async () => {
    let listed
    let registry
    try {
      registry = ctx.get('agentPresets')
      listed = registry !== undefined && typeof registry.list === 'function' ? await registry.list() : []
    } catch {
      return presetCatalog
    }
    if (disposed) return presetCatalog
    if (!Array.isArray(listed)) return presetCatalog
    const toolsService = ctx.get('tools')
    if (registry === undefined || typeof registry.acquireScope !== 'function' || toolsService === undefined) {
      // The services needed for a trustworthy snapshot are not mounted yet;
      // keep the previous map and retry on the next request.
      return presetCatalog
    }
    const metadata = []
    const own = new Map()
    const rawVisible = new Map()
    const definitions = new Map()
    const ptcPresets = new Set()
    try {
      if (typeof registry.inspectCompositions === 'function') {
        const rows = registry.inspectCompositions()
        if (Array.isArray(rows)) {
          for (const row of rows) {
            if (typeof row?.id === 'string' && compositionHasPtcRoot(row)) ptcPresets.add(row.id)
          }
        }
      }
    } catch {
      // Composition inspection is optional; a missing PTC detection must not
      // make an ordinary preset unmanageable.
    }
    for (const preset of listed) {
      const id = presetIdOf(preset)
      if (id === null) continue
      // Display-only: whether DSH currently offers this preset (a legacy
      // preset such as `standard` is offered only while Legacy mode is on).
      // Older hosts have no `offered()`; the client then shows no annotation.
      let offered = null
      try {
        offered = typeof registry.offered === 'function' ? registry.offered(id) === true : null
      } catch {
        offered = null
      }
      metadata.push({
        id,
        name: typeof preset.name === 'string' ? preset.name : null,
        description: typeof preset.description === 'string' ? preset.description : null,
        default: preset.default === true || preset.isDefault === true,
        ...(offered === null ? {} : { offered }),
      })
      let lease
      try {
        lease = await registry.acquireScope(id)
        if (disposed) return presetCatalog
        const scope = lease?.key
        if (scope === undefined) continue
        const native = ownToolNames(toolsService, scope)
        if (native !== null) own.set(id, native)
        const known = knownToolNames(toolsService, scope)
        const ptc = ptcPresets.has(id)
        if (typeof toolsService.getAll === 'function') {
          try {
            const names = new Set()
            for (const definition of toolsService.getAll(scope) ?? []) {
              if (definition !== null && typeof definition === 'object' && typeof definition.name === 'string') {
                names.add(definition.name)
                if (!definitions.has(definition.name)) {
                  definitions.set(definition.name, {
                    name: definition.name,
                    guidance: definition.guidance !== undefined,
                    description: typeof definition.description === 'string' ? definition.description : '',
                  })
                }
              }
            }
            rawVisible.set(id, names)
          } catch {
            // A scope without a selected tool root cannot list definitions;
            // its own-name set still drives session classification.
          }
        }
        if (ptc && known !== null) {
          // A PTC root's getAll exposes only run_code; the bindings that will
          // appear in the generated SDK are the registrations the scope
          // resolves, not every name it knows (per-Agent registry entries not
          // added to an Agent are not bindings).
          const resolved = ptcVisibleBindingNames(toolsService, scope)
          const bindings = resolved ?? new Set([...known].filter(name => name !== PTC_ENTRY))
          rawVisible.set(id, bindings)
          for (const name of bindings) {
            if (definitions.has(name)) continue
            let definition
            try {
              definition = toolDefinitionOf(toolsService, name, scope)
            } catch {
              definition = undefined
            }
            definitions.set(name, {
              name,
              guidance: definition !== undefined && definition !== null && definition.guidance !== undefined,
              description: typeof definition?.description === 'string' ? definition.description : '',
            })
          }
        }
      } catch {
        // This generation is unavailable; preserve any previous data for it.
        const previousOwn = presetCatalog.own.get(id)
        if (previousOwn !== undefined) own.set(id, previousOwn)
        const previousVisible = presetCatalog.rawVisible.get(id)
        if (previousVisible !== undefined) rawVisible.set(id, previousVisible)
      } finally {
        await disposeScopeLease(lease)
      }
      if (disposed) return presetCatalog
    }
    for (const preset of metadata) {
      if (ptcPresets.has(preset.id)) preset.ptc = true
    }
    const allOwn = new Set()
    for (const names of own.values()) for (const name of names) allOwn.add(name)
    const visible = new Map()
    for (const [id, raw] of rawVisible) {
      const ownNames = own.get(id)
      if (ownNames === undefined) {
        visible.set(id, raw)
        continue
      }
      const filtered = new Set()
      for (const name of raw) {
        if (ownNames.has(name) || !allOwn.has(name)) filtered.add(name)
      }
      visible.set(id, filtered)
    }
    const changed = !sameNameMap(presetCatalog.own, own) || !sameNameSet(presetCatalog.allOwn, allOwn)
    presetCatalog.loadedAt = Date.now()
    presetCatalog.metadata = metadata
    presetCatalog.own = own
    presetCatalog.rawVisible = rawVisible
    presetCatalog.visible = visible
    presetCatalog.allOwn = allOwn
    presetCatalog.definitions = definitions
    if (changed) {
      try {
        for (const agent of ctx.get('agents')?.list?.() ?? []) applyTo(agent)
      } catch {
        // No live agents; the next session creation applies the new map.
      }
    }
    return presetCatalog
  }

  const refreshPresetCatalog = async (force = false) => {
    if (disposed) return presetCatalog
    if (!force && presetCatalog.loadedAt > 0
      && Date.now() - presetCatalog.loadedAt < PRESET_CATALOG_TTL_MS) return presetCatalog
    if (presetCatalog.inflight !== undefined) return presetCatalog.inflight
    const task = computePresetCatalog()
    presetCatalog.inflight = task
    try {
      return await task
    } finally {
      if (presetCatalog.inflight === task) presetCatalog.inflight = undefined
    }
  }

  const ensurePresetCatalog = () => refreshPresetCatalog(false)

  /** Names owned by some other preset; null when classification is unsafe. */
  const foreignPresetToolsOf = (agent, native) => {
    try {
      if (!managed(agent)) return null
      const preset = presetOf(agent)
      if (preset === null) return null
      if (native === null || !(native instanceof Set)) return null
      const currentOwn = presetCatalog.own.get(preset)
      if (currentOwn === undefined) return null
      let foreign
      for (const name of presetCatalog.allOwn) {
        if (native.has(name) || currentOwn.has(name)) continue
        foreign ??= new Set()
        foreign.add(name)
      }
      return foreign ?? null
    } catch {
      return null
    }
  }

  const resolveDynamic = (preset) => {
    if (preset !== null && Object.hasOwn(state.dynamic.presets, preset)) return state.dynamic.presets[preset] === true
    return state.dynamic.default === true
  }

  const snapshotFor = (agent) => {
    const preset = presetOf(agent)
    const ptc = isPtcComposed(agent)
    if (!isPtcActive(agent) && (ALWAYS_UNMANAGED_PRESETS.has(preset) || ptc)) {
      return { preset, dynamic: false, policy: {}, unlisted: 'resident' }
    }
    return {
      preset,
      dynamic: resolveDynamic(preset),
      policy: structuredClone(preset !== null && Object.hasOwn(state.presets, preset) ? (state.presets[preset] ?? {}) : {}),
      unlisted: state.defaults.unlisted,
      ...(ptc ? { ptc: true } : {}),
    }
  }

  /** Preset policy, global default and dynamic mode are frozen at session start. */
  const dynamicOn = (agent) => {
    if (!state.enabled) return false
    if (!managed(agent)) return false
    const session = state.sessions[agent.id]
    if (session?.snapshot !== undefined) return session.snapshot.dynamic === true
    return resolveDynamic(presetOf(agent))
  }

  // ---------------------------------------------------------------------------
  // MCP server layer.
  //
  // Official `mcpManager` owns connections, entries and credentials. Toolbox
  // only keeps per-server policy and per-session load state. A managed server's
  // tools are exposed only after that session has loaded it (record target on).
  // A session without a record keeps the server unloaded, so its tools stay
  // hidden instead of falling through to the generic tool policy.
  // ---------------------------------------------------------------------------

  const mcpServerNameOfTool = (toolName, serverNames = Object.keys(state.mcp.servers)) => {
    if (typeof toolName !== 'string' || !toolName.startsWith('mcp__')) return null
    let best = null
    for (const server of serverNames) {
      if (best !== null && server.length <= best.length) continue
      if (toolName.startsWith(`mcp__${server}__`)) best = server
    }
    return best
  }

  const mcpServerConfigOf = (server) => {
    if (typeof server !== 'string' || server === '' || isReservedMapKey(server)) return undefined
    return Object.hasOwn(state.mcp.servers, server) ? state.mcp.servers[server] : undefined
  }

  const mcpSessionRecord = (agent, server) => {
    try {
      if (isReservedMapKey(server)) return undefined
      const session = Object.hasOwn(state.sessions, agent.id) ? state.sessions[agent.id] : undefined
      const map = session?.mcp
      return map !== null && typeof map === 'object' && Object.hasOwn(map, server) ? map[server] : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Whether Toolbox's managed MCP layer currently hides a tool. `null` means
   * the tool is not governed by a managed MCP server.
   */
  const mcpGateOf = (agent, toolName) => {
    if (!managed(agent)) return null
    const server = mcpServerNameOfTool(toolName)
    if (server === null) return null
    const config = mcpServerConfigOf(server)
    if (config?.managed !== true) return null
    const record = mcpSessionRecord(agent, server)
    if (record === undefined) {
      return { server, config, record: undefined, active: false, hidden: true }
    }
    const active = record.target === 'on'
      && (record.active === null || record.active.includes(toolName))
    return {
      server,
      config,
      record,
      active,
      hidden: record.target === 'off' || !active,
    }
  }

  /**
   * Names of on-demand tools that loading one managed server should mark as
   * loaded for this session. Registered definitions decide the effective
   * state; while the server is paused or still connecting, no definitions are
   * available yet, so its configured on-demand defaults are the fallback.
   */
  const mcpOnDemandLoadedNames = (agent, session, server, { names = null, requireServerActive = true, entries = null } = {}) => {
    const record = session.mcp?.[server]
    const config = mcpServerConfigOf(server)
    const wanted = names === null ? null : new Set(names)
    const active = record?.active ?? null
    const includesActive = name => active === null || active.includes(name)
    const loaded = new Set()
    const registered = new Set()
    for (const entry of entries ?? catalog(agent)) {
      if (entry.mcpServer !== server) continue
      registered.add(entry.name)
      if (entry.guidance || entry.protected) continue
      if (entry.state !== 'on-demand') continue
      if (requireServerActive && entry.serverActive !== true) continue
      if (wanted !== null && !wanted.has(entry.name)) continue
      if (!includesActive(entry.name)) continue
      loaded.add(entry.name)
    }
    for (const [name, value] of Object.entries(config?.tools ?? {})) {
      if (value !== 'on-demand') continue
      if (wanted !== null && !wanted.has(name)) continue
      if (!includesActive(name)) continue
      // Registered tools were already decided by their effective state above.
      if (registered.has(name)) continue
      loaded.add(name)
    }
    return loaded
  }

  /** Initialize a brand-new session's managed MCP records from autoLoad settings. */
  const initializeMcpForSession = (agent, session) => {
    if (session.mcp === null || typeof session.mcp !== 'object') session.mcp = {}
    if (!state.enabled || !managed(agent)) return
    const addedServers = []
    for (const [server, config] of Object.entries(state.mcp.servers)) {
      if (config?.managed !== true || config.autoLoad !== true) continue
      if (session.mcp[server] !== undefined) continue
      // An explicit empty selection means "no tools"; auto-loading that server
      // would create a record that claims to be loaded while exposing nothing.
      if (Array.isArray(config.selected) && config.selected.length === 0) continue
      session.mcp[server] = {
        target: 'on',
        active: config.selected === null ? null : uniqueStrings(config.selected),
        offApplied: false,
      }
      addedServers.push(server)
    }
    if (addedServers.length > 0) {
      const loaded = new Set(session.loaded ?? [])
      const entries = catalog(agent)
      for (const server of addedServers) {
        for (const name of mcpOnDemandLoadedNames(agent, session, server, { entries })) loaded.add(name)
      }
      session.loaded = [...loaded]
      stateDirty = true
    }
  }

  const sessionOf = (agent) => {
    const id = agent.id
    let session = state.sessions[id]
    let created = false
    if (session === undefined) {
      session = {
        mode: 'follow',
        tools: {},
        loaded: [],
        mcp: {},
        compactCount: 0,
        turnCount: 0,
        allowModelState: state.defaults.allowModelState === true,
      }
      state.sessions[id] = session
      created = true
    }
    const excludedSnapshot = session.snapshot !== undefined
      && session.snapshot !== null
      && session.snapshot.ptc !== true
      && session.snapshot.dynamic === false
      && session.snapshot.unlisted === 'resident'
      && Object.keys(session.snapshot.policy ?? {}).length === 0
    if (session.snapshot === undefined || (isPtcActive(agent) && excludedSnapshot)) {
      session.snapshot = snapshotFor(agent)
      stateDirty = true
    }
    if (session.mcp === null || typeof session.mcp !== 'object') session.mcp = {}
    if (created) initializeMcpForSession(agent, session)
    return session
  }

  /** The official manager service; method calls stay on its Cordis proxy. */
  const mcpManager = () => {
    try {
      const manager = ctx.get('mcpManager')
      if (manager === undefined || manager === null) return undefined
      ensureMcpPauseCompat(manager)
      return manager
    } catch {
      return undefined
    }
  }

  /**
   * Cordis returns a fresh traceable Proxy on every service access, so a
   * paused handle must be associated with the stable underlying service
   * object, not with that ephemeral proxy.
   */
  const mcpManagerIdentity = (manager) => {
    if (manager === undefined || manager === null) return manager
    try {
      return manager[Symbol.for('cordis.original')] ?? manager
    } catch {
      return manager
    }
  }

  /**
   * Safe Toolbox-side view of official manager entries (no secrets).
   * `ok` distinguishes an authoritative empty inventory from an unavailable
   * one: destructive callers must never treat a failed read as "no servers".
   */
  const mcpInventorySnapshot = () => {
    const manager = mcpManager()
    if (manager === undefined) {
      return { ok: false, rows: [], error: 'MCP manager is unavailable', managerAvailable: false }
    }
    try {
      if (typeof manager.inventory === 'function') {
        const rows = manager.inventory()
        if (Array.isArray(rows)) return { ok: true, rows, managerAvailable: true }
      }
      const rows = typeof manager.list === 'function' ? manager.list() : null
      if (!Array.isArray(rows)) {
        return {
          ok: false,
          rows: [],
          error: 'MCP manager did not return a server inventory',
          managerAvailable: true,
        }
      }
      let configured = {}
      try {
        configured = manager.config?.servers?.get?.() ?? {}
      } catch {
        configured = {}
      }
      return {
        ok: true,
        managerAvailable: true,
        rows: rows.map(row => {
          const entry = configured?.[row.name]
          const configuredOwn = row.configured === true
            || (configured !== null && typeof configured === 'object' && Object.hasOwn(configured, row.name))
          let registered = !configuredOwn
          try {
            if (typeof manager.registrations?.has === 'function') {
              registered = manager.registrations.has(row.name) === true
            }
          } catch {
            // Keep the configuration-based fallback when registrations is not a live map.
          }
          return {
            name: row.name,
            toolLoading: entry?.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
            enabled: entry === undefined ? false : entry.enabled !== false,
            transport: entry?.transport === 'streamable-http' ? 'streamable-http' : 'stdio',
            configured: configuredOwn,
            registered,
            paused: false,
            status: row.status,
          }
        }),
      }
    } catch (error) {
      return {
        ok: false,
        rows: [],
        error: String(error?.message ?? error),
        managerAvailable: true,
      }
    }
  }

  /** Backward-compatible list view for non-destructive callers. */
  const mcpInventory = () => {
    const snapshot = mcpInventorySnapshot()
    return snapshot.ok ? snapshot.rows : []
  }

  /**
   * Release Toolbox's auto-stop pause for a server (and cancel its idle timer)
   * before a session starts using it again.
   */
  const MCP_RELEASE_TIMEOUT_MS = 5000
  const mcpReleaseHandle = async (handle) => {
    if (handle === null || typeof handle !== 'object' || typeof handle.release !== 'function') return
    let timer
    try {
      await Promise.race([
        Promise.resolve(handle.release()),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('pause release timed out')), MCP_RELEASE_TIMEOUT_MS)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const mcpResumeServer = async (server) => {
    const timer = mcpIdleTimers.get(server)
    if (timer !== undefined) {
      clearTimeout(timer.timer ?? timer)
      mcpIdleTimers.delete(server)
    }
    const handle = mcpPauseHandles.get(server)
    if (handle === undefined) return true
    const identity = mcpPauseManagers.get(server)
    mcpPauseHandles.delete(server)
    mcpPauseManagers.delete(server)
    try {
      await mcpReleaseHandle(handle)
      return true
    } catch (error) {
      if (!mcpDisposed) {
        mcpPauseHandles.set(server, handle)
        if (identity !== undefined) mcpPauseManagers.set(server, identity)
      }
      log(`MCP server ${server}: resume failed: ${String(error?.message ?? error)}`)
      return false
    }
  }

  /**
   * The official manager must know the server before a session load can use
   * it. Toolbox-held auto-stop pauses are released here; pauses owned by other
   * callers stay in force.
   */
  const mcpPrepareServerForUse = async (server) => {
    if (mcpDisposed) return { ok: false, reason: 'plugin-unloading', error: 'plugin is unloading' }
    if (mcpManager() === undefined) return { ok: false, reason: 'manager-unavailable', error: 'MCP manager is unavailable' }
    let row = mcpInventory().find(candidate => candidate.name === server)
    if (row === undefined) return { ok: false, reason: 'server-unavailable', error: `MCP server "${server}" is not available` }
    if (row.enabled === false) return { ok: false, reason: 'server-disabled', error: `MCP server "${server}" is disabled` }
    if (row.paused === true) {
      await mcpResumeServer(server)
      if (mcpDisposed) return { ok: false, reason: 'plugin-unloading', error: 'plugin is unloading' }
      row = mcpInventory().find(candidate => candidate.name === server)
      if (row === undefined || row.paused === true) {
        return { ok: false, reason: 'server-paused', error: `MCP server "${server}" is paused by another owner` }
      }
    }
    // DSH's manager only reconnects a server whose retry budget is exhausted
    // when restart() is called. Trigger that lazily on a model-issued load so
    // a failed/closed server is not an immediate dead end.
    if (row !== undefined && row.enabled !== false) {
      const statusName = row.status?.state
      const manager = mcpManager()
      if ((statusName === 'failed' || statusName === 'closed') && typeof manager?.restart === 'function') {
        try {
          await manager.restart(server)
          if (mcpDisposed) return { ok: false, reason: 'plugin-unloading', error: 'plugin is unloading' }
          row = mcpInventory().find(candidate => candidate.name === server)
        } catch (error) {
          log(`MCP server ${server}: restart failed: ${String(error?.message ?? error)}`)
        }
      }
    }
    return { ok: true, row }
  }

  // A model-issued load waits briefly for a connecting server instead of
  // failing immediately: DSH can still be mounting the instance and
  // registering its tools for a few seconds after a pause is released.
  const MCP_LOAD_WAIT_MS = 8000
  const MCP_LOAD_RETRY_AFTER_MS = 5000
  const MCP_LOAD_POLL_MS = 200

  /** Live facts for one managed server, safe to expose to the model/tools. */
  const mcpServerFacts = (server) => {
    const row = mcpInventory().find(candidate => candidate.name === server)
    const config = mcpServerConfigOf(server)
    const serverState = row === undefined
      ? 'unavailable'
      : row.paused === true
        ? 'paused'
        : typeof row.status?.state === 'string' && row.status.state !== ''
          ? row.status.state
          : 'unknown'
    const toolCount = typeof row?.status?.toolCount === 'number' ? row.status.toolCount : 0
    const selected = config?.selected
    const selectedCount = selected === null || selected === undefined
      ? (Array.isArray(config?.knownTools) ? config.knownTools.length : toolCount)
      : selected.length
    return {
      row,
      config,
      serverState,
      toolCount,
      selectedCount,
      noSelection: Array.isArray(selected) && selected.length === 0,
    }
  }

  const mcpSessionTargetOf = (agent, server) => {
    const record = state.sessions[agent?.id]?.mcp?.[server]
    return record === undefined ? null : record.target
  }

  /**
   * Why a managed server is not ready to load right now, or null when it is.
   * `serverState`, `toolCount`, `selectedCount`, `retryable` and
   * `retryAfterMs` are returned so callers never have to guess the cause.
   */
  const mcpServerFailureOf = (server) => {
    const facts = mcpServerFacts(server)
    const { row, serverState, toolCount, selectedCount, noSelection, config } = facts
    const seconds = Math.round(MCP_LOAD_RETRY_AFTER_MS / 1000)
    const selectionNote = noSelection
      ? ` This server also has 0 tools selected in Toolbox settings (Settings → MCP → ${server}); server-level load will include nothing until tools are selected, but loading tools by name works once it is connected.`
      : ''
    const make = (reason, error, nextAction, optional = {}) => ({
      reason,
      error,
      nextAction,
      retryable: optional.retryable === true,
      ...(optional.retryAfterMs === undefined ? {} : { retryAfterMs: optional.retryAfterMs }),
      serverState,
      toolCount,
      selectedCount,
    })
    if (row === undefined) {
      return make('server-unavailable', `MCP server "${server}" is not available to the MCP manager.`, 'Check the server name and its configuration in MCP settings.')
    }
    if (row.paused === true) {
      return make('server-paused', `MCP server "${server}" is paused by another owner.`, 'Release the other pause on this server, then call tools_manager load again.')
    }
    if (row.enabled === false || serverState === 'disabled') {
      return make('server-disabled', `MCP server "${server}" is disabled.`, 'Enable it in MCP settings, then call tools_manager load again.')
    }
    if (serverState === 'connecting' || serverState === 'reconnecting') {
      return make(
        'server-connecting',
        `MCP server "${server}" is ${serverState} (${toolCount} tools registered so far); wait about ${seconds}s and retry.${selectionNote}`,
        `Wait about ${seconds} seconds, then call tools_manager load again${noSelection ? ' with names:[...] (or select tools in Toolbox settings first)' : ''}.`,
        { retryable: true, retryAfterMs: MCP_LOAD_RETRY_AFTER_MS },
      )
    }
    if (serverState === 'failed') {
      return make('server-connect-failed', `MCP server "${server}" failed to connect.${selectionNote}`, `Retry with tools_manager load; if it still fails, check this server's configuration in MCP settings.`, { retryable: true, retryAfterMs: MCP_LOAD_RETRY_AFTER_MS })
    }
    if (serverState === 'closed') {
      return make('server-closed', `MCP server "${server}" is closed.${selectionNote}`, `Retry tools_manager load to reconnect it.`, { retryable: true, retryAfterMs: MCP_LOAD_RETRY_AFTER_MS })
    }
    if (serverState === 'waiting-authorization') {
      return make('server-waiting-authorization', `MCP server "${server}" is waiting for authorization.`, 'Complete authorization for this server in MCP settings, then call tools_manager load again.')
    }
    if (serverState === 'waiting-credentials') {
      return make('server-waiting-credentials', `MCP server "${server}" is waiting for credentials.`, 'Provide the required credentials in MCP settings, then call tools_manager load again.')
    }
    const expected = Array.isArray(config?.knownTools) ? config.knownTools.length : 0
    if (serverState === 'connected' && toolCount === 0 && expected > 0) {
      return make(
        'server-tools-pending',
        `MCP server "${server}" is connected but none of its ${expected} known tools have registered yet; retry shortly.${selectionNote}`,
        `Wait about ${seconds} seconds, then call tools_manager load again.`,
        { retryable: true, retryAfterMs: MCP_LOAD_RETRY_AFTER_MS },
      )
    }
    return null
  }

  /** Wait for a connecting/reconnecting server (and its tool registration). */
  const mcpWaitForServerSettled = async (server, timeoutMs = MCP_LOAD_WAIT_MS) => {
    const started = Date.now()
    let row = mcpInventory().find(candidate => candidate.name === server)
    for (;;) {
      if (mcpDisposed) return row
      if (row === undefined || row.enabled === false || row.paused === true) return row
      const serverState = row.status?.state
      const toolCount = typeof row.status?.toolCount === 'number' ? row.status.toolCount : null
      const known = state.mcp.servers[server]?.knownTools?.length ?? 0
      const settling = serverState === 'connecting' || serverState === 'reconnecting'
        || (serverState === 'connected' && toolCount === 0 && known > 0)
      const elapsed = Date.now() - started
      if (!settling || elapsed >= timeoutMs) {
        // A server that has been connected with zero tools for the whole wait
        // window will not register the tools recorded by an earlier session:
        // they were removed from the server. Drop the stale known list so the
        // next readiness check does not fail as "server-tools-pending".
        if (elapsed >= timeoutMs && serverState === 'connected' && toolCount === 0 && known > 0) {
          const config = mcpServerConfigOf(server)
          if (config !== undefined && Array.isArray(config.knownTools) && config.knownTools.length > 0) {
            config.knownTools = []
            stateDirty = true
            scheduleSave()
            log(`MCP server ${server}: connected with no tools; cleared ${known} stale known tool(s)`)
          }
        }
        return row
      }
      await new Promise(resolve => {
        setTimeout(resolve, Math.min(MCP_LOAD_POLL_MS, timeoutMs - elapsed))
      })
      row = mcpInventory().find(candidate => candidate.name === server)
    }
  }

  const mcpPreparedFailureOf = (server, prepared) => {
    const facts = mcpServerFacts(server)
    return {
      reason: prepared.reason ?? 'load-failed',
      error: prepared.error ?? `MCP server "${server}" cannot be used right now`,
      nextAction: 'Check the MCP server configuration in MCP settings.',
      retryable: false,
      serverState: facts.serverState,
      toolCount: facts.toolCount,
      selectedCount: facts.selectedCount,
    }
  }

  const mcpNoSelectionFailureOf = (server) => {
    const facts = mcpServerFacts(server)
    return {
      reason: 'no-tools-selected',
      error: `MCP server "${server}" has no tools selected in Toolbox settings, so loading the server has nothing to include; select at least one tool (Settings → MCP → ${server}) or load specific tools by name.`,
      nextAction: `Select tools in Toolbox settings, or call tools_manager load with names:[...] (for example "mcp__${server}__<tool>").`,
      retryable: false,
      serverState: facts.serverState,
      toolCount: facts.toolCount,
      selectedCount: facts.selectedCount,
    }
  }

  /** Why one tool name cannot be loaded/unloaded, or null when it can. */
  const mcpToolBlockOf = (name, entry, server, config) => {
    if (entry === undefined) {
      if (server !== null) {
        return {
          reason: 'tool-not-registered',
          error: `MCP tool "${name}" is not currently listed for server "${server}".`,
          nextAction: 'If the server is connecting, wait and retry; otherwise verify the tool name with tools_manager search (disabled or unpublished tools cannot be loaded).',
          retryable: false,
        }
      }
      return { reason: 'unknown-tool', error: `Unknown tool "${name}".`, nextAction: 'Use tools_manager list or search to see available tool names.', retryable: false }
    }
    if (entry.state === 'off' || config?.tools?.[name] === 'off') {
      return {
        reason: 'tool-disabled',
        error: `Tool "${name}" is disabled/unpublished in Toolbox (state: off) and cannot be loaded.`,
        nextAction: server === null ? 'Enable the tool in Toolbox settings if it should be loadable.' : `Enable it in Toolbox settings (Settings → MCP → ${server}) if it should be loadable.`,
        retryable: false,
      }
    }
    if (entry.guidance) {
      return { reason: 'fixed-tool', error: `Tool "${name}" is a guidance tool and cannot be toggled.`, nextAction: 'Use it as provided; no load call is needed.', retryable: false }
    }
    if (entry.protected) {
      return { reason: 'protected-tool', error: `Tool "${name}" is protected and cannot be toggled.`, nextAction: 'Use it as provided; no load call is needed.', retryable: false }
    }
    if (entry.unmanageable) {
      return { reason: 'unmanageable-tool', error: `Tool "${name}" is owned by the Agent and cannot be hidden or loaded.`, nextAction: 'Use it as provided; no load call is needed.', retryable: false }
    }
    return null
  }

  /** The official configuration location that owns one server entry, if editable here. */
  const mcpServerEditTarget = (server) => {
    const manager = mcpManager()
    const editor = (() => {
      try {
        return ctx.get('configEditor')
      } catch {
        return undefined
      }
    })()
    if (editor === undefined || typeof editor.entries !== 'function'
      || typeof editor.edit !== 'function' || typeof editor.editRow !== 'function') {
      return null
    }
    let entries
    try {
      entries = editor.entries()
    } catch {
      return null
    }
    if (!Array.isArray(entries)) return null
    let configured = {}
    try {
      configured = manager?.config?.servers?.get?.() ?? {}
    } catch {
      configured = {}
    }
    if (configured !== null && typeof configured === 'object' && Object.hasOwn(configured, server)) {
      const managerEntry = entries.find(entry => entry?.options?.name === '@deepseek-ai/dsh-mcp-manager')
      if (managerEntry !== undefined) return { kind: 'config', editor, entry: managerEntry }
    }
    const row = entries.find(entry =>
      entry?.options?.name === '@deepseek-ai/dsh-mcp-manager/server'
      && entry?.options?.config?.serverName === server)
    if (row !== undefined) return { kind: 'row', editor, entry: row }
    return null
  }

  /** Switch one official on-demand server to eager after the user asks Toolbox to manage it. */
  const mcpConvertServerToEager = async (server) => {
    if (mcpDisposed) return { ok: false, error: 'plugin is unloading' }
    const row = mcpInventory().find(candidate => candidate.name === server)
    if (row === undefined) return { ok: false, error: `MCP server "${server}" is not available` }
    if (row.toolLoading === 'eager') return { ok: true }
    const target = mcpServerEditTarget(server)
    if (target === null) {
      return { ok: false, error: `MCP server "${server}" is not editable here (its owning plugin may register it directly); unavailable tools fall back to that server's official mode` }
    }
    try {
      if (target.kind === 'config') {
        await target.editor.edit(target.entry, (current) => {
          const servers = current?.servers
          if (servers === null || typeof servers !== 'object' || Array.isArray(servers)
            || !Object.hasOwn(servers, server)) {
            throw new Error(`server "${server}" is no longer in the manager's servers configuration`)
          }
          return {
            ...current,
            servers: {
              ...servers,
              [server]: { ...servers[server], toolLoading: 'eager' },
            },
          }
        })
      } else {
        await target.editor.editRow(target.entry, (current) => ({
          ...current,
          toolLoading: 'eager',
        }))
      }
      if (mcpDisposed) return { ok: false, error: 'plugin is unloading' }
      return { ok: true }
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
  }

  const mcpDefaultSelection = (config) => {
    if (config === undefined || config === null) return null
    return config.selected === null ? null : uniqueStrings(config.selected)
  }

  const mcpUnionActive = (record, selection) => {
    if (selection === null) {
      record.active = null
      return
    }
    if (record.active === null) return
    const next = new Set(Array.isArray(record.active) ? record.active : [])
    for (const name of selection) next.add(name)
    record.active = [...next]
  }

  /**
   * Turn on (or load) one managed server for this session. The caller still
   * applies the resulting surface and saves state.
   */
  const mcpMarkServerOn = (agent, server, { selection, loadTools = false } = {}) => {
    const config = mcpServerConfigOf(server)
    if (config?.managed !== true) return { ok: false, reason: 'server-not-managed', error: `MCP server "${server}" is not managed by Toolbox` }
    const session = sessionOf(agent)
    const before = session.mcp[server]
    const previous = before === undefined
      ? undefined
      : {
          target: before.target,
          active: Array.isArray(before.active) ? [...before.active] : before.active,
          offApplied: before.offApplied === true,
        }
    let record = session.mcp[server]
    if (record === undefined) {
      record = session.mcp[server] = {
        target: 'on',
        active: selection === undefined ? mcpDefaultSelection(config) : selection,
        offApplied: false,
      }
    } else if (record.target === 'off') {
      const wasApplied = record.offApplied === true
      record.target = 'on'
      record.offApplied = false
      if (wasApplied) {
        record.active = selection === undefined ? mcpDefaultSelection(config) : selection
      } else if (selection !== undefined) {
        mcpUnionActive(record, selection)
      } else if (record.active !== null && record.active.length === 0) {
        record.active = mcpDefaultSelection(config)
      }
    } else if (selection !== undefined) {
      mcpUnionActive(record, selection)
    } else if (loadTools) {
      const wanted = mcpDefaultSelection(config)
      if (wanted === null) record.active = null
      else mcpUnionActive(record, wanted)
    }
    // Loading a server with an empty selection would expose zero tools while
    // the session record still reads as enabled. Reject the change and restore
    // the record so the session view stays truthful.
    if (Array.isArray(record.active) && record.active.length === 0) {
      if (previous === undefined) delete session.mcp[server]
      else session.mcp[server] = previous
      return {
        ok: false,
        reason: 'no-tools-selected',
        error: `MCP server "${server}" has no tools selected; select at least one tool in its Toolbox settings before loading it in this session`,
      }
    }
    if (loadTools) {
      const loaded = new Set(session.loaded ?? [])
      for (const name of mcpOnDemandLoadedNames(agent, session, server)) loaded.add(name)
      session.loaded = [...loaded]
    }
    stateDirty = true
    return { ok: true, record, session }
  }

  /** Mark one managed server off for this session. Removals are applied at compaction. */
  const mcpMarkServerOff = (agent, server) => {
    const config = mcpServerConfigOf(server)
    if (config?.managed !== true) return { ok: false, error: `MCP server "${server}" is not managed by Toolbox` }
    const session = sessionOf(agent)
    let record = session.mcp[server]
    if (record === undefined) {
      record = session.mcp[server] = { target: 'off', active: [], offApplied: false }
    } else if (record.target !== 'off') {
      record.target = 'off'
      record.offApplied = false
    }
    stateDirty = true
    return { ok: true, record, session }
  }

  /** Add explicit tools to a managed server's active set and (optionally) load them. */
  const mcpActivateTools = (agent, server, names, { load = true } = {}) => {
    const config = mcpServerConfigOf(server)
    if (config?.managed !== true) return { ok: false, reason: 'server-not-managed', error: `MCP server "${server}" is not managed by Toolbox` }
    const session = sessionOf(agent)
    let record = session.mcp[server]
    if (record === undefined) {
      record = session.mcp[server] = { target: 'on', active: uniqueStrings(names), offApplied: false }
    } else if (record.target === 'off') {
      const wasApplied = record.offApplied === true
      record.target = 'on'
      record.offApplied = false
      if (wasApplied) record.active = uniqueStrings(names)
      else mcpUnionActive(record, names)
    } else {
      mcpUnionActive(record, names)
    }
    if (load) {
      const loaded = new Set(session.loaded ?? [])
      for (const name of mcpOnDemandLoadedNames(agent, session, server, { names, requireServerActive: false })) loaded.add(name)
      session.loaded = [...loaded]
    }
    stateDirty = true
    return { ok: true, record, session }
  }

  /** These tools cannot be configured per session; the manager stays resident. */
  const PROTECTED = new Set(['tools_manager'])

  /**
   * Session override > session snapshot > preset default, normalized.
   * Preset-native tools default to resident; outside tools use the global
   * "unlisted" default captured in the session snapshot. A built-in
   * per-preset default (for example standard's plugin_manager) sits above the
   * native/unlisted fallback but below every stored override.
   */
  const rawPolicy = (agent, name, native) => {
    if (PROTECTED.has(name)) return { state: 'resident' }
    if (!managed(agent)) return { state: 'resident' }
    const session = state.sessions[agent.id]
    const preset = presetOf(agent)
    let value
    if (session !== undefined && session.mode === 'custom'
      && session.tools !== null && typeof session.tools === 'object'
      && Object.hasOwn(session.tools, name)) {
      value = session.tools[name]
    } else if (session?.snapshot !== undefined && session.snapshot !== null) {
      if (session.snapshot.policy !== null && typeof session.snapshot.policy === 'object'
        && Object.hasOwn(session.snapshot.policy, name)) {
        value = session.snapshot.policy[name]
      }
    } else {
      const policy = preset !== null && Object.hasOwn(state.presets, preset) ? state.presets[preset] : undefined
      if (policy !== undefined && Object.hasOwn(policy, name)) value = policy[name]
    }
    const unlisted = session?.snapshot?.unlisted ?? state.defaults.unlisted
    const residentByDefault = isResidentByDefault(name)
    // A managed MCP server's dedicated per-tool policy is the default once the
    // session explicitly loaded that server. Explicit session/preset entries
    // still win, so the ordinary tool-level controls remain compatible.
    let mcpFallback
    if (session?.mcp !== undefined) {
      const server = mcpServerNameOfTool(name)
      const config = server === null ? undefined : mcpServerConfigOf(server)
      if (config?.managed === true && session.mcp[server] !== undefined) {
        const configured = config.tools?.[name]
        mcpFallback = STATES.has(configured) ? configured : 'resident'
      }
    }
    const presetDefault = preset === null ? undefined : PRESET_TOOL_DEFAULTS[preset]?.[name]
    const fallback = mcpFallback
      ?? presetDefault
      ?? (native instanceof Set && !native.has(name) && !residentByDefault ? unlisted : 'resident')
    return normalizePolicy(value, fallback)
  }

  const catalog = (agent) => {
    const visible = refreshKnown(agent)
    const current = currentToolNames(agent, visible)
    const agentOwn = agentOwnToolNames(agent)
    const session = state.sessions[agent.id] ?? { loaded: [] }
    // A tool another plugin restricted is absent from the Agent's visible
    // surface. Do not list it in this session's Toolbox, even when a cached
    // definition predates that restriction. Only Toolbox's own deny keeps a
    // hidden tool listed so it remains manageable until compaction.
    const ownDenied = new Set(Array.isArray(session.appliedDeny) ? session.appliedDeny : [])
    const scopeAvailable = visible !== null && current !== null
    const definitions = [...(known.get(agent.id)?.values() ?? [])]
      .filter(definition => definition.name !== PTC_ENTRY)
      .filter(definition => current === null || current.has(definition.name))
      .filter(definition => !scopeAvailable || visible.has(definition.name) || ownDenied.has(definition.name))
    const loaded = new Set(Array.isArray(session.loaded) ? session.loaded : [])
    const dynamic = dynamicOn(agent)
    const enabled = state.enabled === true
    const native = nativeToolsForAgent(agent)
    const foreign = foreignPresetToolsOf(agent, native)
    const entries = definitions.filter(definition => foreign === null || !foreign.has(definition.name)).map(definition => {
      const isProtected = PROTECTED.has(definition.name)
      const unmanageable = agentOwn?.has(definition.name) === true
      const policy = rawPolicy(agent, definition.name, native)
      const guidance = definition.guidance === true
      let effective = policy.state
      if (isProtected) effective = enabled && !dynamic ? 'off' : 'resident'
      else if (unmanageable) effective = 'resident'
      else if (guidance) effective = 'resident'
      else if (!enabled) effective = 'resident'
      else if (!dynamic) effective = policy.state === 'off' ? 'off' : 'resident'
      const source = sourceInfoOf(definition.name)
      const gate = mcpGateOf(agent, definition.name)
      return {
        name: definition.name,
        guidance,
        protected: isProtected,
        unmanageable,
        description: typeof definition.description === 'string' ? definition.description : '',
        state: effective,
        native: native === null ? null : native.has(definition.name),
        residentByDefault: isResidentByDefault(definition.name),
        loaded: !unmanageable && loaded.has(definition.name),
        dynamic,
        source: source.source,
        official: source.official,
        experimental: source.experimental,
        bundle: source.bundle,
        mcpServer: gate?.server ?? (mcpServerNameOfTool(definition.name) ?? null),
        serverHidden: gate?.hidden === true,
        serverActive: gate === null ? null : gate.active,
      }
    })
    for (const entry of entries) {
      if (entry.mcpServer === null) continue
      const config = state.mcp.servers[entry.mcpServer]
      if (config?.managed !== true) continue
      if (!Array.isArray(config.knownTools)) config.knownTools = []
      if (config.knownTools.includes(entry.name)) continue
      config.knownTools = [...new Set([...config.knownTools, entry.name])].sort()
      stateDirty = true
      scheduleSave()
    }
    return entries
  }

  /**
   * Target-hidden names plus the subset disabled outright (rather than merely
   * an on-demand tool that is not loaded). The distinction matters while a tool
   * is still in the latest request header: an on-demand tool may stay callable
   * until compaction, while a disabled tool must deny calls during that wait.
   */
  const targetDenyDetails = (agent) => {
    const disabled = new Set()
    if (!state.enabled) return { names: [], disabled }
    const agentOwn = agentOwnToolNames(agent)
    const deny = []
    for (const entry of catalog(agent)) {
      // Agent-owned tools cannot be filtered by `tools.restrict`; pretending
      // to hide them would leave a permanent appliedDeny / pendingNextRemove.
      if (entry.unmanageable === true) continue
      if (entry.serverHidden) {
        deny.push(entry.name)
        const record = entry.mcpServer === null
          ? undefined
          : state.sessions[agent.id]?.mcp?.[entry.mcpServer]
        if (record?.target === 'off' || entry.state === 'off') disabled.add(entry.name)
        continue
      }
      if (entry.guidance) continue
      if (entry.state === 'off') {
        deny.push(entry.name)
        disabled.add(entry.name)
        continue
      }
      if (entry.state === 'on-demand' && !entry.loaded) deny.push(entry.name)
    }
    // Preset-scoped tools that belong to another preset are never available
    // here, even when the current policy would call them resident. Their
    // guidance stays hidden too, so add them after the guidance filter.
    const foreign = foreignPresetToolsOf(agent, nativeToolsForAgent(agent))
    if (foreign !== null) {
      for (const name of foreign) {
        if (agentOwn?.has(name) === true) continue
        if (!deny.includes(name)) deny.push(name)
      }
    }
    // `run_code` is the PTC root entry, not a binding. Refusing it here makes
    // even a future catalog regression harmless: DSH rejects it in restrict().
    const names = deny.filter(name => name !== PTC_ENTRY)
    disabled.delete(PTC_ENTRY)
    return { names, disabled }
  }

  /** The tools that should be hidden according to the target policy. */
  const targetDeny = (agent) => targetDenyDetails(agent).names

  const targetVisible = (state, loaded) =>
    state === 'resident' || (state === 'on-demand' && loaded === true)

  /**
   * A target that matches the model's current context is the undo baseline
   * for a pending difference. Settings can produce a pending change in either
   * direction: a new visible target not yet sent, or a hidden target that is
   * still in the loaded context. The previous target must therefore be kept
   * as the state *before* the click; matching only against the direction
   * (resident vs on-demand) would restore the wrong thing after a later
   * request.
   */
  const storedTargetVisible = (target) =>
    target !== undefined && target !== null && targetVisible(target.state, target.loaded === true)

  /**
   * Record the target to restore for a patch that created a pending
   * difference. Once the target and the actual context agree again, the undo
   * baseline is dropped. This is intentionally best-effort: changes made
   * through tools_manager/MCP use the same end-state diff and fall back to a
   * context-preserving target at undo time.
   */
  const syncPendingUndo = (agent, session, beforeTargets) => {
    if (!(beforeTargets instanceof Map) || beforeTargets.size === 0) return false
    const context = actualContext(agent, session)
    if (context === null) return false
    const denied = new Set(targetDeny(agent))
    const undo = session.pendingUndo !== null
      && typeof session.pendingUndo === 'object'
      && !Array.isArray(session.pendingUndo)
      ? session.pendingUndo
      : {}
    let changed = false
    for (const [name, before] of beforeTargets) {
      const currentVisible = !denied.has(name)
      const actualVisible = context.names.has(name)
      const existing = undo[name]
      if (currentVisible === actualVisible) {
        if (existing !== undefined) {
          delete undo[name]
          changed = true
        }
        continue
      }
      if (existing !== undefined && storedTargetVisible(existing) === actualVisible) continue
      // The new target makes the settings differ from the actual context.
      // Store the target from before the click only when that target was the
      // one matching the actual context; a still-pending previous change has
      // no meaningful undo baseline.
      if (before.visible === actualVisible && before.visible !== currentVisible) {
        undo[name] = { state: before.state, loaded: before.loaded === true }
        changed = true
      } else if (existing !== undefined) {
        delete undo[name]
        changed = true
      }
    }
    if (Object.keys(undo).length === 0) {
      if (session.pendingUndo !== undefined) {
        delete session.pendingUndo
        changed = true
      }
    } else if (session.pendingUndo !== undo) {
      session.pendingUndo = undo
      changed = true
    }
    if (changed) {
      stateDirty = true
      scheduleSave()
    }
    return changed
  }

  /**
   * Update the target policy. New denials (removals) take effect only when
   * `immediate` is set; otherwise they wait for the next successful compaction
   * (which starts a new prompt series). Additions always apply at once.
   */
  const applyPatch = (agent, patch, immediate = false, { keepLoaded = false } = {}) => {
    if (!managed(agent)) {
      applyTo(agent, { allowRemovals: immediate === true })
      return { accepted: {}, ignored: Object.keys(patch ?? {}) }
    }
    const session = sessionOf(agent)
    const agentOwn = agentOwnToolNames(agent)
    const accepted = {}
    const ignored = []
    for (const [name, value] of Object.entries(patch ?? {})) {
      const stored = policyValue(value)
      if (stored === undefined) continue
      if (isReservedMapKey(name) || PROTECTED.has(name) || agentOwn?.has(name) === true) {
        ignored.push(name)
        continue
      }
      accepted[name] = stored
    }
    const beforeTargets = new Map()
    const keepAsLoaded = new Set()
    if (Object.keys(accepted).length > 0) {
      // Switching a loaded resident tool to on-demand means "stop being
      // permanent", not "disappear now". It becomes an on-demand tool that is
      // already loaded and follows the normal unload-after-compaction
      // lifecycle. A tool that was never actually declared (for example an
      // on-demand tool that was briefly set resident and back) must still
      // become on-demand/unloaded immediately.
      const declared = keepLoaded ? actualContext(agent, session)?.declared ?? null : null
      for (const entry of catalog(agent)) {
        if (!Object.hasOwn(accepted, entry.name)) continue
        beforeTargets.set(entry.name, {
          state: entry.state,
          loaded: entry.loaded === true,
          visible: !(
            entry.serverHidden === true
            || entry.state === 'off'
            || (entry.state === 'on-demand' && entry.loaded !== true)
          ),
        })
        if (keepLoaded
          && accepted[entry.name] === 'on-demand'
          && entry.state === 'resident'
          && entry.guidance !== true
          && entry.protected !== true
          && entry.serverHidden !== true
          && declared !== null
          && declared.has(entry.name)) {
          keepAsLoaded.add(entry.name)
        }
      }
      if (keepAsLoaded.size > 0) {
        const loaded = new Set(Array.isArray(session.loaded) ? session.loaded : [])
        let loadedChanged = false
        for (const name of keepAsLoaded) {
          if (loaded.has(name)) continue
          loaded.add(name)
          loadedChanged = true
        }
        if (loadedChanged) {
          session.loaded = [...loaded]
          stateDirty = true
        }
      }
      session.mode = 'custom'
      session.tools = { ...session.tools, ...accepted }
      stateDirty = true
    }
    applyTo(agent, { allowRemovals: immediate === true })
    syncPendingUndo(agent, session, beforeTargets)
    return { accepted, ignored }
  }

  /** Reset to the current preset/default policy; removals wait for compaction unless immediate. */
  const resetToFollow = (agent, immediate = false) => {
    const session = sessionOf(agent)
    session.mode = 'follow'
    session.tools = {}
    session.loaded = []
    delete session.pendingUndo
    session.snapshot = snapshotFor(agent)
    // D12: reset adopts the current managed-server defaults; server autoLoad
    // settings create fresh explicit records for this session.
    session.mcp = {}
    initializeMcpForSession(agent, session)
    stateDirty = true
    applyTo(agent, { allowRemovals: immediate === true })
  }

  /** Merge visible definitions into the session's known catalog; null if unavailable. */
  const refreshKnown = (agent) => {
    try {
      if (isPtcCandidate(agent)) {
        // A PTC root's `getAll` exposes only `run_code`; its real tool surface
        // is the set of registrations the scope resolves. `visible()` is that
        // surface, while `names().known` also lists entries a per-Agent
        // registry owns but never added to this Agent (such as the skill-gated
        // document, plan-mode and agent-team tools), which are not bindings.
        // Definitions come from `getRegistration()` (falling back to the older
        // `registered()`). A binding Toolbox itself denies reads as absent
        // from `visible()`; keep its cached definition so it stays manageable.
        const tools = ctx.get('tools')
        const scope = scopeOf(agent?.ctx)
        if (tools === undefined || tools === null || scope === undefined
          || typeof tools.names !== 'function') return null
        let map = known.get(agent.id)
        if (map === undefined) {
          map = new Map()
          known.set(agent.id, map)
        }
        const surface = ptcVisibleBindingNames(tools, scope)
        if (surface === null) {
          // Older hosts and test doubles without visible(): keep the old
          // pre-restriction known-set behavior.
          const view = tools.names(scope)
          const knownNames = view?.known
          if (knownNames === undefined || knownNames === null) return null
          const names = new Set()
          for (const name of knownNames) {
            if (typeof name !== 'string' || name === PTC_ENTRY) continue
            names.add(name)
            let definition
            try {
              definition = toolDefinitionOf(tools, name, scope)
            } catch {
              definition = undefined
            }
            if (definition !== undefined && definition !== null && definition.name === name) {
              map.set(name, {
                name,
                guidance: definition.guidance !== undefined,
                description: typeof definition.description === 'string' ? definition.description : '',
              })
            } else if (!map.has(name)) {
              map.set(name, { name, guidance: false, description: '' })
            }
          }
          return names
        }
        const record = state.sessions[agent.id]
        const ownDenied = new Set(Array.isArray(record?.appliedDeny) ? record.appliedDeny : [])
        for (const [name, cached] of [...map]) {
          if (surface.has(name)) continue
          if (ownDenied.has(name) && cached?.binding === true) continue
          map.delete(name)
        }
        for (const name of surface) {
          let definition
          try {
            definition = toolDefinitionOf(tools, name, scope)
          } catch {
            definition = undefined
          }
          if (definition !== undefined && definition !== null && definition.name === name) {
            map.set(name, {
              name,
              guidance: definition.guidance !== undefined,
              description: typeof definition.description === 'string' ? definition.description : '',
              binding: true,
            })
          } else if (!map.has(name)) {
            map.set(name, { name, guidance: false, description: '', binding: true })
          } else {
            map.get(name).binding = true
          }
        }
        return new Set(map.keys())
      }
      const visible = agentsTools(agent)?.getAll?.(agent) ?? []
      let map = known.get(agent.id)
      if (map === undefined) {
        map = new Map()
        known.set(agent.id, map)
      }
      const names = new Set()
      for (const definition of visible) {
        names.add(definition.name)
        map.set(definition.name, {
          name: definition.name,
          guidance: definition.guidance !== undefined,
          description: typeof definition.description === 'string' ? definition.description : '',
        })
      }
      return names
    } catch {
      // An unavailable registry leaves the last known catalog in place.
      return null
    }
  }

  const sameNames = (left, right) => left.length === right.length && left.every(name => right.includes(name))

  /**
   * Sequence number of the latest committed `request/header`, read from the
   * core tool-history state. Returns -1 when the session has no header yet and
   * null when that state is unavailable, so callers can keep the legacy rule.
   */
  const latestRequestHeaderSeq = (session) => {
    try {
      const view = session?.readonlyView?.()
      if (view === undefined || view === null || typeof view.getState !== 'function') return null
      const entry = view.getState('toolHistory')
      if (entry === null || entry === undefined || entry.meta?.error === true) return null
      const value = entry.value
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, 'headers')) return null
      if (value.headers === null || value.headers === undefined) return -1
      const seq = value.headers.seq
      return Number.isInteger(seq) && seq >= 0 ? seq : null
    } catch {
      return null
    }
  }

  /**
   * Whether a persisted compaction reset has been followed by a newer request
   * header while this plugin was not listening. A missing sequence means a
   * legacy record without calibration data; keep the reset in that case.
   */
  const resetFollowedByHeader = (session, record) => {
    if (record?.contextReset !== true) return false
    const stored = record.contextResetHeaderSeq
    if (!Number.isInteger(stored) || stored < -1) return false
    const latest = latestRequestHeaderSeq(session)
    return latest !== null && latest > stored
  }

  const clearContextReset = (record) => {
    if (record?.contextReset !== true && record?.contextResetHeaderSeq === undefined) return false
    delete record.contextReset
    delete record.contextResetHeaderSeq
    return true
  }

  /**
   * The two layers this panel compares:
   *
   * - target: the session/preset policy decided in settings;
   * - actual: the tools declared by the latest committed request header.
   *
   * `ToolHistory` retains old definitions for provider projection, so its
   * baseline plus historical additions is *not* the active surface: a tool
   * that was removed by a later header can still remain in that projection.
   * The latest request header is authoritative. Tool history is only a
   * fallback for sessions that predate request headers or do not expose one.
   * A successful compaction starts a new request series, so until the next
   * header arrives the old header is treated as reset (no tools actually in
   * the new series yet).
   *
   * `current` says whether the names come from a real request header. The UI
   * only reports "next send" states while `current` is true. `declared` is the
   * latest declared set even after a compaction reset, used to decide whether
   * a resident tool switching to on-demand was actually loaded. Returns null
   * when neither source is available; callers then keep the legacy cache-safe
   * rule.
   */
  const actualContext = (agent, record = agent === undefined ? undefined : state.sessions[agent.id]) => {
    const session = agent?.session
    if (session === undefined || session === null) return null
    if (isPtcActive(agent)) {
      // The PTC SDK surface is the visible binding set, not the top-level
      // request header (which contains only `run_code`).
      const bindings = ptcBindingNames(agent, record)
      if (bindings !== null) return { names: bindings, current: true, reset: false, declared: bindings }
    }
    const reset = record?.contextReset === true && !resetFollowedByHeader(session, record)
    const namesOf = (list) => {
      const names = new Set()
      for (const tool of Array.isArray(list) ? list : []) {
        if (typeof tool?.name === 'string') names.add(tool.name)
      }
      return names
    }
    let headerNames = null
    if (typeof session.requestHeader === 'function') {
      try {
        const header = session.requestHeader()
        if (header !== null && header !== undefined) headerNames = namesOf(header.tools)
      } catch {
        headerNames = null
      }
    }
    if (headerNames !== null) {
      return { names: reset ? new Set() : headerNames, current: true, reset, declared: headerNames }
    }
    let historyNames = null
    if (typeof session.toolHistory === 'function') {
      try {
        const history = session.toolHistory()
        if (history !== null && typeof history === 'object') {
          historyNames = namesOf(history.tools)
          for (const update of history.updates ?? []) {
            for (const tool of update?.additions ?? []) {
              if (typeof tool?.name === 'string') historyNames.add(tool.name)
            }
          }
        }
      } catch {
        historyNames = null
      }
    }
    if (historyNames === null) return null
    return { names: reset ? new Set() : historyNames, current: false, reset, declared: historyNames }
  }

  const toolHistoryState = (session) => {
    try {
      const view = session?.readonlyView?.()
      if (view === undefined || view === null || typeof view.getState !== 'function') return null
      const entry = view.getState('toolHistory')
      if (entry === null || entry === undefined || entry.meta?.error === true) return null
      const value = entry.value
      if (value === null || typeof value !== 'object' || !Object.hasOwn(value, 'headers')) return null
      return value
    } catch {
      return null
    }
  }

  /** Sequence of the header that started this declaration series, or null when unavailable. */
  const toolSeriesSeq = (session) => {
    const value = toolHistoryState(session)
    return value !== null && Number.isInteger(value.baselineSeq) ? value.baselineSeq : null
  }

  const toolSignature = (tools) => createHash('sha256').update(JSON.stringify(tools)).digest('hex')
  const routeModeKey = (provider, model) => `${provider}\u0000${model}`
  const seenRouteKey = (provider, model, mode) => `${routeModeKey(provider, model)}\u0000${mode}`

  const cachedToolUpdate = (provider, model) => {
    if (typeof provider !== 'string' || provider === '' || typeof model !== 'string' || model === '') return undefined
    const key = routeModeKey(provider, model)
    return toolUpdateModes.has(key) ? toolUpdateModes.get(key) : undefined
  }

  /** Resolve a provider route's tool-update mode once, without blocking the request. */
  const resolveToolUpdate = (provider, model, signal) => {
    const key = routeModeKey(provider, model)
    if (toolUpdateModes.has(key)) return Promise.resolve(toolUpdateModes.get(key))
    const pending = pendingToolUpdateModes.get(key)
    if (pending !== undefined) return pending
    const lookup = (async () => {
      try {
        const llm = ctx.get('llm')
        if (llm === undefined || llm === null || typeof llm.resolveModelInfo !== 'function') return null
        const info = await llm.resolveModelInfo(provider, model, signal)
        const mode = info?.toolUpdate === 'addition-only' || info?.toolUpdate === 'in-history'
          ? info.toolUpdate
          : null
        // A missing capability or a transient lookup failure is not a cached
        // answer: retry instead of permanently disabling seen-based handling.
        if (mode !== null) toolUpdateModes.set(key, mode)
        return mode
      } catch (error) {
        log(`tool-update mode lookup failed for ${provider}/${model}: ${String(error?.message ?? error)}`)
        return null
      } finally {
        pendingToolUpdateModes.delete(key)
      }
    })()
    pendingToolUpdateModes.set(key, lookup)
    return lookup
  }

  const rememberToolSignature = (sessionId, seriesSeq, routeKey, tools) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !Number.isInteger(seriesSeq)) return
    let row = seenToolSignatures.get(sessionId)
    if (row === undefined || row.seriesSeq !== seriesSeq) {
      row = { seriesSeq, routes: new Map() }
      seenToolSignatures.set(sessionId, row)
    }
    let seen = row.routes.get(routeKey)
    if (seen === undefined) {
      seen = new Set()
      row.routes.set(routeKey, seen)
    }
    const signature = toolSignature(tools)
    if (seen.has(signature)) return
    seen.add(signature)
    // Keep the in-memory evidence bounded; normal sessions produce far fewer shapes.
    if (seen.size > 128) seen.delete(seen.values().next().value)
  }

  /**
   * Signature the next request would project if this target were applied now,
   * or null when it cannot be computed safely.
   *
   * This deliberately handles only a pure narrowing of the current assembled
   * tool list: same series, known route mode, no unseen additions/redefinitions
   * and lexicographic declaration order. The DSH assembler sorts tools by name
   * by default; a custom tool order or any uncertainty falls back to the
   * existing deferred removal.
   */
  const seenRemovalSignature = (agent, record, context, visible, desired) => {
    try {
      if (context === null || context.current !== true || context.reset === true) return null
      if (!(visible instanceof Set) || !sameNameSet(visible, context.names)) return null
      if (!Array.isArray(record.appliedDeny)) return null
      const desiredSet = new Set(desired)
      // A name being released from the deny list would be an addition. For the
      // first version, only pure removals get the automatic shortcut.
      if (record.appliedDeny.some(name => !desiredSet.has(name))) return null
      const live = agent?.session
      if (live === null || live === undefined) return null
      let header
      try {
        header = live.requestHeader()
      } catch {
        return null
      }
      const headerTools = header?.tools
      if (!Array.isArray(headerTools) || headerTools.length === 0) return null
      for (let index = 1; index < headerTools.length; index += 1) {
        if (String(headerTools[index - 1]?.name) > String(headerTools[index]?.name)) return null
      }
      const liveDefinitions = agentsTools(agent)?.getAll?.(agent)
      if (!Array.isArray(liveDefinitions)) return null
      const definitionsByName = new Map(liveDefinitions.map(definition => [definition.name, definition]))
      for (const tool of headerTools) {
        const definition = definitionsByName.get(tool.name)
        if (definition === undefined
          || definition.description !== tool.description
          || JSON.stringify(definition.parameters ?? null) !== JSON.stringify(tool.parameters ?? null)
          || (definition.deferLoading === true) !== (tool.deferLoading === true)) return null
      }
      const removed = headerTools.filter(tool => desiredSet.has(tool.name)).map(tool => tool.name)
      if (removed.length === 0) return null
      const provider = header?.config?.provider
      const model = header?.config?.model
      const mode = cachedToolUpdate(provider, model)
      if (typeof mode !== 'string') return null
      const seriesSeq = toolSeriesSeq(live)
      if (seriesSeq === null) return null
      const routeKey = seenRouteKey(provider, model, mode)
      const row = seenToolSignatures.get(agent.id)
      const seen = row !== undefined && row.seriesSeq === seriesSeq ? row.routes.get(routeKey) : undefined
      if (seen === undefined || seen.size === 0) return null

      const previous = live.toolHistory()
      if (previous === null || previous === undefined
        || !Array.isArray(previous.tools) || !Array.isArray(previous.updates)) return null
      if (typeof live.deriveMessages !== 'function') return null
      const messages = live.deriveMessages()
      if (!Array.isArray(messages)) return null
      const messageId = '__dsh_tools_limit_seen_candidate__'
      const removalBlocks = removed.map(toolName => ({ type: 'tool-removal', toolName }))
      const updateMessage = { role: 'developer', id: messageId, content: removalBlocks }
      const history = {
        tools: previous.tools,
        updates: [...previous.updates, { messageId, additions: [] }],
      }
      const projected = projectToolUpdates([...messages, updateMessage], headerTools.filter(tool => !desiredSet.has(tool.name)), mode, history)
      if (!Array.isArray(projected?.tools)) return null
      const signature = toolSignature(projected.tools)
      return seen.has(signature) ? signature : null
    } catch (error) {
      log(`seen-signature candidate check failed for ${agent?.id}: ${String(error?.message ?? error)}`)
      return null
    }
  }

  /** The model-facing reason for a disabled tool that is waiting for compaction. */
  const disabledToolDenial = (name) =>
    `Tool "${name}" is currently disabled in this conversation by Toolbox. Do not call it; continue with the other available tools. It will leave the tool list after the next successful compaction.`

  /**
   * Guard disabled tools that are still declared until the next compaction.
   * The guard returns a normal tool error to the model; the tool itself never
   * executes. A tool that becomes re-enabled, is removed from the request, or
   * is finally denied at compaction leaves this set naturally. The same set
   * also feeds the earlier `tools/pre-execute` denial below, so an approval
   * prompt never gets in front of a Toolbox-disabled tool.
   */
  const syncDisabledGuard = (agent, names) => {
    const existing = disabledGuards.get(agent.id)
    if (names.size === 0) {
      if (existing !== undefined) releaseDisabledGuard(agent.id)
      return
    }
    if (existing !== undefined) {
      existing.names.clear()
      for (const name of names) existing.names.add(name)
      return
    }
    const tools = agentsTools(agent)
    if (tools === undefined || typeof tools.guard !== 'function') return
    const pending = new Set(names)
    let dispose
    try {
      dispose = tools.guard((execution) => {
        if (!pending.has(execution?.name)) return undefined
        return disabledToolDenial(execution.name)
      })
    } catch (error) {
      log(`tool guard failed for ${agent.id}: ${String(error?.message ?? error)}`)
      return
    }
    disabledGuards.set(agent.id, { dispose, names: pending })
  }

  const releaseDisabledGuard = (id) => {
    const existing = disabledGuards.get(id)
    if (existing === undefined) return
    disabledGuards.delete(id)
    try {
      existing.dispose?.()
    } catch {
      // Already released.
    }
  }

  /**
   * Recompute restrictions. A tool still present in the latest request header
   * (the model's actual loaded surface) follows the cache-safe rule: a new
   * denial is held back until `allowRemovals` is set (successful compaction or
   * an explicit immediate apply). A tool absent from that header — including a
   * tool that was merely made visible in the registry and changed back before
   * the next request — can be denied immediately, because removing it cannot
   * invalidate a cached prefix. A tool the Session has never processed
   * (including one whose registration disappeared and came back) follows the
   * same header rule: hidden immediately when absent from the latest header,
   * held back when present. The `fresh`/`knownTools` fast path is only needed
   * when no header or tool-history source is available; there a new tool's
   * initial hidden state applies immediately. A tool whose registration
   * disappeared is pruned from `knownTools`, so it can be recognized as new
   * again on that fallback path. Tools of a managed MCP server with no session
   * load record follow the same header rule: absent from the latest header they
   * hide immediately, while tools still present in the header wait for the next
   * successful compaction. An unloaded managed server must not expose tools to
   * a new request; the delay is only the cache-safe removal of an old surface.
   * After a successful compaction the
   * next request starts a new series, so `contextReset` keeps every old-series
   * tool eligible for immediate removal until that request is built. v10→v11
   * migration seeds `knownTools: []`, making the next apply reconcile the old
   * pending-hide state once.
   */
  const applyTo = (agent, { allowRemovals = false } = {}) => {
    if (disposed) return
    try {
      const tools = agentsTools(agent)
      if (tools === undefined) return
      const session = sessionOf(agent)
      // A PTC binding lives in the system-prompt SDK, not the top-level tool
      // header. There is no compaction-gated delay for it: applying the new
      // restriction now changes only the next step's `tools:sdk`, which the
      // host can append as an in-history system update.
      if (isPtcActive(agent)) allowRemovals = true
      if (resetFollowedByHeader(agent?.session, session)) {
        clearContextReset(session)
        stateDirty = true
        scheduleSave()
      }
      const active = state.enabled === true
      const dynamic = dynamicOn(agent)
      const priorEntry = entryState.get(agent.id)
      // Entering management (a plugin load/enable, or a disabled -> enabled
      // switch) and entering dynamic mode for a session are the safe points to
      // trust the conversation's current tool list. Until then persisted
      // denials can be stale because the plugin was not enforcing them.
      const entered = active && (
        priorEntry === undefined
        || priorEntry.active !== true
        || (dynamic === true && priorEntry.dynamic !== true)
      )
      const target = targetDenyDetails(agent)
      const visible = refreshKnown(agent)
      const desired = target.names
      const context = actualContext(agent, session)
      const hadKnownTools = Array.isArray(session.knownTools)
      const knownNames = hadKnownTools ? new Set(session.knownTools) : new Set()
      let prunedKnownTools = false
      if (hadKnownTools && visible !== null) {
        const current = currentToolNames(agent, visible)
        if (current !== null) {
          for (const name of [...knownNames]) {
            if (current.has(name)) continue
            knownNames.delete(name)
            prunedKnownTools = true
          }
        }
      }
      const fresh = visible !== null && hadKnownTools
        ? new Set([...visible].filter(name => {
          if (PROTECTED.has(name)) return false
          if (!knownNames.has(name)) return true
          // A managed MCP server that this session has never loaded must not
          // expose tools. If the server is managed after the session already
          // saw its tools through the generic policy, hide them immediately
          // instead of waiting for a compaction.
          const gate = mcpGateOf(agent, name)
          return gate !== null && gate.record === undefined
        }))
        : new Set()
      let applied
      let autoImmediate = false
      if (allowRemovals) applied = desired
      else if (context === null) {
        // Without a request-header/tool-history source the cache-safe rule is
        // the legacy one: a brand-new session takes its target immediately;
        // an already-managed session keeps old denials and only adds new ones
        // when they are known to be fresh. Never guess that an unknown tool
        // surface can safely shrink.
        if (session.appliedDeny === undefined) applied = desired
        else {
          const previous = new Set(session.appliedDeny)
          applied = desired.filter(name => previous.has(name) || fresh.has(name))
        }
      }
      else if (entered || session.appliedDeny === undefined) {
        // A first reconciliation after activation (or the first time this
        // session is seen) keeps tools that are currently declared. Missing
        // target-visible tools become additions; hidden tools that are still
        // in the header wait for a successful compaction.
        applied = desired.filter(name => !context.names.has(name))
      }
      else {
        const previous = new Set(session.appliedDeny)
        // A successful compaction starts a fresh prompt series; nothing from
        // the old series is in context for the next request until it is built.
        // Without a queryable current declaration set the legacy rule stays in
        // force. The latest request header is the actual loaded set; historical
        // additions in toolHistory are only a fallback when no header exists.
        applied = desired.filter(name =>
          previous.has(name)
          || !context.names.has(name))
        if (!sameNames(applied, desired)) {
          const signature = seenRemovalSignature(agent, session, context, visible, desired)
          if (signature !== null) {
            autoImmediate = true
            applied = desired
            log(`session ${agent.id}: immediate removal matches a seen tool signature (${signature.slice(0, 16)})`)
          }
        }
      }
      if (applied.includes(PTC_ENTRY)) applied = applied.filter(name => name !== PTC_ENTRY)
      const immediateRemoval = allowRemovals || autoImmediate
      const appliedSet = new Set(applied)
      const guarded = new Set()
      if (!immediateRemoval && context !== null) {
        for (const name of target.disabled) {
          if (context.names.has(name) && !appliedSet.has(name)) guarded.add(name)
        }
      }
      syncDisabledGuard(agent, guarded)
      const before = Array.isArray(session.appliedDeny) ? session.appliedDeny : []
      const unchanged = session.appliedDeny !== undefined && sameNames(before, applied)
      if (!unchanged || (disposers.get(agent.id) === undefined && applied.length > 0)) {
        const previous = disposers.get(agent.id)
        if (previous !== undefined) {
          try {
            previous()
          } catch {
            // Already released.
          }
          disposers.delete(agent.id)
        }
        if (applied.length > 0) {
          disposers.set(agent.id, tools.restrict({ deny: applied }))
          log(`session ${agent.id}: deny [${applied.join(',')}]`)
        }
      }
      let changed = false
      // A tool in the Agent's own scope can no longer be hidden, so it cannot
      // be an on-demand "loaded" entry or a pending undo target. Drop the old
      // bookkeeping left by the ineffective deny; its saved policy entry is
      // kept but ignored while the tool stays unmanageable.
      const agentOwn = agentOwnToolNames(agent)
      if (agentOwn !== null) {
        if (Array.isArray(session.loaded) && session.loaded.some(name => agentOwn.has(name))) {
          session.loaded = session.loaded.filter(name => !agentOwn.has(name))
          stateDirty = true
          changed = true
        }
        if (session.pendingUndo !== null && typeof session.pendingUndo === 'object'
          && Object.keys(session.pendingUndo).some(name => agentOwn.has(name))) {
          for (const name of Object.keys(session.pendingUndo)) if (agentOwn.has(name)) delete session.pendingUndo[name]
          if (Object.keys(session.pendingUndo).length === 0) delete session.pendingUndo
          stateDirty = true
          changed = true
        }
      }
      if (session.appliedDeny === undefined || !sameNames(before, applied)) {
        session.appliedDeny = applied
        stateDirty = true
        changed = true
      }
      // An explicit immediate apply also completes the MCP server's "off"
      // boundary: its tools are hidden now, so it must stop holding the
      // auto-stop lease without waiting for a successful compaction. The
      // delayed (cache-safe) path still completes the boundary in `onCompaction`.
      if (immediateRemoval && session.mcp !== null && typeof session.mcp === 'object') {
        const offServers = new Set()
        let offChanged = false
        for (const [server, serverRecord] of Object.entries(session.mcp)) {
          if (serverRecord?.target !== 'off') continue
          offServers.add(server)
          if (serverRecord.offApplied !== true || (Array.isArray(serverRecord.active) && serverRecord.active.length > 0)) {
            serverRecord.active = []
            serverRecord.offApplied = true
            offChanged = true
          }
        }
        if (offServers.size > 0 && Array.isArray(session.loaded)) {
          const kept = session.loaded.filter(name => {
            const server = mcpServerNameOfTool(name)
            return server === null || !offServers.has(server)
          })
          if (kept.length !== session.loaded.length) {
            session.loaded = kept
            offChanged = true
          }
        }
        if (offChanged) {
          stateDirty = true
          changed = true
        }
      }
      if (visible !== null) {
        if (!hadKnownTools) {
          session.knownTools = [...visible].sort()
          stateDirty = true
          changed = true
        } else {
          let grew = false
          for (const name of visible) {
            if (!knownNames.has(name)) {
              knownNames.add(name)
              grew = true
            }
          }
          if (grew || prunedKnownTools) {
            session.knownTools = [...knownNames].sort()
            stateDirty = true
            changed = true
          }
        }
      }
      if (changed) scheduleSave()
      entryState.set(agent.id, { active, dynamic })
      scheduleMcpLifecycle()
    } catch (error) {
      log(`apply failed for ${agent?.id}: ${String(error?.message ?? error)}`)
    }
  }

  const applyAll = (scope) => {
    try {
      for (const agent of scope.agents.list()) applyTo(agent)
    } catch {
      // No live agents yet.
    }
  }

  /**
   * Discard pending setting changes for the named tools: put the setting back
   * on the side of the actual context. When the session's state pills recorded
   * the target that existed before the pending change, restore it exactly.
   * Otherwise keep the tool's current kind (on-demand stays on-demand) while
   * matching visibility.
   */
  const undoPending = (agent, names) => {
    if (!managed(agent)) return { changed: 0 }
    const session = sessionOf(agent)
    const context = actualContext(agent, session)
    const applied = new Set(Array.isArray(session.appliedDeny) ? session.appliedDeny : [])
    const entries = new Map(catalog(agent).map(entry => [entry.name, entry]))
    const undo = session.pendingUndo !== null
      && typeof session.pendingUndo === 'object'
      && !Array.isArray(session.pendingUndo)
      ? session.pendingUndo
      : undefined
    const loaded = new Set(Array.isArray(session.loaded) ? session.loaded : [])
    let changed = 0
    for (const name of names) {
      if (typeof name !== 'string' || name === '' || PROTECTED.has(name)) continue
      const entry = entries.get(name)
      if (entry === undefined || entry.guidance === true || entry.serverHidden === true) continue
      const actualVisible = context === null ? !applied.has(name) : context.names.has(name)
      const currentVisible = !(entry.state === 'off' || (entry.state === 'on-demand' && entry.loaded !== true))
      if (currentVisible === actualVisible) continue
      let chosen
      const recorded = undo?.[name]
      if (recorded !== undefined && storedTargetVisible(recorded) === actualVisible) chosen = recorded
      else if (actualVisible) {
        if (entry.loaded === true) chosen = { state: 'on-demand', loaded: true }
        else if (entry.state === 'on-demand') chosen = { state: 'on-demand', loaded: true }
        else if (entry.state === 'off') chosen = { state: 'resident', loaded: false }
      } else if (entry.state === 'resident' || entry.loaded === true) {
        chosen = { state: 'on-demand', loaded: false }
      }
      if (chosen === undefined) continue
      session.mode = 'custom'
      session.tools = { ...session.tools, [name]: chosen.state }
      if (chosen.loaded === true) loaded.add(name)
      else loaded.delete(name)
      if (undo !== undefined) delete undo[name]
      changed += 1
    }
    if (changed === 0) return { changed: 0 }
    session.loaded = [...loaded]
    if (session.pendingUndo !== undefined && Object.keys(session.pendingUndo).length === 0) {
      delete session.pendingUndo
    }
    applyTo(agent)
    stateDirty = true
    save()
    return { changed }
  }

  /**
   * Rule suggestions. Only computed, never applied: the panel shows them and
   * the user decides. Guidance tools and protected tools are never suggested.
   */
  const computeSuggestions = (agent) => {
    // Suggestions are per session: each session has its own task mix, so only
    // that session's usage row is consulted (never the all-session fold).
    const sessionStats = state.stats.sessions[agent.id] ?? { tools: {}, days: {} }
    const rules = state.rules
    const items = []
    if (!managed(agent)) {
      return {
        computedAt: Date.now(),
        compactCount: state.sessions[agent.id]?.compactCount ?? 0,
        turnCount: state.sessions[agent.id]?.turnCount ?? 0,
        items,
      }
    }
    if (rules.mode !== 'off') {
      for (const entry of catalog(agent)) {
        if (entry.guidance || entry.unmanageable) continue
        const hot = windowCalls(sessionStats.days, entry.name, rules.windowDays)
        if ((entry.state === 'on-demand' || entry.state === 'off') && hot >= rules.minCalls) {
          items.push({
            tool: entry.name,
            rule: 'hot',
            from: entry.state,
            to: 'resident',
            calls: hot,
            why: `${rules.windowDays}d 内 ${hot} 次调用请求`,
            windowDays: rules.windowDays,
          })
          continue
        }
        const totalCalls = sessionStats.tools[entry.name]?.calls ?? 0
        const idle = windowCalls(sessionStats.days, entry.name, rules.idleDays)
        if (entry.state === 'on-demand' && totalCalls > 0 && idle === 0) {
          items.push({
            tool: entry.name,
            rule: 'idle',
            from: entry.state,
            to: 'off',
            calls: 0,
            why: `${rules.idleDays}d 内无调用请求`,
            idleDays: rules.idleDays,
          })
        }
      }
    }
    return {
      computedAt: Date.now(),
      compactCount: state.sessions[agent.id]?.compactCount ?? 0,
      turnCount: state.sessions[agent.id]?.turnCount ?? 0,
      items,
    }
  }

  /**
   * Evaluate at every Nth successful compaction or every Nth completed turn.
   * Only the trigger matching the event that just happened is checked, so an
   * old count that is still a multiple cannot re-fire on an unrelated event.
   */
  const maybeSuggest = (agent, trigger = 'compaction') => {
    try {
      const rules = state.rules
      if (rules.mode === 'off') return
      const record = state.sessions[agent.id]
      if (record === undefined) return
      let hit = false
      if (trigger === 'turn') {
        const everyTurns = Number.isInteger(rules.turnN) && rules.turnN > 0 ? rules.turnN : 0
        hit = everyTurns > 0 && (record.turnCount ?? 0) % everyTurns === 0
      } else {
        const every = Number.isInteger(rules.n) && rules.n > 0 ? rules.n : 0
        hit = every > 0 && (record.compactCount ?? 0) % every === 0
      }
      if (!hit) return
      state.suggestions[agent.id] = computeSuggestions(agent)
      log(`suggestions for ${agent.id} (${trigger}): ${state.suggestions[agent.id].items.length} item(s)`)
    } catch (error) {
      log(`rules evaluation failed: ${String(error?.message ?? error)}`)
    }
  }

  // A successful compaction replaces the surface, so the next request starts a
  // new prompt series. Only at that boundary may the visible tool set shrink.
  const onCompaction = (session, agent) => {
    try {
      const record = state.sessions[session?.id]
      if (record === undefined) return
      record.compactCount = (record.compactCount ?? 0) + 1
      // The next request starts a new series; until then no old-series tool is
      // part of the prompt that the model will receive next.
      record.contextReset = true
      const headerSeq = latestRequestHeaderSeq(agent?.session ?? session)
      if (headerSeq === null) delete record.contextResetHeaderSeq
      else record.contextResetHeaderSeq = headerSeq
      if (Array.isArray(record.loaded) && record.loaded.length > 0) {
        const droppable = new Set(
          catalog(agent)
            .filter(entry => entry.loaded && entry.state === 'on-demand')
            .map(entry => entry.name),
        )
        if (droppable.size > 0) record.loaded = record.loaded.filter(name => !droppable.has(name))
      }
      const offServers = new Set()
      if (record.mcp !== null && typeof record.mcp === 'object') {
        for (const [server, serverRecord] of Object.entries(record.mcp)) {
          if (serverRecord?.target !== 'off') continue
          offServers.add(server)
          serverRecord.active = []
          serverRecord.offApplied = true
        }
      }
      if (offServers.size > 0 && Array.isArray(record.loaded) && record.loaded.length > 0) {
        record.loaded = record.loaded.filter(name => {
          const server = mcpServerNameOfTool(name)
          return server === null || !offServers.has(server)
        })
      }
      applyTo(agent, { allowRemovals: true })
      maybeSuggest(agent, 'compaction')
      save()
    } catch (error) {
      log(`compaction bookkeeping failed: ${String(error?.message ?? error)}`)
    }
  }

  // ---------------------------------------------------------------------------
  // Recount: rebuild statistics from the session logs on disk.
  //
  // The Host's session query service is the primary source: it already knows
  // the configured persistence backend (including a custom root), the newest
  // log format, and the validated event list. The directory scanner below is
  // only a fallback for embedders that do not provide that service.
  const SESSION_LOG_NAME = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/
  const sessionsRoot = () => join(home, 'sessions')

  const sessionQueryService = () => {
    try {
      return ctx.get('sessionQuery')
    } catch {
      return undefined
    }
  }

  const sessionPersistenceService = () => {
    try {
      return ctx.get('sessionPersistence')
    } catch {
      return undefined
    }
  }

  /** Pick the newest known session log in one session directory. */
  const logFileIn = (sessionDir) => {
    let entries
    try {
      entries = readdirSync(sessionDir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, file: undefined }
      return { ok: false, error: String(error?.message ?? error) }
    }
    let best
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const match = SESSION_LOG_NAME.exec(entry.name)
      if (match === null) continue
      const version = match[1] === undefined ? 0 : Number(match[1])
      const compressed = match[2] !== undefined
      if (best === undefined
        || version > best.version
        || (version === best.version && compressed && !best.compressed)) {
        best = {
          file: join(sessionDir, entry.name),
          version,
          compressed,
        }
      }
    }
    return { ok: true, file: best }
  }

  /** Fallback discovery over `<DSH_HOME>/sessions/<workspace>/<sessionId>/`. */
  const collectDirectoryEntries = () => {
    let rootEntries
    try {
      rootEntries = readdirSync(sessionsRoot(), { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return { ok: true, entries: [], workspaces: 0, failed: 0 }
      return { ok: false, error: `cannot list ${sessionsRoot()}: ${String(error?.message ?? error)}` }
    }
    const entries = []
    let workspaces = 0
    let failed = 0
    for (const workspaceEntry of rootEntries) {
      if (!workspaceEntry.isDirectory()) continue
      workspaces += 1
      const workspaceDir = join(sessionsRoot(), workspaceEntry.name)
      let sessionEntries
      try {
        sessionEntries = readdirSync(workspaceDir, { withFileTypes: true })
      } catch {
        failed += 1
        continue
      }
      for (const sessionEntry of sessionEntries) {
        if (!sessionEntry.isDirectory()) continue
        const found = logFileIn(join(workspaceDir, sessionEntry.name))
        if (found.ok !== true) {
          failed += 1
          continue
        }
        if (found.file !== undefined) {
          entries.push({ sessionId: sessionEntry.name, ...found.file })
        }
      }
    }
    return { ok: true, entries, workspaces, failed }
  }

  /**
   * Discover readable sessions. `sessionQuery` is authoritative; if its
   * listing fails, try `sessionPersistence` for the same configured backend.
   * A failed query does not fall through to the default directory scanner,
   * which may point at a different store: keep the previous statistics and
   * let the startup retry (or the user) try again.
   */
  const discoverRecountSources = async ({ fallback = true } = {}) => {
    const query = sessionQueryService()
    const persistence = sessionPersistenceService()
    let queryError = null
    if (query !== undefined && query !== null
      && typeof query.listSessions === 'function' && typeof query.readSession === 'function') {
      let records
      try {
        records = await query.listSessions()
      } catch (error) {
        queryError = `session list failed: ${String(error?.message ?? error)}`
      }
      if (queryError === null) {
        if (!Array.isArray(records)) queryError = 'session list is unavailable'
        else {
          const entries = []
          for (const record of records) {
            const id = record?.header?.id
            if (typeof id !== 'string' || id === '') continue
            entries.push({
              sessionId: id,
              header: record.header,
              read: async () => {
                const snapshot = await query.readSession(id)
                if (!Array.isArray(snapshot?.events)) {
                  throw new Error(`session "${id}" returned no event list`)
                }
                return {
                  events: snapshot.events,
                  inheritedEventCount: Number.isSafeInteger(snapshot?.inheritedEventCount)
                    && snapshot.inheritedEventCount > 0
                    ? snapshot.inheritedEventCount
                    : 0,
                }
              },
            })
          }
          // A live-only corpus is not an authoritative list of stored
          // sessions. DSH's sessionQuery keeps persistence optional and can
          // return just live sessions before that service is bound. Only a
          // persisted-capable listing may prune stale statistics.
          const complete = (persistence !== undefined && persistence !== null)
            || records.some(record => record?.persisted === true)
          return { ok: true, entries, workspaces: 0, failed: 0, complete }
        }
      }
    }

    if (persistence !== undefined && persistence !== null && typeof persistence.list === 'function') {
      let snapshots
      try {
        snapshots = await persistence.list()
      } catch (error) {
        const persistenceError = `session persistence list failed: ${String(error?.message ?? error)}`
        return { ok: false, error: queryError === null ? persistenceError : `${queryError}; ${persistenceError}` }
      }
      if (!Array.isArray(snapshots)) {
        const persistenceError = 'session persistence list is unavailable'
        return { ok: false, error: queryError === null ? persistenceError : `${queryError}; ${persistenceError}` }
      }
      const entries = []
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        const location = snapshot?.location?.path
        if (typeof id !== 'string' || id === '' || typeof location !== 'string' || location === '') continue
        entries.push({ sessionId: id, header: snapshot.header, file: location, compressed: /\.zstd$/i.test(location) })
      }
      return { ok: true, entries, workspaces: 0, failed: 0, complete: true }
    }

    if (queryError !== null) return { ok: false, error: queryError }
    if (!fallback) return { ok: false, error: 'session list is unavailable' }
    const directory = collectDirectoryEntries()
    return { ...directory, complete: true }
  }

  /**
   * Forget per-session Toolbox state once a complete stored listing confirms
   * that the session no longer exists. Live sessions are part of `known`.
   * Archived sessions stay in the listing (only total folding excludes them),
   * so their configuration and MCP targets survive for unarchiving. The
   * process-local baselines for the same id are dropped too: a deleted
   * session cannot be rebuilt in place, so keeping them would leak memory
   * without protecting anything.
   */
  const pruneMissingSessions = (knownSessions) => {
    if (knownSessions === null || stateWritesBlocked) return []
    const missing = new Set()
    for (const id of Object.keys(state.sessions)) {
      if (!knownSessions.has(id)) missing.add(id)
    }
    for (const id of Object.keys(state.suggestions)) {
      if (!knownSessions.has(id)) missing.add(id)
    }
    if (missing.size === 0) return []
    for (const id of missing) {
      delete state.sessions[id]
      delete state.suggestions[id]
      entryState.delete(id)
      known.delete(id)
      seenToolSignatures.delete(id)
      releaseDisabledGuard(id)
    }
    stateDirty = true
    scheduleSave()
    return [...missing]
  }

  /**
   * Decide which session rows may contribute to the settings overview.
   * Archived sessions are retained so unarchiving can restore their history;
   * rows for sessions that no longer exist are dropped once an authoritative
   * stored-session listing confirms the absence. Live sessions are always kept.
   */
  const statsSessionScope = async () => {
    let entries = []
    let known
    try {
      const discovered = await discoverRecountSources({ fallback: false })
      if (discovered.ok === true) {
        entries = discovered.entries
        // Prune only when the listing actually covers stored sessions. A
        // live-only listing (persistence not bound yet) must not erase the
        // history of sessions that are merely offline.
        if (discovered.complete !== false) {
          known = new Set()
          for (const entry of entries) {
            if (typeof entry.sessionId === 'string' && entry.sessionId !== '') known.add(entry.sessionId)
          }
        }
      }
    } catch {
      known = undefined
    }
    const live = liveSessionInfo()
    const headers = sessionHeaderMap(entries)
    for (const [id, header] of live.headers) headers.set(id, header)
    const excluded = archivedSessionScope(headers)
    if (known === undefined) return { excluded, known: null, removed: [] }
    for (const id of live.ids) known.add(id)
    const removed = []
    for (const id of Object.keys(state.stats.sessions)) {
      if (known.has(id)) continue
      removed.push(id)
      excluded.add(id)
    }
    if (removed.length > 0 && !stateWritesBlocked) {
      for (const id of removed) delete state.stats.sessions[id]
      stateDirty = true
      scheduleSave()
    }
    const prunedSessions = pruneMissingSessions(known)
    return { excluded, known, removed, prunedSessions }
  }

  let lastYieldAt = 0
  const yieldToLoop = async (force = false) => {
    const now = Date.now()
    if (!force && now - lastYieldAt < 12) return
    await new Promise(resolve => setImmediate(resolve))
    lastYieldAt = Date.now()
  }

  const emptyScan = () => ({
    tools: {},
    days: {},
    compactions: 0,
    turns: 0,
    events: 0,
    lastSeq: -1,
    lastTurnAt: 0,
    lastCompactionAt: 0,
    badLines: 0,
  })

  /**
   * Count tool-call requests (`tool/call` and PTC `tool/ptc-dispatch-start`),
   * excluding the PTC root `run_code`, successful `compaction/end` and
   * `turn/end` in one event.
   */
  const countEvent = (result, event) => {
    result.events += 1
    if (Number.isSafeInteger(event?.seq) && event.seq >= 0 && event.seq > result.lastSeq) {
      result.lastSeq = event.seq
    }
    if (event?.type === 'compaction/end') {
      if (event.data?.error === undefined) {
        result.compactions += 1
        if (typeof event.time === 'number' && event.time > result.lastCompactionAt) {
          result.lastCompactionAt = event.time
        }
      }
      return
    }
    if (event?.type === 'turn/end') {
      const kind = event.data?.reason?.kind
      if (kind !== undefined && kind !== 'completed') return
      result.turns += 1
      if (typeof event.time === 'number' && event.time > result.lastTurnAt) {
        result.lastTurnAt = event.time
      }
      return
    }
    if (!TOOL_REQUEST_EVENTS.has(event?.type)) return
    const tool = event.data?.name
    if (typeof tool !== 'string' || tool === 'run_code' || isReservedMapKey(tool)) return
    const at = typeof event.time === 'number' ? event.time : Date.now()
    const record = result.tools[tool] ?? { calls: 0, lastAt: 0 }
    record.calls += 1
    if (at > record.lastAt) record.lastAt = at
    result.tools[tool] = record
    const day = dayKey(at)
    const bucket = result.days[day] ?? {}
    bucket[tool] = (bucket[tool] ?? 0) + 1
    result.days[day] = bucket
  }

  const scanEvents = async (events, firstOwnEvent = 0) => {
    const result = emptyScan()
    const start = Number.isSafeInteger(firstOwnEvent) && firstOwnEvent > 0 ? firstOwnEvent : 0
    for (let index = start; index < events.length; index += 1) {
      if ((index & 8191) === 8191) await yieldToLoop(true)
      countEvent(result, events[index])
    }
    return result
  }

  /**
   * Line index of the final fork marker in a raw session log, or -1.
   * Current logs store the inherited cut on the last
   * `session/end-seed { inherited: true }` event; a re-forked session also
   * carries its ancestor's older marker inside the prefix, so only the last
   * marker is authoritative.
   */
  const lastInheritedMarkerLine = async (lines) => {
    let marker = -1
    for (let index = 0; index < lines.length; index += 1) {
      if ((index & 8191) === 8191) await yieldToLoop(true)
      const line = lines[index]
      if (line === '' || !line.includes('session/end-seed') || !line.includes('inherited')) continue
      try {
        const event = JSON.parse(line)
        if (event?.type === 'session/end-seed' && event.data?.inherited === true) marker = index
      } catch {
        // Malformed lines are counted by the scan below.
      }
    }
    return marker
  }

  const scanText = async (text) => {
    const lines = text.split('\n')
    // The file fallback has no sessionQuery readSession() to report the cut, so
    // recover it from the log itself before counting the remaining rows.
    const marker = await lastInheritedMarkerLine(lines)
    let skipBeforeSeq = 0
    if (marker < 0) {
      // Released v0/v1 logs predate the inherited end-seed marker; their header
      // records the same cut as `seedLength` (a logical event count).
      const first = lines.find(line => line !== '')
      if (first !== undefined) {
        try {
          const header = JSON.parse(first)
          if (header?.type === 'session'
            && (header.version === 0 || header.version === 1)
            && Number.isSafeInteger(header.seedLength)
            && header.seedLength > 0) {
            skipBeforeSeq = header.seedLength
          }
        } catch {
          // The scan below reports malformed rows.
        }
      }
    }
    const result = emptyScan()
    for (let index = marker + 1; index < lines.length; index += 1) {
      if ((index & 8191) === 8191) await yieldToLoop(true)
      const line = lines[index]
      if (line === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        result.badLines += 1
        continue
      }
      if (skipBeforeSeq > 0 && Number.isSafeInteger(event?.seq) && event.seq < skipBeforeSeq) continue
      countEvent(result, event)
    }
    return result
  }

  const scanRecountEntry = async (entry) => {
    if (typeof entry.read === 'function') {
      try {
        const read = await entry.read()
        const events = Array.isArray(read) ? read : read?.events
        const firstOwnEvent = Array.isArray(read) ? 0 : read?.inheritedEventCount
        if (!Array.isArray(events)) throw new Error('session read returned no event list')
        if (disposed) return { ok: false, aborted: true, error: 'plugin is unloading' }
        return { ok: true, result: await scanEvents(events, firstOwnEvent) }
      } catch (error) {
        return { ok: false, error: String(error?.message ?? error) }
      }
    }
    let buffer
    try {
      buffer = await readFileAsync(entry.file)
    } catch (error) {
      return { ok: false, error: String(error?.message ?? error) }
    }
    if (disposed) return { ok: false, aborted: true, error: 'plugin is unloading' }
    let text
    if (entry.compressed === true) {
      const decoded = decodeZstdFrames(buffer)
      if (decoded.ok !== true) return { ok: false, error: decoded.error }
      text = decoded.text
    } else {
      text = buffer.toString('utf8')
    }
    return { ok: true, result: await scanText(text) }
  }

  const recountFailureRecord = (scope, started, error) => ({
    at: Date.now(),
    scope,
    ok: false,
    error: String(error),
    workspaces: 0,
    sessions: 0,
    logs: 0,
    calls: 0,
    compactions: 0,
    ms: Date.now() - started,
    failed: 1,
  })

  const runRecount = (scope, sessionId, rebuildCompactCount) => {
    const execute = async () => {
      if (disposed) return { ok: false, error: 'plugin is unloading' }
      const started = Date.now()
      const live = { tools: [], turns: [], compactions: [] }
      recountLive = live
      try {
        const discovered = await discoverRecountSources()
        if (disposed) return { ok: false, error: 'plugin is unloading' }
        if (discovered.ok !== true) {
          const error = discovered.error ?? 'session logs could not be listed'
          state.lastRecount = recountFailureRecord(scope, started, error)
          stateDirty = true
          save()
          return { ok: false, error, recount: state.lastRecount }
        }
        const liveSessions = liveSessionInfo()
        const headersById = sessionHeaderMap(discovered.entries)
        for (const [id, header] of liveSessions.headers) headersById.set(id, header)
        const archived = archivedSessionScope(headersById)
        const listedIds = new Set(discovered.entries.map(entry => entry.sessionId))
        const completeListing = discovered.complete !== false
        const entries = (scope === 'workspace'
          ? discovered.entries.filter(entry => entry.sessionId === sessionId)
          : discovered.entries)
          .filter(entry => !archived.has(entry.sessionId))
        const scanned = new Map()
        let logs = 0
        let failed = discovered.failed ?? 0
        let badLines = 0
        let firstFailure = null
        for (const entry of entries) {
          if (disposed) return { ok: false, error: 'plugin is unloading' }
          const scan = await scanRecountEntry(entry)
          if (disposed) return { ok: false, error: 'plugin is unloading' }
          if (scan.ok !== true) {
            failed += 1
            if (firstFailure === null) firstFailure = `${entry.sessionId}: ${scan.error}`
            continue
          }
          logs += 1
          badLines += scan.result.badLines ?? 0
          scanned.set(entry.sessionId, scan.result)
          await yieldToLoop(true)
        }

        const groupLive = (events) => {
          const map = new Map()
          for (const event of events) {
            const list = map.get(event.sessionId)
            if (list === undefined) map.set(event.sessionId, [event])
            else list.push(event)
          }
          return map
        }
        const liveTools = groupLive(live.tools)
        const liveTurns = groupLive(live.turns)
        const liveCompactions = groupLive(live.compactions)

        // On any listing/read failure keep every previous row as the base and
        // overlay only the sessions that were read completely. A clean recount
        // still prunes sessions that no longer exist.
        const archivedRows = {}
        for (const [id, row] of Object.entries(state.stats.sessions)) {
          if (archived.has(id) && listedIds.has(id)) archivedRows[id] = row
        }
        const rebuilt = scope === 'workspace' || failed > 0 || !completeListing
          ? { ...state.stats.sessions }
          : archivedRows
        let calls = 0
        let compactions = 0
        for (const [id, scan] of scanned) {
          const row = {
            tools: {},
            days: {},
          }
          for (const [tool, record] of Object.entries(scan.tools)) {
            row.tools[tool] = { ...record }
          }
          for (const [day, bucket] of Object.entries(scan.days)) row.days[day] = { ...bucket }
          for (const event of liveTools.get(id) ?? []) {
            if (isReservedMapKey(event.tool)) continue
            const current = row.tools[event.tool]
            const alreadyScanned = Number.isSafeInteger(event.seq)
              ? event.seq <= scan.lastSeq
              : current !== undefined && event.at <= current.lastAt
            if (current !== undefined && alreadyScanned) continue
            const record = current ?? { calls: 0, lastAt: 0 }
            record.calls += 1
            if (event.at > record.lastAt) record.lastAt = event.at
            row.tools[event.tool] = record
            const day = dayKey(event.at)
            const bucket = row.days[day] ?? {}
            bucket[event.tool] = (bucket[event.tool] ?? 0) + 1
            row.days[day] = bucket
          }
          rebuilt[id] = row
          const sessionRecord = state.sessions[id]
          let extraTurns = 0
          let extraCompactions = 0
          if (rebuildCompactCount && sessionRecord !== undefined) {
            extraTurns = (liveTurns.get(id) ?? []).filter(event =>
              Number.isSafeInteger(event.seq) ? event.seq > scan.lastSeq : event.at > scan.lastTurnAt).length
            extraCompactions = (liveCompactions.get(id) ?? []).filter(event =>
              Number.isSafeInteger(event.seq) ? event.seq > scan.lastSeq : event.at > scan.lastCompactionAt).length
            sessionRecord.turnCount = scan.turns + extraTurns
            sessionRecord.compactCount = scan.compactions + extraCompactions
          }
          calls += Object.values(row.tools).reduce((sum, record) => sum + record.calls, 0)
          compactions += scan.compactions + extraCompactions
        }
        if (scope !== 'workspace') {
          // A session may have been created while the scan was running and has
          // no readable log yet. Keep its live row instead of dropping it.
          for (const id of new Set([...liveTools.keys(), ...liveTurns.keys(), ...liveCompactions.keys()])) {
            if (scanned.has(id)) continue
            const row = state.stats.sessions[id]
            if (row !== undefined) rebuilt[id] = row
          }
        }
        state.stats.sessions = rebuilt
        state.lastRecount = {
          at: Date.now(),
          scope,
          ok: true,
          partial: failed > 0,
          workspaces: discovered.workspaces ?? 0,
          sessions: scanned.size,
          logs,
          calls,
          compactions,
          ms: Date.now() - started,
          failed,
          badLines,
          ...(firstFailure === null ? {} : { error: firstFailure }),
        }
        if (!save() && stateWritesBlocked) {
          return {
            ok: false,
            partial: failed > 0,
            error: statePersistFailure().error,
            recount: state.lastRecount,
          }
        }
        return { ok: true, partial: failed > 0, recount: state.lastRecount }
      } finally {
        if (recountLive === live) recountLive = null
      }
    }
    const result = recountQueue.then(execute, execute)
    recountQueue = result.then(() => undefined, () => undefined)
    return result
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (event?.type === 'request/context') {
        // A fresh PTC session applies its preset before this route context is
        // recorded. Now the route decides whether that management continues:
        // in-history routes keep the dynamic surface, any other route releases
        // the provisional mask.
        const agent = ctx.get('agents')?.get?.(session.id)
        if (agent !== undefined && isPtcCandidate(agent)) {
          applyTo(agent)
          scheduleSave()
        }
        return
      }
      if (event?.type === 'request/header') {
        const record = state.sessions[session.id]
        if (clearContextReset(record)) {
          stateDirty = true
          scheduleSave()
        }
        return
      }
      if (TOOL_REQUEST_EVENTS.has(event?.type)) {
        const tool = event.data?.name
        if (typeof tool !== 'string' || tool === 'run_code' || isReservedMapKey(tool)) return
        if (sessionIsArchived(session.id)) return
        const now = Date.now()
        const record = state.stats.sessions[session.id] ?? { tools: {}, days: {} }
        const row = record.tools[tool] ?? { calls: 0, lastAt: 0 }
        row.calls += 1
        row.lastAt = now
        record.tools[tool] = row
        record.days = record.days ?? {}
        const day = dayKey(now)
        const bucket = record.days[day] ?? {}
        bucket[tool] = (bucket[tool] ?? 0) + 1
        record.days[day] = bucket
        state.stats.sessions[session.id] = record
        if (recountLive !== null) {
          recountLive.tools.push({
            sessionId: session.id,
            tool,
            at: typeof event.time === 'number' ? event.time : now,
            seq: Number.isSafeInteger(event?.seq) ? event.seq : null,
          })
        }
        statsDirty = true
        scheduleSave()
        return
      }
      if (event?.type === 'turn/end') {
        const kind = event.data?.reason?.kind
        if (kind !== undefined && kind !== 'completed') return
        const agent = ctx.get('agents')?.get?.(session.id)
        if (agent === undefined) return
        const record = sessionOf(agent)
        record.turnCount = (Number.isInteger(record.turnCount) && record.turnCount >= 0 ? record.turnCount : 0) + 1
        if (recountLive !== null) {
          recountLive.turns.push({
            sessionId: session.id,
            at: typeof event.time === 'number' ? event.time : Date.now(),
            seq: Number.isSafeInteger(event?.seq) ? event.seq : null,
          })
        }
        maybeSuggest(agent, 'turn')
        save()
        return
      }
      if (event?.type === 'compaction/end' && event.data?.error === undefined) {
        const agent = ctx.get('agents')?.get?.(session.id)
        if (agent !== undefined) {
          if (recountLive !== null) {
            recountLive.compactions.push({
              sessionId: session.id,
              at: typeof event.time === 'number' ? event.time : Date.now(),
              seq: Number.isSafeInteger(event?.seq) ? event.seq : null,
            })
          }
          onCompaction(session, agent)
        }
      }
    } catch (error) {
      log(`session event handling failed: ${String(error?.message ?? error)}`)
    }
  })

  ctx.on('llm/stream', (options, next) => {
    let stream
    let nextCalled = false
    const invokeNext = () => {
      nextCalled = true
      return next()
    }
    try {
      if (!isAgentLoopRequest(options)) return invokeNext()
      const provider = options?.provider
      const model = options?.model
      const sessionId = options?.sessionId
      if (typeof provider !== 'string' || provider === ''
        || typeof model !== 'string' || model === ''
        || typeof sessionId !== 'string' || sessionId === ''
        || !Array.isArray(options.messages) || !Array.isArray(options.tools)
        || options.toolHistory === undefined) return invokeNext()
      const seriesSeq = toolSeriesSeq(agentOf(sessionId)?.session)
      if (seriesSeq === null) return invokeNext()
      stream = invokeNext()
      const modeKey = routeModeKey(provider, model)
      const remember = (mode) => {
        if (typeof mode !== 'string') return
        try {
          const projected = projectToolUpdates(options.messages, options.tools, mode, options.toolHistory)
          if (Array.isArray(projected?.tools)) {
            rememberToolSignature(sessionId, seriesSeq, seenRouteKey(provider, model, mode), projected.tools)
          }
        } catch (error) {
          log(`projected tool signature failed for ${sessionId}: ${String(error?.message ?? error)}`)
        }
      }
      if (toolUpdateModes.has(modeKey)) {
        remember(toolUpdateModes.get(modeKey))
        return stream
      }
      return (async function* () {
        const mode = await resolveToolUpdate(provider, model, options.signal).catch(() => null)
        remember(mode)
        yield* stream
      })()
    } catch (error) {
      log(`llm/stream observation failed: ${String(error?.message ?? error)}`)
      if (stream !== undefined) return stream
      if (!nextCalled) return invokeNext()
      throw error
    }
  })

  const sessionView = (agent, { prune = true } = {}) => {
    const record = sessionOf(agent)
    // The session view reports this session's own usage, not the global fold.
    const sessionStats = state.stats.sessions[agent.id] ?? { tools: {}, days: {} }
    const trend = {}
    for (const tool of Object.keys(sessionStats.tools ?? {})) {
      trend[tool] = {
        week: windowCalls(sessionStats.days, tool, state.rules.windowDays),
        month: windowCalls(sessionStats.days, tool, state.rules.idleDays),
      }
    }
    // Compare the target policy with the tools actually declared by the
    // latest request header. A target-hidden tool that is still in context is
    // waiting for compaction; a target-visible tool not yet in context will
    // load on the next send. A tool whose removal was applied immediately is
    // "next send" rather than "compaction" while the old header still has it.
    // When no declaration source is available, keep the legacy applied-deny
    // view for removals and report no context-dependent states.
    const applied = new Set(Array.isArray(record?.appliedDeny) ? record.appliedDeny : [])
    const context = actualContext(agent, record)
    const contextCurrent = context !== null && context.current === true && context.reset !== true
    const pendingRemovals = []
    const pendingLoads = []
    const pendingNextRemovals = []
    const catalogEntries = catalog(agent)
    const serverToolCounts = new Map()
    for (const entry of catalogEntries) {
      if (entry.mcpServer === null) continue
      const current = serverToolCounts.get(entry.mcpServer) ?? { tools: 0, active: 0, loaded: 0 }
      current.tools += 1
      if (entry.serverActive === true) current.active += 1
      if (entry.loaded === true) current.loaded += 1
      serverToolCounts.set(entry.mcpServer, current)
    }
    // Evaluate every catalog entry before filtering. Tools gated off by an
    // unloaded / unstarted managed MCP server are not adjustable session tools,
    // but one can still be present in the latest request header until the next
    // successful compaction. Do not make that pending removal disappear just
    // because the entry is hidden from the adjustable list: expose those
    // header-resident entries separately as read-only residual rows.
    const evaluated = catalogEntries.map(entry => {
      const hidden = entry.serverHidden === true
        || entry.state === 'off'
        || (entry.state === 'on-demand' && !entry.loaded)
      const inContext = context === null ? null : context.names.has(entry.name)
      const pendingHide = hidden
        && (entry.serverHidden === true || !entry.guidance)
        && !applied.has(entry.name)
        // A managed MCP gate hides the tool from the adjustable surface even
        // without a request-header source. Only surface its pending removal
        // when the header actually still contains it; otherwise it belongs to
        // the MCP view, not the Tools pending-removal banner.
        && (entry.serverHidden === true
          ? inContext === true
          : context === null || inContext === true)
      const pendingLoad = !hidden
        && entry.guidance !== true
        && entry.protected !== true
        && entry.unmanageable !== true
        && contextCurrent
        && inContext === false
        && !applied.has(entry.name)
      const pendingNextRemove = hidden
        && entry.guidance !== true
        && entry.protected !== true
        && entry.unmanageable !== true
        && contextCurrent
        && inContext === true
        && applied.has(entry.name)
      if (pendingHide) pendingRemovals.push(entry.name)
      if (pendingLoad) pendingLoads.push(entry.name)
      if (pendingNextRemove) pendingNextRemovals.push(entry.name)
      return { ...entry, inContext, pendingHide, pendingLoad, pendingNextRemove }
    })
    const tools = evaluated.filter(entry => entry.serverHidden !== true)
    const residualTools = evaluated.filter(entry => entry.serverHidden === true && entry.inContext === true)
    // Undo baselines are only meaningful while the tool is still a visible
    // pending difference. Once the target and the request header agree again,
    // a stale baseline would later restore an unrelated older target. Prune it
    // whenever the comparison is possible.
    if (prune === true && context !== null) {
      const pendingNames = new Set([...pendingRemovals, ...pendingLoads, ...pendingNextRemovals])
      const undoMap = record?.pendingUndo
      if (undoMap !== null && typeof undoMap === 'object' && !Array.isArray(undoMap)) {
        let pruned = false
        for (const name of Object.keys(undoMap)) {
          if (pendingNames.has(name)) continue
          delete undoMap[name]
          pruned = true
        }
        if (pruned) {
          if (Object.keys(undoMap).length === 0) delete record.pendingUndo
          stateDirty = true
          scheduleSave()
        }
      }
    }
    const mcpServers = managed(agent)
      ? mcpInventory()
        .filter(row => state.mcp.servers[row.name]?.managed === true)
        .map(row => {
          const config = state.mcp.servers[row.name]
          const serverRecord = record?.mcp?.[row.name]
          const counts = serverToolCounts.get(row.name) ?? { tools: 0, active: 0, loaded: 0 }
          return {
            name: row.name,
            managed: true,
            toolLoading: row.toolLoading,
            enabled: row.enabled,
            transport: row.transport,
            configured: row.configured,
            registered: row.registered,
            paused: row.paused === true,
            status: row.status ?? null,
            selected: config?.selected ?? null,
            autoLoad: config?.autoLoad === true,
            autoStopMinutes: config?.autoStopMinutes ?? 0,
            toolCount: counts.tools,
            activeCount: counts.active,
            loadedCount: counts.loaded,
            consumerCount: mcpConsumerCount(row.name),
            session: serverRecord === undefined
              ? null
              : {
                  target: serverRecord.target,
                  active: serverRecord.active,
                  offApplied: serverRecord.offApplied === true,
                  pendingOff: serverRecord.target === 'off' && serverRecord.offApplied !== true,
                },
          }
        })
      : []
    const manager = mcpManager()
    return {
      sessionId: agent.id,
      preset: presetOf(agent),
      presetName: presetNameOf(presetOf(agent)),
      managed: managed(agent),
      dynamic: dynamicOn(agent),
      enabled: state.enabled,
      mode: managed(agent) ? record?.mode ?? 'follow' : 'follow',
      allowModelState: record?.allowModelState === true,
      pendingRemovals,
      pendingLoads,
      pendingNextRemovals,
      compactCount: record?.compactCount ?? 0,
      turnCount: record?.turnCount ?? 0,
      rules: state.rules,
      suggestions: state.suggestions[agent.id] ?? null,
      tools,
      residualTools,
      mcpServers,
      mcpPauseSupported: typeof manager?.pause === 'function',
      stats: { tools: sessionStats.tools ?? {} },
      trend,
      totals: sessionStats.tools ?? {},
      presets: Object.keys(state.presets),
    }
  }

  // ---------------------------------------------------------------------------
  // Tool source attribution (best effort).
  //
  // The tool registry carries no provider metadata, so wrap the scoped tools
  // service's register() for every context that resolves it and resolve the
  // Cordis caller first, falling back to the nearest package.json on the call
  // stack when no caller is traceable. Preferring the caller keeps another
  // plugin's register() wrapper from stealing the attribution. Tool
  // registrations that happened before this plugin loaded are covered by
  // OFFICIAL_TOOL_PACKAGES and by the learned map persisted in state.sources.
  // ---------------------------------------------------------------------------

  const sourceRestores = []
  const sourceWrapped = new WeakSet()
  let sourceInternalListener = false
  let sourceEffectRegistered = false
  const selfFiberName = (() => {
    try {
      return typeof ctx?.fiber?.name === 'string' ? ctx.fiber.name : undefined
    } catch {
      return undefined
    }
  })()

  const originalServiceOf = (value) => {
    if (value === null || typeof value !== 'object') return value
    try {
      return value[Symbol.for('cordis.original')] ?? value
    } catch {
      return value
    }
  }

  /**
   * Name of the plugin that owns a registration call or service lookup.
   *
   * `internal/get` passes a Context, which exposes `fiber` directly. A call
   * through `ctx.tools` runs with Cordis's shadow receiver, whose
   * `cordis.caller` symbol names the caller. A raw service's own `ctx` belongs
   * to the plugin that provides the service, so it only counts when the
   * receiver is neither the provider nor a plain service (older Cordis builds
   * without the caller marker).
   */
  const fiberOwnerOf = (value, providerName) => {
    try {
      const callerName = value?.[Symbol.for('cordis.caller')]?.fiber?.name
      if (typeof callerName === 'string' && callerName !== '') return callerName
    } catch {
      // Not a traceable Cordis proxy.
    }
    try {
      const direct = value?.fiber?.name
      if (typeof direct === 'string' && direct !== '') return direct
    } catch {
      // Reading `.fiber` on a plain service can hit a service accessor.
    }
    try {
      if (value?.[Symbol.for('cordis.original')] !== undefined) {
        const proxied = value?.ctx?.fiber?.name
        if (typeof proxied === 'string' && proxied !== '') return proxied
      }
    } catch {
      // A shadow receiver without a usable context.
    }
    try {
      const name = value?.ctx?.fiber?.name
      if (typeof name === 'string' && name !== '' && name !== providerName) return name
    } catch {
      // A Context has no `.ctx`.
    }
    return undefined
  }

  const recordLearnedSource = (toolName, source) => {
    if (typeof toolName !== 'string' || toolName === '') return
    if (isReservedMapKey(toolName)) return
    if (typeof source !== 'string' || source === '' || source === 'root') return
    if (mcpSourceOf(toolName) !== null) return
    if (source === selfFiberName) return
    if (state.sources[toolName] === source) return
    state.sources[toolName] = source
    stateDirty = true
    scheduleSave()
  }

  const ownerForRegistration = (thisValue, requestOwner, providerName, skipExternal) => {
    // The nearest external package behind any foreign register wrapper names
    // the registrant. A wrapper installed after ours (dsh-context does that)
    // adds one package frame above the real caller; the stack walk skips that
    // layer. The Cordis caller marker stays the fallback when the stack cannot
    // attribute the registration.
    let owner
    try {
      owner = sourceFromStack(new Error().stack, SELF_PACKAGE, skipExternal)
    } catch {
      owner = undefined
    }
    if (typeof owner !== 'string' || owner === '' || owner === selfFiberName) {
      owner = fiberOwnerOf(thisValue, providerName) ?? requestOwner
    }
    if (typeof owner !== 'string' || owner === '' || owner === 'root' || owner === selfFiberName) return undefined
    return owner
  }

  const wrapSourceService = (value, requestOwner) => {
    const service = originalServiceOf(value)
    if (service === null || typeof service !== 'object' || sourceWrapped.has(service)) return
    const register = service.register
    if (typeof register !== 'function') return
    sourceWrapped.add(service)
    const providerName = fiberOwnerOf(service)
    const wrapped = function (...args) {
      try {
        const tool = args[0]
        const current = service.register
        const skipExternal = typeof current === 'function' && current !== wrapped && current !== register ? 1 : 0
        const owner = ownerForRegistration(this, requestOwner, providerName, skipExternal)
        if (owner !== undefined && typeof tool?.name === 'string') recordLearnedSource(tool.name, owner)
      } catch {
        // Attribution must never interfere with a tool registration.
      }
      return Reflect.apply(register, this, args)
    }
    try {
      service.register = wrapped
      sourceRestores.push(() => {
        if (service.register === wrapped) service.register = register
      })
    } catch {
      sourceWrapped.delete(service)
    }
  }

  const installSourceAttribution = () => {
    try {
      if (!sourceEffectRegistered && typeof ctx.effect === 'function') {
        sourceEffectRegistered = true
        ctx.effect(() => () => {
          for (const restore of sourceRestores.splice(0)) {
            try {
              restore()
            } catch {
              // Already released.
            }
          }
        }, 'dsh-tools-limit: source attribution')
      }
    } catch {
      // A missing effect API only limits cleanup.
    }
    try {
      if (!sourceInternalListener && typeof ctx.on === 'function') {
        sourceInternalListener = true
        ctx.on('internal/get', (...args) => {
          const next = args[args.length - 1]
          if (typeof next !== 'function') return undefined
          if (args[1] !== 'tools') return next()
          const result = next()
          try {
            wrapSourceService(result, fiberOwnerOf(args[0]))
          } catch {
            // Never break another plugin's service lookup.
          }
          return result
        })
      }
    } catch {
      // Attribution is best effort when this Cordis version lacks internal/get.
    }
    try {
      wrapSourceService(ctx.get?.('tools', false), selfFiberName)
    } catch {
      // The tools service may not be mounted yet.
    }
  }

  installSourceAttribution()

  const MCP_SEARCH_LIMIT = 5

  const mcpRowAvailable = (row) => {
    if (row === undefined || row === null) return false
    if (row.paused === true || row.enabled === false) return false
    const stateName = row.status?.state
    return !(stateName === 'disabled'
      || stateName === 'failed'
      || stateName === 'closed'
      || stateName === 'waiting-credentials'
      || stateName === 'waiting-authorization')
  }

  /** MCP server lookup for search/grouping, including self-bridges outside mcpManager. */
  const mcpSearchIndex = () => {
    const rowsByName = new Map(mcpInventory().map(row => [row.name, row]))
    const names = [...new Set([...rowsByName.keys(), ...Object.keys(state.mcp.servers)])]
      .sort((left, right) => right.length - left.length)
    return { rowsByName, names, managerPresent: mcpManager() !== undefined }
  }

  const mcpSearchInfoOf = (entry, index) => {
    let server = entry.mcpServer
    if (server === null) {
      for (const name of index.names) {
        if (entry.name.startsWith(`mcp__${name}__`)) {
          server = name
          break
        }
      }
    }
    if (server === null && typeof entry.source === 'string' && entry.source.startsWith('mcp:')) {
      server = entry.source.slice('mcp:'.length)
    }
    if (server === null) return { kind: 'general', server: null, row: undefined, available: true }
    const row = index.rowsByName.get(server)
    const config = state.mcp.servers[server]
    const known = row !== undefined || config !== undefined
    if (known && row !== undefined && !mcpRowAvailable(row)) {
      return { kind: 'mcp', server, row, available: false }
    }
    if (known && row === undefined && index.managerPresent) {
      return { kind: 'mcp', server, row, available: false }
    }
    return { kind: 'mcp', server, row, available: true }
  }

  const mcpEffectiveState = (entry) => {
    if (entry.loaded === true && entry.state === 'on-demand') return 'loaded'
    return entry.state
  }

  /** The scope's currently registered tool names, including hidden on-demand tools. */
  const mcpRegisteredToolNames = (agent) => {
    try {
      const tools = ctx.get('tools')
      if (tools === undefined || tools === null || typeof tools.names !== 'function') return null
      const scopeKey = scopeOf(agent?.ctx)
      if (scopeKey === undefined) return null
      const view = tools.names(scopeKey)
      if (view === null || typeof view !== 'object' || view.known === undefined || view.known === null) {
        return null
      }
      return view.known instanceof Set ? view.known : new Set(view.known)
    } catch {
      return null
    }
  }

  const mcpLiveAgents = () => {
    try {
      const agents = ctx.get('agents')
      if (agents === undefined || typeof agents.list !== 'function') return []
      const list = agents.list()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  /**
   * Whether one live agent currently needs an MCP server: an explicit loaded
   * state counts until its pending off has actually been applied, and an
   * otherwise-unmanaged session counts while any of the server's tools is
   * visible in its tool registry (which includes the special presets).
   */
  const mcpAgentNeedsServer = (agent, server) => {
    const record = state.sessions[agent.id]?.mcp?.[server]
    if (record !== undefined) {
      if (record.target === 'on') return true
      if (record.offApplied !== true) return true
    }
    try {
      const tools = agentsTools(agent)
      const defs = typeof tools?.getAll === 'function' ? tools.getAll(agent) : []
      if (Array.isArray(defs)) {
        const prefix = `mcp__${server}__`
        for (const definition of defs) {
          const name = typeof definition === 'string' ? definition : definition?.name
          if (typeof name === 'string' && name.startsWith(prefix)) return true
        }
      }
    } catch {
      // A registry that is gone during teardown has no live consumers left.
    }
    return false
  }

  const mcpConsumerCount = (server) => {
    let count = 0
    for (const agent of mcpLiveAgents()) {
      if (mcpAgentNeedsServer(agent, server)) count += 1
    }
    return count
  }

  const mcpClearIdleTimer = (server) => {
    const timer = mcpIdleTimers.get(server)
    if (timer === undefined) return
    clearTimeout(timer.timer ?? timer)
    mcpIdleTimers.delete(server)
  }

  const mcpReleaseAllPauses = async () => {
    for (const server of [...mcpIdleTimers.keys()]) mcpClearIdleTimer(server)
    for (const [server, handle] of [...mcpPauseHandles]) {
      mcpPauseHandles.delete(server)
      mcpPauseManagers.delete(server)
      try {
        await mcpReleaseHandle(handle)
      } catch (error) {
        log(`MCP server ${server}: pause release failed: ${String(error?.message ?? error)}`)
      }
    }
  }

  const mcpLifecycleRelevant = () => {
    if (mcpPauseHandles.size > 0 || mcpIdleTimers.size > 0) return true
    for (const config of Object.values(state.mcp.servers)) {
      if (config?.managed === true && config.autoStopMinutes > 0) return true
    }
    return false
  }

  const mcpAutoPause = async (server) => {
    if (mcpDisposed) return
    const config = state.mcp.servers[server]
    if (state.enabled !== true || config?.managed !== true || config.autoStopMinutes <= 0) return
    if (mcpPauseHandles.has(server) || mcpConsumerCount(server) > 0) return
    const manager = mcpManager()
    if (typeof manager?.pause !== 'function') return
    let handle
    try {
      handle = manager.pause(server)
    } catch (error) {
      log(`MCP server ${server}: pause failed: ${String(error?.message ?? error)}`)
      return
    }
    if (handle === null || typeof handle !== 'object' || typeof handle.release !== 'function') return
    mcpPauseHandles.set(server, handle)
    mcpPauseManagers.set(server, mcpManagerIdentity(manager))
    try {
      await handle.ready
    } catch (error) {
      if (mcpPauseHandles.get(server) === handle) {
        mcpPauseHandles.delete(server)
        mcpPauseManagers.delete(server)
      }
      log(`MCP server ${server}: pause failed: ${String(error?.message ?? error)}`)
      try {
        await mcpReleaseHandle(handle)
      } catch {
        // The manager has already rejected the pause lease.
      }
      return
    }
    if (mcpDisposed || mcpPauseHandles.get(server) !== handle) return
    const stillNeeded = state.enabled !== true
      || state.mcp.servers[server]?.managed !== true
      || state.mcp.servers[server]?.autoStopMinutes <= 0
      || mcpConsumerCount(server) > 0
    if (!stillNeeded) return
    mcpPauseHandles.delete(server)
    mcpPauseManagers.delete(server)
    try {
      await mcpReleaseHandle(handle)
    } catch (error) {
      log(`MCP server ${server}: pause cancellation failed: ${String(error?.message ?? error)}`)
    }
  }

  const mcpLifecycleTick = async () => {
    if (mcpDisposed) return
    const manager = mcpManager()
    const canPause = typeof manager?.pause === 'function'
    const inventory = mcpInventorySnapshot()
    const inventoryKnown = inventory.ok === true
    const rows = new Map(inventory.rows.map(row => [row.name, row]))
    const managedServers = new Set()
    for (const [server, config] of Object.entries(state.mcp.servers)) {
      if (config?.managed !== true) continue
      managedServers.add(server)
      if (state.enabled !== true || config.autoStopMinutes <= 0 || !canPause) {
        mcpClearIdleTimer(server)
        if (mcpPauseHandles.has(server)) await mcpResumeServer(server)
        continue
      }
      const row = rows.get(server)
      // An unavailable inventory is not an empty one: keep existing pause
      // handles and timers until the manager can be read again.
      const existingHandle = mcpPauseHandles.get(server)
      if (existingHandle !== undefined
        && (mcpPauseManagers.get(server) !== mcpManagerIdentity(manager)
          || (inventoryKnown && row?.paused !== true))) {
        // The manager was replaced or its lease vanished. The old handle is
        // stale and must not block a new idle timer or hide a new lease.
        mcpPauseHandles.delete(server)
        mcpPauseManagers.delete(server)
        mcpClearIdleTimer(server)
        try {
          await mcpReleaseHandle(existingHandle)
        } catch (error) {
          log(`MCP server ${server}: stale pause handle release failed: ${String(error?.message ?? error)}`)
        }
      }
      if (mcpConsumerCount(server) > 0) {
        mcpClearIdleTimer(server)
        if (mcpPauseHandles.has(server)) await mcpResumeServer(server)
        continue
      }
      if (mcpPauseHandles.has(server)) continue
      if (!inventoryKnown) continue
      if (row === undefined || row.enabled === false || row.paused === true) {
        mcpClearIdleTimer(server)
        continue
      }
      const existing = mcpIdleTimers.get(server)
      if (existing !== undefined) {
        if (existing.minutes === config.autoStopMinutes) continue
        mcpClearIdleTimer(server)
      }
      const timer = setTimeout(() => {
        mcpIdleTimers.delete(server)
        void mcpAutoPause(server)
      }, config.autoStopMinutes * 60000)
      timer.unref?.()
      mcpIdleTimers.set(server, { timer, minutes: config.autoStopMinutes })
    }
    for (const server of [...mcpIdleTimers.keys()]) {
      if (!managedServers.has(server)) mcpClearIdleTimer(server)
    }
    for (const server of [...mcpPauseHandles.keys()]) {
      if (!managedServers.has(server)) await mcpResumeServer(server)
    }
  }

  const runMcpLifecycle = async () => {
    if (mcpLifecycleBusy) {
      mcpLifecyclePending = true
      return
    }
    mcpLifecycleBusy = true
    try {
      do {
        mcpLifecyclePending = false
        await mcpLifecycleTick()
      } while (mcpLifecyclePending)
    } catch (error) {
      log(`MCP lifecycle failed: ${String(error?.message ?? error)}`)
    } finally {
      mcpLifecycleBusy = false
      if (mcpLifecyclePending) scheduleMcpLifecycle()
    }
  }

  function scheduleMcpLifecycle () {
    if (mcpDisposed || !mcpLifecycleRelevant()) return
    if (mcpLifecycleTimer !== undefined) return
    mcpLifecycleTimer = setTimeout(() => {
      mcpLifecycleTimer = undefined
      void runMcpLifecycle()
    }, 0)
    mcpLifecycleTimer.unref?.()
  }

  /**
   * Settings-page view of the official MCP fleet plus Toolbox's policy. The
   * caller supplies the union of currently known tool definitions so comments
   * and descriptions can be shown without exposing manager credentials.
   */
  const mcpServersForOverview = (definitions, inventorySnapshot = mcpInventorySnapshot()) => {
    const inventory = inventorySnapshot.ok ? inventorySnapshot.rows : []
    const inventoryByName = new Map(inventory.map(row => [row.name, row]))
    const managerAvailable = inventorySnapshot.managerAvailable === true
    const names = new Set([...inventoryByName.keys(), ...Object.keys(state.mcp.servers)])
    return [...names].sort((left, right) => left.localeCompare(right)).map((server) => {
      const row = inventoryByName.get(server)
      const config = state.mcp.servers[server]
      const toolNames = new Set([...(config?.knownTools ?? [])])
      if (Array.isArray(config?.selected)) {
        for (const name of config.selected) toolNames.add(name)
      }
      for (const name of Object.keys(config?.tools ?? {})) toolNames.add(name)
      for (const [name] of definitions) {
        if (name.startsWith(`mcp__${server}__`)) toolNames.add(name)
      }
      const tools = [...toolNames].sort((left, right) => left.localeCompare(right)).map((name) => ({
        name,
        description: definitions.get(name)?.description ?? '',
        state: config?.tools?.[name] ?? 'resident',
        selected: config?.selected === null || (Array.isArray(config?.selected) && config.selected.includes(name)),
      }))
      if (config?.managed === true && tools.length > 0) {
        const known = new Set([...(config.knownTools ?? []), ...tools.map(tool => tool.name)])
        const next = [...known].sort()
        if (next.length !== (config.knownTools ?? []).length
          || next.some((name, index) => name !== config.knownTools[index])) {
          config.knownTools = next
          stateDirty = true
          scheduleSave()
        }
      }
      return {
        name: server,
        managed: config?.managed === true,
        selected: config?.selected ?? null,
        autoLoad: config?.autoLoad === true,
        autoStopMinutes: config?.autoStopMinutes ?? 0,
        enabled: row?.enabled !== false,
        toolLoading: row?.toolLoading ?? null,
        transport: row?.transport ?? null,
        configured: row?.configured === true,
        registered: row?.registered === true,
        paused: row?.paused === true,
        status: row?.status ?? null,
        stale: row === undefined && managerAvailable && inventorySnapshot.ok,
        tools,
        toolCount: tools.length,
        consumerCount: mcpConsumerCount(server),
      }
    })
  }

  const registerDiscovery = (tools) => {
    if (discoveryDispose !== undefined) return
    const dispose = tools.register(defineTool({
      name: 'tools_manager',
      description: 'Tool Manager: discover, load and unload tools for THIS Session. '
        + '`search` covers non-disabled tools by default (scope all; returns at most 5 results); use scope/state/server to narrow. '
        + '`load` takes tool names and/or managed MCP servers (each server loads its selected tools; a server must be connected and, for server-level load, have at least one selected tool). '
        + 'Load failures return `reason` plus `serverState`, `toolCount` and `selectedCount`; retryable ones add `retryable` and `retryAfterMs` (a connecting server waits briefly first, then fails with `server-connecting`). '
        + 'Follow `nextAction`: retry after `retryAfterMs`; on `no-tools-selected`, select tools in Toolbox settings or load specific names; `tool-disabled` and `tool-not-registered` tools cannot be loaded. '
        + '`unload` releases them. Disabled or unavailable tools can never be listed or loaded. '
        + '`set` changes individual states (resident or on-demand only) when the session allows model tool-state changes. '
        + 'While Toolbox is paused, `load`, `unload`, and `set` are rejected; `search`, `list`, and `status` still work.',
      parameters: {
        action: { type: 'string', required: true, enum: ['search', 'list', 'load', 'unload', 'status', 'set'] },
        query: { type: 'string', description: 'For `search`: words matched against name/description/source/server.' },
        scope: { type: 'string', enum: ['all', 'mcp', 'general', 'loadable'], description: 'For `search`: default `all`; `loadable` means currently hidden by on-demand or server state.' },
        state: { type: 'string', enum: ['resident', 'on-demand', 'loaded'], description: 'For `search`: filter by the effective tool state; disabled tools are never returned.' },
        server: { type: 'string', description: 'For `search`: only tools belonging to this MCP server.' },
        names: { type: 'array', items: { type: 'string' }, description: 'For `load`/`unload`: array of tool names; all names in the array are considered.' },
        servers: { type: 'array', items: { type: 'string' }, description: 'For `load`/`unload`: array of managed MCP server names; load uses each server\'s selected tools. Server unload needs the model tool-state permission.' },
        tools: { type: 'object', additionalProperties: true, description: 'For `set`: object mapping name -> resident|on-demand. Fixed, disabled, and unknown tools are rejected.' },
        immediate: { type: 'boolean', description: 'For `load`/`unload`/`set`: apply pending removals now instead of waiting for the next successful compaction.' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      },
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (disposed) return { ok: false, error: 'plugin is unloading' }
        const agent = exec.agent
        if (agent === undefined) return { ok: false, error: 'no calling agent' }
        if (isPtcCandidate(agent) && !isPtcActive(agent)) {
          return {
            ok: false,
            error: 'PTC dynamic management needs a model route with systemPromptUpdate "in-history"; this route keeps the PTC surface static',
          }
        }
        await ensurePresetCatalog()
        await refreshBundleIndex()
        if (disposed) return { ok: false, error: 'plugin is unloading' }
        let entries = catalog(agent)
        const session = sessionOf(agent)
        const action = args?.action
        if (state.enabled !== true && action !== 'search' && action !== 'list' && action !== 'status') {
          return { ok: false, error: 'Toolbox is paused; tool-state changes are disabled' }
        }
        if ((action === 'load' || action === 'unload' || action === 'set') && stateWritesBlocked) {
          const failure = statePersistFailure()
          return { ok: false, error: failure.error, persistence: persistenceView() }
        }
        // A state write can fail transiently even when writes are not already
        // paused. The tool-surface change is already applied in memory, so do
        // not report the whole operation as failed: surface the persistence
        // failure alongside the result and let the normal save timer retry.
        const finishMutation = (result) => {
          if (disposed) return { ok: false, error: 'plugin is unloading' }
          if (save()) return result
          const failure = statePersistFailure()
          return {
            ...result,
            persistence: { persisted: false, error: failure.error, ...persistenceView() },
            warning: `state was not persisted: ${failure.error}; the change is active in memory and will be retried`,
          }
        }
        if (action === 'search') {
          const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
          const scope = args.scope === undefined ? 'all' : args.scope
          if (!['all', 'mcp', 'general', 'loadable'].includes(scope)) {
            return { ok: false, error: 'scope must be one of: all, mcp, general, loadable' }
          }
          const stateFilter = args.state === undefined ? null : args.state
          if (stateFilter !== null && !['resident', 'on-demand', 'loaded'].includes(stateFilter)) {
            return { ok: false, error: 'state must be one of: resident, on-demand, loaded' }
          }
          const serverFilter = typeof args.server === 'string' && args.server.trim() !== ''
            ? args.server.trim()
            : null
          const index = mcpSearchIndex()
          const registeredNames = mcpRegisteredToolNames(agent)
          const infoOf = new Map()
          const toolCounts = new Map()
          for (const entry of entries) {
            const info = mcpSearchInfoOf(entry, index)
            infoOf.set(entry, info)
            if (info.kind === 'mcp') toolCounts.set(info.server, (toolCounts.get(info.server) ?? 0) + 1)
          }
          const matched = []
          for (const entry of entries) {
            if (entry.state === 'off') continue
            if (registeredNames !== null && !registeredNames.has(entry.name)) continue
            const info = infoOf.get(entry)
            if (info.available !== true) continue
            if (scope === 'mcp' && info.kind !== 'mcp') continue
            if (scope === 'general' && info.kind !== 'general') continue
            if (serverFilter !== null && info.server !== serverFilter) continue
            const effective = mcpEffectiveState(entry)
            if (stateFilter !== null && effective !== stateFilter) continue
            if (scope === 'loadable') {
              if (entry.guidance || entry.protected || entry.unmanageable) continue
              const hidden = entry.serverHidden === true || (entry.state === 'on-demand' && !entry.loaded)
              if (!hidden) continue
            }
            if (query !== '') {
              const haystack = `${entry.name} ${entry.description} ${entry.source ?? ''} ${info.server ?? ''}`.toLowerCase()
              if (!haystack.includes(query)) continue
            }
            matched.push({ entry, info, effective })
          }
          const limited = matched.slice(0, MCP_SEARCH_LIMIT)
          const results = limited.map(({ entry, info, effective }) => ({
            name: entry.name,
            summary: entry.description.slice(0, 160),
            state: effective,
            loaded: entry.loaded === true,
            source: entry.source ?? null,
            server: info.kind === 'mcp' ? info.server : null,
            managedServer: info.kind === 'mcp' ? state.mcp.servers[info.server]?.managed === true : false,
            active: entry.serverActive === true,
            serverHidden: entry.serverHidden === true,
            guidance: entry.guidance === true,
            protected: entry.protected === true,
            unmanageable: entry.unmanageable === true,
          }))
          const serverGroups = new Map()
          for (const { entry, info, effective } of limited) {
            if (info.kind !== 'mcp') continue
            let group = serverGroups.get(info.server)
            if (group === undefined) {
              const config = state.mcp.servers[info.server]
              const record = state.sessions[agent.id]?.mcp?.[info.server]
              const row = info.row
              group = {
                name: info.server,
                status: row?.status?.state ?? (row === undefined ? 'external' : 'unknown'),
                paused: row?.paused === true,
                enabled: row?.enabled !== false,
                managed: config?.managed === true,
                toolLoading: row?.toolLoading ?? (config === undefined ? 'external' : 'eager'),
                transport: row?.transport ?? null,
                configured: row?.configured === true,
                registered: row?.registered === true,
                toolCount: toolCounts.get(info.server) ?? 0,
                consumerCount: mcpConsumerCount(info.server),
                selected: config?.selected ?? null,
                autoLoad: config?.autoLoad === true,
                autoStopMinutes: config?.autoStopMinutes ?? 0,
                session: record === undefined ? null : {
                  target: record.target,
                  pendingOff: record.target === 'off' && record.offApplied !== true,
                  active: record.active === null ? 'all' : record.active.length,
                },
                tools: [],
              }
              serverGroups.set(info.server, group)
            }
            group.tools.push({
              name: entry.name,
              summary: entry.description.slice(0, 160),
              state: effective,
              loaded: entry.loaded === true,
            })
          }
          return {
            ok: true,
            query: args.query ?? '',
            scope,
            state: stateFilter,
            server: serverFilter,
            results,
            servers: [...serverGroups.values()],
            total: matched.length,
            truncated: matched.length > MCP_SEARCH_LIMIT,
          }
        }
        if (action === 'list') {
          return {
            ok: true,
            tools: entries
              .filter(entry => entry.state !== 'off')
              .map(entry => ({
                name: entry.name,
                state: mcpEffectiveState(entry),
                loaded: entry.loaded === true,
                mcpServer: entry.mcpServer ?? null,
                active: entry.serverActive === true,
                serverHidden: entry.serverHidden === true,
                unmanageable: entry.unmanageable === true,
              })),
          }
        }
        if (action === 'load' || action === 'unload') {
          if (args.names !== undefined && !Array.isArray(args.names)) {
            return { ok: false, error: 'names must be a JSON array of strings' }
          }
          if (args.servers !== undefined && !Array.isArray(args.servers)) {
            return { ok: false, error: 'servers must be a JSON array of strings' }
          }
          const names = Array.isArray(args.names)
            ? uniqueStrings(args.names.filter(value => typeof value === 'string'))
            : []
          const servers = Array.isArray(args.servers)
            ? uniqueStrings(args.servers.filter(value => typeof value === 'string'))
            : []
          if (names.length === 0 && servers.length === 0) {
            return { ok: false, error: 'load/unload needs non-empty names or servers' }
          }
          if (action === 'unload' && servers.length > 0 && session.allowModelState !== true) {
            return { ok: false, error: 'model server unload is disabled in this session; the user can enable "Allow model to change tool states" in the session Toolbox' }
          }
          const serverResult = []
          for (const server of servers) {
            const config = mcpServerConfigOf(server)
            if (config?.managed !== true) {
              serverResult.push({
                server,
                status: 'not-available',
                reason: 'server-not-managed',
                error: `MCP server "${server}" is not managed by Toolbox`,
                retryable: false,
                nextAction: 'Enable management for this server in Toolbox settings (MCP section) before loading it by server.',
              })
              continue
            }
            if (action === 'load') {
              const prepared = await mcpPrepareServerForUse(server)
              if (disposed) return { ok: false, error: 'plugin is unloading' }
              if (!prepared.ok) {
                serverResult.push({
                  server,
                  status: 'not-available',
                  ...mcpPreparedFailureOf(server, prepared),
                  sessionTarget: mcpSessionTargetOf(agent, server),
                })
                continue
              }
              await mcpWaitForServerSettled(server)
              if (disposed) return { ok: false, error: 'plugin is unloading' }
              const readiness = mcpServerFailureOf(server)
              if (readiness !== null) {
                serverResult.push({
                  server,
                  status: 'not-available',
                  ...readiness,
                  sessionTarget: mcpSessionTargetOf(agent, server),
                })
                continue
              }
              const marked = mcpMarkServerOn(agent, server, { loadTools: true })
              if (marked.ok) {
                serverResult.push({ server, status: 'loaded' })
              } else {
                const failure = marked.reason === 'no-tools-selected'
                  ? mcpNoSelectionFailureOf(server)
                  : { reason: marked.reason ?? 'load-failed', error: marked.error, retryable: false }
                serverResult.push({
                  server,
                  status: 'not-available',
                  ...failure,
                  sessionTarget: mcpSessionTargetOf(agent, server),
                })
              }
            } else {
              const marked = mcpMarkServerOff(agent, server)
              serverResult.push(marked.ok
                ? { server, status: 'off-pending' }
                : { server, status: 'not-available', reason: marked.reason ?? 'unload-failed', error: marked.error, retryable: false })
            }
          }
          let loaded = new Set(session.loaded ?? [])
          const result = []
          let entriesDirty = false
          const readyByServer = new Map()
          const ensureManagedServer = async (server) => {
            if (readyByServer.has(server)) return readyByServer.get(server)
            const prepared = await mcpPrepareServerForUse(server)
            if (!prepared.ok || disposed) {
              const outcome = { prepared, waited: false }
              readyByServer.set(server, outcome)
              return outcome
            }
            const row = await mcpWaitForServerSettled(server)
            const waited = row !== undefined && row.status?.state === 'connected'
              && (typeof row.status?.toolCount !== 'number' || row.status.toolCount > 0)
            const outcome = { prepared, waited }
            readyByServer.set(server, outcome)
            if (waited) entriesDirty = true
            return outcome
          }
          for (const name of names) {
            if (entriesDirty) {
              entries = catalog(agent)
              entriesDirty = false
            }
            let entry = entries.find(candidate => candidate.name === name)
            const server = mcpServerNameOfTool(name)
            const config = server === null ? undefined : mcpServerConfigOf(server)
            const managedTool = config?.managed === true && server !== null
            if (managedTool && action === 'load') {
              const blocked = mcpToolBlockOf(name, entry, server, config)
              if (blocked !== null && blocked.reason !== 'tool-not-registered') {
                result.push({ name, status: 'not-available', ...blocked, server })
                continue
              }
              const outcome = await ensureManagedServer(server)
              if (disposed) return { ok: false, error: 'plugin is unloading' }
              if (!outcome.prepared.ok) {
                result.push({ name, status: 'not-available', ...mcpPreparedFailureOf(server, outcome.prepared), server })
                continue
              }
              if (entriesDirty) {
                entries = catalog(agent)
                entriesDirty = false
              }
              entry = entries.find(candidate => candidate.name === name)
              const readiness = mcpServerFailureOf(server)
              if (readiness !== null) {
                result.push({ name, status: 'not-available', ...readiness, server })
                continue
              }
              const blockedAfter = mcpToolBlockOf(name, entry, server, config)
              if (blockedAfter !== null) {
                result.push({
                  name,
                  status: 'not-available',
                  ...blockedAfter,
                  ...(entry === undefined ? { serverState: 'connected' } : {}),
                  server,
                })
                continue
              }
              session.loaded = [...loaded]
              const wasLoaded = loaded.has(name)
              const activation = mcpActivateTools(agent, server, [name], { load: true })
              loaded = new Set(session.loaded ?? [])
              if (wasLoaded) {
                result.push({ name, status: 'already-loaded' })
              } else if (activation.ok) {
                result.push({ name, status: 'loaded' })
              } else {
                result.push({
                  name,
                  status: 'not-available',
                  reason: activation.reason ?? 'load-failed',
                  error: activation.error ?? `could not load ${name}`,
                  retryable: false,
                  server,
                })
              }
              continue
            }
            if (managedTool) {
              const blocked = mcpToolBlockOf(name, entry, server, config)
              if (blocked !== null) {
                result.push({ name, status: 'not-available', ...blocked, server })
                continue
              }
              if (action === 'unload') {
                if (loaded.has(name)) {
                  loaded.delete(name)
                  result.push({ name, status: 'unloaded' })
                } else {
                  result.push({ name, status: 'not-loaded' })
                }
                continue
              }
            }
            if (entry === undefined || entry.state === 'off' || entry.guidance || entry.protected || entry.unmanageable) {
              const blocked = mcpToolBlockOf(name, entry, server, config)
              result.push({
                name,
                status: 'not-available',
                ...(blocked ?? { reason: 'tool-unavailable', error: `Tool "${name}" cannot be loaded`, retryable: false }),
              })
              continue
            }
            if (action === 'load') {
              if (entry.state === 'resident' || entry.state === 'on-demand') {
                if (loaded.has(name)) result.push({ name, status: 'already-loaded' })
                else {
                  loaded.add(name)
                  result.push({ name, status: 'loaded' })
                }
              } else {
                result.push({ name, status: 'not-available' })
              }
            } else {
              if (loaded.has(name)) {
                loaded.delete(name)
                result.push({ name, status: 'unloaded' })
              } else {
                result.push({ name, status: 'not-loaded' })
              }
            }
          }
          session.loaded = [...loaded]
          applyTo(agent, { allowRemovals: args?.immediate === true })
          const view = sessionView(agent)
          const pendingSet = new Set(view.pendingRemovals ?? [])
          const acted = new Set(result
            .filter(row => row.status === 'unloaded' || row.status === 'loaded')
            .map(row => row.name))
          for (const row of serverResult) {
            if (row.status !== 'off-pending') continue
            for (const entry of entries) {
              if (entry.mcpServer === row.server) acted.add(entry.name)
            }
          }
          const deferred = [...acted].some(name => pendingSet.has(name))
            || serverResult.some(row => row.status === 'off-pending')
          return finishMutation({
            ok: true,
            effective: action === 'load' || args?.immediate === true || !deferred ? 'next-step' : 'next-compaction',
            results: result,
            servers: serverResult,
          })
        }
        if (action === 'status') return { ok: true, ...sessionView(agent) }
        if (action === 'set') {
          if (!managed(agent)) return { ok: false, error: 'this preset is not managed by the tool surface manager' }
          const patch = args.tools
          if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'tools must be a JSON object' }
          if (session.allowModelState !== true) {
            return { ok: false, error: 'model tool-state changes are disabled in this session; the user can enable "Allow model to change tool states" in the session Toolbox' }
          }
          const reasons = []
          for (const [name, value] of Object.entries(patch)) {
            const entry = entries.find(candidate => candidate.name === name)
            if (entry === undefined) {
              reasons.push(`${name}: unknown tool`)
              continue
            }
            if (entry.protected === true || entry.guidance === true || entry.unmanageable === true) {
              reasons.push(`${name}: fixed tool`)
              continue
            }
            if (entry.state === 'off') {
              reasons.push(`${name}: disabled tool`)
              continue
            }
            if (value !== 'resident' && value !== 'on-demand') {
              reasons.push(`${name}: only resident or on-demand states are allowed`)
            }
          }
          if (reasons.length > 0) return { ok: false, error: 'model set rejected: ' + reasons.join('; ') }
          applyPatch(agent, patch, args?.immediate === true)
          return finishMutation({ ok: true, ...sessionView(agent) })
        }
        if (action === 'clear') {
          if (!managed(agent)) return { ok: false, error: 'this preset is not managed by the tool surface manager' }
          if (session.allowModelState !== true) {
            return { ok: false, error: 'model tool-state changes are disabled in this session; the user can enable "Allow model to change tool states" in the session Toolbox' }
          }
          return { ok: false, error: 'model clear is not available; use set for individual non-disabled tools (resident or on-demand only)' }
        }
        return { ok: false, error: `unknown action ${String(action)}` }
      },
    }))
    discoveryDispose = dispose
    log('discovery tool tools_manager registered')
  }

  ctx.inject(['agents'], (scope) => {
    try {
      scope.on('agent/created', payload => {
        const agent = payload?.agent
        if (agent === undefined) return
        applyTo(agent)
        void refreshPresetCatalog().then(() => {
          if (disposed) return
          const record = state.sessions[agent.id]
          // A brand-new Session has no prompt series yet, so preset-scoped
          // tools owned by another preset can be removed immediately. A
          // conversation that predates this plugin also has zero recorded
          // turns, but its latest request header is still a live cache
          // baseline and must not be erased here.
          const context = record === undefined ? null : actualContext(agent, record)
          const fresh = (record === undefined
            || ((record.turnCount ?? 0) === 0 && (record.compactCount ?? 0) === 0))
            && (context === null || context.names.size === 0)
          applyTo(agent, { allowRemovals: fresh })
        }).catch(() => {})
      })
      scope.on('agent/disposed', payload => {
        // entryState is intentionally kept: a same-id Agent may be rebuilt
        // while this plugin remains active, and must not be treated as a fresh
        // management entry that could lift an already-applied deny. The map is
        // process-local and disappears with the plugin or Host.
        releaseDisabledGuard(payload?.agent?.id)
        disposers.delete(payload?.agent?.id)
        known.delete(payload?.agent?.id)
        scheduleMcpLifecycle()
      })
    } catch (error) {
      log(`agents listeners failed: ${String(error?.message ?? error)}`)
    }
    applyAll(scope)
    void refreshPresetCatalog().catch(() => {})
  })

  ctx.inject(['tools'], (scope) => {
    try {
      installSourceAttribution()
      registerDiscovery(scope.tools)
    } catch (error) {
      log(`discovery registration failed: ${String(error?.message ?? error)}`)
    }
    void refreshPresetCatalog().catch(() => {})
  })

  // Keep the Toolbox / dsh-ops split explicit only while both discovery
  // surfaces are visible to the viewing Agent. dsh-ops itself documents how
  // its discovery entry works, so this note only states ownership and stays
  // silent when dsh-ops is absent, disabled, or its entry is not admitted.
  ctx.inject(['systemPrompt', 'tools'], (scope) => {
    try {
      const systemPrompt = scope.systemPrompt
      if (systemPrompt === undefined || systemPrompt === null || typeof systemPrompt.section !== 'function') return
      const tools = scope.tools
      const register = () => systemPrompt.section({
        name: OPS_COORDINATION_SECTION,
        order: 3050,
        interpolate: false,
        retirement: 'The dsh-ops capability split no longer applies; use tools_manager for the tools visible in this scope.',
        text: (context) => {
          const view = context?.scope
          if (view === undefined) return ''
          if (!toolVisibleInScope(tools, 'tools_manager', view)) return ''
          if (!OPS_DISCOVERY_TOOL_NAMES.some(name => toolVisibleInScope(tools, name, view))) return ''
          return OPS_COORDINATION_TEXT
        },
      })
      if (typeof scope.effect === 'function') scope.effect(register, 'dsh-tools-limit: ops coordination')
      else if (typeof ctx.effect === 'function') ctx.effect(register, 'dsh-tools-limit: ops coordination')
      else register()
    } catch (error) {
      log(`ops coordination prompt failed: ${String(error?.message ?? error)}`)
    }
  })

  // A plugin can register tools after the Session already exists. Reconcile
  // live surfaces once the registration batch settles, so a new tool whose
  // target state is hidden is denied immediately instead of lingering as a
  // pending removal. Restriction updates also emit tools/change; the following
  // pass is a no-op once appliedDeny and knownTools are stable.
  let toolsChangeTimer
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('tools/change', () => {
        if (toolsChangeTimer !== undefined) return
        toolsChangeTimer = setTimeout(() => {
          toolsChangeTimer = undefined
          try {
            for (const agent of ctx.get('agents')?.list?.() ?? []) applyTo(agent)
          } catch (error) {
            log(`tools/change reconcile failed: ${String(error?.message ?? error)}`)
          }
        }, 0)
        toolsChangeTimer.unref?.()
      })
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          if (toolsChangeTimer !== undefined) {
            clearTimeout(toolsChangeTimer)
            toolsChangeTimer = undefined
          }
        }, 'dsh-tools-limit: tools change')
      }
    }
  } catch (error) {
      log(`tools/change listener failed: ${String(error?.message ?? error)}`)
  }

  // Approval is resolved after `tools/pre-execute` (see the DSH tool pipeline).
  // Deny a disabled-but-still-in-context tool at this earlier gate so the model
  // never sees an approval prompt for a call Toolbox will reject anyway. The
  // tools.guard() above remains the monotonic final backstop. Prepending keeps
  // this gate outside the host's approval-emitting pre-execute listeners.
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('tools/pre-execute', async (execution, next) => {
        const pending = disabledGuards.get(execution?.agent?.id)
        if (pending !== undefined && pending.names.has(execution?.name)) {
          return { kind: 'deny', reason: disabledToolDenial(execution.name) }
        }
        return typeof next === 'function' ? next() : { kind: 'allow' }
      }, { prepend: true })
    }
  } catch (error) {
    log(`tools/pre-execute listener failed: ${String(error?.message ?? error)}`)
  }

  // Bundle ownership follows the active profile. Invalidate the cached index
  // when the plugin manager completes an operation, then refresh in the
  // background for the next UI read.
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('plugin-manager/changed', () => {
        bundleSourceLoadedAt = 0
        void refreshBundleIndex(true)
      })
      ctx.on('mcp-manager/status', () => {
        scheduleMcpLifecycle()
      })
    }
  } catch {
    // Bundle metadata refresh is best effort.
  }

  // A blank Session may be re-composed into another preset before its first
  // turn. Re-snapshot the new preset's defaults and reconcile the inherited
  // preset-scoped tools immediately; such a Session has no running prompt
  // series yet, so removals do not need to wait for compaction.
  try {
    if (typeof ctx.on === 'function') {
      ctx.on('agent-preset/selected', (sessionId) => {
        try {
          const agent = ctx.get('agents')?.get?.(sessionId)
          if (agent !== undefined) {
            const record = state.sessions[agent.id]
            if (record !== undefined && record.snapshot?.preset !== presetOf(agent)) {
              record.snapshot = snapshotFor(agent)
              stateDirty = true
              scheduleSave()
            }
            const context = record === undefined ? null : actualContext(agent, record)
            applyTo(agent, { allowRemovals: context === null || context.names.size === 0 })
          }
          void refreshPresetCatalog(true).then(() => {
            if (!disposed && agent !== undefined) {
              const record = state.sessions[agent.id]
              const context = record === undefined ? null : actualContext(agent, record)
              applyTo(agent, { allowRemovals: context === null || context.names.size === 0 })
            }
          }).catch(() => {})
        } catch {
          // Preset recomposition bookkeeping is best effort.
        }
      })
    }
  } catch {
    // This Cordis version does not forward the preset selection event.
  }

  // The discovery tool stays registered for the plugin's lifetime; whether a
  // session sees it is decided per session by its dynamic-mode snapshot.
  ctx.effect(() => () => {
    try {
      discoveryDispose?.()
    } catch {
      // Already released.
    }
    discoveryDispose = undefined
  }, 'dsh-tools-limit: discovery tool')

  // HTTP API for the browser half.
  const route = (path, handler) => {
    let dispose
    let timer
    let attempts = 0
    const stopRetry = () => {
      if (timer === undefined) return
      clearInterval(timer)
      routeRetryTimers.delete(timer)
      timer = undefined
    }
    const tryRegister = () => {
      if (dispose !== undefined) return true
      try {
        const server = ctx.get('webServer')
        if (server === undefined || typeof server.register !== 'function') return false
        dispose = server.register({ kind: 'exact', path, handler })
        return true
      } catch {
        return false
      }
    }
    if (!tryRegister()) {
      timer = setInterval(() => {
        attempts += 1
        if (tryRegister() || attempts >= 40) stopRetry()
      }, 500)
      timer.unref?.()
      routeRetryTimers.add(timer)
    }
    return () => {
      stopRetry()
      try {
        dispose?.()
      } catch {
        // Already released.
      }
    }
  }

  const agentOf = (sessionId) => {
    try {
      return ctx.get('agents')?.get?.(sessionId)
    } catch {
      return undefined
    }
  }

  const mcpServerConfigEnsure = (server) => {
    let config = Object.hasOwn(state.mcp.servers, server) ? state.mcp.servers[server] : undefined
    if (config === undefined) {
      config = {
        managed: false,
        selected: null,
        tools: {},
        autoLoad: false,
        autoStopMinutes: 0,
        knownTools: [],
      }
      Object.defineProperty(state.mcp.servers, server, {
        value: config,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return config
  }

  ctx.effect(() => () => {
    for (const dispose of disposers.values()) {
      try {
        dispose()
      } catch {
        // Already released.
      }
    }
    disposers.clear()
    for (const id of [...disabledGuards.keys()]) releaseDisabledGuard(id)
  }, 'dsh-tools-limit: session restrictions')

  const disposersToRelease = []
  const routeStillLive = (res) => {
    if (!disposed) return true
    send(res, 503, { ok: false, error: 'plugin is unloading' })
    return false
  }
  const persistAndSend = (res, status, body) => {
    if (!save()) {
      const failure = statePersistFailure()
      return send(res, failure.status, { ok: false, error: failure.error, persistence: persistenceView() })
    }
    return send(res, status, body)
  }
  /**
   * Reject a write request before the handler mutates in-memory state or
   * applies it to live sessions/agents when the state file is not writable.
   */
  const rejectBlockedWrite = (res) => {
    if (!stateWritesBlocked) return false
    const failure = statePersistFailure()
    send(res, failure.status, { ok: false, error: failure.error, persistence: persistenceView() })
    return true
  }
  disposersToRelease.push(route('/plugins/dsh-tools-limit/state.json', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false, error: 'method' })
      const url = new URL(req.url ?? '/', 'http://localhost')
      const sessionId = url.searchParams.get('session') ?? ''
      const agent = sessionId === '' ? undefined : agentOf(sessionId)
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      await refreshBundleIndex()
      if (!routeStillLive(res)) return
      const view = sessionView(agent, { prune: false })
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end()
        return
      }
      send(res, 200, { ok: true, ...view, presetsConfig: state.presets, defaults: state.defaults, rules: state.rules })
    } catch (error) {
      send(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/apply', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Tool management is paused; resume it before changing this session' })
      }
      const agent = agentOf(body?.session ?? '')
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      const immediate = body?.immediate === true
      if (!managed(agent)) {
        // Special presets keep their native surface; only pending plugin tool
        // hides (e.g. the discovery tool) can be reconciled here.
        applyTo(agent, { allowRemovals: immediate })
        return persistAndSend(res, 200, { ok: true, ...sessionView(agent) })
      }
      if (body?.undo !== undefined) {
        if (!Array.isArray(body.undo) || body.undo.some(name => typeof name !== 'string')) {
          return send(res, 400, { ok: false, error: 'undo must be an array of tool names' })
        }
        undoPending(agent, body.undo)
      } else if (body?.mode === 'follow') {
        resetToFollow(agent, immediate)
      } else if (body?.tools !== null && typeof body?.tools === 'object' && !Array.isArray(body.tools)) {
        // The session page's pills describe a user-facing transition. Keep a
        // resident tool that was actually loaded visible as loaded-on-demand
        // instead of turning the click into an immediate unload.
        applyPatch(agent, body.tools, immediate, { keepLoaded: true })
      } else {
        applyTo(agent, { allowRemovals: immediate })
      }
      return persistAndSend(res, 200, { ok: true, ...sessionView(agent) })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/model-state', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Tool management is paused; resume it before changing session permissions' })
      }
      const agent = agentOf(body?.session ?? '')
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      if (!managed(agent)) return send(res, 400, { ok: false, error: 'this preset is not managed by the tool surface manager' })
      if (typeof body?.allowModelState !== 'boolean') {
        return send(res, 400, { ok: false, error: 'allowModelState must be a boolean' })
      }
      const record = sessionOf(agent)
      record.allowModelState = body.allowModelState
      return persistAndSend(res, 200, { ok: true, ...sessionView(agent) })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/dynamic', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      const agent = agentOf(body?.session ?? '')
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      if (!managed(agent)) return send(res, 400, { ok: false, error: 'this preset is not managed by the tool surface manager' })
      if (typeof body?.dynamic !== 'boolean') {
        return send(res, 400, { ok: false, error: 'dynamic must be a boolean' })
      }
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Toolbox is disabled; enable it before changing dynamic mode' })
      }
      const record = sessionOf(agent)
      record.snapshot = record.snapshot ?? snapshotFor(agent)
      if (record.snapshot.dynamic !== body.dynamic) {
        record.snapshot.dynamic = body.dynamic
        stateDirty = true
      }
      // Turning dynamic mode on is an entry point: applyTo() reconciles the
      // current request header before touching the tool list. Turning it off
      // only adds resident tools and hides the manager, which is also handled
      // by the normal cache-safe removal path.
      applyTo(agent)
      return persistAndSend(res, 200, { ok: true, ...sessionView(agent) })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/apply-all', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Tool management is paused; resume it before applying policy to live sessions' })
      }
      const presetId = typeof body?.preset === 'string' ? body.preset : null
      const patch = body?.tools
      if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
        return send(res, 400, { ok: false, error: 'tools must be an object' })
      }
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      const applied = []
      for (const agent of ctx.get('agents')?.list?.() ?? []) {
        if (!managed(agent)) continue
        if (presetId !== null && presetOf(agent) !== presetId) continue
        const available = new Set(catalog(agent)
          .filter(entry => entry.guidance !== true && entry.protected !== true && entry.unmanageable !== true)
          .map(entry => entry.name))
        const scoped = {}
        for (const [name, value] of Object.entries(patch)) {
          if (available.has(name)) scoped[name] = value
        }
        if (Object.keys(scoped).length === 0) continue
        const result = applyPatch(agent, scoped, body?.immediate === true)
        if (Object.keys(result.accepted).length > 0) applied.push(agent.id)
      }
      return persistAndSend(res, 200, { ok: true, applied })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/settings', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      let rulesNext = null
      if (body?.rules !== undefined && body?.rules !== null) {
        const checked = validateRulesPatch(body.rules, state.rules)
        if (!checked.ok) return send(res, 400, { ok: false, error: checked.error })
        rulesNext = checked.rules
      }
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      const presetName = body?.preset !== undefined ? String(body.preset) : null
      if (presetName !== null && isReservedMapKey(presetName)) {
        return send(res, 400, { ok: false, error: 'preset name is not supported' })
      }
      if (body?.dynamicPresets !== null && typeof body?.dynamicPresets === 'object' && !Array.isArray(body.dynamicPresets)) {
        for (const key of Object.keys(body.dynamicPresets)) {
          if (isReservedMapKey(String(key))) {
            return send(res, 400, { ok: false, error: 'dynamicPresets contains an unsupported preset name' })
          }
        }
      }
      if (presetName !== null && body?.tools !== null && typeof body?.tools === 'object' && !Array.isArray(body.tools)) {
        for (const key of Object.keys(body.tools)) {
          if (isReservedMapKey(String(key))) {
            return send(res, 400, { ok: false, error: 'tools contains an unsupported tool name' })
          }
        }
      }
      if (typeof body?.enabled === 'boolean') state.enabled = body.enabled
      if (typeof body?.dynamicDefault === 'boolean') state.dynamic.default = body.dynamicDefault
      if (body?.dynamicPresets !== null && typeof body?.dynamicPresets === 'object' && !Array.isArray(body.dynamicPresets)) {
        for (const [preset, value] of Object.entries(body.dynamicPresets)) {
          const id = String(preset)
          if (isReservedMapKey(id) || EXCLUDED_PRESETS.has(id)) continue
          if (value === null) delete state.dynamic.presets[id]
          else if (typeof value === 'boolean') state.dynamic.presets[id] = value
        }
      }
      if (rulesNext !== null) state.rules = rulesNext
      if (body?.recount !== null && typeof body?.recount === 'object') {
        // Only the two remaining settings are writable. Older clients still
        // send onStart; it is ignored and never persisted.
        if (body.recount.scope === 'all' || body.recount.scope === 'workspace') {
          state.recount.scope = body.recount.scope
        }
        if (typeof body.recount.rebuildCompactCount === 'boolean') {
          state.recount.rebuildCompactCount = body.recount.rebuildCompactCount
        }
      }
      if (typeof body?.unlisted === 'string' && STATES.has(body.unlisted)) state.defaults.unlisted = body.unlisted
      if (typeof body?.allowModelStateDefault === 'boolean') state.defaults.allowModelState = body.allowModelStateDefault
      if (body?.preset !== undefined && body?.tools !== null && typeof body?.tools === 'object') {
        const preset = String(body.preset)
        // These presets keep their own tool design and are not configurable.
        if (!isReservedMapKey(preset) && !EXCLUDED_PRESETS.has(preset)) {
          const patch = {}
          const removals = []
          for (const [name, value] of Object.entries(body.tools)) {
            if (isReservedMapKey(name) || PROTECTED.has(name)) continue
            if (value === null) {
              removals.push(name)
              continue
            }
            const stored = policyValue(value)
            if (stored !== undefined) patch[name] = stored
          }
          const previous = Object.hasOwn(state.presets, preset) ? state.presets[preset] : undefined
          const next = { ...(previous ?? {}), ...patch }
          for (const name of removals) delete next[name]
          state.presets[preset] = next
        }
      }
      const anyAgents = []
      try {
        anyAgents.push(...(ctx.get('agents')?.list?.() ?? []))
      } catch {
        // No agents.
      }
      for (const agent of anyAgents) applyTo(agent, { allowRemovals: body?.immediate === true })
      if (state.enabled !== true) {
        await mcpReleaseAllPauses()
        if (!routeStillLive(res)) return
      } else {
        scheduleMcpLifecycle()
      }
      return persistAndSend(res, 200, {
        ok: true,
        enabled: state.enabled,
        dynamic: state.dynamic,
        rules: state.rules,
        recount: state.recount,
        lastRecount: state.lastRecount,
        defaults: state.defaults,
        presets: state.presets,
      })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/mcp-settings', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Tool management is paused; resume it before changing MCP settings' })
      }
      if (Object.hasOwn(body ?? {}, 'loadLimit')) {
        return send(res, 400, { ok: false, error: 'loadLimit has been removed; tool-name loads are no longer capped' })
      }
      const server = typeof body?.server === 'string' && body.server.trim() !== ''
        ? body.server.trim()
        : null
      if (server !== null && isReservedMapKey(server)) {
        return send(res, 400, { ok: false, error: 'MCP server "' + server + '" is not supported by Toolbox' })
      }
      const changes = {}
      if (body?.managed !== undefined) {
        if (typeof body.managed !== 'boolean') return send(res, 400, { ok: false, error: 'managed must be a boolean' })
        changes.managed = body.managed
      }
      if (body?.autoLoad !== undefined) {
        if (typeof body.autoLoad !== 'boolean') return send(res, 400, { ok: false, error: 'autoLoad must be a boolean' })
        changes.autoLoad = body.autoLoad
      }
      if (body?.autoStopMinutes !== undefined) {
        if (!Number.isInteger(body.autoStopMinutes)
          || body.autoStopMinutes < 0 || body.autoStopMinutes > MAX_AUTO_STOP_MINUTES) {
          return send(res, 400, { ok: false, error: `autoStopMinutes must be an integer from 0 to ${MAX_AUTO_STOP_MINUTES}` })
        }
        changes.autoStopMinutes = body.autoStopMinutes
      }
      if (body?.selected !== undefined) {
        if (body.selected !== null && !Array.isArray(body.selected)) {
          return send(res, 400, { ok: false, error: 'selected must be null or an array of tool names' })
        }
        if (Array.isArray(body.selected) && body.selected.some(value => typeof value !== 'string' || value === '')) {
          return send(res, 400, { ok: false, error: 'selected must contain only non-empty tool names' })
        }
        changes.selected = body.selected === null ? null : uniqueStrings(body.selected)
      }
      if (body?.tools !== undefined) {
        if (body.tools === null || typeof body.tools !== 'object' || Array.isArray(body.tools)) {
          return send(res, 400, { ok: false, error: 'tools must be an object mapping tool names to a state or null' })
        }
        for (const [name, value] of Object.entries(body.tools)) {
          if (isReservedMapKey(name)) {
            return send(res, 400, { ok: false, error: 'tools contains an unsupported tool name' })
          }
          if (value !== null && !STATES.has(value)) {
            return send(res, 400, { ok: false, error: `tools.${name} must be resident, on-demand, off, or null` })
          }
        }
        changes.tools = body.tools
      }
      const hasServerChange = Object.keys(changes).length > 0
      if (server === null) return send(res, 400, { ok: false, error: 'server is required' })
      if (server !== null && hasServerChange) {
        const row = mcpInventory().find(candidate => candidate.name === server)
        if (row === undefined) return send(res, 400, { ok: false, error: `MCP server "${server}" is not available to Toolbox` })
        if (changes.autoStopMinutes > 0 && typeof mcpManager()?.pause !== 'function') {
          return send(res, 400, { ok: false, error: 'auto-stop needs the host MCP pause API; the current host does not provide it' })
        }
        if (changes.managed === true && row.toolLoading === 'on-demand') {
          const converted = await mcpConvertServerToEager(server)
          if (!routeStillLive(res)) return
          if (!converted.ok) return send(res, 400, { ok: false, error: converted.error })
        }
        const config = mcpServerConfigEnsure(server)
        if (changes.managed !== undefined) config.managed = changes.managed
        if (changes.autoLoad !== undefined) config.autoLoad = changes.autoLoad
        if (changes.autoStopMinutes !== undefined) config.autoStopMinutes = changes.autoStopMinutes
        if (changes.selected !== undefined) config.selected = changes.selected
        if (changes.tools !== undefined) {
          for (const [name, value] of Object.entries(changes.tools)) {
            if (value === null) delete config.tools[name]
            else config.tools[name] = value
          }
        }
        if (changes.managed === false || changes.autoStopMinutes === 0) {
          mcpClearIdleTimer(server)
          if (mcpPauseHandles.has(server)) await mcpResumeServer(server)
          if (!routeStillLive(res)) return
        }
        if (changes.managed === false) {
          // Session load records only exist for managed servers. Leaving them
          // behind would make a later re-enable inherit the old on/off target.
          for (const session of Object.values(state.sessions)) {
            if (session === null || typeof session !== 'object') continue
            if (session.mcp === null || typeof session.mcp !== 'object') continue
            if (!Object.hasOwn(session.mcp, server)) continue
            delete session.mcp[server]
            stateDirty = true
          }
        }
        stateDirty = true
        for (const agent of mcpLiveAgents()) applyTo(agent)
      }
      scheduleMcpLifecycle()
      return persistAndSend(res, 200, {
        ok: true,
        mcpPauseSupported: typeof mcpManager()?.pause === 'function',
      })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/mcp-cleanup', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const inventorySnapshot = mcpInventorySnapshot()
      if (!inventorySnapshot.ok) {
        const managerUnavailable = inventorySnapshot.managerAvailable !== true
        return send(res, managerUnavailable ? 400 : 503, {
          ok: false,
          error: managerUnavailable
            ? 'MCP manager is unavailable; cannot determine removed servers'
            : `MCP server inventory is unavailable; refusing to clean up: ${inventorySnapshot.error}`,
        })
      }
      const inventoryNames = new Set(inventorySnapshot.rows.map(row => row.name))
      const serverNames = new Set([...inventoryNames, ...Object.keys(state.mcp.servers)])
      for (const session of Object.values(state.sessions)) {
        for (const name of Object.keys(session?.mcp ?? {})) serverNames.add(name)
      }
      const stale = new Set([...serverNames].filter(name => !inventoryNames.has(name)))
      if (stale.size === 0) {
        return send(res, 200, { ok: true, removed: [], sessions: 0, tools: 0 })
      }
      for (const server of stale) delete state.mcp.servers[server]
      let sessionsChanged = 0
      let toolsRemoved = 0
      const pruneTools = (session, field) => {
        if (!Array.isArray(session?.[field])) return false
        const kept = session[field].filter((name) => {
          if (typeof name !== 'string') return true
          const server = mcpServerNameOfTool(name, serverNames)
          return server === null || !stale.has(server)
        })
        if (kept.length === session[field].length) return false
        toolsRemoved += session[field].length - kept.length
        session[field] = kept
        return true
      }
      const pruneMap = (session, field) => {
        const map = session?.[field]
        if (map === null || typeof map !== 'object' || Array.isArray(map)) return false
        let changed = false
        for (const name of Object.keys(map)) {
          const server = mcpServerNameOfTool(name, serverNames)
          if (server === null || !stale.has(server)) continue
          delete map[name]
          toolsRemoved += 1
          changed = true
        }
        return changed
      }
      for (const session of Object.values(state.sessions)) {
        if (session === null || typeof session !== 'object') continue
        let changed = false
        if (session.mcp !== null && typeof session.mcp === 'object') {
          for (const server of stale) {
            if (!Object.hasOwn(session.mcp, server)) continue
            delete session.mcp[server]
            changed = true
          }
        }
        if (pruneTools(session, 'loaded')) changed = true
        if (pruneTools(session, 'knownTools')) changed = true
        if (pruneTools(session, 'appliedDeny')) changed = true
        if (pruneMap(session, 'tools')) changed = true
        if (pruneMap(session, 'pendingUndo')) changed = true
        if (changed) sessionsChanged += 1
      }
      let sourcesRemoved = 0
      if (state.sources !== null && typeof state.sources === 'object' && !Array.isArray(state.sources)) {
        for (const name of Object.keys(state.sources)) {
          const server = mcpServerNameOfTool(name, serverNames)
          if (server === null || !stale.has(server)) continue
          delete state.sources[name]
          sourcesRemoved += 1
        }
      }
      for (const server of stale) await mcpResumeServer(server)
      if (!routeStillLive(res)) return
      for (const agent of mcpLiveAgents()) applyTo(agent)
      stateDirty = true
      scheduleMcpLifecycle()
      return persistAndSend(res, 200, {
        ok: true,
        removed: [...stale].sort(),
        sessions: sessionsChanged,
        tools: toolsRemoved,
        sources: sourcesRemoved,
      })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/mcp-apply', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      if (state.enabled !== true) {
        return send(res, 400, { ok: false, error: 'Tool management is paused; resume it before changing session MCP state' })
      }
      const agent = agentOf(typeof body?.session === 'string' ? body.session : '')
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      if (!managed(agent)) return send(res, 400, { ok: false, error: 'this preset is not managed by the tool surface manager' })
      const session = sessionOf(agent)
      let changed = false
      if (Object.hasOwn(body ?? {}, 'loadLimit')) {
        return send(res, 400, { ok: false, error: 'loadLimit has been removed; tool-name loads are no longer capped' })
      }
      if (body?.server !== undefined) {
        const server = typeof body.server === 'string' ? body.server.trim() : ''
        if (server === '' || (body.target !== 'on' && body.target !== 'off')) {
          return send(res, 400, { ok: false, error: 'server must be a non-empty string and target must be on or off' })
        }
        if (isReservedMapKey(server)) {
          return send(res, 400, { ok: false, error: 'MCP server "' + server + '" is not supported by Toolbox' })
        }
        const config = mcpServerConfigOf(server)
        if (config?.managed !== true) {
          return send(res, 400, { ok: false, error: `MCP server "${server}" is not managed by Toolbox` })
        }
        if (body.target === 'on') {
          const prepared = await mcpPrepareServerForUse(server)
          if (!routeStillLive(res)) return
          if (!prepared.ok) return send(res, 400, { ok: false, error: prepared.error })
          const result = mcpMarkServerOn(agent, server, { loadTools: true })
          if (!result.ok) return send(res, 400, { ok: false, error: result.error })
        } else {
          const result = mcpMarkServerOff(agent, server)
          if (!result.ok) return send(res, 400, { ok: false, error: result.error })
        }
        changed = true
      }
      if (!changed) return send(res, 400, { ok: false, error: 'server and target are required' })
      applyTo(agent, { allowRemovals: false })
      scheduleMcpLifecycle()
      return persistAndSend(res, 200, { ok: true, ...sessionView(agent) })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/recount', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      const sessionId = typeof body?.session === 'string' ? body.session : ''
      const scope = body?.scope === 'workspace'
        ? 'workspace'
        : body?.scope === 'all'
          ? 'all'
          : state.recount.scope === 'workspace' ? 'workspace' : 'all'
      if (scope === 'workspace' && sessionId === '') {
        return send(res, 400, { ok: false, error: 'scope=workspace needs session' })
      }
      const rebuild = body?.rebuildCompactCount !== undefined
        ? body.rebuildCompactCount === true
        : state.recount.rebuildCompactCount !== false
      const result = await runRecount(scope, sessionId, rebuild)
      if (!routeStillLive(res)) return
      if (result.ok !== true) return send(res, 500, result)
      send(res, 200, {
        ok: true,
        partial: result.partial === true,
        recount: state.lastRecount,
        settings: state.recount,
        sessions: Object.keys(state.stats.sessions).length,
      })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/suggest', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method' })
      if (rejectBlockedWrite(res)) return
      const body = await readBody(req)
      if (!routeStillLive(res)) return
      const agent = agentOf(typeof body?.session === 'string' ? body.session : '')
      if (agent === undefined) return send(res, 404, { ok: false, error: 'session not live' })
      await ensurePresetCatalog()
      if (!routeStillLive(res)) return
      const suggestions = computeSuggestions(agent)
      state.suggestions[agent.id] = suggestions
      return persistAndSend(res, 200, { ok: true, suggestions })
    } catch (error) {
      send(res, 400, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  disposersToRelease.push(route('/plugins/dsh-tools-limit/overview', async (req, res) => {
    try {
      if (!routeStillLive(res)) return
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false, error: 'method' })
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end()
        return
      }
      // Settings needs the tool universe even when no session is live. Current
      // preset scopes and live session scopes define that universe; the
      // per-session known-definition cache is only a definition source. Tools
      // whose plugins were disabled must not keep appearing just because a
      // session saw them earlier.
      const ownership = await refreshPresetCatalog(true)
      if (!routeStillLive(res)) return
      await refreshBundleIndex(true)
      if (!routeStillLive(res)) return
      let liveAgents = []
      try {
        liveAgents = ctx.get('agents')?.list?.() ?? []
      } catch {
        liveAgents = []
      }
      const currentNames = new Set()
      const unmanageableNames = new Set()
      let haveCurrent = false
      for (const [id, visibleNames] of ownership.rawVisible) {
        if (EXCLUDED_PRESETS.has(id)) continue
        haveCurrent = true
        for (const name of visibleNames) currentNames.add(name)
      }
      for (const agent of liveAgents) {
        const own = agentOwnToolNames(agent)
        if (own !== null) for (const name of own) unmanageableNames.add(name)
        const visible = refreshKnown(agent)
        if (visible instanceof Set) {
          haveCurrent = true
          for (const name of visible) currentNames.add(name)
        }
        const contributed = contributedToolNames(agent)
        if (contributed === null) continue
        haveCurrent = true
        for (const name of contributed) currentNames.add(name)
      }
      const names = new Map()
      for (const map of known.values()) for (const [name, definition] of map) names.set(name, definition)
      for (const [id, visibleNames] of ownership.rawVisible) {
        if (EXCLUDED_PRESETS.has(id)) continue
        for (const name of visibleNames) {
          if (names.has(name)) continue
          names.set(name, ownership.definitions.get(name) ?? {
            name,
            guidance: false,
            description: '',
          })
        }
      }
      if (haveCurrent) {
        for (const name of [...names.keys()]) if (!currentNames.has(name)) names.delete(name)
      }
      const statsScope = await statsSessionScope()
      if (!routeStillLive(res)) return
      const folded = foldStats(statsScope.excluded)
      const inventorySnapshot = mcpInventorySnapshot()
      const availablePresets = ownership.metadata.filter(preset => !EXCLUDED_PRESETS.has(preset.id))
      const presetTools = {}
      const presetVisible = {}
      for (const preset of availablePresets) {
        const own = ownership.own.get(preset.id)
        if (own !== undefined) presetTools[preset.id] = [...own].filter(name => name !== PTC_ENTRY).sort()
        const visible = ownership.visible.get(preset.id)
        if (visible !== undefined) presetVisible[preset.id] = [...visible].sort()
      }
      send(res, 200, {
        ok: true,
        enabled: state.enabled,
        dynamic: state.dynamic,
        defaults: state.defaults,
        rules: state.rules,
        recount: state.recount,
        lastRecount: state.lastRecount,
        presets: state.presets,
        availablePresets,
        presetTools,
        presetVisible,
        presetToolDefaults: PRESET_TOOL_DEFAULTS,
        excludedPresets: [...EXCLUDED_PRESETS],
        persistence: persistenceView(),
        mcpManagerAvailable: inventorySnapshot.managerAvailable === true,
        mcpPauseSupported: typeof mcpManager()?.pause === 'function',
        mcpInventoryOk: inventorySnapshot.ok,
        mcpServers: mcpServersForOverview(names, inventorySnapshot),
        tools: [...names.values()]
          .map(definition => {
            const source = sourceInfoOf(definition.name)
            return {
              name: definition.name,
              guidance: definition.guidance === true,
              protected: PROTECTED.has(definition.name),
              unmanageable: unmanageableNames.has(definition.name),
              residentByDefault: isResidentByDefault(definition.name),
              description: definition.description,
              source: source.source,
              official: source.official,
              experimental: source.experimental,
              bundle: source.bundle,
            }
          })
          .sort((left, right) => left.name.localeCompare(right.name)),
        stats: { totals: folded.totals, days: folded.days },
      })
    } catch (error) {
      send(res, 500, { ok: false, error: String(error?.message ?? error) })
    }
  }))
  ctx.effect(() => () => {
    disposed = true
    if (saveTimer !== undefined) {
      clearTimeout(saveTimer)
      saveTimer = undefined
    }
    for (const timer of routeRetryTimers) clearInterval(timer)
    routeRetryTimers.clear()
    for (const dispose of disposersToRelease) dispose()
    save({ final: true })
  }, 'dsh-tools-limit: http routes')

  ctx.effect(() => () => {
    mcpDisposed = true
    if (mcpLifecycleTimer !== undefined) {
      clearTimeout(mcpLifecycleTimer)
      mcpLifecycleTimer = undefined
    }
    return (async () => {
      try {
        await mcpReleaseAllPauses()
      } finally {
        for (const manager of [...mcpPauseCompatInstalled]) {
          const result = uninstallMcpPauseCompat(manager)
          if (result.uninstalled !== true && result.reason !== 'not installed') {
            log(`MCP manager: runtime pause compatibility rollback failed: ${result.reason}`)
          }
        }
        mcpPauseCompatInstalled.clear()
      }
    })()
  }, 'dsh-tools-limit: mcp lifecycle')

  scheduleMcpLifecycle()
  if (loaded.migratedFrom !== undefined) save()

}
