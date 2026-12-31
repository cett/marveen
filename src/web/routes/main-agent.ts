import { existsSync, copyFileSync, writeFileSync } from 'node:fs'
import { NON_ADMIN_MARVEEN_FIELDS, pickFields } from '../non-admin-views.js'
import { join, extname } from 'node:path'
import {
  PROJECT_ROOT, MAIN_AGENT_ID, CHANNEL_PROVIDER,
  currentBotName, currentBrandName, currentOwnerName,
} from '../../config.js'
import { getEffectiveSettingValue } from '../../settings-store.js'
import { getKanbanLabelColors } from '../../kanban-label-colors.js'
import { readMainAgentTelegramConfig, readMainAgentDiscordConfig, readMainAgentSlackConfig, readMainAgentGooglechatConfig, readMainAgentTeamsConfig, sendMainAgentAvatarChange } from '../telegram.js'
import { hardRestartMainAgentChannels } from '../channel-monitor.js'
import { gateManualRestart, restartRefusal, wantsForceRestart } from '../manual-restart-gate.js'
import { readFileOr } from '../agent-config.js'
import { parseMultipart } from '../multipart.js'
import { readBody, json, serveFile } from '../http-helpers.js'
import { MAIN_CHANNELS_SESSION } from '../main-agent.js'
import { readActiveModelFromProjectDir, readContextTokensFromProjectDir } from '../active-model.js'
import { readAutoRestartConfig } from '../auto-restart-store.js'
import { logger } from '../../logger.js'
import type { RouteContext } from './types.js'
import { findMainAgentAvatar, mainAgentAvatarTarget, removeMainAgentAvatar } from '../main-agent-avatar.js'
import { normalizePath, type NormalizedPath } from './versioning.js'

const MAIN_AGENT_API = '/api/main-agent'
/** The former name of the main agent routes, kept as a deprecated alias. */
const LEGACY_MAIN_AGENT_API = '/api/marveen'

/**
 * normalizePath() plus the former name of the main agent routes. web.ts runs it BEFORE every gate, so the old and
 * the new name are one path for the auth gate, the permission table and the handlers, and cannot get different
 * verdicts. The old name is marked deprecated in both its versioned and unversioned form.
 */
export function normalizeRequestPath(rawPath: string): NormalizedPath {
  const normalized = normalizePath(rawPath)
  const { path } = normalized
  if (path !== LEGACY_MAIN_AGENT_API && !path.startsWith(LEGACY_MAIN_AGENT_API + '/')) return normalized
  return { ...normalized, path: MAIN_AGENT_API + path.slice(LEGACY_MAIN_AGENT_API.length), deprecated: true }
}

function getActiveMainAgentModel(): string {
  return readActiveModelFromProjectDir(PROJECT_ROOT) ?? 'unknown'
}

// Pure identity-core of the /api/main-agent payload: the brand-relevant fields the
// dashboard chrome + agent routing depend on. Extracted so the mapping (display
// name -> name, product brand -> brandName, canonical id -> agentId) is provable
// for any non-default identity, independent of the route's file I/O.
export interface MainAgentIdentityCore {
  name: string
  brandName: string
  agentId: string
  autoRestartId: string
  role: 'main'
}
export function buildMainAgentIdentityCore(
  botName: string,
  brandName: string,
  mainAgentId: string,
): MainAgentIdentityCore {
  return {
    name: botName,
    brandName,
    agentId: mainAgentId,
    autoRestartId: mainAgentId,
    role: 'main',
  }
}

export async function tryHandleMainAgent(ctx: RouteContext, webDir: string): Promise<boolean> {
  const { req, res, path, method } = ctx

  if (path === '/api/main-agent' && method === 'GET') {
    const claudeMd = readFileOr(join(PROJECT_ROOT, 'CLAUDE.md'), '')
    const soulMd = readFileOr(join(PROJECT_ROOT, 'SOUL.md'), '')
    const mcpJson = readFileOr(join(PROJECT_ROOT, '.mcp.json'), '')
    const soulSection = claudeMd.match(/## Személyiség\n\n([\s\S]*?)(?=\n## )/)?.[1]?.trim()
      || claudeMd.match(/## Szemelyiseg\n\n([\s\S]*?)(?=\n## )/)?.[1]?.trim()
      || ''
    const firstLine = claudeMd.match(/^Te .+$/m)?.[0]?.trim() || ''
    const descFromPersonality = soulSection.split('\n').filter(l => l.trim()).slice(0, 2).join(' ').slice(0, 200)
    const description = firstLine || descFromPersonality || `${currentOwnerName()} AI asszisztense`
    const tg = readMainAgentTelegramConfig()
    const dc = readMainAgentDiscordConfig()
    const sl = readMainAgentSlackConfig()
    const gc = readMainAgentGooglechatConfig()
    const tc = readMainAgentTeamsConfig()
    // Brand-relevant identity core. `name` = main agent display name (BOT_NAME),
    // `brandName` = product brand for the dashboard chrome (defaults to BOT_NAME;
    // the client keeps the name the server baked into the HTML if absent on a
    // legacy backend), `agentId` = canonical MAIN_AGENT_ID so the dashboard can
    // hit /api/agents/<id>/skills for the main agent.
    const idCore = buildMainAgentIdentityCore(currentBotName(), currentBrandName(), MAIN_AGENT_ID)
    const full = {
      ...idCore,
      // Configured owner display name (OWNER_NAME). The dashboard chat view uses
      // this to pin/label the owner's own message thread instead of a hardcoded
      // literal, so a renamed install recognizes its real owner.
      ownerName: currentOwnerName(),
      description,
      model: getActiveMainAgentModel(),
      tmuxSession: MAIN_CHANNELS_SESSION,
      running: true,
      // Auto-restart applies to the main channels session too; key it by the
      // orchestrator id (autoRestartId, part of idCore) so the UI PUTs to the
      // right store entry.
      autoRestart: readAutoRestartConfig(MAIN_AGENT_ID),
      contextTokens: readContextTokensFromProjectDir(PROJECT_ROOT),
      hasTelegram: tg.hasTelegram,
      hasDiscord: dc.hasDiscord,
      hasSlack: sl.hasSlack,
      hasGooglechat: gc.hasGooglechat,
      hasTeams: tc.hasTeams,
      telegramBotUsername: tg.botUsername,
      personality: soulSection,
      claudeMd,
      soulMd,
      mcpJson,
      readonly: true,
      // Dashboard kliens defaultja a provider-dropdown-hoz: a backend
      // CHANNEL_PROVIDER env-jébe pinneljük, hogy a UI ne hardcode-olt
      // 'telegram'-mal induljon.
      channelProvider: CHANNEL_PROVIDER,
      // Resolved through the settings overrides layer so the UI hot-reloads.
      kanbanAging: {
        warnH: getEffectiveSettingValue('KANBAN_AGING_WARN_H'),
        cautionH: getEffectiveSettingValue('KANBAN_AGING_CAUTION_H'),
        criticalH: getEffectiveSettingValue('KANBAN_AGING_CRITICAL_H'),
        warnColor: getEffectiveSettingValue('KANBAN_AGING_WARN_COLOR'),
        cautionColor: getEffectiveSettingValue('KANBAN_AGING_CAUTION_COLOR'),
        criticalColor: getEffectiveSettingValue('KANBAN_AGING_CRITICAL_COLOR'),
      },
      // Resolved through the settings overrides layer (override > .env >
      // registry default) instead of the boot-time config.ts constants, so a
      // value saved on the Settings page takes effect immediately -- no
      // process restart needed for these 9 keys.
      kanbanWip: {
        limits: {
          planned: getEffectiveSettingValue('KANBAN_WIP_PLANNED'),
          in_progress: getEffectiveSettingValue('KANBAN_WIP_IN_PROGRESS'),
          testing: getEffectiveSettingValue('KANBAN_WIP_TESTING'),
          waiting: getEffectiveSettingValue('KANBAN_WIP_WAITING'),
          done: getEffectiveSettingValue('KANBAN_WIP_DONE'),
        },
        warnPct: getEffectiveSettingValue('KANBAN_WIP_WARN_PCT'),
        okColor: getEffectiveSettingValue('KANBAN_WIP_OK_COLOR'),
        warnColor: getEffectiveSettingValue('KANBAN_WIP_WARN_COLOR'),
        fullColor: getEffectiveSettingValue('KANBAN_WIP_FULL_COLOR'),
        overColor: getEffectiveSettingValue('KANBAN_WIP_OVER_COLOR'),
      },
      kanbanSwimlanes: {
        defaultGroup: getEffectiveSettingValue('KANBAN_SWIMLANE_DEFAULT_GROUP'),
        separatorColor: getEffectiveSettingValue('KANBAN_SWIMLANE_SEPARATOR_COLOR') || null,
      },
      kanbanLabels: {
        colors: getKanbanLabelColors(),
      },
    }
    // Every session reads this at boot (brand and agent name). Only the admin gets the instruction files,
    // MCP config, owner name and channel details: anyone else gets the allowlisted display fields.
    json(res, ctx.role === 'admin' ? full : pickFields(full, NON_ADMIN_MARVEEN_FIELDS))
    return true
  }

  // Intentionally read-only: the main agent's CLAUDE.md / SOUL.md / .mcp.json must be
  // edited from the filesystem or via a Telegram request to the main agent itself,
  // not through the dashboard. A leaked dashboard token would otherwise allow
  // remote identity rewrite of the live agent.
  if (path === '/api/main-agent' && method === 'PUT') {
    json(res, { ok: true, readonly: true })
    return true
  }

  if (path === '/api/main-agent/restart' && method === 'POST') {
    // A manual restart does not cut a running turn. A stuck main agent can read busy for good, so only an
    // explicit {"force": true} body skips the gate (logged); the dashboard button sends no body.
    if (wantsForceRestart(await readBody(req))) {
      logger.warn({ route: path }, 'manual main restart forced past the pane gate')
    } else {
      const gate = await gateManualRestart(MAIN_CHANNELS_SESSION)
      if (!gate.allow) { json(res, restartRefusal(gate, path), 409); return true }
    }
    const result = hardRestartMainAgentChannels()
    if (!result.ok) {
      logger.error({ err: result.error }, 'Main agent restart failed')
      json(res, { error: 'internal_error', hint: 'Restart failed' }, 500)
      return true
    }
    json(res, { ok: true })
    return true
  }

  if (path === '/api/main-agent/avatar' && method === 'GET') {
    // Avatars are ~1MB each and rarely change: let browsers reuse them for an
    // hour without a round-trip (an avatar swapped in another session shows up
    // after at most 1h, then ETag revalidation; the swapping session itself
    // busts via the frontend avatar epoch).
    const stored = findMainAgentAvatar()
    if (stored) { serveFile(req, res, stored, { cacheSeconds: 3600 }); return true }
    const fallback = join(webDir, 'avatars', '01_robot.png')
    if (existsSync(fallback)) { serveFile(req, res, fallback, { cacheSeconds: 3600 }); return true }
    res.writeHead(404); res.end()
    return true
  }

  if (path === '/api/main-agent/avatar' && method === 'POST') {
    const body = await readBody(req)
    const contentType = req.headers['content-type'] || ''

    removeMainAgentAvatar()

    if (contentType.includes('application/json')) {
      const { galleryAvatar } = JSON.parse(body.toString()) as { galleryAvatar: string }
      if (!galleryAvatar) { json(res, { error: 'required', field: 'avatar', hint: 'No avatar specified' }, 400); return true }
      if (galleryAvatar.includes('..') || galleryAvatar.includes('/') || galleryAvatar.includes('\\')) {
        json(res, { error: 'invalid_value', field: 'avatar', hint: 'Invalid avatar name' }, 400)
        return true
      }
      const srcPath = join(webDir, 'avatars', galleryAvatar)
      if (!existsSync(srcPath)) { json(res, { error: 'not_found', hint: 'Avatar not found' }, 404); return true }
      const destPath = mainAgentAvatarTarget(extname(galleryAvatar))
      copyFileSync(srcPath, destPath)
      sendMainAgentAvatarChange(destPath).catch(() => {})
    } else {
      const { file } = parseMultipart(body, contentType)
      if (!file) { json(res, { error: 'required', field: 'file', hint: 'No file uploaded' }, 400); return true }
      const destPath = mainAgentAvatarTarget(extname(file.name))
      writeFileSync(destPath, file.data)
      sendMainAgentAvatarChange(destPath).catch(() => {})
    }
    json(res, { ok: true })
    return true
  }

  return false
}
