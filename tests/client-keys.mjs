// Offline check: every literal t('key') used in the Toolbox client exists in both dictionaries.
import fs from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const t = fs.readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
const keys = [...new Set([...t.matchAll(/\b(?:t|T)\('([^']+)'/g)].map(m => m[1]))]
const zhStart = t.indexOf('const DICT_ZH = {')
const enStart = t.indexOf('const DICT_EN = {')
const zh = t.slice(zhStart, enStart)
const en = t.slice(enStart, t.indexOf('/* ----------------------------------------------------------------- styles'))
const missZh = keys.filter(k => !zh.includes("'" + k + "':"))
const missEn = keys.filter(k => !en.includes("'" + k + "':"))
console.log('used keys', keys.length, 'missing zh:', missZh, 'missing en:', missEn)
if (missZh.length > 0 || missEn.length > 0) process.exitCode = 1
