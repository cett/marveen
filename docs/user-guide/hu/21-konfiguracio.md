# 21 - Konfiguráció

## Áttekintés

A rendszer konfigurációja három rétegen alapul. Az első alkalmazott érték nyer:

1. **`system_config` adatbázis** -- a dashboard Beállítások oldalán szerkeszthető; minden indításkor betöltődik
2. **`/run/secrets/<KULCS>`** -- Docker/Kubernetes secret-mount (ha jelen van)
3. **`.env` fájl** -- az install könyvtárban, kézzel szerkeszthető

Ez azt jelenti, hogy a dashboard-on beállított értéket a `.env` nem írja felül -- az adatbázis mindig prioritást élvez, a beállítási rétegen át olvasott kulcsoknál. Néhány kulcsot csak a `.env` fájl vagy a folyamat környezete ad, ezeknél a dashboard-on beállított érték nincs hatással; a listájuk a **Dashboardot figyelmen kívül hagyó kulcsok** szakaszban van.

## Az .env fájl

Az `.env` fájl az install könyvtárban él, és `0600` jogosultsággal rendelkezik (csak a tulajdonos olvashatja). Sablonból generálódik (`.env.example`), a telepítő tölti ki az alapértékeket.

### Kötelező mezők

```ini
# A csatorna típusa: telegram | slack | discord
CHANNEL_PROVIDER=telegram

# Bot-azonosítás (csatornánként eltérő -- lásd 24 Csatornák)
TELEGRAM_BOT_TOKEN=...
# SLACK_BOT_TOKEN=...
# SLACK_APP_TOKEN=...
# DISCORD_BOT_TOKEN=...

# A tulajdonos neve (az ágens erre hivatkozik)
OWNER_NAME=Your Name

# Párosított Telegram chat ID (automatikusan kitöltődik az első párosításkor)
ALLOWED_CHAT_ID=0
```

### Ágens-azonosítás

```ini
# Az ágens megjelenítési neve
BOT_NAME=Fleetward

# A rendszer neve a dashboardon (alapértelmezés: BOT_NAME)
# BRAND_NAME=AcmeAI

# Belső ágens-azonosító: tmux session neve, adatbázis agent_id, API routing
# Friss telepítés a BOT_NAME-ből képezi (ASCII slug); a telepítő későbbi futása
# megtartja, akkor is, ha a BOT_NAME változik
# MAIN_AGENT_ID=marveen

# OS-service-name (launchd com.<id>.* / systemd <id>-*)
# Alapértelmezés: MAIN_AGENT_ID
# SERVICE_ID=marveen
```

### Claude hitelesítés

A rendszer öt helyen keresi a hitelesítést, ebben a sorrendben (az első találat érvényes):

1. `CLAUDE_CODE_OAUTH_TOKEN` az `.env`-ben
2. `ANTHROPIC_API_KEY` az `.env`-ben
3. `~/.claude/.credentials.json` (interaktív login, Linux)
4. `store/.claude-oauth-token` (onboarding wizard)
5. macOS Keychain (interaktív login, macOS)

```ini
# OAuth token -- Pro/Max előfizetéssel: claude setup-token
# CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-...

# Alternatíva: API kulcs (Anthropic Console, pay-as-you-go)
# ANTHROPIC_API_KEY=sk-ant-...
```

> Ha a hitelesítés hiányzik, a háttérszolgáltatások nem indulnak el. Utólagos beállítás: `bash scripts/auth.sh`

### Hálózat és dashboard

```ini
# Dashboard portja (alapértelmezés: 3420)
# WEB_PORT=3420

# Dashboard hálózati interfész
# 127.0.0.1 = csak helyi gép (alapértelmezés; üres érték ugyanez)
# 0.0.0.0  = hálózatról is elérhető (DASHBOARD_TOKEN-t KÖTELEZŐ beállítani!)
# WEB_HOST=127.0.0.1

# Platform override (ha az auto-detect nem megfelelő)
# Lehetséges értékek: macos | linux-server | linux-gui
# A szolgáltatás környezetébe kell (launchd plist / systemd unit), nem a .env-be: a folyamat a .env-et nem tölti be.
# MARVEEN_ENV=linux-server
```

### Modell és AI

```ini
# A főágens csatorna-munkamenetének modellje
# Ha nincs megadva: a .claude/settings.json .model értéke az alap
# MAIN_AGENT_MODEL=claude-opus-5

# Ollama URL (szemantikus kereséshez)
# OLLAMA_URL=http://localhost:11434

# Időzóna (IANA tz, pl. Europe/Budapest)
# Ha nincs megadva: az OS időzónája
# SCHEDULER_TZ=Europe/Budapest
```

### Egyéb opcionális mezők

```ini
# Tulajdonos e-mail cím (ágensek <OWNER_EMAIL> placeholderben használják)
# OWNER_EMAIL=your.email@example.com

# A rendszer kódja nem olvassa
# GOOGLE_API_KEY=...

# Artifact HMAC kulcs (opcionális, külön rotálható a dashboard Bearer tokentől)
# Csak a szolgáltatás környezetéből olvasódik (launchd plist / systemd unit), nem a .env-ből.
# ARTIFACT_HMAC_SECRET=

# Automatikus frissítés (alapértelmezés: 0 = kikapcsolva)
# AUTO_UPDATE_ENABLED=0

# Külső rendszerek (nem flotta-ágensek), amelyek üzenhetnek a POST /api/messages-en
# SYSTEM_SENDER_IDS=cortex

# SQL skill-rendszer fájl-regenerálás (alapértelmezés: bekapcsolva; 0/false/off/no kikapcsolja)
# SKILL_SQL_REGEN=0

# A tenant-skillek generált másolata az ágensek saját skills könyvtárában (alapérték: single)
#   single = csak a PONTOSAN EGY tenantnál engedélyezett ágensek; off = a tenant-skillek csak DB-ben élnek.
#   A több tenant között megosztott ágens soha nem kap másolatot. A korábbi `all` érték megszűnt:
#   single-ként értelmeződik, és induláskor figyelmeztetést ír.
# TENANT_SKILL_FILES=single

# Használat-kori tenant-kontextus (alapérték: 43200 = 12 óra, 0 = nincs korhatár). Csak a szolgáltatás környezetéből olvasódik, nem a .env-ből.
#   Az ágens promptonként rögzített tenant-kontextusa ennyi ideig érvényes a skill-kapu számára; utána a
#   tenant-skillek tiltottak, amíg a következő prompt újra nem oldja a forrást. Nem a kötések cache-e:
#   kötés módosítása/törlése, az ágens vagy a tenant letiltása, a tenant főágensének cseréje azonnal
#   törli az érintett kontextust.
# TENANT_CONTEXT_MAX_AGE_SECONDS=43200
```

## Megosztott ágensek és tenant-skillek

Az egynél több tenantnál engedélyezett ágens (**megosztott** ágens) mindegyik tenant kéréseit egyetlen skills
könyvtárból szolgálja ki. A tenant A skilljének fájlmásolata (a `SKILL.md` és a kísérő scriptek) abban a
könyvtárban olvasható és futtatható lenne akkor is, amikor az ágens a tenant B-nek válaszol, ezért a szabály:

- **A megosztott ágens soha nem kap fájlmásolatot tenant-skillről. A tenant-skillek nála csak DB-ben élnek.**
  Ez minden író útvonalra áll: az élő skill-szerkesztésre, az induláskori regenre és az ágens-indításkori
  generálásra. A fleet-skillekre (`tenant_id='fleet'`) nem vonatkozik.
- A `TENANT_SKILL_FILES=single` (alapérték) csak a pontosan egy tenantnál engedélyezett ágensekhez másol;
  az `off` senkihez. A korábbi `all` érték, amely a megosztott ágensekhez is másolt, megszűnt:
  `single`-ként értelmeződik, és induláskor figyelmeztetést ír.
- Az elérhetőség-változtatás (`PUT /api/admin/agent-availability`) az ágens **minden tenantjának** fájljait
  egyezteti, nem csak a módosítottét: egy egy-tenantos ágens második tenantra engedélyezése megosztottá teszi, és
  leveszi róla az első tenant generált másolatát; egy tenant letiltása visszaváltoztathatja egy-tenantossá, ekkor
  a megmaradó tenant másolatai íródnak. A kézzel szerkesztett `SKILL.md` megmarad (csak a generált kísérő fájlok
  törlődnek).

### Elfogadott kockázat

A DB-only fájlszintű garancia, nem teljes izoláció. A tulajdonos 2026-10-03-án a következőket elfogadta:

- A megosztott ágens a fleet bearer tokent használja, amely `admin` szerepre oldódik, így a `/api/skills/sql/*`
  végponton át bármely tenant skill-sorát továbbra is olvashatja. Hogy a B tenant skillje ne kerüljön az A tenant
  válaszaiba, azt a használat-kori tenant-kontextus és a `tenant-skill-gate.py` tartja: ez a `Skill` eszközt és a
  tenant-skill könyvtárba mutató fájlhozzáférést fedi, a shellből a dashboard API-ra küldött `curl`-t nem.
- A kapu shell-oldala best effort (egy parancs közvetve is felépíthet útvonalat).
- Az ágens saját skills könyvtárában kézzel létrehozott skill minden tenant számára látható, amelyet az ágens
  kiszolgál; a generált másolatokra szóló szabály a kézi fájlokra nem vonatkozik.

Akkor érdemes újranyitni, ha az ágensek tenantonkénti hitelesítő adatot kapnak, mert az a skill API-t tenant-tudatossá tenné számukra.

## Autonómia-konfiguráció

Az autonómia-kategóriák szabályozzák, hogy az ágensek milyen mértékben cselekedhetnek emberi jóváhagyás nélkül. Az adatok az `autonomy_categories` DB táblában élnek (nem egy szerkeszthető JSON fájlban) -- a szintet a **dashboard Beállítások > Autonómia** oldalán állítod, vagy a `POST /api/autonomy` végponton. A szint emeléséhez (több szabadság az ágenseknek) a dashboardra bejelentkezett ember kell: egy admin token `403`-at kap `code: human_session_required` kóddal. A szint csökkentése és az azonos szint beállítása tokennel is megy. Minden szintváltozás audit bejegyzést ír (ki, a régi és az új szint). Ugyanez a szabály a flotta-importra is (`POST /api/fleet/import?apply=true`): az az import, amely szintet vagy maximumot emel, kategóriát old fel, vagy 1-nél magasabb szinttel új kategóriát vesz fel, dashboard-sessiont kér, és az import minden autonómia-sorát előbb ellenőrzi.

### Szintek

| Szint | Viselkedés |
|-------|-----------|
| 1 | Csak jelez -- elvégzi a műveletet, de előtte értesítést küld |
| 2 | Jóváhagyást kér -- vár az emberi döntésre, mielőtt cselekszik |
| 3 | Autonóm -- elvégzi, majd utólag jelenti |

### Kategóriák

Egy kategória mezői (a `GET /api/autonomy` válasz `categories` tömbjének elemei):

```json
{
  "key": "email_send",
  "label": "Email küldés / válasz",
  "level": 1,
  "locked": false,
  "maxLevel": 2
}
```

- `locked: true` -- a szint nem emelhető (biztonsági korlát)
- `maxLevel` -- a maximálisan beállítható szint
- `timeout_minutes` -- a jóváhagyás-kérés lejárata percben; a `GET /api/autonomy` válaszban `timeoutMinutes`. A 0067-es migráció 60 percre állítja minden olyan kategóriánál, amely jóváhagyást kérhet (`maxLevel` legalább 2) és még nem volt értéke; a már beállított érték megmarad, a zárolt (level 1) kategóriák NULL-on maradnak, náluk nem keletkezik kérés. A NULL nem "korlátlan", hanem a 24 órás plafont jelenti (1440 perc)

**Jóváhagyás-lejárat.**
- Minden új kérés kap `timeout_at`-ot: a kategória értékét, vagy a 24 órás plafont, ha a kategória ismeretlen (például `github_pr`) vagy az értéke NULL.
- A `POST /api/approvals` törzsének `timeout_seconds` mezője (amelyet az ágens-sablon és a flotta promptjai mindig is küldtek) csak rövidíthet a fenti értéken, nem hosszabbíthat. A hiányzó, nulla, negatív vagy nem szám értéket a szerver figyelmen kívül hagyja.
- A lejárt kérésre a `PATCH /api/approvals/<id>` 409-et ad (`Approval has expired`), akkor is, ha a söprés (60 másodpercenként fut) még nem jelölte `timeout`-nak; magának a `timeout` státusznak a rögzítése megengedett. A söprés `resolved_by = system:timeout` értéket ír, így a lejárat megkülönböztethető az emberi elutasítástól. Lejáratkor nem megy Telegram-értesítés, csak az eddig is írt összesített audit bejegyzés készül.
- A migráció a `timeout_at` nélküli, még függő kérésnek is ad határidőt: `requested_at` + 60 perc.
- A `POST /api/autonomy` a `level` mellett (vagy helyett) `timeout_minutes`-t is fogad: 1 és 10080 közötti egész szám, vagy `null` (a 24 órás plafon). Csak admin (más 403-at kap), írás előtt validált, és minden módosítás audit bejegyzést ír a régi és az új értékkel. Dashboard-mező hozzá egyelőre nincs.

Az ágensek (a CLAUDE.md-instrukció szerint) a `GET /api/autonomy`-t hívják egy kategória aktuális szintjének lekérdezéséhez, nem fájlt olvasnak -- ha a dashboard nem elérhető, a biztonságos alapállapot level 1 (csak jelez).

## Csak-ember jóváhagyások

Egyes jóváhagyási kérést nem dönthet el sem ágens, sem token, csak ember. Ilyen a `email_send` és az `email_standing_recipient` kategória (a kódban rögzített: egyetlen API-hívás sem veszi le), továbbá minden kategória, amit egy admin a `POST /api/autonomy` hívással és `"human_only": true` értékkel megjelöl (a `GET /api/autonomy` `humanOnly`-ként mutatja; visszakapcsolni csak admin session tudja, beépített kategóriánál soha).

**A kapcsoló.** `APPROVAL_HUMAN_ONLY_ENFORCE=1` a dashboard `.env` fájljában, indításkor egyszer olvasódik (módosításhoz újraindítás kell; az API nem tudja állítani). Kikapcsolva (ez az alap) a régi működés marad: a fő agent továbbítja a kérést a tulajdonosnak, és a saját tokenjével zárja le, az alábbiak nem történnek meg, a jóváhagyási napló pedig csak azt rögzíti, mit utasítottak volna vissza.

**Bekapcsolva:**
- A human-only kategóriájú `POST /api/approvals` egy csatornaüzenetet küld a tulajdonosnak: a kérő, a kategória, a lejárat Europe/Budapest időben, az action első 300 karaktere, és a Jóváhagyások oldal címe: `http://<WEB_HOST, különben 127.0.0.1>:<WEB_PORT>/#approvals`. A link csak azon a gépen nyílik meg, ahol a dashboard fut (telefonról nem), és nem hordoz tokent vagy kódot. Az üzenettel nem lehet dönteni: nincs visszagépelhető szó, nincs gomb.
- A fő agent `[APPROVAL_REQUEST][HUMAN_ONLY]` üzenetet kap (nem továbbítja, nem PATCH-eli), és ha a csatornaüzenet nem ment ki, `[OWNER_UNREACHED]` üzenetet is (ilyenkor a saját csatornáján szól a tulajdonosnak; a kérés mindkét esetben létrejön, és egy `owner_unreached` sor kerül az `approval_events`-be). A kérő `[APPROVAL_RESOLVED] id=<id> status=<status> via=<via>` üzenetet kap, ha a kérés el lett döntve; a lejáratról nem értesül (a `GET /api/approvals/<id>`-t olvassa).
- A döntést kizárólag felhasználónévvel és jelszóval bejelentkezett ember hozhatja meg a dashboardon, globális adminként (role `admin`, tenant nélkül). Minden token (a fő agenté, az operátoré, a megosztott, a böngésző-token, egy fleet agenté), minden eszközkulcs és minden más session `403`-at kap `human_only_category` kóddal, bármilyen `status`-szal próbálja. Bejelentkezés után a `GET /api/auth/status` a döntésre képes loginnál `"method":"session"`, `"role":"admin"`, `"tenant_id":null` értéket mutat.
- Engedélyezett dashboard-felhasználó mellett a felhasználók kezelése (`POST /api/auth/users`, `/api/admin/users`, a bearer break-glass jelszó-reset) is csak bejelentkezett globális adminnak szól (mindenki másnak `403` `human_session_required`), így az ágens nem tud olyan sessiont gyártani, amilyen a döntéshez kellene. A kapcsolótól függetlenül: az első felhasználót token nem hozhatja létre (`403` `first_user_cli_only`, csak `npm run dashboard-user -- add`), és ágens-azonosságot hordozó token (a főágensé is) nem kezel felhasználót (`403` `agent_token_forbidden`). A teljes tiltás bekapcsolt `APPROVAL_HUMAN_ONLY_ENFORCE` mellett érvényes. A hitelesítő kiadása (az `/api/admin/tokens` létrehozása és rotálása, `POST /api/admin/browser-enroll-codes`, `/api/auth/device-keys` és a Bridge-párosítás) szűkebb: csak az ágens hívótól tagadja meg (ugyanaz a `403`), vagyis a `fleet_agent` tokentől, minden ágens-azonosságot hordozó tokentől (a főágenséig bezárólag), az eszközkulcstól és a föderációs társtól. Az operátor tokenje, a többi admin token és minden bejelentkezett munkamenet átmegy. A pontos lista a CHANGELOG-ban.

**Vészfék.** Töröld a kapcsolót vagy állítsd `0`-ra, és indítsd újra a dashboardot: a régi működés tér vissza. Az advisory mód nem ugyanaz a biztonság: a relé újra nyitott.

**Ha ki vagy jelentkezve** (elfelejtett jelszó, lejárt session, törölt cookie): a human-only kérések megválaszolatlanul lejárnak, amíg nem jelentkezel be. Futtasd a gépen: `npm run dashboard-user -- reset-password <user>` (interaktív; az ágens sosem látja a jelszót). Az `npm run dashboard-url` linkje tokent ad a böngészőnek, amivel minden elérhető, kivéve a human-only jóváhagyás eldöntését.

A fő agent `approval-request-handling` skillje és minden ágens CLAUDE.md-jében a generált autonómia-blokk ugyanezeket a szabályokat adja az ágenseknek.

### Email-jóváhagyás: egy levél, egy jóváhagyás

email_send jóváhagyási kérést csak a főágens nyithat, sub-ágens 403. A kérés a pontos levelet hordozza JSON borítékként (`action_payload`); a szerver lehasheli (a kanonikus alak sha256-ja), maga írja a leírást, amit a tulajdonos olvas, az ágens által írtat figyelmen kívül hagyja. Az ember jóváhagyása így csak arra a levélre szól, egyszer használható fel, és csak a döntés utáni ablakon belül. Az ágens a saját tokenjével használja fel: `POST /api/approvals/claim` (a levél hash-e alapján) vagy `POST /api/approvals/<id>/consume`; a parancssoros alakja a `scripts/approval-consume.py` (0-s kilépési kód csak akkor, ha a szerver 200-at válaszolt, 3 az elutasítás, 4 az ismeretlen id, 2 minden más).

- `APPROVAL_CONSUME_WINDOW_S` a dashboard `.env` fájljában: a döntés után mennyi ideig használható fel a jóváhagyás, másodpercben. Alapértelmezetten `1800` (30 perc). A 60 alatti érték 60-ra, a 86400 feletti 86400-ra húzódik; az üres vagy nem egész szám az alapérték. Indításkor egyszer olvasódik (módosításhoz újraindítás kell). A claim és a consume válasza, valamint a jóváhagyások listája `window_s` néven visszaadja; a dashboard a nála régebbi, jóváhagyott, de fel nem használt kérést `Lejárt (ablak)` jelvénnyel jelöli.
- A jóváhagyás csak akkor használható fel, ha ember döntött róla dashboard-sessionben, az `APPROVAL_HUMAN_ONLY_ENFORCE` értékétől függetlenül: a token döntése `not_human_decided`, és nem használható fel. A `GET /api/autonomy` az `approvalHumanOnlyEnforce` mezővel megmutatja, hogy az emberi döntés szabálya köt-e ezen a szerveren.
- Az `email_send` a 2-es autonómia-szinten marad (jóváhagyás szükséges). A tervezett küldési kapuval az 1-es szint kemény tiltás lesz, nem csak jelzés.

**Mi van meg és mi nincs.** A fenti API (kérés, hash-kötés, claim és consume, a napló a `GET /api/approvals/<id>/events` címen) megvan. Megvannak az ezt használó scriptek is: a küldési kapu `scripts/hooks/email-approval-gate.py` (PreToolUse hook, amely a főágens levélküldő eszközeit és a felismert Bash levélparancsokat megállítja, amíg pontosan arra a levélre szóló jóváhagyást fel nem használták), a hivatalos küldő `scripts/gmail-send.py` (sima szöveges levelek; a kapu foglalja le a jóváhagyást, amikor átengedi a hívást, a küldő átveszi ezt a foglalást és közvetlenül a Gmail hívása előtt lepecsételi a felhasználást, így egy jóváhagyás egy levél, és a pecsét után elbukó küldéshez új jóváhagyás kell; kapu nélkül, pl. ütemezett futásnál, a küldő egy lépésben foglal és pecsétel; a mellékleteket újraellenőrzi a hash ellen) és az aláíró kulcs olvasásvédő hookja, a `scripts/hooks/secret-read-gate.py`. A claim és a consume `200` válasza alá van írva (HMAC-SHA256, a kulcs a `store/.claim-signing-key`, amelyet a dashboard hoz létre 0600 móddal); a kapu és a küldő az aláíratlan vagy rosszul aláírt választ elutasítja, így egy figyelő, amely csak visszatükrözi a kérést, nem adhatja ki magát dashboardnak. A hivatalos küldő a `GMAIL_CRED_DIR` és `GMAIL_SEND_API_BASE` értéket csak a telepítés `.env` fájljából veszi. A küldési kaput és az olvasásvédő hookot a repó `.claude/settings.json` fájlja köti be a főágensre; egy már futó session csak újraindítás után veszi fel. Bekötve a felismert küldési utakon a jóváhagyás kikényszerített. A határokat (legjobb tudás szerinti parancs-osztályozó, ugyanazon operációsrendszer-felhasználóval olvasható kulcs, az ágens saját scriptje) a `SECURITY.md` sorolja fel.

**Vészfék.** Az API önmagában nem blokkol levelet, ezért ma nincs mit kioldani. Ha a küldési kapu be lesz kötve (tervezett), fail-closed lesz: ha a dashboard, a token vagy az API nem elérhető, a főágens nem tud levelet küldeni, ez szándékos. A kioldáshoz a telepítés `.claude/settings.json` fájljának PreToolUse blokkjából el kell távolítani a bejegyzését, és újra kell indítani a főágens session-jét (a futó session nem olvassa újra a fájlt), vagy vissza kell vonni a bekötő commitot; a pontos lépések ebbe a szakaszba kerülnek, amikor a kapu elkészül.

## Modell-profil térkép

A `model_profile_map` DB-tábla lehetővé teszi, hogy az ágensek névleges profilokat (`premium_reasoning`, `build_strong`, `analysis_efficient`, `routine_lowcost`) használjanak konkrét modell-nevek helyett. Az induláskori migráció (0054) a négy profilt a fleet ma is futó modelljeivel tölti fel -- ez a Phase 1 szándéka: absztrakció, nem újra-tierezés.

Szerkesztés a dashboard Settings > Model profiles fülén (admin-only), vagy közvetlenül:

```http
GET /api/v1/model-profiles
PATCH /api/v1/model-profiles
{ "profileId": "build_strong", "modelId": "claude-sonnet-5" }
```

- Mind a négy profil kötelező -- hiányos térkép esetén az adott profilt igénylő agent az install default modellre esik, hibajelzéssel
- Egy ágens explicit `model` beállítása felülírja a profilját
- A DB-olvasás 90 másodperces cache-elt; a PATCH azonnal invalidálja a cache-t
- Nincs többé `store/model-profile-map.json` fájl vagy `config-examples/model-profile-map.example.json` sablon -- a régi kézi-másolós telepítés retirálva

## Vault -- titkos értékek kezelése

A Vault az API kulcsok, bot tokenek és egyéb érzékeny értékek biztonságos tárolására szolgál. A titkos értékek titkosítva tárolódnak az adatbázisban, nem kerülnek ki a `store/` könyvtárból.

### Hivatkozás vault értékre

A `.env` fájlban vagy az MCP szerver konfigurációban `vault:<id>` alakú hivatkozást használj:

```ini
# .env-ben
SOME_API_KEY=vault:my-api-key-id
```

A rendszer indításkor feloldja a hivatkozást a tényleges értékre, és azt adja át a folyamatnak.

### Vault wrapper szkriptek

**`scripts/vault-env-wrapper.sh`** -- env-változóba injektált titkokhoz. Az MCP szerver `command`-jaként használható, ha a titkos értéket env-változóként várja:

```json
{
  "mcpServers": {
    "my-server": {
      "command": "scripts/vault-env-wrapper.sh",
      "args": ["node", "my-mcp-server.js"],
      "env": {
        "MY_SECRET": "vault:my-secret-id"
      }
    }
  }
}
```

**`scripts/vault-file-materializer.sh`** -- fájl-alapú titkokhoz. Olyan MCP szerverekhez, amelyek hitelesítő adatot fájlútvonalként várnak. Indításkor a titkot egy privát (`0700`) ideiglenes könyvtárba írja, leálláskor törli.

**`scripts/vault-inject-http-mcp.sh`** -- HTTP MCP szerverekhez. A `~/.claude.json` `mcpServers.*.headers` mezőiben lévő `vault:<id>` hivatkozásokat oldja fel közvetlenül a Claude Code indítása előtt.

### Vault kezelése

A Vault tartalmát a dashboard Beállítások > Vault oldalán kezelheted: új bejegyzés létrehozása, rotálás (a régi érték lecserélése), visszavonás. A tényleges értékek mentés után nem olvashatók vissza a dashboardon.

## Dashboardot figyelmen kívül hagyó kulcsok

A dashboard Beállítások oldalán elmentett érték az első négy felsorolt kulcsnál nincs hatással. Mindegyiket indításkor, rögzített forrásból olvassa a kód, nem a dashboardról:

- **`.env`, indításkor olvasva:** `BOT_NAME`, `OWNER_NAME`, `MAIN_AGENT_ID`, `CHANNEL_PROVIDER`, `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_ID`.
- **Környezeti változó, különben `.env`, indításkor olvasva:** `WEB_PORT` (a `WEB_PORT` folyamat-környezeti változó felülírja a `.env` sorát), `ARTIFACT_HMAC_SECRET` (a 32 karakternél rövidebb értéket a rendszer nem fogadja el, helyette a dashboard-token szolgál).
- **`.env`, egy szkript olvassa:** `HEARTBEAT_CALENDAR_ID` (a reggeli összefoglaló szkript).
- **Csak a folyamat környezete** (a szolgáltatás unit- vagy plist-fájlja; a Node-folyamat a `.env`-et nem tölti be a környezetébe): `DEFAULT_REVERT_AFTER_MINUTES` (a Modell fallback fül saját értéket tart), `MARVEEN_ENV`, `TENANT_CONTEXT_MAX_AGE_SECONDS`.
- **Dashboard-kulcsok visszaeséssel:** `KANBAN_LABEL_COLORS` (az elmentett érték, különben a `.env`, különben a beépített alapértelmezett paletta; üres értéknél egy semleges szín); `ALERT_THRESHOLD_MS` (az elmentett érték, különben a `.env`, különben a folyamat-környezet, különben egy óra; 60 másodperc alatti értéket 60-ra emel a rendszer); `BACKUP_KEEP` (a mentő szkript saját shell-környezete felülírja, utána az elmentett érték, aztán a `.env`, végül 30).
- **Megszűnt, semmi nem olvassa:** `HEARTBEAT_START_HOUR`, `HEARTBEAT_END_HOUR`, `HEARTBEAT_INTERVAL_MS`. A mentett dashboard-értéket a következő indításkor törli a rendszer.

## A konfiguráció módosítása futás közben

Az `.env` fájl módosításához a háttérszolgáltatásokat újra kell indítani:

```bash
# macOS
launchctl stop com.<agent-id>.dashboard
launchctl start com.<agent-id>.dashboard

# Linux
systemctl --user restart marveen-dashboard
```

A dashboard Beállítások oldalán végzett módosítások a `system_config` adatbázisba kerülnek, és azonnali hatályúak, kivéve, ahol a Beállítások oldal újraindítás-jelzést ad. A **Dashboardot figyelmen kívül hagyó kulcsok** szakaszban felsorolt kulcsok ezt az értéket egyáltalán nem olvassák.

---

*Előző fejezet: [20 - Telepítés](20-telepites.md)*
*Következő fejezet: [22 - Üzemeltetés](22-uzemeltetes.md)*
