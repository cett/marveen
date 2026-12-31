#!/usr/bin/env node
// Generates docs/config-reference.md, the technical reference of every setting and of every environment variable the
// source reads. Three inputs, all read with the TypeScript AST (tools/eslint toolchain), never with a regular expression:
//   - the settings registry: src/config-registry.ts, SETTINGS_REGISTRY (literal values only);
//   - the English descriptions: web/lang/en.js, the 'settings.desc.<KEY>' entries;
//   - the environment reads of src/: process.env.NAME, process.env['NAME'], destructuring of process.env, and the
//     reads that cannot be named (process.env[expr], a bare process.env, which is also what an alias of it looks like).
// Scope: non-test files under src/ are parsed for environment reads. scripts/ is searched textually for MARVEEN_ names
// (see scanScripts). web/ and the test files are not scanned.
// A variable read by the code must be a registry key, or a named entry of scripts/config-reference-exceptions.json.
// An operator-facing entry (class operator, secret, url or switch) has effect, default, allowed and source; a system,
// test or internal entry has a reason. A dynamic or whole-environment read needs an entry with file, expression, reason
// and names (the environment names it reads or sets; each must be documented). An exception that no longer matches the
// code is stale and fails the check, and so does an exception that duplicates a registry key.
//
// Usage: node scripts/generate-config-reference.mjs           writes docs/config-reference.md
//        node scripts/generate-config-reference.mjs --check   fails if the problems above exist or the file is out of date
import { readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTypeScript } from '../tools/qa/lib/common.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = path.resolve(HERE, '..')
export const REGISTRY_FILE = 'src/config-registry.ts'
export const ENGLISH_FILE = 'web/lang/en.js'
export const EXCEPTIONS_FILE = 'scripts/config-reference-exceptions.json'
export const OUTPUT_FILE = 'docs/config-reference.md'
const DESC_PREFIX = 'settings.desc.'
const NAME_RE = /^[A-Z][A-Z0-9_]*$/
const REQUIRED = ['key', 'type', 'default', 'module', 'secret', 'requiresRestart']
// operator, secret, url and switch are operator-facing (documented row by row, env-only); system, test and internal are
// set by the OS, the test runner or the system itself and are listed briefly.
const CLASSES = ['operator', 'secret', 'url', 'switch', 'system', 'test', 'internal']
const ENV_ONLY_CLASSES = ['operator', 'secret', 'url', 'switch']

function parseFile(ts, file, text) {
  const kind = file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind)
}

// ---- literal values ----------------------------------------------------------------------------------------------

// Top-level `const NAME = <literal>` of one file, so a registry default may name a constant of the same file.
function topLevelConsts(ts, sf) {
  const consts = new Map()
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, d.initializer)
    }
  }
  return consts
}

function literalValue(ts, node, consts, where, product = null, depth = 0) {
  if (depth > 5) throw new Error(`${where}: constant chain too deep`)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
    return -Number(node.operand.text)
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map((e) => literalValue(ts, e, consts, where, product, depth + 1))
  if (ts.isIdentifier(node) && consts.has(node.text)) return literalValue(ts, consts.get(node.text), consts, where, product, depth + 1)
  // PRODUCT.<field> is src/product.ts, whose values are those of product.json.
  if (product && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'PRODUCT'
    && Object.hasOwn(product, node.name.text)) return product[node.name.text]
  throw new Error(`${where}: only literal values are allowed in the registry`)
}

function propName(ts, name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text
  return null
}

// ---- the registry ------------------------------------------------------------------------------------------------

export function parseRegistry(ts, text, file = REGISTRY_FILE, product = null) {
  const sf = parseFile(ts, file, text)
  const consts = topLevelConsts(ts, sf)
  let array = null
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue
    for (const d of st.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.name.text === 'SETTINGS_REGISTRY' && d.initializer && ts.isArrayLiteralExpression(d.initializer)) {
        array = d.initializer
      }
    }
  }
  if (!array) throw new Error(`${file}: SETTINGS_REGISTRY array literal not found`)
  const entries = []
  const seen = new Set()
  for (const el of array.elements) {
    if (!ts.isObjectLiteralExpression(el)) throw new Error(`${file}: every registry entry must be an object literal`)
    const raw = {}
    for (const p of el.properties) {
      if (!ts.isPropertyAssignment(p)) throw new Error(`${file}: registry entries take plain properties only`)
      const name = propName(ts, p.name)
      if (name === null) throw new Error(`${file}: property name must be an identifier or a string`)
      raw[name] = literalValue(ts, p.initializer, consts, `${file} ${raw.key ?? '?'}.${name}`, product)
    }
    for (const f of REQUIRED) {
      if (raw[f] === undefined) throw new Error(`${file}: entry ${raw.key ?? '?'} has no ${f}`)
    }
    if (typeof raw.key !== 'string' || !NAME_RE.test(raw.key)) throw new Error(`${file}: bad key ${JSON.stringify(raw.key)}`)
    if (seen.has(raw.key)) throw new Error(`${file}: duplicate key ${raw.key}`)
    seen.add(raw.key)
    entries.push({
      key: raw.key,
      type: raw.type,
      default: raw.default,
      module: raw.module,
      secret: raw.secret === true,
      requiresRestart: raw.requiresRestart === true,
      envOnly: raw.envOnly === true,
      valueSet: Array.isArray(raw.valueSet) ? raw.valueSet : null,
      min: typeof raw.min === 'number' ? raw.min : null,
      max: typeof raw.max === 'number' ? raw.max : null,
    })
  }
  return entries.sort((a, b) => (a.module === b.module ? (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) : a.module < b.module ? -1 : 1))
}

// ---- the English descriptions ------------------------------------------------------------------------------------

export function parseEnglish(ts, text, file = ENGLISH_FILE) {
  const sf = parseFile(ts, file, text)
  const out = new Map()
  const visit = (node) => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && node.name.text.startsWith(DESC_PREFIX)) {
      const key = node.name.text.slice(DESC_PREFIX.length)
      if (!ts.isStringLiteral(node.initializer)) throw new Error(`${file}: ${node.name.text} must be a plain string`)
      if (out.has(key)) throw new Error(`${file}: duplicate ${node.name.text}`)
      out.set(key, node.initializer.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return out
}

// ---- the environment reads ---------------------------------------------------------------------------------------

// One file's reads: { names: [{ name, line }], dynamic: [{ expression, line }] }. `expression` is the source text of
// the read, so an exception can name the site without a line number that moves with every edit.
export function scanSource(ts, file, text) {
  const sf = parseFile(ts, file, text)
  const names = []
  const dynamic = []
  const handled = new Set()
  const aliases = new Set() // identifiers of this file that hold the whole environment (one level, by name)
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
  const isProcessEnv = (n) =>
    ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'process' && n.name.text === 'env'
  // readEnvFile() without keys is the whole .env file as an object: the same kind of read as process.env.
  const isWholeEnvCall = (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'readEnvFile' && n.arguments.length === 0
  const isWholeEnvBase = (n) => isProcessEnv(n) || isWholeEnvCall(n)
  const isWholeEnv = (n) => isWholeEnvBase(n) || (ts.isIdentifier(n) && aliases.has(n.text))
  const literalName = (n) => (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null)
  const isNameSlot = (node) => {
    const p = node.parent
    return (
      (ts.isVariableDeclaration(p) && p.name === node) ||
      (ts.isPropertyAccessExpression(p) && p.name === node) ||
      (ts.isPropertyAssignment(p) && p.name === node) ||
      (ts.isPropertySignature(p) && p.name === node) ||
      (ts.isParameter(p) && p.name === node)
    )
  }
  const textOf = (n) => (ts.isIdentifier(n) ? n.text : ts.isCallExpression(n) ? 'readEnvFile()' : 'process.env')

  // pass 1: the aliases, `const env = process.env` and `const env = readEnvFile()`
  const collect = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isWholeEnvBase(node.initializer)) {
      aliases.add(node.name.text)
    }
    // a parameter typed NodeJS.ProcessEnv, or defaulting to process.env, is the whole environment too: its named reads count
    if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      const typedAsEnv = node.type !== undefined && node.type.getText(sf) === 'NodeJS.ProcessEnv'
      const defaultsToEnv = node.initializer !== undefined && isWholeEnvBase(node.initializer)
      if (typedAsEnv || defaultsToEnv) aliases.add(node.name.text)
    }
    ts.forEachChild(node, collect)
  }
  collect(sf)

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && node.initializer && isWholeEnv(node.initializer)) {
      if (ts.isObjectBindingPattern(node.name)) {
        handled.add(node.initializer)
        for (const el of node.name.elements) {
          if (el.dotDotDotToken) {
            dynamic.push({ expression: textOf(node.initializer), line: lineOf(el) })
            continue
          }
          const key = el.propertyName ?? el.name
          const name = ts.isIdentifier(key) ? key.text : literalName(key)
          if (name === null) dynamic.push({ expression: textOf(node.initializer), line: lineOf(el) })
          else names.push({ name, line: lineOf(el) })
        }
      } else if (ts.isIdentifier(node.name)) {
        handled.add(node.initializer) // the alias itself: the reads through it are followed below
      }
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fn = node.expression.text
      if (fn === 'readEnvFile' && node.arguments.length > 0) {
        const arg = node.arguments[0]
        const literal =
          node.arguments.length === 1 && ts.isArrayLiteralExpression(arg) && arg.elements.every((e) => literalName(e) !== null)
        if (literal) for (const e of arg.elements) names.push({ name: literalName(e), line: lineOf(e) })
        else dynamic.push({ expression: node.getText(sf), line: lineOf(node) })
      } else if (fn === 'readEnvFileLayer') {
        const name = node.arguments.length === 1 ? literalName(node.arguments[0]) : null
        if (name !== null) names.push({ name, line: lineOf(node) })
        else dynamic.push({ expression: node.getText(sf), line: lineOf(node) })
      } else if (fn === 'cfg' && node.arguments.length === 1) {
        // config.ts cfg('KEY') resolves a registry-backed key through the env object: its literal argument is a read.
        const name = literalName(node.arguments[0])
        if (name !== null) names.push({ name, line: lineOf(node) })
      }
    }
    const isRef = isWholeEnvBase(node) || (ts.isIdentifier(node) && aliases.has(node.text) && !isNameSlot(node))
    if (isRef && !handled.has(node)) {
      const parent = node.parent
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
        names.push({ name: parent.name.text, line: lineOf(parent) })
      } else if (ts.isElementAccessExpression(parent) && parent.expression === node) {
        const name = literalName(parent.argumentExpression)
        if (name !== null) names.push({ name, line: lineOf(parent) })
        else dynamic.push({ expression: parent.getText(sf), line: lineOf(parent) })
      } else {
        dynamic.push({ expression: textOf(node), line: lineOf(node) })
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return { names, dynamic }
}

// Non-test files under src/: a test reads its own knobs, and those are not product settings.
export function isScannedSource(rel) {
  return rel.startsWith('src/') && /\.ts$/.test(rel) && !rel.includes('/__tests__/') && !/\.test\.ts$/.test(rel)
}

function listSources(root, dir = 'src') {
  const out = []
  for (const ent of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const rel = `${dir}/${ent.name}`
    if (ent.isDirectory()) out.push(...listSources(root, rel))
    else if (isScannedSource(rel)) out.push(rel)
  }
  return out.sort()
}

export function scanRepo(ts, root) {
  const names = new Map() // name -> [{ file, line }]
  const dynamic = new Map() // `${file}\u0000${expression}` -> { file, expression, lines: [] }
  for (const file of listSources(root)) {
    const r = scanSource(ts, file, readFileSync(path.join(root, file), 'utf-8'))
    for (const n of r.names) {
      if (!names.has(n.name)) names.set(n.name, [])
      names.get(n.name).push({ file, line: n.line })
    }
    for (const d of r.dynamic) {
      const id = `${file}\u0000${d.expression}`
      if (!dynamic.has(id)) dynamic.set(id, { file, expression: d.expression, lines: [] })
      dynamic.get(id).lines.push(d.line)
    }
  }
  return { names, dynamic: [...dynamic.values()] }
}

// ---- the exceptions list -----------------------------------------------------------------------------------------

function readExceptions(root) {
  const file = path.join(root, EXCEPTIONS_FILE)
  if (!existsSync(file)) throw new Error(`${EXCEPTIONS_FILE} is missing`)
  const doc = JSON.parse(readFileSync(file, 'utf-8'))
  if (!doc || !Array.isArray(doc.variables) || !Array.isArray(doc.dynamic)) {
    throw new Error(`${EXCEPTIONS_FILE}: needs "variables" and "dynamic" arrays`)
  }
  return doc
}

// ---- the whole check ---------------------------------------------------------------------------------------------

// The FLEET_ names written anywhere in scripts/ (shell, Python, JavaScript, TypeScript, plists). A textual search on
// purpose: the scripts are not parsed. Each name must be a registry key, a documented variable, or a named entry of the
// "scripts" list of the exceptions file, and a named entry that no longer occurs is stale.
// The gate files still read the old prefix, so it is searched too; an old name is explained by the entry of its new name.
// The gate rename drops the old prefix from this pattern.
const SCRIPT_NAME_RE = /(?:FLEET|MARVEEN)_[A-Z0-9]+(?:_[A-Z0-9]+)*/g
const newName = (name) => name.replace(/^MARVEEN_/, 'FLEET_')
const oldName = (name) => name.replace(/^FLEET_/, 'MARVEEN_')
export function scanScripts(root, extraNames = []) {
  const names = new Map() // name -> [{ file }]
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== '__pycache__') walk(full) // compiled Python is not a script
      } else if (entry.isFile()) {
        const text = readFileSync(full, 'utf-8')
        const rel = path.relative(root, full).split(path.sep).join('/')
        // the exceptions file lists the names itself, so it is not evidence that a script mentions one
        if (rel === EXCEPTIONS_FILE) continue
        const found = new Set(text.match(SCRIPT_NAME_RE) ?? [])
        for (const extra of extraNames) if (new RegExp(`\\b${extra}\\b`).test(text)) found.add(extra)
        for (const m of found) {
          if (!names.has(m)) names.set(m, [])
          names.get(m).push({ file: rel })
        }
      }
    }
  }
  walk(path.join(root, 'scripts'))
  return names
}

export function build(root = REPO_ROOT, ts = loadTypeScript(root)) {
  // Without the file a registry that names PRODUCT is refused below, one that does not needs no product.
  const productFile = path.join(root, 'product.json')
  const product = existsSync(productFile) ? JSON.parse(readFileSync(productFile, 'utf-8')) : null
  const registry = parseRegistry(ts, readFileSync(path.join(root, REGISTRY_FILE), 'utf-8'), REGISTRY_FILE, product)
  const english = parseEnglish(ts, readFileSync(path.join(root, ENGLISH_FILE), 'utf-8'))
  const exceptions = readExceptions(root)
  const scan = scanRepo(ts, root)
  const problems = []
  const registryKeys = new Set(registry.map((e) => e.key))

  for (const e of registry) {
    if (!english.has(e.key)) problems.push(`${ENGLISH_FILE}: no English description for ${e.key}`)
  }

  const varExc = new Map()
  for (const v of exceptions.variables) {
    // a system variable may be written in any case (Windows reads ProgramData), so the exception name is not upper-cased
    if (!v || typeof v.name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(v.name)) {
      problems.push(`exception with a bad name: ${JSON.stringify(v?.name)}`)
      continue
    }
    if (varExc.has(v.name)) problems.push(`duplicate exception ${v.name}`)
    if (!CLASSES.includes(v.class)) {
      problems.push(`exception ${v.name} needs a class: one of ${CLASSES.join(', ')}`)
      continue
    }
    if (v.class === 'system' || v.class === 'test' || v.class === 'internal') {
      if (typeof v.reason !== 'string' || v.reason.trim() === '') problems.push(`exception ${v.name} has no reason`)
    } else {
      // an operator-facing variable gets its own row: effect, default, allowed values and source, all checked in the code
      for (const field of ['effect', 'default', 'allowed', 'source']) {
        if (typeof v[field] !== 'string' || v[field].trim() === '') problems.push(`exception ${v.name} has no ${field}`)
      }
    }
    if (registryKeys.has(v.name)) problems.push(`exception ${v.name} duplicates a registry key: remove it`)
    varExc.set(v.name, v)
  }

  for (const [name, sites] of [...scan.names].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (registryKeys.has(name) || varExc.has(name)) continue
    const where = sites.map((s) => `${s.file}:${s.line}`).join(', ')
    problems.push(`unexplained environment read ${name} (${where}): add it to the registry or to ${EXCEPTIONS_FILE}`)
  }
  // A variable may be reached only through a dynamic read (for example a name taken from a table in the code); then the
  // dynamic exception that lists it in names is the evidence, and that exception is checked for staleness below.
  const dynamicNames = new Set(exceptions.dynamic.flatMap((d) => (Array.isArray(d.names) ? d.names : [])))
  for (const [name] of varExc) {
    if (!scan.names.has(name) && !dynamicNames.has(name)) problems.push(`stale exception ${name}: the source no longer reads it`)
  }

  const dynExc = new Map()
  for (const d of exceptions.dynamic) {
    if (!d || typeof d.file !== 'string' || typeof d.expression !== 'string') {
      problems.push('dynamic exception needs file and expression')
      continue
    }
    const id = `${d.file}\u0000${d.expression}`
    if (dynExc.has(id)) problems.push(`duplicate dynamic exception ${d.file} ${d.expression}`)
    if (typeof d.reason !== 'string' || d.reason.trim() === '') problems.push(`dynamic exception ${d.file} ${d.expression} has no reason`)
    // names: the environment names this read reads or sets; each must be documented (a setting or a named variable)
    if (!Array.isArray(d.names) || d.names.some((n) => typeof n !== 'string')) {
      problems.push(`dynamic exception ${d.file} ${d.expression} needs names (an array of environment names)`)
    } else {
      for (const n of d.names) {
        if (!registryKeys.has(n) && !varExc.has(n)) problems.push(`dynamic exception ${d.file} ${d.expression} names ${n}, which is not documented`)
      }
    }
    dynExc.set(id, d)
  }
  const dynSites = new Set()
  for (const d of scan.dynamic) {
    const id = `${d.file}\u0000${d.expression}`
    dynSites.add(id)
    if (!dynExc.has(id)) {
      problems.push(`unexplained dynamic read ${d.expression} in ${d.file}:${d.lines.join(',')}: add it to ${EXCEPTIONS_FILE} (dynamic)`)
    }
  }
  for (const [id, d] of dynExc) {
    if (!dynSites.has(id)) problems.push(`stale dynamic exception ${d.file} ${d.expression}: no such read in the source`)
  }

  const scriptsExc = new Map()
  for (const s of Array.isArray(exceptions.scripts) ? exceptions.scripts : []) {
    if (!s || typeof s.name !== 'string' || !NAME_RE.test(s.name)) {
      problems.push(`script exception with a bad name: ${JSON.stringify(s?.name)}`)
      continue
    }
    if (scriptsExc.has(s.name)) problems.push(`duplicate script exception ${s.name}`)
    if (!CLASSES.includes(s.class)) problems.push(`script exception ${s.name} needs a class: one of ${CLASSES.join(', ')}`)
    if (typeof s.reason !== 'string' || s.reason.trim() === '') problems.push(`script exception ${s.name} has no reason`)
    if (registryKeys.has(s.name) || varExc.has(s.name)) problems.push(`script exception ${s.name} is already documented: remove it`)
    scriptsExc.set(s.name, s)
  }
  // Names without a fleet prefix are found only when listed (a named list, checked for staleness); the prefixed names
  // are found by the search, so every one of them must be documented.
  const scriptNames = scanScripts(root, [...scriptsExc.keys()].filter((n) => !n.startsWith('FLEET_')))
  for (const [name, sites] of [...scriptNames].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!/^(?:FLEET|MARVEEN)_/.test(name)) continue
    const known = newName(name)
    if (registryKeys.has(known) || varExc.has(known) || scriptsExc.has(known)) continue
    problems.push(`unexplained script variable ${name} (${sites.map((s) => s.file).join(', ')}): add it to the scripts list of ${EXCEPTIONS_FILE}`)
  }
  for (const name of scriptsExc.keys()) {
    if (!scriptNames.has(name) && !scriptNames.has(oldName(name))) problems.push(`stale script exception ${name}: no script mentions it`)
  }

  return {
    registry,
    english,
    scriptVariables: [...scriptsExc.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    scriptSites: scriptNames,
    variables: [...varExc.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    variableSites: scan.names,
    dynamic: [...scan.dynamic].sort((a, b) => (a.file + a.expression < b.file + b.expression ? -1 : 1)),
    problems,
  }
}

// ---- the markdown ------------------------------------------------------------------------------------------------

const cell = (v) => String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').trim()

function allowed(e) {
  if (e.valueSet && e.valueSet.length) return e.valueSet.join(', ')
  if (e.type === 'boolean') return '1 or 0'
  if (e.type === 'int') {
    if (e.min !== null && e.max !== null) return `${e.min} to ${e.max}`
    if (e.min !== null) return `${e.min} or more`
    if (e.max !== null) return `${e.max} or less`
    return 'integer'
  }
  if (e.type === 'color') return '#rrggbb'
  return '-'
}

export function render(model) {
  const out = []
  out.push('# Configuration reference')
  out.push('')
  out.push('<!-- GENERATED by scripts/generate-config-reference.mjs from src/config-registry.ts, web/lang/en.js and the')
  out.push('     environment reads of src/. Do not edit: run `npm run generate:config-reference` and commit the result. -->')
  out.push('')
  out.push('Values marked "not shown" are secrets: their defaults are never written here.')
  out.push('')
  out.push(`Settings: ${model.registry.length}. Environment variables read by the code that are not settings: ${model.variables.length}.`)
  out.push('')
  const modules = [...new Set(model.registry.map((e) => e.module))]
  for (const mod of modules) {
    out.push(`## ${mod}`)
    out.push('')
    out.push('| Key | Type | Default | Allowed values | Restart | Env only | Secret | Description |')
    out.push('|---|---|---|---|---|---|---|---|')
    for (const e of model.registry.filter((x) => x.module === mod)) {
      const def = e.secret ? 'not shown' : e.default === '' ? '(empty)' : `\`${cell(e.default)}\``
      out.push(
        `| \`${e.key}\` | ${e.type} | ${def} | ${cell(allowed(e))} | ${e.requiresRestart ? 'yes' : 'no'} | ` +
          `${e.envOnly ? 'yes' : 'no'} | ${e.secret ? 'yes' : 'no'} | ${cell(model.english.get(e.key) ?? '')} |`,
      )
    }
    out.push('')
  }
  // Where a variable is read: its literal reads, or else the dynamic reads that list it in names.
  const sitesOf = (name) => {
    const literal = [...new Set((model.variableSites.get(name) ?? []).map((s) => s.file))]
    const dynamic = [...(model.dynamicExceptions?.values() ?? [])].filter((d) => (d.names ?? []).includes(name)).map((d) => d.file)
    return [...new Set([...literal, ...dynamic])].sort().join(', ')
  }
  const envOnly = model.variables.filter((v) => ENV_ONLY_CLASSES.includes(v.class))
  const shortList = model.variables.filter((v) => !ENV_ONLY_CLASSES.includes(v.class))
  out.push('## Environment-only settings')
  out.push('')
  out.push('Not in the settings registry, so the Settings page cannot set them; the Source column says where each is read from. Secrets show no default.')
  out.push('')
  if (envOnly.length) {
    out.push('| Name | Class | Effect | Default | Allowed values | Source | Read in |')
    out.push('|---|---|---|---|---|---|---|')
    for (const v of envOnly) {
      const def = v.class === 'secret' ? 'not shown' : cell(v.default)
      out.push(`| \`${v.name}\` | ${v.class} | ${cell(v.effect)} | ${def} | ${cell(v.allowed)} | ${cell(v.source)} | ${cell(sitesOf(v.name))} |`)
    }
  } else {
    out.push('None.')
  }
  out.push('')
  out.push('## System, test and internal variables')
  out.push('')
  out.push('Set by the operating system, the test runner or the system itself. Not operator settings; listed so that every read has a reason.')
  out.push('')
  if (shortList.length) {
    out.push('| Name | Class | Reason | Read in |')
    out.push('|---|---|---|---|')
    for (const v of shortList) out.push(`| \`${v.name}\` | ${v.class} | ${cell(v.reason)} | ${cell(sitesOf(v.name))} |`)
  } else {
    out.push('None.')
  }
  out.push('')
  out.push('## Script variables')
  out.push('')
  out.push('FLEET_ names that the scripts in `scripts/` mention and the application does not read (a textual search, not a parse).')
  out.push('')
  if (model.scriptVariables.length) {
    out.push('| Name | Class | Reason | Mentioned in |')
    out.push('|---|---|---|---|')
    for (const s of model.scriptVariables) {
      const files = [...new Set((model.scriptSites.get(s.name) ?? []).map((x) => x.file))].sort()
      out.push(`| \`${s.name}\` | ${s.class} | ${cell(s.reason)} | ${cell(files.join(', '))} |`)
    }
  } else {
    out.push('None.')
  }
  out.push('')
  out.push('## Whole-environment and dynamic reads')
  out.push('')
  out.push('A read whose name is not a literal: `process.env[expr]`, or `process.env` used as a whole (spread, passed on,')
  out.push('or held in a variable). Each lists the environment names it reads or sets. "Children not checked" means the')
  out.push('read hands the whole environment to a child process, whose own reads are not scanned.')
  out.push('')
  if (model.dynamic.length) {
    out.push('| File | Expression | Names | Reason | Children not checked |')
    out.push('|---|---|---|---|---|')
    for (const d of model.dynamic) {
      const ex = exceptionFor(model, d)
      const names = (ex?.names ?? []).map((n) => `\`${n}\``).join(', ')
      out.push(`| \`${d.file}\` | \`${cell(d.expression)}\` | ${names || '-'} | ${cell(ex?.reason ?? '')} | ${ex?.children_unchecked ? 'yes' : 'no'} |`)
    }
  } else {
    out.push('None.')
  }
  out.push('')
  return out.join('\n')
}

function exceptionFor(model, d) {
  return model.dynamicExceptions?.get(`${d.file}\u0000${d.expression}`) ?? null
}

export function generate(root = REPO_ROOT, ts = loadTypeScript(root)) {
  const model = build(root, ts)
  const exceptions = readExceptions(root)
  model.dynamicExceptions = new Map(exceptions.dynamic.map((d) => [`${d.file}\u0000${d.expression}`, d]))
  return { model, markdown: render(model) }
}

// ---- command line ------------------------------------------------------------------------------------------------

function main() {
  const check = process.argv.includes('--check')
  const { model, markdown } = generate(REPO_ROOT)
  if (model.problems.length) {
    for (const p of model.problems) process.stderr.write(`config-reference: ${p}\n`)
    process.exit(1)
  }
  const target = path.join(REPO_ROOT, OUTPUT_FILE)
  if (check) {
    const current = existsSync(target) ? readFileSync(target, 'utf-8') : ''
    if (current !== markdown) {
      process.stderr.write(`${OUTPUT_FILE} is out of date: run npm run generate:config-reference and commit it\n`)
      process.exit(1)
    }
    process.stdout.write(`${OUTPUT_FILE} is up to date (${model.registry.length} settings)\n`)
    return
  }
  writeFileSync(target, markdown)
  process.stdout.write(`wrote ${OUTPUT_FILE} (${model.registry.length} settings, ${model.variables.length} variables)\n`)
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main()
