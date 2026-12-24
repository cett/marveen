// The model a fresh install runs when DEFAULT_AGENT_MODEL is unset. Kept here
// (a zero-import module) so the registry default and the boot-time constant in
// config.ts cannot drift apart -- bumping the distribution default is a
// one-line change in exactly one place.
export const DISTRIBUTION_DEFAULT_AGENT_MODEL = 'claude-opus-5'

// Single source of truth for settings the dashboard's "Beallitasok" page can
// show and edit. Each entry describes one .env-backed config key: its type
// (drives the input widget + validation), default, human description, the
// module it belongs to (drives UI grouping), whether it is secret (drives
// API redaction), and whether changing it needs a process restart to take
// effect (drives the UI warning badge).
//
// v1 scope is intentionally narrow: the 9 Kanban WIP keys. Extending this
// array is how a future setting becomes editable from the UI -- no route or
// frontend change needed beyond what already reads the registry.

export type SettingType = 'int' | 'string' | 'color' | 'boolean'

export interface SettingDefinition {
  key: string
  type: SettingType
  default: string | number
  description: string
  module: string
  secret: boolean
  requiresRestart: boolean
  /**
   * The value is read from the .env file only. POST /api/settings refuses it (a system_config row
   * would never be read, and for a secret it would park a credential in the DB for nothing).
   */
  envOnly?: boolean
  /** Optional fixed set of allowed values (enum-style settings). */
  valueSet?: string[]
  /** Inclusive bounds, only meaningful for type 'int'. */
  min?: number
  max?: number
}

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/

export const SETTINGS_REGISTRY: SettingDefinition[] = [
  {
    key: 'KANBAN_WIP_PLANNED',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "planned" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_IN_PROGRESS',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'Az "in_progress" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_TESTING',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "testing" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WAITING',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "waiting" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_DONE',
    type: 'int',
    default: 0,
    min: 0,
    max: 100,
    description: 'A "done" oszlop WIP-limitje (max. kártyaszám). 0 = korlátlan.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WARN_PCT',
    type: 'int',
    default: 80,
    min: 1,
    max: 100,
    description: 'Kihasználtsági százalék, amely felett a WIP-badge sárgára vált. 0 nem értelmes (azonnali figyelmeztetés), ezért tiltott.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_OK_COLOR',
    type: 'color',
    default: '#6b7280',
    description: 'A WIP-badge színe, amikor az oszlop kihasználtsága a figyelmeztetési küszöb alatt van.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_WARN_COLOR',
    type: 'color',
    default: '#c9a000',
    description: 'A WIP-badge színe a figyelmeztetési küszöb (WARN_PCT) felett, limit előtt.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_FULL_COLOR',
    type: 'color',
    default: '#d46b00',
    description: 'A WIP-badge színe, amikor az oszlop pontosan a limiten áll.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_WIP_OVER_COLOR',
    type: 'color',
    default: '#c53030',
    description: 'A WIP-badge színe, amikor az oszlop túllépte a limitet.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban archiving (hot-reload via settings-store) ---
  {
    key: 'KANBAN_ARCHIVE_DONE_DAYS',
    type: 'int',
    default: 30,
    min: 1,
    max: 365,
    description: 'Ennyi napnál régebbi "done" kártyák automatikusan archiválódnak a listKanbanCards() hívásakor.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_ARCHIVED_MAX_ROWS',
    type: 'int',
    default: 500,
    min: 10,
    max: 5000,
    description: 'Az archivált kártya-nézetben egyszerre megjelenített kártyák maximális száma.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban aging thresholds and colours (hot-reload via settings-store) ---
  {
    key: 'KANBAN_AGING_WARN_H',
    type: 'int',
    default: 24,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után jelenik meg az első (sárga) aging-jelzés a kártyán.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CAUTION_H',
    type: 'int',
    default: 72,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után vált narancssárgára az aging-jelzés.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CRITICAL_H',
    type: 'int',
    default: 168,
    min: 1,
    max: 8760,
    description: 'Ennyi óra inaktivitás után vált pirosra (kritikus) az aging-jelzés.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_WARN_COLOR',
    type: 'color',
    default: '#c9a000',
    description: 'Az aging-badge színe a figyelmeztetési küszöbnél (warn).',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CAUTION_COLOR',
    type: 'color',
    default: '#d46b00',
    description: 'Az aging-badge színe az óvatossági küszöbnél (caution).',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_AGING_CRITICAL_COLOR',
    type: 'color',
    default: '#c53030',
    description: 'Az aging-badge színe a kritikus küszöbnél.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- Kanban swimlanes (hot-reload via settings-store) ---
  {
    key: 'KANBAN_SWIMLANE_DEFAULT_GROUP',
    type: 'string',
    default: 'none',
    valueSet: ['none', 'assignee', 'priority'],
    description: 'A tábla alapértelmezett csoportosítása betöltéskor. none = lapos nézet.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'KANBAN_SWIMLANE_SEPARATOR_COLOR',
    type: 'color',
    default: '#374151',
    description: 'Az swimlane-elválasztó fejléc háttérszíne.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  // --- System module (requiresRestart -- read at process init) ---
  {
    key: 'DASHBOARD_PUBLIC_URL',
    type: 'string',
    default: '',
    description: 'A dashboard nyilvánosan elérhető URL-je (pl. https://marveen.example.com). Üres = nincs CORS whitelist bővítés.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'OLLAMA_URL',
    type: 'string',
    default: 'http://localhost:11434',
    description: 'Az Ollama API alap-URL-je. Memória-embedding és modell-javaslat ezt használja.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'DASHBOARD_LANG',
    type: 'string',
    default: 'hu',
    valueSet: ['hu', 'en'],
    description: 'A dashboard alapértelmezett megjelenítési nyelve (hu = magyar, en = angol). A böngészőben mentett preferencia (localStorage) felülírja.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  // --- Heartbeat module (hot-reload via settings-store) ---
  {
    key: 'HEARTBEAT_START_HOUR',
    type: 'int',
    default: 9,
    min: 0,
    max: 22,
    description: 'A heartbeat aktív időablakának kezdete (helyi idő, 0-22). Előtte nem küld értesítést. Nincs hatása: az őt olvasó ütemező nincs elindítva.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'HEARTBEAT_END_HOUR',
    type: 'int',
    default: 23,
    min: 1,
    max: 24,
    description: 'A heartbeat aktív időablakának vége (helyi idő, 1-24). Ettől nem küld értesítést. Nincs hatása: az őt olvasó ütemező nincs elindítva.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'HEARTBEAT_AGENT_ENABLED',
    type: 'string',
    default: '0',
    valueSet: ['0', '1'],
    description: 'Heartbeat sub-ágens engedélyezése. 1 = bekapcsolva, 0 = kikapcsolva (alapértelmezés: a futásidő is kikapcsolva olvassa, ha nincs beállítva; újraindítás után lép életbe).',
    module: 'heartbeat',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'HEARTBEAT_CALENDAR_ACCOUNT',
    type: 'string',
    default: '',
    description: 'Google Calendar fiók neve/e-mailje a heartbeat naptár-összefoglalóhoz. Üresen hagyva a heartbeat nem kérdez le naptáreseményeket.',
    module: 'heartbeat',
    secret: false,
    // Consumed as a boot-time const (src/config.ts) -- a saved override takes
    // effect on the next restart, and the UI must say so.
    requiresRestart: true,
  },
  {
    key: 'HEARTBEAT_CALENDAR_ID',
    type: 'string',
    default: '',
    description: 'Google Calendar naptár-azonosítója a reggeli összefoglalóhoz (pl. primary). A reggeli összefoglaló szkript a .env fájlból olvassa; a felületen elmentett érték nincs hatással. Üresen az elsődleges naptárt nézi.',
    module: 'heartbeat',
    secret: false,
    // Boot-time const, see HEARTBEAT_CALENDAR_ACCOUNT above.
    requiresRestart: true,
  },
  {
    key: 'IDEA_BREAKDOWN_MAX_SUBTASKS',
    type: 'int',
    default: 10,
    min: 2,
    max: 20,
    description: 'Az "Kanbanra (AI)" ötlet-bontás során generált részfeladatok maximális száma.',
    module: 'ideabox',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'IDEA_STALE_DAYS',
    type: 'int',
    default: 7,
    min: 1,
    max: 365,
    description: 'Ennyi napnyi mozdulatlanság után kap "Elavult" jelzést egy "új" státuszú ötlet.',
    module: 'ideabox',
    secret: false,
    requiresRestart: false,
  },
  // --- Audit log module ---
  {
    key: 'AUDIT_LOG_RETENTION_DAYS',
    type: 'int',
    default: 90,
    min: 1,
    max: 3650,
    description: 'Az audit napló (config-változások, ötletláda-audit, store-fájl események, ágens-audit, hook-verdiktek, import-futások, visszaállítás-napló) megőrzési ideje napokban. Régebbi bejegyzések a napi sweepkor törlődnek. Nem ide tartozik: a jóváhagyási események (APPROVAL_EVENTS_RETENTION_DAYS, saját, hosszabb megőrzés), a kanban-kártya események (a kártya-idővonal és a kártya-token-költség adata, nem törlődik), az RBAC árnyék-napló (30 napig él, RETENTION_DAYS a kódban) és a token-használati árnyék-napló (90 napig). Az audit-sor trace_id-ja csak az OTEL_SPAN_RETENTION_DAYS első napjaiban oldható fel a hozzá tartozó szakaszra.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'APPROVAL_EVENTS_RETENTION_DAYS',
    type: 'int',
    default: 365,
    min: 1,
    max: 3650,
    description: 'A jóváhagyási folyamat biztonsági naplója (approval_events) megőrzési ideje napokban. Régebbi bejegyzések a napi sweepkor törlődnek, az OTLP log-exportban még el nem küldöttek is. Hosszabb az általános audit-megőrzésnél (AUDIT_LOG_RETENTION_DAYS, alapból 90 nap), mert ez biztonsági napló. Az import-futások és a visszaállítás-napló az általános audit-megőrzést követi. A kanban-kártya események nem törlődnek.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'AUDIT_LOG_MAX_ENTRIES',
    type: 'int',
    default: 10000,
    min: 100,
    max: 1000000,
    description: 'Az audit napló összes forrásra vetített maximális bejegyzésszáma. Az API lekérések ennél soha nem adnak vissza többet (forrásanként egyéni limit: AUDIT_LOG_MAX_ENTRIES / 3).',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_SPAN_RETENTION_DAYS',
    type: 'int',
    default: 30,
    min: 7,
    max: 3650,
    description: 'Az OpenTelemetry trace-spanok (otel_spans, inter-agent üzenetek trace-waterfall-ja) megőrzési ideje napokban. Régebbi bejegyzések a napi sweepkor törlődnek, az exportálatlanok is. Az audit-sorok (AUDIT_LOG_RETENTION_DAYS, alapból 90 nap) trace_id-ja ennél tovább él, ezért egy audit-sor trace-e csak a szakasz megőrzési idején belül oldható fel: utána a sor megvan, a trace-e már nincs.',
    module: 'audit',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MESSAGE_LOG_RETENTION_DAYS',
    type: 'int',
    default: 90,
    min: 7,
    max: 3650,
    description: 'A conversation_log (csatorna be/kimenő üzenetnapló) és az agent_messages (inter-agent üzenetsor, státusztól függetlenül) megőrzési ideje napokban. Régebbi bejegyzések a napi sweepkor törlődnek.',
    module: 'agents',
    secret: false,
    requiresRestart: false,
  },
  // --- Token usage module ---
  {
    key: 'TOKEN_USAGE_RETENTION_DAYS',
    type: 'int',
    default: 30,
    min: 7,
    max: 3650,
    description: 'A nyers token-használati napló (token_usage tábla) megőrzési ideje napokban. A napi sweep ennél régebbi sorokat aggregálja (napi/havi összesítők) majd törli. A modell-javaslat csak az utolsó 30 napot nézi, így a 30 nap minden fogyasztónak elég.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'TOKEN_USAGE_DAILY_RETENTION_DAYS',
    type: 'int',
    default: 365,
    min: 30,
    max: 3650,
    description: 'A napi token-összesítők (token_usage_daily tábla) megőrzési ideje napokban. Az összesítők a nyers sorok törlése után is megőrzik az agent/model bontású napi tokenszámokat a számlázási és költségelemzési audithoz.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'TOKEN_USAGE_MONTHLY_RETENTION_DAYS',
    type: 'int',
    default: 1095,
    min: 90,
    max: 7300,
    description: 'A havi token-összesítők (token_usage_monthly tábla) megőrzési ideje napokban. A havi adatok hosszú távú trendelemzéshez és éves audithoz szolgálnak; az alapértelmezett 1095 nap (~3 év) elegendő pénzügyi visszatekintést biztosít.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  // --- Channels module ---
  {
    key: 'MAIN_AGENT_ISOLATED_CONFIG',
    type: 'boolean',
    default: '0',
    description: 'Bármely platformon: a fő channels-agent kapjon-e saját, izolált CLAUDE_CONFIG_DIR-t (mint a sub-agentek). Bekapcsolva a fő agent a hosszú élettartamú fleet setup-tokenből (store/.claude-oauth-token) hitelesít (plan-rotáció alatt nem), nem a megosztott, önmagát frissítő session-hitelesítésből (macOS: rotálódó Keychain OAuth-session; Linux: megosztott ~/.claude/.credentials.json) -- mindkettő periodikusan lejár, és a lejárt fájl a Claude Code precedencia miatt akkor is nyer az érvényes env-tokennel szemben, ha az élő token ott van mellette (2026-07-23 kiesés). Token hiányában no-op, kivéve a plan-rotációt: legalább 2 regisztrált plan és egy rögzített aktív plan esetén a fő agent az aktív plan config-könyvtárát használja, token nélkül is. Ha a MAIN_AGENT_CONFIG_DIR meg van adva, az elsőbbséget élvez. A módosítás a channels session újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'MAIN_AGENT_CONFIG_DIR',
    type: 'string',
    default: '',
    description: 'A fő channels-agent explicit CLAUDE_CONFIG_DIR-je (pl. ~/.claude-bot). Akkor kell, ha a botnak SAJÁT Claude-loginja van, külön a flottáétól: a MAIN_AGENT_ISOLATED_CONFIG erre nem alkalmas, mert az a fleet setup-tokenből hitelesít, tehát a flotta identitását adja a botnak (és token nélkül no-op, kivéve a plan-rotációt). Üresen, ha a MAIN_AGENT_ISOLATED_CONFIG ki van kapcsolva, a fő agent a közös ~/.claude-ot használja (alapértelmezés); bekapcsolva a plan- vagy az izolált channels-config könyvtár nyer. Ha a megadott könyvtár nem létezik, a beállítás no-op és figyelmeztetést logol. Elsőbbséget élvez a MAIN_AGENT_ISOLATED_CONFIG-gal szemben. A módosítás a channels session újraindításakor lép életbe.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'TELEGRAM_BOT_TOKEN',
    envOnly: true,
    type: 'string',
    default: '',
    description: 'A dashboard saját üzeneteihez használt bot token (BotFather-től). A telepítés .env fájljában állítható, újraindítás kell. A fő bot a tokenjét a ~/.claude/channels/telegram/.env fájlból olvassa, ezért mindkettőt módosítsd. A dashboard indításkor a .env fájlból olvassa; a felületen elmentett értéknek nincs hatása. Frozen boot-time konstansként olvasódik be (src/config.ts), így a módosítás csak a dashboard folyamatának újraindításakor lép életbe. secret:true -- a GET /api/settings a valódi érték helyett *** maszkot ad vissza, a POST /api/settings nem írja (400 not_supported), a *** visszaküldése no-op.',
    module: 'channels',
    secret: true,
    requiresRestart: true,
  },
  {
    key: 'ALLOWED_CHAT_ID',
    envOnly: true,
    type: 'string',
    default: '',
    description: 'Ide mennek a dashboard értesítései és próbái, és ez alatt listázódnak a memóriák. A telepítés .env fájljában állítható, újraindítás kell. Hogy ki írhat a botnak, azt a csatorna access.json allowFrom listája dönti el. A dashboard indításkor a .env fájlból olvassa; a felületen elmentett értéknek nincs hatása. Frozen boot-time konstansként olvasódik be (src/config.ts), így a módosítás csak a dashboard folyamatának újraindításakor lép életbe. secret:true -- a GET /api/settings a valódi érték helyett *** maszkot ad vissza, a POST /api/settings nem írja (400 not_supported), a *** visszaküldése no-op.',
    module: 'channels',
    secret: true,
    requiresRestart: true,
  },
  {
    key: 'CHANNEL_PROVIDER',
    envOnly: true,
    type: 'string',
    default: 'telegram',
    description: 'Melyik csatorna-szolgáltatót használja a fő agent (Telegram, Slack, Discord, Google Chat, Teams). A dashboard indításkor a .env fájlból olvassa, a felületen elmentett érték nincs hatással. A fő csatorna a channels session indulásakor olvassa a .env fájlt, ezért a módosítás annak újraindítása után él.',
    module: 'channels',
    secret: false,
    requiresRestart: true,
    valueSet: ['telegram', 'slack', 'discord', 'googlechat', 'teams'],
  },
  // --- System module ---
  {
    key: 'SCHEDULER_TZ',
    type: 'string',
    default: '',
    description: 'A telepítés időzónája (IANA, pl. Europe/Budapest). EGY zóna vezérli az ütemezést (cron) ÉS minden megjelenített időt (heartbeat, napi napló, memória-címkék). Üresen hagyva a gép saját időzónáját használja. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
    valueSet: ['Europe/London', 'Europe/Budapest', 'UTC', 'Europe/Dublin', 'Europe/Berlin', 'Europe/Bucharest', 'America/New_York'],
  },
  {
    key: 'OWNER_NAME',
    envOnly: true,
    type: 'string',
    default: 'Owner',
    description: 'A rendszer gazdájának neve. A heartbeat összefoglalókban és az automatikusan generált CLAUDE.md sablonokban jelenik meg. Üresen hagyva: "Owner".',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'BOT_NAME',
    envOnly: true,
    type: 'string',
    default: 'Marveen',
    description: 'A főágens megjelenített neve (pl. "Marveen"). Alapértelmezi a BRAND_NAME értékét is, ha az nincs külön beállítva.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'MAIN_AGENT_ID',
    envOnly: true,
    type: 'string',
    default: 'marveen',
    description: 'A fő agent kanonikus azonosítója (DB-sorok, tmux session-ek, launchd/systemd label-ek, API-routing). A telepítő a BOT_NAME-ből származtatja (NFKD + ASCII + kisbetűs kötőjelezés). A módosítás a szolgáltatás újraindításakor lép életbe -- élő átnevezés a meglévő session-eket/unit-okat NEM migrálja.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'WEB_PORT',
    envOnly: true,
    type: 'int',
    default: 3420,
    min: 1,
    max: 65535,
    description: 'A dashboard/API HTTP szerver portja. Indításkor a WEB_PORT környezeti változóból olvasódik, ennek hiányában a .env-ből. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'system',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'HEARTBEAT_INTERVAL_MS',
    type: 'int',
    default: 3600000,
    min: 300000,
    description: 'A heartbeat ellenőrzési ciklus időköze milliszekundumban. Alapértelmezetten 3 600 000 ms (1 óra). Minimum 300 000 ms (5 perc). Nincs hatása: az őt olvasó ütemező nincs elindítva.',
    module: 'heartbeat',
    secret: false,
    requiresRestart: true,
  },
  {
    key: 'KANBAN_LABEL_COLORS',
    type: 'string',
    default: '#3b82f6,#0ea5e9,#10b981,#14b8a6,#8b5cf6,#64748b',
    description: 'A kanban kártyák címkéihez elérhető HEX-színek vesszővel elválasztva. A dashboard ezeket kínálja választhatóként a szabad szöveges bevitel helyett.',
    module: 'kanban',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'ALERT_THRESHOLD_MS',
    type: 'int',
    default: 3600000,
    min: 60000,
    description: 'Mennyi ideig várhat egy sikertelen ütemezett feladat újrapróbálkozásra, mielőtt Telegram-értesítés megy ki. Alapértelmezetten 3 600 000 ms (1 óra). A próbálkozás az értesítés után is folytatódik.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'DEFAULT_REVERT_AFTER_MINUTES',
    type: 'int',
    default: 330,
    min: 10,
    description: 'Mennyi perccel az utolsó rate-limit esemény után álljon vissza az ágens az elsődleges modellre a modell-fallback mechanizmusban. Alapértelmezetten 330 perc (5,5 óra).',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'DEFAULT_AGENT_MODEL',
    type: 'string',
    default: DISTRIBUTION_DEFAULT_AGENT_MODEL,
    description: 'Az új ügynökök alapértelmezett modellje, egyben a háttér-worker sessionök modellje. Meglévő ügynökök NEM változnak: akinek az agent-config.json-jában konkrét modell van, az marad. A módosítás a szolgáltatás újraindításakor lép életbe.',
    module: 'agents',
    secret: false,
    requiresRestart: true,
    valueSet: [
      'claude-opus-5',
      'claude-sonnet-5',
      'claude-fable-5',
      'claude-haiku-4-5-20251001',
    ],
  },
  // --- Memory module ---
  {
    key: 'MEMORY_RERANK_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Cross-encoder reranker engedélyezése a vektoros memória-keresésnél (Xenova/ms-marco-MiniLM-L-6-v2, ~23 MB, ONNX q8). Kikapcsolt állapotban a keresés recency-súlyozott cosine/ANN sorrendet ad vissza. Bekapcsolva minden recall +100-300 ms-mal lassul és az első kérésnél a modell letöltődik.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_RERANK_MAX_LENGTH',
    type: 'int',
    default: 256,
    min: 64,
    max: 512,
    description: 'A cross-encoder rerank (query, memoria) párjainak tokenhatára. Kisebb érték gyorsabb rerank (a memóriák többsége rövid, a hosszú farok miatt a köteg szinte mindig 512 token széles), de a hosszú memóriák vége nem számít a rangsorba. 512 = a modell saját határa (a korábbi viselkedés). Csak MEMORY_RERANK_ENABLED=1 mellett számít.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_RERANK_CANDIDATE_FACTOR',
    type: 'int',
    default: 3,
    min: 1,
    max: 5,
    description: 'A rerankernek átadott jelöltek száma a kért találatszám (limit) hányszorosa, legfeljebb MEMORY_RERANK_MAX_CANDIDATES. A korábbi viselkedés: 5 (és 50 jelölt). Csak MEMORY_RERANK_ENABLED=1 mellett számít.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_RERANK_MAX_CANDIDATES',
    type: 'int',
    default: 20,
    min: 5,
    max: 50,
    description: 'A rerankernek átadott jelöltek felső határa (a rerank ideje a jelöltek számával lineárisan nő). Nem lehet kevesebb a kért találatszámnál. A korábbi viselkedés: 50. Csak MEMORY_RERANK_ENABLED=1 mellett számít.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'MEMORY_RERANK_BUDGET_MS',
    type: 'int',
    default: 3000,
    min: 500,
    max: 60000,
    description: 'Ennyi ideig várhat egy rerank a hívástól a válaszig (sorban állás és modellbetöltés is beleszámít). Túllépésnél a keresés a rerank nélküli (RRF) sorrendet adja vissza, és a GET /api/admin/rerank-stats számolja. Csak MEMORY_RERANK_ENABLED=1 mellett számít.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BACKUP_KEEP',
    type: 'int',
    default: 30,
    min: 10,
    max: 180,
    valueSet: ['10', '30', '60', '180'],
    description: 'Megtartott mentések száma (auto-prune határ). Régebbi archívumok automatikusan törlődnek. Az értékek 10/30/60/180 lehetnek.',
    module: 'backup',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_SIGNAL_A_MSG_HOURS',
    type: 'int',
    default: 2,
    min: 1,
    max: 24,
    description: 'Blackboard A-jel: ha az ágens ennyi órán belül küldött üzenetet, de a blackboard updated_at régebbi BB_SIGNAL_A_BB_HOURS-nál, a sor gyanús (frissíteni felejtett).',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_SIGNAL_A_BB_HOURS',
    type: 'int',
    default: 4,
    min: 1,
    max: 72,
    description: 'Blackboard A-jel: a blackboard-sor akkor számít "álló"-nak, ha updated_at ennyi óránál régebbi, miközben az ágens aktív volt üzenetküldésben.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_SIGNAL_B_ACTIVE_HOURS',
    type: 'int',
    default: 24,
    min: 1,
    max: 168,
    description: 'Blackboard B-jel: egy active sor ennyi óránál régebben változatlan -> valószínűleg elveszett a befejezés jele.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_STALE_ORCHESTRATOR_MIN',
    type: 'int',
    default: 120,
    min: 15,
    max: 480,
    description: 'Blackboard stale-határ (perc) az orchestrator tier ágenseinek. Fleet-koordinátor, hosszú sessions.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_STALE_INTERACTIVE_MIN',
    type: 'int',
    default: 90,
    min: 15,
    max: 480,
    description: 'Blackboard stale-határ (perc) az interactive tier ágenseinek. Többlépéses interaktív ágensek.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_STALE_SHORT_RUNNING_MIN',
    type: 'int',
    default: 30,
    min: 5,
    max: 60,
    description: 'Blackboard stale-határ (perc) a short-running tier ágenseinek. Heartbeat/ütemezett, percek alatt kész. Alapérték 30: a hosszabb ütemezett futások (15-20 perc) se minősüljenek elavultnak futás közben.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_STALE_DEFAULT_MIN',
    type: 'int',
    default: 60,
    min: 15,
    max: 480,
    description: 'Blackboard stale-határ (perc) ismeretlen (default) tier ágenseinek. Konzervatív fallback.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'BB_STALE_ASSIGNED_MIN',
    type: 'int',
    default: 120,
    min: 15,
    max: 480,
    description: 'Blackboard stale-határ (perc) az "assigned" (delegált, de még el nem kezdett) soroknak. Nem tier-alapú -- egy fel nem vett feladatnak nincs tier-je.',
    module: 'blackboard',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'WORKSPACE_DOCS_TTL_DAYS',
    type: 'int',
    default: 14,
    min: 1,
    max: 180,
    description: 'Munkadokumentum (workspace_docs) lejárati ideje napokban -- csak lezárt (vagy task nélküli) dokumentumokra vonatkozik, bináris tartalom kivétel.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'WORKSPACE_DOC_RECALL_DEFAULT',
    type: 'boolean',
    default: '1',
    description: 'GET /api/memories?q=... alapból (opt-in include_docs=1 nélkül is) visszaadja a munkadokumentumokat (workspace_docs) is a memóriák mellett. Kikapcsolva a régi, csak explicit include_docs=1-nél bővülő viselkedés marad; egy hívás include_docs=0-val mindig kizárja őket, függetlenül ettől a beállítástól.',
    module: 'memory',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'CLAUDE_UPDATE_AUTO_RESTART',
    type: 'boolean',
    default: '1',
    description: 'A heti Claude Code frissítés (claude-update feladat) után a már futó sessionök automatikus újraindítása: csak idle sessionöket, egyenként, lépcsőzve, a fő-agenst utoljára indítja újra (a sub-agentek --continue-val, a fő-agens friss beszélgetéssel). Kikapcsolva a frissítés megtörténik, de a futó sessionök a régi verzión maradnak a következő kézi vagy ütemezett újraindításig; a Frissítések nézet jelzi a függőben levő újraindítást.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'RBAC_MODE',
    type: 'string',
    default: 'enforce',
    valueSet: ['enforce', 'shadow'],
    description: 'Az RBAC kapu módja. enforce = a kapu elutasítja a jogosulatlan kéréseket (alapértelmezés). shadow = a kapu csak naplózza, mit utasítana el (rbac_shadow_log), de mindent átenged: védelem-vesztés, csak megfigyelési időszakra. Újraindítás nélkül, legfeljebb 5 másodpercen belül érvényes. A szigorítás (shadow -> enforce) bármely admin hívónak engedett; a lazítás (enforce -> shadow) csak bejelentkezett, globális admin emberi munkamenetnek (token, a főágens és az operátor tokenje sem), és csak bekapcsolt APPROVAL_HUMAN_ONLY_ENFORCE mellett (különben 403 human_only_enforce_required), és csak akkor lép életbe, ha a config_change_log utolsó RBAC_MODE sora is shadow. Elgépelés, üres vagy ismeretlen érték, olvasási hiba: enforce. A környezet RBAC_MODE=enforce értéke mindig felülírja az itteni shadow-t (vészfék).',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'SENDER_ROUTING_MODE',
    type: 'string',
    default: 'audit',
    valueSet: ['audit', 'enforce'],
    description: 'A küldő-szerep szerinti címzett-szabály módja (ki kinek írhat). audit = a szabály csak naplózza a döntést (sender_route_checked), minden üzenet a mostani úton megy (alapértelmezés). enforce = a tiltott küldő-címzett pár a POST /api/messages-en 403, a kézbesítéskor pedig refused. Ismeretlen érték audit. Újraindítás nélkül érvényes (minden kérésnél / router tickben újraolvasva). Az enforce bekapcsolása külön döntés a 7 napos audit-adat alapján.',
    module: 'system',
    secret: false,
    requiresRestart: false,
  },
  // --- Observability module (OTel push exporter, #800/#802) ---
  {
    key: 'OTEL_EXPORT_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'OTLP push exportőr be/ki. Bekapcsolva a 30 másodperces háttérciklus lezárt trace-eket (otel_spans) és token-usage metrikát (gen_ai.client.token.usage) küld az alábbi OTLP endpointra. A ciklus minden lefutáskor újraolvassa ezt a beállítást -- nem igényel újraindítást.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_EXPORTER_OTLP_ENDPOINT',
    type: 'string',
    default: '',
    description: 'OTLP/HTTP collector bázis-URL (pl. http://localhost:4318 vagy https://collector.example), amire a trace-ek a /v1/traces, a metrikák a /v1/metrics útvonalon mennek ki (OTLP/HTTP JSON; nincs gRPC és nincs protokoll-választó). http(s) lehet, hitelesítő adat nem lehet az URL-ben. Üresen hagyva a push exportőr nem küld semmit még bekapcsolt állapotban sem. Ha az OTEL_EXPORTER_OTLP_HEADERS a .env-ben be van állítva, az endpoint is a .env-ből jön, és az itt (a beállítások táblában) megadott érték nem számít; az írás ilyenkor is bekerül a config_change_log-ba.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_EXPORTER_OTLP_HEADERS',
    type: 'string',
    default: '',
    description: 'Extra HTTP fejlécek az OTLP exportnál (tipikusan hitelesítés), az OTel szabványos formátumában: név1=érték1,név2=érték2, az értékek százalék-kódolva (pl. Authorization=Bearer%20abc). Csak a .env-ből olvasódik (a beállítások táblából soha), ciklusonként újra, újraindítás nélkül. Amíg be van állítva, az OTEL_EXPORTER_OTLP_ENDPOINT-ot is a .env-ből olvassa (a dashboardon megadott érték nem számít), hogy a fejléc hitelesítő adata ne mehessen más hostra egy átírt endpointtal; ha a fejléc .env-ben van, de az endpoint nincs, nem exportál. secret:true -- a GET /api/settings nem adja vissza, a POST /api/settings elutasítja (envOnly, admin is csak a .env fájlban állíthatja), mert a fejléc tokent hordoz, és a beállítások táblából úgysem olvasná ki senki. A fejlécek csak https-en, vagy privát hálózaton lévő http endpointra mennek ki: nyilvános hostra sima http-n az export le van tiltva. A Content-Type és a hosztfejlécek nem felülírhatók.',
    module: 'observability',
    secret: true,
    envOnly: true,
    requiresRestart: false,
  },
  {
    key: 'OTEL_SERVICE_NAME',
    type: 'string',
    default: 'marveen',
    description: 'OTLP resource service.namespace attribútum értéke (a service.name per-ágens marad, pl. marveen-agent-zack). Több Marveen-telepítés megkülönböztetésére a közös collectoron.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_EXPORT_INPUT_SUMMARY',
    type: 'boolean',
    default: '0',
    description: 'Az OTLP trace-ekhez a tool-hívások input_summary attribútuma is kimegy (Bash parancs eleje, fájlútvonal, URL, keresőkifejezés). Alapból KI: a hook redakciója heurisztika, a tartalom nem hagyhatja el a gépet. Bekapcsolva is csak a rövidített (120 karakter), a felismert hitelesítő adatoktól (URL-ben, curl -u, Authorization/Bearer, password=/token= értékadás; heurisztika, nem garancia) és a home-útvonaltól megtisztított változat megy. Az exportőr egyébként attribútum-allowlistet használ: minden más, nem ismert attribútumkulcs eldobódik.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_EXPORT_LOGS',
    type: 'boolean',
    default: '0',
    description: 'Az OTLP exportőr az audit-táblák sorait OTLP naplóként is elküldi a /v1/logs útvonalra (jóváhagyás-események, RBAC elutasítások és would-deny döntések, beállítás-módosítások, ágens-audit, hook-elutasítások, blackboard-előzmények, kanban-kártya események). Alapból KI, és az OTEL_EXPORT_ENABLED-del együtt kell (mindkettő be kell legyen). Csak azonosítók és számok mennek ki: az esemény neve, döntés, szerep, jog, beállításkulcs, entitás, művelet. Tartalom soha: a beállítások régi/új értéke, az audit-részletek, a kérés útvonala és a hivatkozások nem olvasódnak ki az adatbázisból. A jóváhagyás, RBAC, beállítás, ágens-audit és kanban sorokban minden szereplő (felhasználó, token, eszköz, ágens) helyett egy telepítésenkénti sóval képzett HMAC-ből vett álnév (marveen.actor.hash) megy; a hook-elutasítás és a blackboard sorokban az ágens neve nyíltan szerepel. Bekapcsoláskor nem játssza vissza a múltat: az első futás a táblák aktuális vége után kezd. Az RBAC engedélyezett (permitted) sorai nem mennek ki.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'OTEL_EXPORT_APP_LOGS',
    type: 'boolean',
    default: '0',
    description: 'Az OTLP exportőr a dashboard saját naplósoraiból a warn és efölötti szintűeket is elküldi a /v1/logs útvonalra (alkalmazás-naplók). Alapból KI, az OTEL_EXPORT_ENABLED-del együtt kell, és külön kapcsoló az OTEL_EXPORT_LOGS-tól (audit-események), mert ez másféle adat. Soronként csak az üzenet SABLONJA megy ki (a pino formátum-argumentumai és a kötött mezők, vagyis a hívás adatai soha nem olvasódnak), a hitelesítő adatoktól, a home-útvonaltól, e-mail-címektől, útvonalaktól és hosszú azonosítóktól megtisztítva és 160 karakterre vágva, plusz egy hiba osztályneve és kódja. Heurisztika, nem garancia: a szövegbe magába sütött érték (sablon-literál) az egyetlen, amit a tisztítás nem ismer fel. Azonos sorok egy rekordba olvadnak számlálóval, a puffer 500 különböző sort tart (a régebbieket eldobja, a darabszámot a marveen.log.dropped számolja), újraindításkor elvész. Az exportőr saját sorai nem kerülnek bele.',
    module: 'observability',
    secret: false,
    requiresRestart: false,
  },
  // --- Claude plans module (PR2b/PR2c) ---
  // Gates BOTH POST /api/claude-plans/rotate (returns 409 while off) and the
  // heartbeat script's decision to call it (scripts/claude-plan-rotate-check.ts)
  // -- see docs/superpowers/specs/2026-09-11-claude-key-rotation-design.md
  // sections 6-7. Default OFF: staging verification (live session-restart,
  // the riskiest part of this feature) happens before an operator ever flips
  // this to '1'.
  {
    key: 'CLAUDE_ROTATION_ENABLED',
    type: 'boolean',
    default: '0',
    description: 'Automata Claude-kulcs rotáció: ha a fő agent aktív előfizetése kifogy, automatikusan váltson egy másik regisztrált planre. Előfeltétel: MAIN_AGENT_ISOLATED_CONFIG=1 és legalább 2 regisztrált plan a claude-plans.json-ban. A váltás a fő agent session-jének újraindításával jár.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'CLAUDE_ROTATION_MODE',
    type: 'string',
    default: 'observe',
    valueSet: ['off', 'observe', 'act'],
    description: 'A háttér plan-rotáció monitor módja. off = nem is mér. observe = mér, osztályoz és naplózza, mit váltana, de a flottához nem nyúl (alapértelmezés). act = a váltást el is végzi, ami a fő agent session újraindításával jár (előfeltétel még a CLAUDE_ROTATION_ENABLED=1). Minden írás csak bejelentkezett, globális admin emberi munkamenetből megy (token, a főágens és az operátor tokenje sem, off-ra és observe-ra váltáshoz sem), az act ráadásul csak bekapcsolt APPROVAL_HUMAN_ONLY_ENFORCE mellett. A monitor csak a system_config sort olvassa, ha a change journal utolsó sora ugyanezt mondja; az env-fájl értéke, a kézzel írt vagy fájlból átemelt sor, az elgépelés és az olvasási hiba mind observe. Ha a megszakító (3 váltás 6 órán belül) lekapcsolt, a mód bármilyen emberi újraírása visszakapcsolja.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
  {
    key: 'PLAN_STALE_MIN',
    type: 'int',
    default: 90,
    min: 15,
    max: 1440,
    description: 'agent_active_plans (#886) stale-határ percben: ennyi ideig frissítetlen last_heartbeat után a plan-sweeper törli az ágens plan-kötését. A blackboard sweeper 5 percenként fut, 90 perc ~18 kihagyott ciklus -- csak valóban holt ágenseknél aktiválódik.',
    module: 'claude-plans',
    secret: false,
    requiresRestart: false,
  },
]

export function getSettingDefinition(key: string): SettingDefinition | undefined {
  return SETTINGS_REGISTRY.find((s) => s.key === key)
}

export function listSettingModules(): string[] {
  return [...new Set(SETTINGS_REGISTRY.map((s) => s.module))]
}

export interface SettingValidationResult {
  ok: boolean
  error?: string
  hint?: string
  /** Normalised value (e.g. parsed int) to persist when ok === true. */
  value?: string | number
}

// Pure validation against a single registry entry. No I/O, no DB -- callers
// (the /api/settings route, tests) decide what happens with the result.
export function validateSettingValue(def: SettingDefinition, raw: unknown): SettingValidationResult {
  if (def.valueSet && def.valueSet.length > 0) {
    const str = String(raw)
    if (!def.valueSet.includes(str)) {
      return { ok: false, error: 'invalid_value', hint: `Érvénytelen érték. Megengedett: ${def.valueSet.join(', ')}` }
    }
    return { ok: true, value: str }
  }

  if (def.type === 'boolean') {
    // Normalise any of true/false, 1/0, "1"/"0", "true"/"false" to the
    // canonical "1"/"0" string so it round-trips through .env and the bash
    // launcher (which compares against "1") identically.
    const s = String(raw).trim().toLowerCase()
    if (raw === true || s === '1' || s === 'true') return { ok: true, value: '1' }
    if (raw === false || s === '0' || s === 'false' || s === '') return { ok: true, value: '0' }
    return { ok: false, error: 'invalid_value', hint: 'Logikai érték szükséges (be/ki).' }
  }

  if (def.type === 'int') {
    const n = typeof raw === 'number' ? raw : parseInt(String(raw), 10)
    if (!Number.isInteger(n)) return { ok: false, error: 'invalid_value', hint: 'Egész szám szükséges.' }
    if (def.min !== undefined && n < def.min) return { ok: false, error: 'invalid_value', hint: `Az érték legalább ${def.min} lehet.` }
    if (def.max !== undefined && n > def.max) return { ok: false, error: 'invalid_value', hint: `Az érték legfeljebb ${def.max} lehet.` }
    return { ok: true, value: n }
  }

  if (def.type === 'color') {
    const str = String(raw)
    if (!HEX_COLOR_RE.test(str)) return { ok: false, error: 'invalid_value', hint: 'Érvénytelen szín (várható formátum: #rrggbb).' }
    return { ok: true, value: str }
  }

  // 'string'
  return { ok: true, value: String(raw) }
}
