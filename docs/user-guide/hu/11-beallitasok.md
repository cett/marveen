# Beállítások

A Beállítások nézet a Marveen rendszer konfigurációs kulcsait csoportosítja fülekre. A változtatások egy piszkos-állapot-sávon keresztül menthetők; a mentés csak a ténylegesen módosított kulcsokat írja a szervernek.

---

## A beállítások elérése

A felső navigációban a fogaskerék ikonra, vagy a navigációs menüben a **Beállítások** elemre kattintva nyílik meg a nézet.

A nézet tetején egy sárga sáv jelenik meg, ha valamelyik kulcs értéke módosítva lett, de még nincs elmentve. A sávon látható a módosított kulcsok száma; a **Mentés** gomb az összes változást egyszerre elküldi. A lap elhagyásakor böngészős figyelmeztetés jelenik meg, ha van mentetlen módosítás.

---

## 1. Rendszer

Az alap rendszerkonfiguráció: ágens-azonosítók, hálózati beállítások és üzemmód.

> **Környezetből olvasott kulcsok.** Ezeknél ezt a fülön nem lehet beállítani. Állítsd be a `.env` fájlban, majd indítsd újra a szolgáltatást: `BOT_NAME`, `OWNER_NAME`, `MAIN_AGENT_ID`, `CHANNEL_PROVIDER`, `TELEGRAM_BOT_TOKEN`, `ALLOWED_CHAT_ID`, `KANBAN_LABEL_COLORS`. A `WEB_PORT`-ot elsőként a `WEB_PORT` környezeti változó adja, ennek hiányában a `.env`. A `HEARTBEAT_CALENDAR_ID`-t a reggeli összefoglaló szkript olvassa a `.env`-ből. Az `ALERT_THRESHOLD_MS` és a `DEFAULT_REVERT_AFTER_MINUTES` csak a szolgáltatás környezetéből olvasódik (launchd plist vagy systemd unit), nem a `.env`-ből; utóbbinak a Modell fallback fülnek saját értéke van. A `BACKUP_KEEP` a mentő szkriptet futtató shell környezetéből olvasódik. A `HEARTBEAT_START_HOUR`, `HEARTBEAT_END_HOUR` és `HEARTBEAT_INTERVAL_MS` semmilyen hatással nincs.

| Kulcs | Leírás |
|-------|--------|
| `BOT_NAME` | A rendszer megjelenített neve |
| `MAIN_AGENT_ID` | A fő koordinátor-ágens azonosítója |
| `OWNER_NAME` | A rendszer tulajdonosának neve |
| `WEB_PORT` | A dashboard HTTP portja (alapértelmezett: 3420). Indításkor a `WEB_PORT` környezeti változóból olvasódik, ennek hiányában a `.env`-ből |
| `DASHBOARD_PUBLIC_URL` | A dashboard publikusan elérhető URL-je (pl. Tailscale-en) |
| `DASHBOARD_LANG` | Az alapértelmezett dashboard-nyelv (`hu` vagy `en`) |
| `SCHEDULER_TZ` | Az ütemező időzónája (pl. `Europe/Budapest`) |
| `ALERT_THRESHOLD_MS` | Hány milliszekundum után küldjön riasztó üzenetet egy függőben lévő újrapróbálkozás (alapérték: 3600000, egy óra). Csak a szolgáltatás környezetéből, nem a `.env`-ből |
| `DEFAULT_REVERT_AFTER_MINUTES` | Alapértelmezetten hány perc után tér vissza a fallback modellen lévő ágens a beállított modelljére (alapérték: 330); a Modell fallback fülön elmentett érték elsőbbséget élvez. Csak a szolgáltatás környezetéből, nem a `.env`-ből |

---

## 2. Csatornák

A kommunikációs csatorna és a biztonsági beállítások. A fül alján helyezkedik el a **Bejelentkezési kártya**.

| Kulcs | Leírás |
|-------|--------|
| `CHANNEL_PROVIDER` | Az üzenetcsatorna típusa (pl. `telegram`) |
| `TELEGRAM_BOT_TOKEN` | A dashboard saját üzeneteihez használt bot token. A telepítés `.env` fájljában állítható, utána újraindítás kell. A fő bot a tokenjét a `~/.claude/channels/telegram/.env` fájlból olvassa, ezért mindkettőt módosítsd. Ha a channel coordinator telepítve van, az `install-channel-coordinator.sh` újrafuttatása is kell |
| `ALLOWED_CHAT_ID` | Ide mennek a dashboard értesítései és próbái, és ez alatt listázódnak a memóriák. A telepítés `.env` fájljában állítható, utána újraindítás kell. Hogy ki írhat a botnak, azt a csatorna `access.json` `allowFrom` listája dönti el, nem ez az érték |
| `MAIN_AGENT_ISOLATED_CONFIG` | Kapcsoló (`0` vagy `1`): a fő channels-ágens saját, izolált `CLAUDE_CONFIG_DIR`-t kap, mint a sub-ágensek. Setup-token nélkül nincs hatása, kivéve a plan-rotációt: legalább 2 regisztrált plan és egy rögzített aktív plan esetén a fő agent az aktív plan config-könyvtárát használja, és ehhez nem kell token. Megadott `MAIN_AGENT_CONFIG_DIR` esetén az elsőbbséget élvez. Újraindítás után lép életbe |
| `MAIN_AGENT_CONFIG_DIR` | A fő agent opcionális, explicit `CLAUDE_CONFIG_DIR`-je (például `~/.claude-bot`), saját Claude-loginhoz. Üresen, ha a `MAIN_AGENT_ISOLATED_CONFIG` ki van kapcsolva, a közös `~/.claude` a használt; bekapcsolva a plan- vagy az izolált channels-config könyvtár nyer. Megadva elsőbbséget élvez a `MAIN_AGENT_ISOLATED_CONFIG`-gal szemben |

### Bejelentkezési kártya

A kártya a dashboard böngészős bejelentkezési módját kezeli:

- **Bejelentkezés beállítása** - felhasználónév + jelszó páros rögzítése a tokennel együtt
- **Aktív session-ök** - a jelenleg bejelentkezett session-ök listája és kijelentkeztetési lehetőség
- **Eszközkulcsok** - visszavonható per-eszköz kulcsok generálása (pl. Bridge-hez, telefonhoz); az új kulcs egyszeri megjelenítés után nem kérdezhető le újra
- **Bridge-párosítás** - a Claude Code Bridge SSH-alagút engedélyezési folyamata

---

## 3. Ágensek

Az ágensek viselkedési paraméterei és a heartbeat-konfiguráció.

### Modell

| Kulcs | Leírás |
|-------|--------|
| `DEFAULT_AGENT_MODEL` | Az ágensek által alapértelmezetten használt Claude-modell |
| `MESSAGE_LOG_RETENTION_DAYS` | Hány napig őrizze az inter-agent üzenet-előzményeket |

### Heartbeat

| Kulcs | Leírás |
|-------|--------|
| `HEARTBEAT_AGENT_ENABLED` | Engedélyezi a heartbeat sub-ágenst (`1` be, `0` ki, alapértelmezés: ki). Újraindítás után lép életbe |
| `HEARTBEAT_CALENDAR_ACCOUNT` | A heartbeat naptár-összefoglalójához használt Google Calendar fiók; üresen a naptár MCP-szerver által hitelesített fiók elsődleges naptárát nézi |
| `HEARTBEAT_CALENDAR_ID` | A reggeli összefoglaló naptár-azonosítója (például `primary`). A reggeli összefoglaló szkript olvassa a `.env`-ből; ezt a fülön nem lehet beállítani |
| `HEARTBEAT_START_HOUR`, `HEARTBEAT_END_HOUR`, `HEARTBEAT_INTERVAL_MS` | Ezen a fülön szerepelnek, de az őket olvasó ütemező nem indul el, ezért nincs hatásuk |

---

## 4. Kanban

A kanban-tábla és az ötletláda finomhangolása. A szekció alszekciókra van bontva:

### WIP-korlátok

A `KANBAN_WIP_*` kulcsok meghatározzák, hány kártya lehet egyszerre adott státuszban vagy ágenshez rendelve.

### WIP-színek

A `KANBAN_WIP_*_COLOR` kulcsok az egyes státuszok oszlopfejlécének figyelmeztetési színét állítják be, ha a WIP-limit közel van vagy túllépve.

### Archiválás

| Kulcs | Leírás |
|-------|--------|
| `KANBAN_ARCHIVE_DONE_DAYS` | Hány nap elteltével archiválja a done-kártyákat automatikusan |
| `KANBAN_ARCHIVED_MAX_ROWS` | Az archivált kártya-nézetben egyszerre megjelenített kártyák maximális száma (10 és 5000 között, alapérték 500). Nem töröl semmit |

### Elévülés

A `KANBAN_AGING_*` kulcsok szabályozzák az elévülési vizualizációt (kártyák elszínezése, ha régóta nem változtak).

### Megjelenítés

| Kulcs | Leírás |
|-------|--------|
| `KANBAN_SWIMLANE_DEFAULT_GROUP` | A tábla csoportosítása betöltéskor: `none` (lapos nézet, alapérték), `assignee` vagy `priority` |
| `KANBAN_SWIMLANE_SEPARATOR_COLOR` | A swimlane-határolók háttérszíne |
| `KANBAN_LABEL_COLORS` | A címkék HEX színeinek vesszővel elválasztott listája (alapérték: hat szín). Indításkor a `.env`-ből olvassa, ezért ezt a fülön nem lehet beállítani |

### Ötletláda

| Kulcs | Leírás |
|-------|--------|
| `IDEA_BREAKDOWN_MAX_SUBTASKS` | AI-bontásnál legfeljebb hány kanban-alfeladatot generáljon |
| `IDEA_STALE_DAYS` | Hány nap inaktivitás után jelöljön egy ötletet elavultnak |

---

## 5. Memória

A memória-rendszer és az Ollama vektorgenerátor beállításai.

| Kulcs | Leírás |
|-------|--------|
| `OLLAMA_URL` | Az Ollama API URL-je a helyi vektorgeneráláshoz |
| `MEMORY_RERANK_ENABLED` | Engedélyezi-e az újrarangsorolást a keresési eredményeknél |
| `MEMORY_RERANK_MAX_LENGTH` | Pontozott (kérdés, memória) párok tokenhatára |
| `MEMORY_RERANK_CANDIDATE_FACTOR` | A rerankernek átadott jelöltek száma a találatszám többszöröseként |
| `MEMORY_RERANK_MAX_CANDIDATES` | A rerankernek átadott jelöltek felső határa |
| `MEMORY_RERANK_BUDGET_MS` | Meddig tarthat egy rerank, mielőtt a keresés a rerank nélküli sorrendet adja |
| `WORKSPACE_DOCS_TTL_DAYS` | Hány nap után törölje automatikusan a workspace-dokumentumokat (alapérték: 14). Csak a lezárt, vagy task nélküli dokumentumok törlődnek; a bináris tartalom soha |
| `WORKSPACE_DOC_RECALL_DEFAULT` | Az alapértelmezett workspace-dokumentum visszahívás bekapcsolva-e |

---

## 6. Fleet monitor

A blackboard-figyelő és a stale-detektáló küszöbértékei.

### BB jelek

| Kulcs | Leírás |
|-------|--------|
| `BB_SIGNAL_A_BB_HOURS` | A-jel: az ágens blackboard-sora ennél régebbi (órában) |
| `BB_SIGNAL_A_MSG_HOURS` | A-jel: az ágens ennyi órán belül küldött üzenetet. Az A-jelhez mindkét feltétel kell: friss üzenet és régi blackboard-sor |
| `BB_SIGNAL_B_ACTIVE_HOURS` | Hány óra folyamatos "active" jelzés után adja ki a B-jelet |

### Stale-detektálás

A `BB_STALE_*` kulcsok azt szabályozzák, mennyi idő elteltével minősít a monitor egy ágens-sort elavultnak a blackboardon. Az érték perc, és az ágens tier-jétől függ: `BB_STALE_ORCHESTRATOR_MIN` (alapérték 120), `BB_STALE_INTERACTIVE_MIN` (90), `BB_STALE_SHORT_RUNNING_MIN` (30, tartomány 5-60; heartbeat és ütemezett ágensek), `BB_STALE_DEFAULT_MIN` (60) és `BB_STALE_ASSIGNED_MIN` (120, delegált, de még el nem kezdett feladatok). Az az ágens, akinek az ütemezett futása éppen tart, futás közben sosem lesz elavult.

---

## 7. Adatmegőrzés

Naplók, telemetria és mentési politikák.

### Audit-napló

| Kulcs | Leírás |
|-------|--------|
| `AUDIT_LOG_RETENTION_DAYS` | Hány napig őrizze az audit-naplóbejegyzéseket (config-változások, ágens- és hook-audit, import-futások, visszaállítás-napló). A jóváhagyási eseményeknek saját beállítása van: `APPROVAL_EVENTS_RETENTION_DAYS`. A kanban-kártya események nem törlődnek (a kártya-idővonal és a kártya-token-költség adata). A sor `trace_id`-ja csak addig oldható fel a szakaszaira, amíg azok léteznek (`OTEL_SPAN_RETENTION_DAYS`, alapból 30). Az RBAC árnyék-napló 30 napig, a token-használati árnyék-napló 90 napig él |
| `APPROVAL_EVENTS_RETENTION_DAYS` | Hány napig őrizze a jóváhagyási eseményeket, a jóváhagyási folyamat biztonsági naplóját (alapból 365, tartomány 1-3650). A régebbi bejegyzések a napi sweepkor törlődnek, az OTLP log-exportban még el nem küldöttek is (a sweep rekordja megszámolja őket). Szándékosan hosszabb az általános audit-megőrzésnél. A kanban-kártya események nem törlődnek |
| `AUDIT_LOG_MAX_ENTRIES` | Az audit-napló API-ja által visszaadott bejegyzések felső korlátja, forrásokra együtt. Nem töröl semmit; a megőrzést az `AUDIT_LOG_RETENTION_DAYS` adja |

### Token-használat megőrzése

| Kulcs | Leírás |
|-------|--------|
| `TOKEN_USAGE_RETENTION_DAYS` | Nyers token-használati rekordok megőrzési ideje napban |
| `TOKEN_USAGE_DAILY_RETENTION_DAYS` | Napi összesítők megőrzési ideje napban |
| `TOKEN_USAGE_MONTHLY_RETENTION_DAYS` | Havi összesítők megőrzési ideje napban |

### OpenTelemetria

Az `OTEL_*` kulcsok a telemetria-exportert konfigurálják. Az exportőr 30 másodpercenként OTLP/HTTP JSON-ban küldi a lezárt trace-eket és a token-használat metrikát a collectornak.

| Kulcs | Leírás |
|-----|-------------|
| `OTEL_EXPORT_ENABLED` | Bekapcsolja a push exportőrt (alapból ki) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | A collector bázis-URL-je, `http://` vagy `https://` (például `http://localhost:4318`), hitelesítő adat nélkül; a trace-ek a `/v1/traces`, a metrikák a `/v1/metrics` útvonalra mennek. Amíg az `OTEL_EXPORTER_OTLP_HEADERS` az env fájlban be van állítva, az endpointot is onnan veszi, az itt mentett érték nem hat (a mentés ettől még bekerül a konfig-változásnaplóba) |
| `OTEL_EXPORTER_OTLP_HEADERS` | További kérés-fejlécek, általában hitelesítés, az OpenTelemetry formátumában: `név1=érték1,név2=érték2`, az értékek százalék-kódolva (`Authorization=Bearer%20abc`). Csak a `.env` fájlban add meg: titok, a dashboard sosem mutatja, és a `POST /api/settings` megtagadja az írását (adminnak is; a tárolt értéket az exportőr úgysem olvasná). Amíg be van állítva, az `OTEL_EXPORTER_OTLP_ENDPOINT`-ot is a `.env`-ből olvassa (a dashboardon megadott érték nem számít), így a hitelesítő adat csak arra a hostra mehet, amit mellé írtál; ha a fejléc a `.env`-ben van, de ott nincs endpoint, nem exportál |
| `OTEL_SERVICE_NAME` | A `service.namespace` resource attribútum értéke |
| `OTEL_EXPORT_INPUT_SUMMARY` | A tool-hívások rövid leírását (mit kapott a tool) is kiexportálja (alapból ki, lásd lent) |
| `OTEL_EXPORT_LOGS` | Az audit-eseményeket OTLP naplóként is elküldi a `/v1/logs` útvonalra (alapból ki; az `OTEL_EXPORT_ENABLED` is kell hozzá, lásd lent) |
| `OTEL_EXPORT_APP_LOGS` | A dashboard saját warn, error és fatal naplósorait is elküldi OTLP naplóként (alapból ki; az `OTEL_EXPORT_ENABLED` is kell hozzá, az `OTEL_EXPORT_LOGS`-tól független, lásd lent) |

Az exportőr OTLP-t beszél HTTP-n, JSON törzzsel, mást nem: nincs gRPC és nincs protokoll-választó. A fejlécek `https`-en mennek ki, vagy sima `http`-n privát hálózaton belül (localhost, privát cím, `.local` vagy egyszavas hostnév); beállított fejléceknél a nyilvános hoston lévő `http` endpointot egyáltalán nem használja. Az átirányítást nem követi, így a fejléc sosem jut más hostra.

Ha a collector hibázik, az exportőr 30 másodpercet, aztán 60-at, 120-at és így tovább legfeljebb 10 percet vár a következő próbáig (a collector `Retry-After` értékét tiszteletben tartja), jelenként külön, és közben megtartja az adatot. Ha a válasz azt mondja, hogy maga a törzs hibás (400, 413, 415, 422), a köteget eldobja ahelyett, hogy örökké újrapróbálná. Ha a collector csak egy köteg egy részét fogadja el, a többit megszámolja, nem próbálja újra. A számok a collectornak, amint újra válaszol, két számlálóként mennek el: `marveen.otel.export.failures` (kérések) és `marveen.otel.export.rejected` (elemek), `marveen.otel.signal` szerint (`traces` vagy `metrics`) bontva, és minden hiba figyelmeztetés a dashboard logjában.

A trace-eken és a token-használat metrikán túl a dashboard folyamat saját metrikákat is küld (resource: `marveen-dashboard`), mind csak számokkal, állapotokkal és nevekkel, soha üzenet- vagy feladatszöveggel: `marveen.schedule.runs` (minden ütemezett előfordulás ütemezés és kimenet szerint) és `marveen.schedule.run.duration` (csak command feladatokra, mert csak ezeket futtatja maga az ütemező; az LLM feladat egy ágens munkamenetébe gépelt prompt, a végét az ütemező nem látja, ezért annak nincs időtartama), `marveen.agent_messages.pending` és `.oldest_pending_age` (a sor mélysége és a legrégebbi elem kora), az ágensek közti üzenetekre `.delivered`, `.delivery.duration` és `.failed` (ok szerint: abandoned, inject_failed, error, invalid_sender), `marveen.channel.events` (a Telegram események állapot szerint) és `marveen.channel.handoff.oldest_pending_age`, valamint az exportőr saját `marveen.otel.export.failures` és `.rejected` számlálója. A command feladat `schedule.run` trace-et is hagy, és az a sikertelenül végződő ágens-üzenet, amit eddig nyitva hagyott a span, most hibával zárja.

A spanek és a token-metrika az OpenTelemetry GenAI konvenciót követik. Egy modellválasz `chat <modell>` span (CLIENT, `gen_ai.operation.name=chat`, `gen_ai.provider.name=anthropic`, a `gen_ai.request.model` és a `gen_ai.response.model` egyaránt a Claude Code által jelentett modell, mert az nem különbözteti meg a kért és a válaszoló modellt, valamint `gen_ai.usage.input_tokens`, `.output_tokens`, `.cache_read.input_tokens`, `.cache_creation.input_tokens`), egy tool-hívás `execute_tool <tool>` (`gen_ai.tool.name`; az MCP szerver és tool `marveen.mcp.server` és `marveen.mcp.tool` néven marad), egy ágens-kör `invoke_agent <ágens>` (`gen_ai.agent.id`, `gen_ai.agent.name`). Az ágensek közti üzenet PRODUCER span, minden más INTERNAL. Az a span, amely hibával vagy időtúllépéssel ért véget, `error.type` attribútumot (`timeout`, különben `_OTHER`, mert a pontos ok nincs rögzítve) és státuszüzenetet visel. A spannevek és attribútumkulcsok ezzel megváltoztak: aki `model.call`, `tool.<név>`, `agent.turn`, `tool_name`, `model` vagy `input_tokens` szerint szűrt, az újakat használja. A `gen_ai.client.token.usage` mostantól hisztogram egy modellválasz token-számáról, a `gen_ai.token.type` csak `input` vagy `output`, a konvenció vödörhatáraival (1, 4, 16, ... 67108864). A cache-olvasás, a cache-létrehozás és a thinking tokenek külön összegként mennek, `marveen.gen_ai.client.token.usage.other` néven (`marveen.token.type`). Mindkettő DELTA (minden export az előző óta eltelt időt fedi); a metrika első változata tévesen CUMULATIVE címkét kapott, így a backend minden ablakot folyó összegnek olvasott. Egy Prometheus-szerű backend elé a collector `deltatocumulative` processzora kell az exportőr előtt, hogy a tárolt kumulatív sorozatot előállítsa.

A `gen_ai.client.operation.duration` (másodperc, a konvenció szerinti vödörhatárokkal, delta hisztogram) KÖZELÍTÉS. A Claude Code nem rögzíti, mennyi ideig tartott egy válasz, ezért a context-watchdog hook a transcript időbélyegeiből becsli: a modell által megválaszolt sor és a válasz utolsó blokkja közötti idő. Az ilyen becslést hordozó `model.call` span `marveen.duration.source=transcript` attribútumot kap, és a metrika minden adatpontja is. Ha a becslés nem készíthető el (a szülő sor kívül esik a transcript utolsó 512 KB-ján, olvashatatlan sor, nulla, negatív vagy 30 percnél nagyobb különbség), a válasznak nincs időtartama: a span kezdete egyenlő a végével, kimarad a metrikából, és semmi nem hibázik. A metrika a `model.call` spanekből készül, ahogy az exportőr elküldi őket, memóriában: ami még nem ment el a dashboard leállásakor, elvész, a gyűjtő által véglegesen elutasított küldés eldobódik, a sikertelen küldés újrapróbálódik.

A dashboard a saját HTTP szerverét is jelenti, ahogy az OpenTelemetry HTTP konvenció definiálja: `http.server.request.duration` (másodperc, kumulatív hisztogram, a konvenció vödörhatáraival 5 ms-tól 10 s-ig) `http.request.method`, `http.route` és `http.response.status_code` szerint. A `http.route` SABLON, soha nem az útvonal: csak az erőforrás és a dashboard saját útvonalai által használt fix szavak maradnak meg (`/api/kanban/{id}`, `/api/memories/{id}/versions`, `/api/schedules/tick-status`), minden azonosító, név vagy keresőszó `{id}` lesz, a lekérdezés-szöveget soha nem olvassa, ami nem API, az `static`, a nemleges válasz (4xx) csak az erőforrás nevét kapja (`/api/kanban`), így idegen kitalált útvonalai sem töltik fel a sablonkorlátot, sem nem mutatják meg, mely útvonalak léteznek, és 300 különböző sablon után az újak `/other` alá kerülnek. A kliens által megszakított kérést és az eseményfolyamokat nem méri. Az a kérés, amely szerveroldalon hibázott (5xx) vagy legalább egy másodpercig tartott, spant is kap (`GET /api/overview`, SERVER fajta, ugyanaz a három attribútum, 5xx-nél hibás státusz); a gyorsabb sikerek csak a hisztogramban vannak, hogy kevesebb adatbázis-írás legyen. A `traceparent` fejléc (W3C trace context) a span-t a hívó trace-ébe teszi, de csak ha a kérés hitelesítéssel érkezett (idegen fejléce figyelmen kívül marad), és a `w3c-` kezdetű azonosítók foglaltak: a `POST /api/spans` elutasítja őket, és csak a dashboard saját kérés-spanjei mennek ki ilyen azonosítóval változatlanul; a tool-log hook a session azonosítójából képzett fejlécet küld, ugyanazt a trace azonosítót, amelyet az exportőr a session spanjeihez használ. A span nem veszi át a hívó span azonosítóját szülőként.

Csak egy rögzített attribútumkészlet hagyja el a gépet: a tool neve, az MCP szerver és tool, az üzenetazonosító, a feladó és a címzett, a modell és a token-számok. Minden más, ami egy spanen van, eldobódik. A tool-hívás input_summary mezője (egy parancs eleje, fájlútvonal, URL) nem exportálódik, hacsak az `OTEL_EXPORT_INPUT_SUMMARY` nincs bekapcsolva, és akkor is 120 karakterre rövidítve, a felismert hitelesítő adatok (`user:password@`, `curl -u`, Authorization, Bearer és Basic értékek, `password=` vagy `token=` jellegű értékadások) és a home-könyvtár nélkül. Ez a szűrés heurisztika, nem garancia: tartsd kikapcsolva, hacsak a collector nem olyan helyen van, ahol a parancssorok megbízhatóak. Minden span és resource hordozza a `marveen.tenant.id` (`unresolved`, ha a tenant nem volt megállapítható) és a `service.instance.id` attribútumot (egy hash, ami sem a gépnevet, sem a telepítési útvonalat nem árulja el).

A naplók opt-in módon (`OTEL_EXPORT_LOGS`) és kizárólag az audit-táblákból jönnek: jóváhagyás-események (`marveen.approval.*`: felhasznált, elutasított, megtagadott), RBAC elutasítások és would-deny döntések (`marveen.rbac.denied`, `marveen.rbac.would-deny`; a nem-admin hívók engedélyezett kéréseit nem küldi), beállítás-módosítások (`marveen.config.changed`, csak a beállítás kulcsával) az ágens-audit (`marveen.audit.<entitás>.<művelet>`) a blackboard (`marveen.blackboard.<active|done|blocked>`, a blocked bejegyzés WARN; csak az ágens és az állapot, az összefoglaló és a feladat-hivatkozás soha), a kanban tábla kártya-mozgatásai (`marveen.kanban.card.moved`, a két státusz, a kártya és a szereplő kulcsolt hash-e `marveen.kanban.card.hash` és `marveen.actor.hash` néven: egy kártya követhető az oszlopain át, cím, leírás, komment vagy azonosító nem megy ki) és a PreToolUse kapuk elutasításai (`marveen.hook.deny`, a kapu neve a `marveen.gate`-ben és egy okkód; ugyanennek a táblának az engedélyező és a kontextus-átadás sorai nem mennek ki). Egy rekord az esemény nevét, súlyosságot, időt és néhány korlátos azonosítót hordoz (döntés, szerep, jog, beállításkulcs, entitás, művelet, tenant), mást nem. Tartalom nem hagyja el az adatbázist: a beállítások régi és új értékét, az audit-részleteket, a jóváhagyás-hivatkozásokat és a kérés útvonalát ki sem olvassa. A jóváhagyás, RBAC, beállítás, ágens-audit és kanban rekordokban minden szereplő (felhasználó, token, eszköz, ágens) helyett a `marveen.actor.hash` megy, egy kulcsolt hash, amelynek sója az adatbázisban marad: ugyanaz a szereplő minden rekordban ugyanaz az érték, de a név nem fejthető vissza. A hook-elutasítás és a blackboard rekordok az ágens nevét nyíltan hordozzák (`marveen.agent.id`), ahogy a nyomkövetési adatok is. A bekapcsolás nem játssza vissza a múltat: az első futás a táblák legújabb sora után kezd, onnantól minden sor egyszer megy ki, a legrégebbivel kezdve, és a gyűjtő hibája alatt a következő próbára megmarad. A PreToolUse kapuk maguk számolják a döntéseiket (destructive-gate, secret-read-gate, email-approval-gate, outgoing-copy-gate, auth-admin-gate, tenant-skill-gate), és a dashboard a futó összegeket a `marveen.gate.decisions` kumulatív számlálóként küldi (`marveen.gate`, `marveen.gate.decision` = allow, deny vagy error, deny-nél és error-nál a `marveen.gate.reason` = denied, gate_error vagy exit_code), ebből áll össze az engedélyezési arány. Ez metrika, ezért nem függ az `OTEL_EXPORT_LOGS`-tól. A számot a kapu-folyamat írja, miután döntött; egy sikertelen vagy lassú írás elvész, és soha nem változtatja meg, mit döntött a kapu (hívásonként néhány ezredmásodperc a költsége). Az allow az olyan tool hívását is számolja, amelyet a kapu nem vizsgál, a kapu saját időkorlátjával véget érő deny-t pedig nem. A kapu által vizsgált hívásból (parancs, útvonal, címzett) semmi nem kerül eltárolásra.

A dashboard saját naplósorai külön, második opt-in alá tartoznak (`OTEL_EXPORT_APP_LOGS`), mert szabad szövegek. Csak a warn, error és fatal sorok mennek ki, a `marveen-dashboard` erőforrás `marveen.app` hatókörében, és soronként csak az ÜZENET SABLONJA: a pino által behelyettesített értékeket (`%s` argumentumok) és a híváshoz kötött mezőket, vagyis a hívás adatait, soha nem olvassa. A sablont megtisztítja a hitelesítő adatoktól, a home-útvonaltól, e-mail-címektől, útvonalaktól és hosszú azonosítóktól, és 160 karakterre vágja; ha a sor hibát hordoz, annak osztályneve és szöveges `code` mezője is megy (`exception.type`, `marveen.log.error_code`), az üzenete vagy a stack soha. Ez heurisztika: az üzenet-szövegbe magába sütött értéket (sablon-literál) nem ismeri fel, ezért nem része az `OTEL_EXPORT_LOGS`-nak. A kód emiatt fix üzenetekre van kötve: egy CI-ratchet (`scripts/log-message-literal-ratchet.py`) elbukik, ha egy warn, error vagy fatal hívás üzenete nem fix szöveg (beépített érték vagy változó), ahelyett hogy az adatot mezőként kötné, és az ilyen hívóhelyeket (a homoglifa-figyelmeztetések, a prober stderr-je, az API hibakatalógus, néhány név) átírtam. A tisztítás az önmagában álló szolgáltatói kulcsokat is eltávolítja (Anthropic/OpenAI `sk-`, GitHub, Slack, JSON web token, AWS kulcsazonosító), a naplószövegben pedig a hosszú, betűket és számokat kevert karaktersorokat. Azonos sorok egy rekordba olvadnak a `marveen.log.count` számlálóval, a puffer az utolsó 500 különböző sort tartja memóriában (újraindítás kiüríti), a eldobottak számát a `marveen.log.dropped` számláló adja. Az exportőr saját sorai nem kerülnek bele, így egy elérhetetlen gyűjtő nem naplóz magáról.

A gyűjtőnek kell naplókezelő pipeline (az OpenTelemetry Collector `otlp` receivere ugyanazon a porton fogadja a `/v1/logs`-t); az ilyen pipeline nélküli gyűjtő 404-et ad, amit a szokásos visszalépéssel újrapróbál, és a `marveen.otel.export.failures` számlálóban `marveen.otel.signal=logs` címkével látszik.

### Mentések

| Kulcs | Leírás |
|-------|--------|
| `BACKUP_KEEP` | Hány biztonsági mentési fájlt őrizzen meg (pozitív egész szám, legfeljebb 9 jegyű, alapérték 30; bármi más esetén a mentés nem fut le). A mentő szkript a shell környezetéből olvassa, ezért ezt a fülön nem lehet beállítani |

---

## 8. Autonómia

Az autonómia-szekció szintetikus: nem kulcs-érték párokból áll, hanem az `/api/autonomy` végponton tárolt, kategóriánkénti szint-beállítást mutatja.

Minden kategóriához három szint érhető el:

| Szint | Viselkedés |
|-------|-----------|
| **1 - Jelez** | Az ágens csak értesítést küld, a műveletet nem hajtja végre |
| **2 - Jóváhagyás** | A művelet előtt jóváhagyást kér a tulajdonostól |
| **3 - Autonóm** | A műveletet elvégzi, majd utólag jelent |

Egyes kategóriák max-szinttel vannak korlátozva (pajzs-ikon), mások le vannak zárva és nem módosíthatók (lakat-ikon).

A szekció alján az utolsó módosítás dátuma jelenik meg.

---

## 9. Budgetek és Claude csomagok

A kilencedik szekció is szintetikus: a costops-konfigurációban beállított tokenköltség-kereteket és a Claude API-csomag-paramétereket mutatja.

### Claude csomagbeállítások

| Kulcs | Leírás |
|-------|--------|
| `CLAUDE_ROTATION_ENABLED` | Engedélyezi-e a Claude API-kulcsok automatikus körforgását (az alábbi `act` mód előfeltétele) |
| `CLAUDE_ROTATION_MODE` | A háttér plan-rotáció monitor módja: `off`, `observe` (alapértelmezés) vagy `act` |
| `PLAN_STALE_MIN` | Hány perc elteltével tekinti a rendszer elavultnak a csomag-állapotot |

### Plan-rotáció monitor

Az aktív Claude csomagot maga a dashboard folyamat figyeli. Ez váltja ki azt az ellenőrzést, amelyet a főágens saját sessionje futtat egy heartbeatből (`claude-plan-rotate-check`): ez a kör önmagába záródik, amikor a session a limitnél megfagy. A régi heartbeat az alábbi átállásig változatlanul, működőképesen marad. A monitor abból a rate-limit pillanatképből mér, amelyet a státuszsor már most is kiír minden csomagra. Nem kér tokent, nem olvassa a kulcstartót. A befagyott sessiont a pillanatkép kora jelzi: ha a pillanatkép 10 percnél régebbi, az ablaka még nem állt vissza, és az utolsó érték a nyomás-küszöbön vagy fölötte volt, a nyomás a visszaállásig megmarad. Ha az utolsó érték a küszöb alatt volt, az állapot ismeretlen, és automatikus váltás nincs.

| Mód | Mit csinál a monitor |
|-----|----------------------|
| `off` | Egyáltalán nem mér. |
| `observe` (alapértelmezés) | Mér, osztályoz és naplózza, melyik csomagra váltana. A flottához nem nyúl. |
| `act` | A váltást el is végzi, ami a főágens session újraindításával jár. Előfeltétele a `CLAUDE_ROTATION_ENABLED=1`. |

- A módot csak bejelentkezett, globális admin emberi munkamenetből lehet átírni. Token nem, a főágens és az operátor tokenje sem, `off`-ra és `observe`-ra váltáshoz sem. Az `act`-hoz ráadásul bekapcsolt `APPROVAL_HUMAN_ONLY_ENFORCE` és emberi jóváhagyás kell.
- Bármi van eltárolva, az izolált instance legfeljebb `observe` módban működik.
- A monitor az eltárolt értéket csak akkor hiszi el, ha a változásnapló utolsó sora ugyanezt mondja. Az env-fájl értéke, a kézzel írt vagy átemelt sor, az elgépelés és az olvasási hiba mind `observe`.
- A megszakító (3 váltás 6 órán belül) lekapcsolja a módot. A mód bármilyen emberi újraírása visszakapcsolja.

**Átállás (egy lépés).** A régi heartbeat és az `act` módú monitor soha nem futhat egyszerre, mert mindkettő váltana. Ezért a bevezetés: telepítés az alapértelmezett `observe` móddal, kb. egy hétig a monitor döntéseinek olvasása, majd egyetlen lépésben egy admin (1) a dashboardon `act` módra állítja a módot és (2) letiltja a `claude-plan-rotate-check` ütemezést (`PUT /api/schedules/claude-plan-rotate-check` `enabled=false` értékkel, vagy az ütemezés oldalon). Az átálláshoz kódváltoztatás nem tartozik. A régi script és modulja eltávolítása ezután, külön változtatás.

A rotációs állapotot, vagyis a `GET /api/claude-plans/state` választ és a `monitor.live` blokkját **csak admin munkamenet látja**. A főágens a saját tokenjével sem olvashatja. Ez SZÁNDÉKOS: a blokk a csomagok mérési és döntési részleteit mutatja, ezért nem tartozik abba, amit egy ágens láthat.

A `monitor.live` fehérlista. Mezői: `running`, `mode` (alkalmazott, tárolt, ok), `lastTick`, `activePlan` (id, címke, mérés ideje), `health` (státusz, ok, sticky, az öt órás és a hétnapos ablak használt százalékkal és visszaállási idővel), `candidates` (id, címke, szabad öt órás és hétnapos százalék, kimerült-e), `unknownTicks`, `pendingFresh` (csomag, mióta, blokkolt-e) és `s4` (a session panel második véleménye: mikor, minta, pozíció, megerősítette-e). A panel szövege soha nem kerül tárolásra vagy naplóba.

### Costops költségkeretek

A beállított budgetek listázva jelennek meg; szerkesztésük a konfigurációs fájlban lehetséges. Részletes áttekintésük a [Statisztikák](10-statisztikak.md) nézetben érhető el.

---

## 10. Modell fallback

A Modell fallback szekció szintetikus, és csak rendszergazdának érhető el. Azt a flotta-szintű szabályt állítja be, amely egy ágenst olcsóbb modellre tesz át, amikor kifogy a csomag használati kerete (a működését az [04 - Ágensek](04-agensek.md) fejezet írja le).

| Mező | Leírás |
|------|--------|
| **Engedélyezve** | Alapból ki van kapcsolva; amíg nincs bejelölve, egyetlen ágens sem vált automatikusan modellt |
| **Modell lánc** | Az első elem az elsődleges modell; minden további elem a következő lépcső lefelé. Legalább 2 elem kell |
| **Visszaállási idő (perc)** | A lefokozás után mennyi idővel térhet vissza az ágens a beállított modelljére, ha a limit üzenet már eltűnt |

Az **Engedélyezve** kikapcsolása csak az új lefokozásokat állítja le. Az az ágens, amely már a fallback modellen van, a visszaállási idő leteltével (a mentett érték érvényes) továbbra is visszatér a beállított modelljére, így nem kell visszakapcsolnod a funkciót a felszabadításához. A részletek a [04 - Ágensek](04-agensek.md#modell-fallback-használati-limit-esetén) fejezetben vannak.

---

## Tippek

- A piszkos-állapot-sávon a módosított kulcsok száma látható; a változtatások mentés nélkül elvesznek, ha elhagyod az oldalt.
- Az eszközkulcsok egyszeri megjelenítés után nem kérhetők le újra; a generálásuk után azonnal mentsd biztonságos helyre.
- Az autonómia-szinteket szükség esetén bármikor visszaállíthatod 1-re, hogy megóvd az érzékeny kategóriákat az autonóm végrehajtástól.
- Az ágensek egyetlen eszközhívása sem olvashatja vagy írhatja a tokenfájlokat (`store/.operator-token`, `store/.dashboard-token`, `store/.claude-oauth-token`, `store/.claude-oauth-token.verified`, a telepítés `.agent-token` fájlja és minden `agents/<id>/.agent-token`), ahogy az approval-claim aláíró kulcsot sem. A tiltás szöveg- és útvonalalapú, nem sandbox: a kapu a fájl ponttal kezdődő nevét (útvonal végén), az arra mutató útvonalat vagy linket és az azt kiválasztó mintát tiltja, a puszta szövegbeli említést (pl. `dashboard-token` egy dokumentumban vagy egy keresési mintában) nem. Ha egy ágens kérésére mégis jogos keresés blokkolódik egy könyvtáron (pl. `grep -r` az `agents/<id>` alatt), a `--exclude=.agent-token` kapcsoló átengedi.
