import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, basename } from 'node:path'
import { homedir } from 'node:os'
import { execSync } from 'node:child_process'
import { PROJECT_ROOT, OLLAMA_URL, MAIN_AGENT_ID } from '../../config.js'
import { logger } from '../../logger.js'
import {
  slugify as slugifyMcp,
  catalogMatchesConfigured,
  type McpListEntry,
} from '../../mcp-list-parser.js'
import { atomicWriteFileSync } from '../atomic-write.js'
import { readFileOr, AGENTS_BASE_DIR, listAgentNames } from '../agent-config.js'
import { getMcpListCache, refreshMcpListCache, purgeFromMcpListCache } from '../mcp-list.js'
import { readBody, json, parseJsonObject } from '../http-helpers.js'
import { shellEscape } from '../sanitize.js'
import { getExternalProjectPaths, addExternalProjectPath, removeExternalProjectPath, getGitHubRepos, installGitHubRepo, removeGitHubRepo, updateGitHubRepo, detectRequiredEnvVars } from '../dashboard-settings.js'
import { listSecrets, setSecret, getSecret, deleteSecret, findSecretTenant, setDoneNoticeRecipient, deleteDoneNoticeRecipient } from '../vault.js'
import { isDoneNoticeRecipientId, isPlainAddress } from '../vault-reserved.js'
import { rememberDoneNoticeRecipient, forgetDoneNoticeRecipient } from '../done-notice-recipient-watch.js'
import { denyUnlessHumanSessionAlways, denyUnlessHumanOnlyEnforced } from '../session-only-guard.js'
import { humanSessionOf } from '../approval-human-only.js'
import { writeAdminAuditLog } from '../../db.js'
import { logVaultRead, isSshPrivateKeyId, principalOf } from '../vault-acl.js'
import {
  getBindings, addBinding, removeBinding, removeBindingsForSecret, removeSecretAcl,
  getSecretAcl, setSecretAcl, getAllSecretAcls, partitionTargetsByAcl,
  syncSecret, syncAllBindings, scanMcpConfigs, unsyncBinding,
} from '../vault-bindings.js'
import { parseAllowList } from '../vault-grantees.js'
import type { RouteContext } from './types.js'

// The catalog is the union of the committed mcp-catalog.json (the MCPs the
// central devs ship) and an optional, gitignored mcp-catalog.local.json where
// a user keeps their own dev-only MCPs. This way a user's private MCP list
// never lands in git and other users don't inherit it. Entries from the local
// file override committed ones with the same id. A broken local file is
// non-fatal (logged + ignored) so it can't take down the whole catalog.
function localCatalogPath(): string {
  return join(PROJECT_ROOT, 'mcp-catalog.local.json')
}

function readLocalCatalog(): any[] {
  const localPath = localCatalogPath()
  if (!existsSync(localPath)) return []
  try {
    const parsed = JSON.parse(readFileSync(localPath, 'utf-8'))
    if (Array.isArray(parsed)) return parsed
    logger.warn({ localPath }, 'mcp-catalog.local.json is not a JSON array, ignoring')
  } catch (err) {
    logger.error({ err }, 'Failed to parse mcp-catalog.local.json, ignoring')
  }
  return []
}

function loadMcpCatalog(): any[] {
  const central = JSON.parse(readFileSync(join(PROJECT_ROOT, 'mcp-catalog.json'), 'utf-8')) as any[]
  const byId = new Map<string, any>()
  for (const item of central) byId.set(String(item.id), item)
  for (const item of readLocalCatalog()) byId.set(String(item.id), item)
  return [...byId.values()]
}

// Slugs of every MCP server declared in a .mcp.json / .claude.json the fleet
// can see. The mcp-list cache (`claude mcp list`) only reflects servers Claude
// Code has actually spawned this run, and a catalog id ("gmail") rarely equals
// the server name a user chose ("gmail-egov", "gmail-personal"). Collecting the
// configured names lets the catalog mark an entry installed by exact id or the
// "<id>-<variant>" naming convention, so a working, configured connector stops
// showing as "telepítésre vár".
function collectConfiguredServerSlugs(): Set<string> {
  const slugs = new Set<string>()
  const files = [
    join(PROJECT_ROOT, '.mcp.json'),
    join(homedir(), '.claude.json'),
  ]
  for (const agentName of listAgentNames()) {
    files.push(join(AGENTS_BASE_DIR, agentName, '.mcp.json'))
  }
  for (const extPath of getExternalProjectPaths()) {
    files.push(join(extPath, '.mcp.json'))
  }
  for (const f of files) {
    try {
      const parsed = JSON.parse(readFileOr(f, '{}'))
      for (const name of Object.keys(parsed.mcpServers || {})) {
        const s = slugifyMcp(name)
        if (s) slugs.add(s)
      }
    } catch { /* ignore unreadable / malformed config */ }
  }
  return slugs
}

// Persist a user-installed MCP into the gitignored local catalog so it shows up
// in the dashboard catalog as a user-local entry (and can be re-installed). Env
// values are stored blank -- only the variable names are kept, mirroring the
// committed catalog -- so secrets never land in this file. Upserts by id.
function upsertLocalCatalogEntry(entry: any): void {
  const local = readLocalCatalog()
  const idx = local.findIndex(e => String(e.id) === String(entry.id))
  if (idx >= 0) local[idx] = { ...local[idx], ...entry }
  else local.push(entry)
  atomicWriteFileSync(localCatalogPath(), JSON.stringify(local, null, 2) + '\n')
}

export async function tryHandleConnectors(ctx: RouteContext): Promise<boolean> {
  const { req, res, path, method } = ctx

  // GET /api/connectors -- list every MCP server visible to Claude Code,
  // pulled from the local config files plus the cached `claude mcp list`
  // output. The CLI is not invoked here -- spawning every stdio / plugin
  // MCP for a health check would race the live Telegram bot.
  if (path === '/api/connectors' && method === 'GET') {
    type ConnectorEntry = {
      name: string
      status: string
      endpoint: string
      type: string
      source: 'plugin' | 'local-user' | 'local-project' | 'local' | 'claude.ai' | 'agent' | 'agent-project' | 'external-project'
      scope: string
    }
    const connectors: ConnectorEntry[] = []
    const globalSeen = new Set<string>()

    try {
      const settings = JSON.parse(readFileOr(join(homedir(), '.claude', 'settings.json'), '{}'))
      for (const pluginKey of Object.keys(settings.enabledPlugins || {})) {
        if (!settings.enabledPlugins[pluginKey]) continue
        const name = `plugin:${pluginKey.split('@')[0].toLowerCase()}`
        if (globalSeen.has(name)) continue
        globalSeen.add(name)
        connectors.push({ name, status: 'configured', endpoint: pluginKey, type: 'plugin', source: 'plugin', scope: 'plugin' })
      }
    } catch { /* ignore */ }

    const fileSources: Array<[string, 'local-project' | 'local-user', string]> = [
      [join(PROJECT_ROOT, '.mcp.json'), 'local-project', 'global'],
      [join(homedir(), '.claude.json'), 'local-user', 'global'],
    ]
    for (const [src, source, scope] of fileSources) {
      try {
        const parsed = JSON.parse(readFileOr(src, '{}'))
        const servers = parsed.mcpServers || {}
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          if (globalSeen.has(name)) continue
          globalSeen.add(name)
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source, scope })
        }
      } catch { /* ignore */ }
    }

    for (const entry of getMcpListCache().entries) {
      const key = entry.source === 'plugin' ? `plugin:${entry.normalizedId}` : entry.name
      if (globalSeen.has(key)) continue
      globalSeen.add(key)
      connectors.push({
        name: entry.name,
        status: entry.status === 'unknown' ? 'configured' : entry.status,
        endpoint: entry.endpoint,
        type: entry.source === 'claude.ai' ? 'remote' : 'local',
        source: entry.source === 'plugin' ? 'plugin'
               : entry.source === 'claude.ai' ? 'claude.ai'
               : 'local',
        scope: 'global',
      })
    }

    for (const agentName of listAgentNames()) {
      const agentMcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
      try {
        const parsed = JSON.parse(readFileOr(agentMcpPath, '{}'))
        const servers = parsed.mcpServers || {}
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'agent', scope: `agent:${agentName}` })
        }
      } catch { /* ignore */ }

      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (!statSync(join(projectsDir, proj)).isDirectory()) continue
            const projMcpPath = join(projectsDir, proj, '.mcp.json')
            try {
              const parsed = JSON.parse(readFileOr(projMcpPath, '{}'))
              const servers = parsed.mcpServers || {}
              for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
                const endpoint = cfg?.url || cfg?.command || ''
                const type = cfg?.url ? 'remote' : 'local'
                connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'agent-project', scope: `project:${agentName}/${proj}` })
              }
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
    }

    for (const extPath of getExternalProjectPaths()) {
      try {
        const parsed = JSON.parse(readFileOr(join(extPath, '.mcp.json'), '{}'))
        const servers = parsed.mcpServers || {}
        const projName = basename(extPath)
        for (const [name, cfg] of Object.entries(servers) as Array<[string, any]>) {
          const endpoint = cfg?.url || cfg?.command || ''
          const type = cfg?.url ? 'remote' : 'local'
          connectors.push({ name, status: 'configured', endpoint: String(endpoint), type, source: 'external-project', scope: `project:external/${projName}` })
        }
      } catch { /* ignore */ }
    }

    json(res, connectors)
    return true
  }

  if (path === '/api/connectors/status' && method === 'GET') {
    const cache = getMcpListCache()
    json(res, {
      cacheLastRefreshed: cache.lastRefreshed,
      cacheError: cache.error,
      refreshing: cache.refreshing,
    })
    return true
  }

  if (path === '/api/connectors/refresh' && method === 'POST') {
    const cache = await refreshMcpListCache()
    const httpStatus = cache.error ? 502 : 200
    if (cache.error) {
      logger.error({ err: cache.error }, 'Connector cache refresh failed (upstream)')
      json(res, {
        ok: false,
        count: cache.entries.length,
        lastRefreshed: cache.lastRefreshed,
        error: 'upstream_error',
        hint: 'MCP catalog refresh failed: upstream source unavailable',
      }, 502)
    } else {
      json(res, {
        ok: true,
        count: cache.entries.length,
        lastRefreshed: cache.lastRefreshed,
      }, 200)
    }
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'GET') {
    json(res, { paths: getExternalProjectPaths() })
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'POST') {
    const body = await readBody(req)
    const { path: p } = JSON.parse(body.toString()) as { path: string }
    const result = addExternalProjectPath(p)
    if (result.error) { json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}), ...(result.field ? { field: result.field } : {}) }, result.error === 'not_found' ? 404 : 400); return true }
    json(res, { ok: true, paths: result.paths })
    return true
  }

  if (path === '/api/connectors/external-paths' && method === 'DELETE') {
    const body = await readBody(req)
    const { path: p } = JSON.parse(body.toString()) as { path: string }
    const paths = removeExternalProjectPath(p)
    json(res, { ok: true, paths })
    return true
  }

  if (path === '/api/connectors/github-repos' && method === 'GET') {
    json(res, { repos: getGitHubRepos() })
    return true
  }

  if (path === '/api/connectors/github-repos' && method === 'POST') {
    const body = await readBody(req)
    const { url, env } = JSON.parse(body.toString()) as { url: string, env?: Record<string, string> }
    if (!url?.trim()) { json(res, { error: 'required', field: 'url', hint: 'URL is required' }, 400); return true }

    const envVarMapping: Record<string, string> = {}
    if (env) {
      for (const [key, value] of Object.entries(env)) {
        const vaultId = `github-env-${key.toLowerCase()}-${Date.now()}`
        setSecret(vaultId, `${key} (GitHub repo)`, value)
        envVarMapping[key] = vaultId
      }
    }

    const result = installGitHubRepo(url.trim(), Object.keys(envVarMapping).length > 0 ? envVarMapping : undefined)
    if (result.error) { json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}), ...(result.field ? { field: result.field } : {}) }, result.error === 'conflict' ? 409 : result.error === 'not_found' ? 404 : result.error === 'internal_error' ? 500 : 400); return true }
    json(res, { ok: true, repo: result.repo, requiredEnvVars: result.requiredEnvVars })
    return true
  }

  const githubRepoMatch = path.match(/^\/api\/connectors\/github-repos\/([^/]+)$/)
  if (githubRepoMatch && method === 'DELETE') {
    const name = decodeURIComponent(githubRepoMatch[1])
    const result = removeGitHubRepo(name)
    if (result.error) { json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, 404); return true }
    json(res, { ok: true })
    return true
  }

  if (githubRepoMatch && method === 'PATCH') {
    const name = decodeURIComponent(githubRepoMatch[1])
    const result = updateGitHubRepo(name)
    if (result.error) { json(res, { error: result.error, ...(result.hint ? { hint: result.hint } : {}) }, result.error === 'not_found' ? 404 : result.error === 'internal_error' ? 500 : 400); return true }
    json(res, { ok: true })
    return true
  }

  const connectorDetailMatch = path.match(/^\/api\/connectors\/(.+)$/)
  if (connectorDetailMatch && method === 'GET' && !path.includes('/assign')) {
    const name = decodeURIComponent(connectorDetailMatch[1])
    if (name.startsWith('plugin:')) {
      try {
        const settings = JSON.parse(readFileOr(join(homedir(), '.claude', 'settings.json'), '{}'))
        const rawSuffix = name.slice('plugin:'.length)
        const segments = rawSuffix.split(':')
        const plain = (segments[segments.length - 1] || rawSuffix).toLowerCase()
        const enabled = settings.enabledPlugins || {}
        const match = Object.keys(enabled).find(
          k => enabled[k] && k.split('@')[0].toLowerCase() === plain,
        )
        if (!match) { json(res, { error: 'not_found', hint: 'Connector not found' }, 404); return true }
        json(res, { name, scope: 'user', status: 'configured', type: 'plugin', command: match, args: '', env: {} })
        return true
      } catch {
        json(res, { error: 'not_found', hint: 'Connector not found' }, 404)
        return true
      }
    }
    const searchPaths: Array<[string, string]> = [
      [join(PROJECT_ROOT, '.mcp.json'), 'project'],
      [join(homedir(), '.claude.json'), 'user'],
    ]
    for (const agentName of listAgentNames()) {
      searchPaths.push([join(AGENTS_BASE_DIR, agentName, '.mcp.json'), `agent:${agentName}`])
      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (!statSync(join(projectsDir, proj)).isDirectory()) continue
            searchPaths.push([join(projectsDir, proj, '.mcp.json'), `project:${agentName}/${proj}`])
          }
        } catch { /* ignore */ }
      }
    }
    for (const extPath of getExternalProjectPaths()) {
      searchPaths.push([join(extPath, '.mcp.json'), `project:external/${basename(extPath)}`])
    }
    for (const [src, scope] of searchPaths) {
      try {
        const parsed = JSON.parse(readFileOr(src, '{}'))
        const cfg = (parsed.mcpServers || {})[name]
        if (!cfg) continue
        const type = cfg.url ? 'remote' : 'local'
        const env: Record<string, string> = {}
        for (const k of Object.keys(cfg.env || {})) env[k] = '***'
        json(res, {
          name,
          scope,
          status: 'configured',
          type,
          command: cfg.command || cfg.url || '',
          args: Array.isArray(cfg.args) ? cfg.args.join(' ') : '',
          env,
        })
        return true
      } catch { /* fall through */ }
    }
    json(res, { error: 'not_found', hint: 'Connector not found' }, 404)
    return true
  }

  if (path === '/api/connectors' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      name: string
      type: 'stdio' | 'http' | 'sse'
      url?: string
      command?: string
      args?: string
      scope?: string
      env?: Record<string, string>
    }

    if (!data.name?.trim()) { json(res, { error: 'required', field: 'name', hint: 'Name is required' }, 400); return true }

    const rawName = data.name.trim()
    const sanitizedName = rawName.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '')
    if (!sanitizedName) {
      json(res, { error: 'invalid_value', field: 'name', hint: 'Name must contain at least one letter, number, hyphen, or underscore' }, 400)
      return true
    }
    const nameChanged = sanitizedName !== rawName

    try {
      const scopeFlag = data.scope === 'project' ? '-s project' : '-s user'

      const catalogEntry: any = {
        id: sanitizedName,
        name: rawName,
        description: 'Felhasználó által telepített MCP',
        category: 'custom',
        icon: '🔌',
        authType: data.env && Object.keys(data.env).length ? 'apikey' : 'none',
      }

      if ((data.type === 'http' || data.type === 'sse') && data.url) {
        const transport = data.type === 'sse' ? 'sse' : 'http'
        execSync(`claude mcp add --transport ${transport} ${scopeFlag} ${shellEscape(sanitizedName)} ${shellEscape(data.url)} 2>&1`, { timeout: 15000, encoding: 'utf-8' })
        catalogEntry.type = 'remote'
        catalogEntry.url = data.url
        catalogEntry.transport = transport
      } else if (data.type === 'stdio' && data.command) {
        const envFlags = data.env ? Object.entries(data.env).map(([k, v]) => `-e ${shellEscape(k)}=${shellEscape(v)}`).join(' ') : ''
        const argsStr = data.args ? data.args.split(/\s+/).filter(Boolean).map(a => shellEscape(a)).join(' ') : ''
        execSync(`claude mcp add ${scopeFlag} ${shellEscape(sanitizedName)} ${envFlags} -- ${shellEscape(data.command)} ${argsStr} 2>&1`, { timeout: 15000, encoding: 'utf-8' })
        catalogEntry.type = 'local'
        catalogEntry.command = data.command
        catalogEntry.args = data.args ? data.args.split(/\s+/).filter(Boolean) : []
        // Store only env var names with blank values -- never the secrets.
        catalogEntry.env = Object.fromEntries(Object.keys(data.env || {}).map(k => [k, '']))
      } else {
        json(res, { error: 'required', hint: 'URL (http/sse) or command (stdio) required' }, 400)
        return true
      }

      try {
        upsertLocalCatalogEntry(catalogEntry)
      } catch (err) {
        // The MCP is already installed via `claude mcp add`; a catalog-write
        // failure shouldn't fail the request -- just log and move on.
        logger.error({ err }, 'Failed to persist MCP into mcp-catalog.local.json')
      }

      json(res, { ok: true, name: sanitizedName, nameChanged })
    } catch (err: any) {
      logger.error({ err }, 'Failed to add MCP connector')
      json(res, { error: 'internal_error', hint: 'Failed to add connector' }, 500)
    }
    return true
  }

  if (connectorDetailMatch && method === 'DELETE' && !path.includes('/assign')) {
    const name = decodeURIComponent(connectorDetailMatch[1])
    let removed = 0
    const mcpFiles = [
      join(PROJECT_ROOT, '.mcp.json'),
      join(homedir(), '.claude.json'),
    ]
    for (const agentName of listAgentNames()) {
      mcpFiles.push(join(AGENTS_BASE_DIR, agentName, '.mcp.json'))
      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (statSync(join(projectsDir, proj)).isDirectory()) {
              mcpFiles.push(join(projectsDir, proj, '.mcp.json'))
            }
          }
        } catch { /* ignore */ }
      }
    }
    for (const extPath of getExternalProjectPaths()) {
      mcpFiles.push(join(extPath, '.mcp.json'))
    }
    for (const mcpPath of mcpFiles) {
      try {
        const parsed = JSON.parse(readFileOr(mcpPath, '{}'))
        if (parsed.mcpServers && parsed.mcpServers[name]) {
          delete parsed.mcpServers[name]
          atomicWriteFileSync(mcpPath, JSON.stringify(parsed, null, 2))
          removed++
        }
      } catch { /* skip unreadable files */ }
    }
    if (removed > 0) {
      purgeFromMcpListCache(name)
      json(res, { ok: true, removed })
    } else if (purgeFromMcpListCache(name)) {
      json(res, { ok: true, removed: 0, purgedFromCache: true })
    } else {
      json(res, { error: 'not_found', hint: 'Connector not found in any config' }, 404)
    }
    return true
  }

  const connectorAssignMatch = path.match(/^\/api\/connectors\/(.+)\/assign$/)
  if (connectorAssignMatch && method === 'POST') {
    const connectorName = decodeURIComponent(connectorAssignMatch[1])
    const body = await readBody(req)
    const { agents: rawTargetAgents, allAgents: rawVisibleAgents } = JSON.parse(body.toString()) as { agents: string[], allAgents?: string[] }

    // Only ever touch .mcp.json of real, known agents -- a caller-supplied name
    // like "../../../../tmp/evil" must never reach join()+atomicWriteFileSync.
    const knownAgents = new Set(listAgentNames())
    const targetAgents = (Array.isArray(rawTargetAgents) ? rawTargetAgents : []).filter(a => knownAgents.has(a))
    const visibleAgents = Array.isArray(rawVisibleAgents) ? rawVisibleAgents.filter(a => knownAgents.has(a)) : undefined

    if (connectorName.startsWith('plugin:')) {
      json(res, { ok: true, note: 'plugin:* connectors are global to every agent -- nothing to assign.' })
      return true
    }

    let connectorConfig: any = null
    const configSources = [
      join(PROJECT_ROOT, '.mcp.json'),
      join(homedir(), '.claude.json'),
    ]
    for (const agentName of listAgentNames()) {
      configSources.push(join(AGENTS_BASE_DIR, agentName, '.mcp.json'))
      const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
      if (existsSync(projectsDir)) {
        try {
          for (const proj of readdirSync(projectsDir)) {
            if (statSync(join(projectsDir, proj)).isDirectory()) {
              configSources.push(join(projectsDir, proj, '.mcp.json'))
            }
          }
        } catch { /* ignore */ }
      }
    }
    for (const extPath of getExternalProjectPaths()) {
      configSources.push(join(extPath, '.mcp.json'))
    }
    for (const src of configSources) {
      try {
        const parsed = JSON.parse(readFileOr(src, '{}'))
        if (parsed.mcpServers && parsed.mcpServers[connectorName]) {
          connectorConfig = parsed.mcpServers[connectorName]
          break
        }
      } catch { /* fall through */ }
    }
    if (!connectorConfig) { json(res, { error: 'not_found', hint: 'Connector not found' }, 404); return true }

    const targetSet = new Set(targetAgents)
    for (const agentName of targetAgents) {
      const mcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
      let mcpConfig: any = {}
      try { mcpConfig = JSON.parse(readFileOr(mcpPath, '{}')) } catch {}
      if (!mcpConfig.mcpServers) mcpConfig.mcpServers = {}
      mcpConfig.mcpServers[connectorName] = connectorConfig
      atomicWriteFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2))
    }

    if (visibleAgents) {
      for (const agentName of visibleAgents) {
        if (targetSet.has(agentName)) continue
        const mcpPath = join(AGENTS_BASE_DIR, agentName, '.mcp.json')
        try {
          const mcpConfig = JSON.parse(readFileOr(mcpPath, '{}'))
          if (mcpConfig.mcpServers && mcpConfig.mcpServers[connectorName]) {
            delete mcpConfig.mcpServers[connectorName]
            atomicWriteFileSync(mcpPath, JSON.stringify(mcpConfig, null, 2))
          }
        } catch { /* skip */ }
      }
    }

    json(res, { ok: true })
    return true
  }

  // === MCP Catalog ===
  if (path === '/api/mcp-catalog' && method === 'GET') {
    try {
      const catalog = loadMcpCatalog()

      const installedSource = new Map<string, McpListEntry['source']>()
      for (const entry of getMcpListCache().entries) {
        if (!installedSource.has(entry.normalizedId)) {
          installedSource.set(entry.normalizedId, entry.source)
        }
      }
      // Servers configured in .mcp.json files count as installed too, even when
      // the mcp-list cache misses them or names them differently from the
      // catalog id (e.g. "gmail-egov" / "gmail-personal" for catalog id "gmail").
      const configuredSlugs = collectConfiguredServerSlugs()

      const result = catalog.map(item => {
        const itemId = slugifyMcp(String(item.id ?? ''))
        const itemNameSlug = slugifyMcp(String(item.name ?? ''))
        let source = installedSource.get(itemId) || installedSource.get(itemNameSlug)
        // configMatch flags entries detected only via .mcp.json. They are
        // installed under a custom server name, so the catalog's generic-id
        // uninstall (`claude mcp remove <id>`) would not target them -- the
        // frontend hides the uninstall link and points at the Connectors list.
        let configMatch = false
        if (source === undefined && catalogMatchesConfigured(itemId, itemNameSlug, configuredSlugs)) {
          source = 'local'
          configMatch = true
        }
        return {
          ...item,
          installed: source !== undefined,
          installedSource: source,
          configMatch,
        }
      })

      json(res, result)
    } catch (err) {
      logger.error({ err }, 'Failed to load MCP catalog')
      json(res, { error: 'internal_error', hint: 'Failed to load catalog' }, 500)
    }
    return true
  }

  const catalogInstallMatch = path.match(/^\/api\/mcp-catalog\/([^/]+)\/install$/)
  if (catalogInstallMatch && method === 'POST') {
    const id = decodeURIComponent(catalogInstallMatch[1])
    try {
      const catalog = loadMcpCatalog()
      const item = catalog.find(c => c.id === id)
      if (!item) { json(res, { error: 'not_found', hint: 'Item not found in catalog' }, 404); return true }

      const body = await readBody(req)
      let envData: Record<string, string> = {}
      try {
        const parsed = JSON.parse(body.toString())
        if (parsed.env) envData = parsed.env
      } catch { /* no body or invalid json - that's ok */ }

      const cliName = item.id

      if (item.type === 'local') {
        const allEnv = { ...item.env, ...envData }
        const envFlags = Object.entries(allEnv)
          .filter(([, v]) => v !== '')
          .map(([k, v]) => `-e ${shellEscape(k)}=${shellEscape(v as string)}`)
          .join(' ')

        const argsStr = (item.args || []).map((a: string) => shellEscape(a)).join(' ')
        const cmd = `claude mcp add --scope user ${shellEscape(cliName)} ${envFlags} -- ${shellEscape(item.command)} ${argsStr} 2>&1`
        execSync(cmd, { timeout: 30000, encoding: 'utf-8' })
      } else if (item.type === 'remote') {
        const url = item.url
        if (!url) { json(res, { error: 'invalid_value', field: 'url', hint: 'Remote item has no URL' }, 400); return true }
        execSync(`claude mcp add --transport sse --scope user ${shellEscape(cliName)} ${shellEscape(url)} 2>&1`, { timeout: 30000, encoding: 'utf-8' })
      }

      let message = 'Telepítve'
      if (item.authType === 'oauth' && item.authNote) {
        message = `Telepítve. ${item.authNote}`
      }

      json(res, { ok: true, message })
    } catch (err: any) {
      logger.error({ err }, 'Failed to install MCP from catalog')
      json(res, { error: 'internal_error', hint: 'Installation failed' }, 500)
    }
    return true
  }

  const catalogUninstallMatch = path.match(/^\/api\/mcp-catalog\/([^/]+)\/uninstall$/)
  if (catalogUninstallMatch && method === 'DELETE') {
    const id = decodeURIComponent(catalogUninstallMatch[1])
    try {
      const catalog = loadMcpCatalog()
      const item = catalog.find(c => c.id === id)
      if (!item) { json(res, { error: 'not_found', hint: 'Item not found in catalog' }, 404); return true }

      const cliName = item.id
      try {
        execSync(`claude mcp remove ${shellEscape(cliName)} -s user 2>&1`, { timeout: 15000 })
      } catch {
        try {
          execSync(`claude mcp remove ${shellEscape(cliName)} -s project 2>&1`, { timeout: 15000 })
        } catch { /* ignore if not found anywhere */ }
      }

      purgeFromMcpListCache(cliName)
      json(res, { ok: true, message: 'Eltávolítva' })
    } catch (err: any) {
      logger.error({ err }, 'Failed to uninstall MCP from catalog')
      json(res, { error: 'internal_error', hint: 'Uninstall failed' }, 500)
    }
    return true
  }

  // === Vault ===
  // Tenant scope: admin sees/manages every tenant (optionally narrowed via
  // ?tenant=), a scoped caller is restricted to their own tenant_id. Mirrors
  // the deny-by-default pattern used elsewhere (import-memories.ts), except
  // single-item ownership mismatches 404 here rather than 403 -- anti-
  // enumeration: a 403 would confirm to a tenant-scoped caller that a given
  // secret id exists at all, even one belonging to another tenant.
  const vaultIsAdmin = ctx.role === 'admin'
  const vaultTenantParam = vaultIsAdmin ? (ctx.url.searchParams.get('tenant') ?? null) : null
  const vaultEffectiveTenantId: string | null = vaultTenantParam ?? (vaultIsAdmin ? null : (ctx.tenantId ?? 'default'))

  /** Cross-tenant ownership guard for a single secret id. Writes a 404 and
   *  returns null when access should be denied; caller must `return true` in
   *  that case. Returns the entry's actual owning tenant on success -- admin
   *  is unrestricted, so the lookup always resolves by the real owner, not
   *  by whatever tenant the admin selector happens to be scoped to. */
  function resolveVaultAccess(id: string): string | null {
    const ownerTenantId = findSecretTenant(id)
    if (ownerTenantId === null) { json(res, { error: 'not_found', hint: 'Not found' }, 404); return null }
    if (!vaultIsAdmin && ownerTenantId !== vaultEffectiveTenantId) {
      json(res, { error: 'not_found', hint: 'Not found' }, 404)
      return null
    }
    return ownerTenantId
  }

  /** The guard of every change of the done-notice recipient (vault-reserved.ts): a person logged in as a global
   *  admin, and only while APPROVAL_HUMAN_ONLY_ENFORCE is on (with it off a token can create that login). */
  async function denyRecipientChange(action: string): Promise<boolean> {
    return await denyUnlessHumanOnlyEnforced(ctx, action,
      'The done-notice recipient can only be changed while APPROVAL_HUMAN_ONLY_ENFORCE is on')
      || await denyUnlessHumanSessionAlways(ctx, action,
        'The done-notice recipient is changed by a person logged in to the dashboard as a global admin')
  }

  /** The journal row of an accepted change. Names the person and the action, never the address. */
  async function auditRecipientChange(action: string): Promise<void> {
    const user = (await humanSessionOf(req))?.user ?? 'unknown'
    await writeAdminAuditLog(user, action, 'vault.done_notice_recipient', {}, { actorIsSessionUser: true })
  }

  if (path === '/api/vault' && method === 'GET') {
    // ssh-key-* entries are managed exclusively via the SSH key pool
    // (/api/vault/ssh-keys) and must not appear as generic secret cards too.
    const all = listSecrets().filter(s => !s.id.startsWith('ssh-key-'))
    const scoped = vaultIsAdmin && vaultTenantParam === null ? all : all.filter(s => s.tenant_id === vaultEffectiveTenantId)
    // Each secret also carries its grantee list (`allow`, empty = open). The list is kept under the default
    // tenant, so a secret of another tenant always reads as open here (it has no list; the same id in the
    // default tenant must not lend its list to it). The existing fields are untouched.
    const acls = await getAllSecretAcls()
    json(res, { secrets: scoped.map(s => ({ ...s, allow: s.tenant_id === 'default' ? (acls[s.id] ?? []) : [] })) })
    return true
  }

  if (path === '/api/vault' && method === 'POST') {
    const body = await readBody(req)
    const { id, label, value, tenant_id } = JSON.parse(body.toString()) as { id: string, label: string, value: string, tenant_id?: string }
    if (!id?.trim() || !value) { json(res, { error: 'required', hint: 'id and value required' }, 400); return true }
    if (isDoneNoticeRecipientId(id)) {
      if (await denyRecipientChange('vault.done_notice_recipient.set')) return true
      const address = typeof value === 'string' ? value.trim() : ''
      if (!isPlainAddress(address)) {
        json(res, { error: 'invalid_value', field: 'value', hint: 'Exactly one plain email address' }, 400)
        return true
      }
      // Always the default tenant: the sender reads that one entry, and it is never bound or synced.
      setDoneNoticeRecipient(address)
      await rememberDoneNoticeRecipient(address)
      await auditRecipientChange('vault.done_notice_recipient.set')
      json(res, { ok: true, synced: 0 })
      return true
    }
    // Admin may target any tenant (explicit body field, else whatever the
    // selector is scoped to, else 'default'); a scoped caller always writes
    // to their own tenant -- a client-supplied tenant_id is ignored so a
    // tenant-scoped user can never write into another tenant's secret store.
    const targetTenantId = vaultIsAdmin
      ? (tenant_id?.trim() || vaultEffectiveTenantId || 'default')
      : (ctx.tenantId ?? 'default')
    setSecret(id.trim(), label || id.trim(), value, targetTenantId)
    const syncResult = await syncSecret(id.trim())
    json(res, { ok: true, synced: syncResult.updated })
    return true
  }

  const vaultMatch = path.match(/^\/api\/vault\/([^/]+)$/)
  // 'ssh-servers' is the dedicated SSH-server sub-resource (routes/vault-ssh.ts),
  // handled later in the web.ts chain -- without this exclusion, a bare GET
  // /api/vault/ssh-servers matches THIS generic secret-store route first
  // (id="ssh-servers"), finds no such secret, and returns 404 before
  // tryHandleVaultSsh ever runs (2026-07-01, frontend/backend Vault epic).
  const isVaultSubroute = vaultMatch && ['bindings', 'sync', 'scan', 'import', 'ssh-servers', 'ssh-keys'].includes(vaultMatch[1])
  if (vaultMatch && !isVaultSubroute && method === 'GET') {
    const id = decodeURIComponent(vaultMatch[1])
    // VAULTSZELES826 F0: one audit row per value read (id, kind, principal, allowlist verdict) BEFORE
    // anything is answered, a refused or missing id included, so an attempt stays visible. Audit only:
    // the verdict never blocks here. `found` is what THIS caller could read (a secret of another tenant
    // is not found for a scoped caller, same as the 404 below). The value is never passed to the logger.
    const auditOwner = findSecretTenant(id)
    logVaultRead(id, ctx.auth, auditOwner !== null && (vaultIsAdmin || auditOwner === vaultEffectiveTenantId))
    // SSH private keys are NEVER served by this generic value route. The SSH feature reads them
    // in-process (vault-ssh-keys.ts) and has its own routes; the list route only HIDES them from the
    // secret cards (display, not protection), and the sub-resource list above names literal ids, not
    // this prefix, so without this branch GET /api/vault/ssh-key-<id> returned the private key to any
    // holder of the dashboard token. The key is not even decrypted.
    if (isSshPrivateKeyId(id)) {
      json(res, { error: 'forbidden', hint: 'SSH private keys are not served by this route' }, 403)
      return true
    }
    if (isDoneNoticeRecipientId(id)) {
      // The code lets the Vault page say, in the reader's language, that the value can only be saved again.
      json(res, { error: 'forbidden', code: 'write_only_value', hint: 'The done-notice recipient is not served by this route' }, 403)
      return true
    }
    const ownerTenantId = resolveVaultAccess(id)
    if (ownerTenantId === null) return true
    const val = getSecret(id, ownerTenantId)
    json(res, { id, value: val })
    return true
  }

  if (vaultMatch && !isVaultSubroute && method === 'DELETE') {
    const id = decodeURIComponent(vaultMatch[1])
    const reserved = isDoneNoticeRecipientId(id)
    if (reserved && await denyRecipientChange('vault.done_notice_recipient.delete')) return true
    const ownerTenantId = resolveVaultAccess(id)
    if (ownerTenantId === null) return true
    if (reserved) {
      deleteDoneNoticeRecipient(ownerTenantId)
      if (ownerTenantId === 'default') await forgetDoneNoticeRecipient()
      await auditRecipientChange('vault.done_notice_recipient.delete')
    } else {
      deleteSecret(id, ownerTenantId)
    }
    // The bindings and the grantee list are both kept under the 'default' tenant, and a secret id is
    // unique only per tenant: deleting another tenant's secret of the same id must touch neither the
    // default tenant's bindings (and the env references written into MCP files) nor its restriction
    // (dropping the list would turn a restricted secret into an open one).
    // The list goes with the secret so a re-created id does not inherit the old restriction.
    if (ownerTenantId === 'default') {
      await removeBindingsForSecret(id)
      await removeSecretAcl(id)
    }
    json(res, { ok: true })
    return true
  }

  // === Per-secret grantee list (vault_secret_acl) ===
  // Who may receive this secret in an MCP file. Admin only, on purpose: the route is NOT in the RBAC table,
  // so it falls back to admin:all (a fleet_agent token cannot widen its own access), and the role is checked
  // here as well. The role check comes BEFORE the existence check, so a non-admin learns nothing about ids.
  const aclMatch = path.match(/^\/api\/vault\/([^/]+)\/acl$/)
  if (aclMatch && (method === 'GET' || method === 'PUT')) {
    if (!vaultIsAdmin) { json(res, { error: 'forbidden', hint: 'Admin only' }, 403); return true }
    const id = decodeURIComponent(aclMatch[1])
    if (isSshPrivateKeyId(id)) {
      json(res, { error: 'invalid_value', field: 'id', hint: 'SSH private keys are not bound, so they have no allowlist' }, 400)
      return true
    }
    if (isDoneNoticeRecipientId(id)) {
      json(res, { error: 'invalid_value', field: 'id', hint: 'The done-notice recipient is not bound, so it has no allowlist' }, 400)
      return true
    }
    const ownerTenantId = resolveVaultAccess(id)
    if (ownerTenantId === null) return true
    // The list is kept under the default tenant, like the bindings it gates (a secret id is unique only per
    // tenant, so a list for another tenant's secret would land on the default tenant's secret of that id).
    if (ownerTenantId !== 'default') {
      json(res, { error: 'invalid_value', field: 'id', hint: 'The allowlist is only available for secrets of the default tenant' }, 400)
      return true
    }
    if (method === 'GET') {
      json(res, { allow: await getSecretAcl(id) })
      return true
    }
    const parsedBody = parseJsonObject((await readBody(req)).toString())
    if (!parsedBody.ok) { json(res, { error: 'parse_error', hint: 'Body must be a JSON object' }, 400); return true }
    // The main agent is not in listAgentNames(), but its id is a valid grantee name.
    const checked = parseAllowList(parsedBody.value['allow'], [MAIN_AGENT_ID, ...listAgentNames()])
    if (!checked.ok) { json(res, { error: 'invalid_value', field: 'allow', hint: checked.hint }, 400); return true }
    await setSecretAcl(id, checked.allow)
    const { kind, principal } = principalOf(ctx.auth)
    logger.info({ event: 'vault-acl-set', vaultSecretId: id, entries: checked.allow.length, principal, kind }, 'vault: secret allowlist replaced')
    json(res, { allow: await getSecretAcl(id) })
    return true
  }

  // === Vault Bindings ===
  if (path === '/api/vault/bindings' && method === 'GET') {
    json(res, { bindings: await getBindings() })
    return true
  }

  if (path === '/api/vault/bindings' && method === 'POST') {
    const body = await readBody(req)
    const data = JSON.parse(body.toString()) as {
      vaultSecretId: string
      envVar: string
      serverName?: string
      targets?: Array<{ mcpFilePath: string, serverName: string }>
    }
    if (!data.vaultSecretId || !data.envVar) {
      json(res, { error: 'required', hint: 'vaultSecretId and envVar required' }, 400)
      return true
    }

    // VAULTSZELES826: an SSH private key must never be bound. A binding hands the value to a child
    // process (env var) or, through the header injector, to a REMOTE server; refused before any write
    // or sync runs. The refusal leaves a server-side trace (who, which id), never a value.
    if (isSshPrivateKeyId(data.vaultSecretId)) {
      const { kind, principal } = principalOf(ctx.auth)
      logger.warn({ event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, kind, principal, via: 'env' }, 'vault: SSH private key binding refused')
      json(res, { error: 'invalid_value', hint: 'SSH private keys cannot be bound to an env var or a header' }, 400)
      return true
    }
    if (isDoneNoticeRecipientId(data.vaultSecretId)) {
      const { kind, principal } = principalOf(ctx.auth)
      logger.warn({ event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, kind, principal, via: 'env' }, 'vault: done-notice recipient binding refused')
      json(res, { error: 'invalid_value', hint: 'The done-notice recipient cannot be bound to an env var or a header' }, 400)
      return true
    }

    let targets = data.targets || []
    // Explicit targets are the caller's own choice; discovered ones (by serverName) are filtered below.
    const explicitTargets = targets.length > 0
    if (data.serverName && targets.length === 0) {
      const searchPaths: Array<[string, string]> = [
        [join(PROJECT_ROOT, '.mcp.json'), 'project'],
        [join(homedir(), '.claude.json'), 'user'],
      ]
      for (const agentName of listAgentNames()) {
        searchPaths.push([join(AGENTS_BASE_DIR, agentName, '.mcp.json'), `agent:${agentName}`])
        const projectsDir = join(AGENTS_BASE_DIR, agentName, 'projects')
        if (existsSync(projectsDir)) {
          try {
            for (const proj of readdirSync(projectsDir)) {
              if (!statSync(join(projectsDir, proj)).isDirectory()) continue
              searchPaths.push([join(projectsDir, proj, '.mcp.json'), `project:${agentName}/${proj}`])
            }
          } catch { /* ignore */ }
        }
      }
      for (const extPath of getExternalProjectPaths()) {
        searchPaths.push([join(extPath, '.mcp.json'), `project:external/${basename(extPath)}`])
      }
      for (const [src] of searchPaths) {
        try {
          const parsed = JSON.parse(readFileOr(src, '{}'))
          if (parsed.mcpServers?.[data.serverName]) {
            targets.push({ mcpFilePath: src, serverName: data.serverName })
          }
        } catch { /* skip */ }
      }
    }

    if (targets.length === 0) {
      json(res, { error: 'invalid_value', field: 'serverName', hint: 'No targets found for this server' }, 400)
      return true
    }

    // The secret's grantee list (vault_secret_acl). Empty = the behaviour before the list existed: nothing
    // here runs past the read, the answer has no `skipped`. Non-empty = only the listed agents and scopes
    // may receive it. This check is BEFORE addBinding, so a refusal writes nothing (no row, no file).
    let skipped: string[] = []
    const acl = await getSecretAcl(data.vaultSecretId)
    if (acl.length > 0) {
      const { allowed, refused } = partitionTargetsByAcl(acl, targets)
      if (refused.length > 0) {
        const { kind, principal } = principalOf(ctx.auth)
        logger.warn({
          event: 'vault-binding-refused', vaultSecretId: data.vaultSecretId, grantee: refused[0].grantee,
          refusedCount: refused.length, principal, kind, via: 'acl',
        }, 'vault: binding target outside the secret allowlist refused')
        // An explicit target outside the list is a refusal of the whole request. A discovery (by serverName)
        // only drops the files that are not allowed; it is a refusal only when nothing allowed is left.
        if (explicitTargets || allowed.length === 0) {
          json(res, {
            error: 'agent_not_allowed',
            field: explicitTargets ? 'targets' : 'serverName',
            hint: 'The secret allowlist does not name the agent or scope of this target',
          }, 403)
          return true
        }
        skipped = [...new Set(refused.map(r => r.grantee ?? 'unknown'))]
        targets = allowed
      }
    }

    await addBinding({ vaultSecretId: data.vaultSecretId, envVar: data.envVar, targets })
    const syncResult = await syncSecret(data.vaultSecretId)
    json(res, { ok: true, synced: syncResult.updated, errors: syncResult.errors, ...(skipped.length > 0 ? { skipped } : {}) })
    return true
  }

  const bindingDeleteMatch = path.match(/^\/api\/vault\/bindings\/([^/]+)\/([^/]+)$/)
  if (bindingDeleteMatch && method === 'DELETE') {
    const secretId = decodeURIComponent(bindingDeleteMatch[1])
    const envVar = decodeURIComponent(bindingDeleteMatch[2])
    await unsyncBinding(secretId, envVar)
    if (!(await removeBinding(secretId, envVar))) { json(res, { error: 'not_found', hint: 'Binding not found' }, 404); return true }
    json(res, { ok: true })
    return true
  }

  if (path === '/api/vault/sync' && method === 'POST') {
    const result = await syncAllBindings()
    json(res, { ok: true, ...result })
    return true
  }

  // === Vault Scan & Import ===
  if (path === '/api/vault/scan' && method === 'GET') {
    json(res, { findings: scanMcpConfigs() })
    return true
  }

  if (path === '/api/vault/import' && method === 'POST') {
    const body = await readBody(req)
    const { imports: importRequests } = JSON.parse(body.toString()) as {
      imports: Array<{
        serverName: string
        envVar: string
        vaultId: string
        label: string
        createBinding: boolean
        targets: Array<{ mcpFilePath: string, serverName: string }>
      }>
    }
    let imported = 0
    let bound = 0
    const errors: string[] = []
    for (const imp of importRequests) {
      if (isDoneNoticeRecipientId(imp.vaultId)) {
        errors.push(`${imp.vaultId} is reserved: it is saved on the Vault page by a signed-in admin, not imported`)
        continue
      }
      let value: string | null = null
      for (const target of imp.targets) {
        try {
          const content = JSON.parse(readFileOr(target.mcpFilePath, '{}'))
          const envVal = content?.mcpServers?.[target.serverName]?.env?.[imp.envVar]
          if (envVal && typeof envVal === 'string') { value = envVal; break }
        } catch { /* skip */ }
      }
      if (!value) {
        errors.push(`Could not read value for ${imp.envVar} from ${imp.serverName}`)
        continue
      }
      setSecret(imp.vaultId, imp.label, value)
      imported++
      if (imp.createBinding && imp.targets.length > 0) {
        await addBinding({ vaultSecretId: imp.vaultId, envVar: imp.envVar, targets: imp.targets })
        const sync = await syncSecret(imp.vaultId)
        bound++
        errors.push(...sync.errors)
      }
    }
    json(res, { ok: true, imported, bound, errors })
    return true
  }

  // === Ollama ===
  if (path === '/api/ollama/models' && method === 'GET') {
    try {
      const resp = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) })
      const data = await resp.json() as { models?: { name: string; size: number; details?: { parameter_size?: string } }[] }
      const models = (data.models || []).filter(m => !m.name.includes('embed')).map(m => ({
        name: m.name,
        size: Math.round(m.size / 1024 / 1024 / 1024 * 10) / 10 + ' GB',
        params: m.details?.parameter_size || '',
      }))
      json(res, models)
    } catch {
      json(res, [])
    }
    return true
  }

  return false
}
