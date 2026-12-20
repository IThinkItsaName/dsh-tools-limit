/**
 * State location resolution for the Toolbox Host plugin.
 *
 * The launcher owns the authoritative profile facts: `profileContext` carries
 * the profile name, directory and resolved DSH home. Environment variables and
 * `process.cwd()` are only fallbacks for embedders that do not provide it.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

export const SELF_PACKAGE = 'dsh-tools-limit'

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Read the launcher-owned profile facts, if this embedder provides them. */
export function profileContextOf(ctx) {
  let value
  try {
    value = typeof ctx?.get === 'function' ? ctx.get('profileContext') : ctx?.profileContext
  } catch {
    value = undefined
  }
  if (value === null || typeof value !== 'object') return {}
  return {
    name: nonEmptyString(value.name),
    dir: nonEmptyString(value.dir),
    home: nonEmptyString(value.home),
  }
}

/** Expand the tilde forms the official DSH home resolver accepts. */
export function expandHomePath(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

export function normalizeHomePath(value) {
  return resolve(expandHomePath(value.trim()))
}

/** The cwd of a profile launch; kept as a fallback when profileContext is absent. */
export function detectedProfileDir(cwd = process.cwd()) {
  try {
    const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
    if (manifest?.dsh?.profile !== null
      && typeof manifest?.dsh?.profile === 'object'
      && !Array.isArray(manifest.dsh.profile)) {
      return cwd
    }
  } catch {
    // Not a profile directory.
  }
  return undefined
}

/** Resolve the DSH home with the launcher's facts first, then the documented fallbacks. */
export function pluginDshHome(profile = {}) {
  if (profile?.home !== undefined) return normalizeHomePath(profile.home)
  const configured = nonEmptyString(process.env.DSH_HOME)
  if (configured !== undefined) return normalizeHomePath(configured)
  const profileDir = profile?.dir ?? detectedProfileDir()
  if (profileDir !== undefined) {
    const parent = dirname(profileDir)
    if (basename(parent) === 'profiles') return resolve(dirname(parent))
  }
  return resolve(join(homedir(), '.dsh'))
}

function encodeProfileName(name) {
  const trimmed = name.trim()
  if (trimmed === '' || trimmed === '.' || trimmed === '..') return undefined
  // Keep existing names whose filesystem spelling is already safe. Anything
  // else gets a hash suffix so names that sanitize to the same stem (for
  // example "my profile" and "my_profile") cannot share one state file.
  const windowsReserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i
  if (/^[A-Za-z0-9._-]+$/.test(trimmed)
    && !trimmed.endsWith('.')
    && !windowsReserved.test(trimmed)) return trimmed
  const stem = trimmed.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+$/, '').slice(0, 40) || 'profile'
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 8)
  return `@${stem}-${hash}`
}

/** A collision-free filesystem-safe profile key while keeping plain names stable. */
export function profilePathKey(profile = {}) {
  const candidates = [
    profile?.name,
    profile?.dir === undefined ? undefined : basename(profile.dir),
    process.env.DSH_PROFILE,
    process.env.DSH_PROFILE_DIR === undefined ? undefined : basename(process.env.DSH_PROFILE_DIR.trim()),
    (() => {
      const dir = detectedProfileDir()
      return dir === undefined ? undefined : basename(dir)
    })(),
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const key = encodeProfileName(candidate)
    if (key !== undefined) return key
  }
  return 'default'
}

function live(value, fallback) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const resolved = value.get()
      return resolved === undefined || resolved === null ? fallback : resolved
    } catch {
      return fallback
    }
  }
  return value === undefined || value === null ? fallback : value
}

/**
 * Effective state file and one-time legacy migration sources. The old plugin
 * always wrote under the user's home, ignoring DSH_HOME; both spellings are
 * checked so an upgrade does not lose the existing settings.
 */
export function resolveStatePaths(config, profile, home) {
  const configured = live(config?.stateFile, '')
  if (typeof configured === 'string' && configured.trim() !== '') {
    return { file: configured, legacy: [] }
  }
  const file = join(home, 'storages', SELF_PACKAGE, profilePathKey(profile), 'state.json')
  const legacy = []
  for (const candidate of [
    join(home, SELF_PACKAGE, 'state.json'),
    join(homedir(), '.dsh', SELF_PACKAGE, 'state.json'),
  ]) {
    if (candidate !== file && !legacy.includes(candidate)) legacy.push(candidate)
  }
  return { file, legacy }
}
