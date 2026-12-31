# 15 - Felhasználók `[ADMIN]`

> Ez a fejezet csak rendszergazdák számára elérhető.

A Felhasználók nézet a hozzáférés-kezelés központja: innen kezelheted a tenantokat, a dashboard-felhasználókat, az eszközkulcsokat, az API-tokeneket, a partner-küldőket és a skill-hozzáféréseket. A teljes nézet csak globális adminok számára érhető el (admin szerepkör, globális tenant-hatókör nélkül).

---

## Fülek

Az oldal hat fülre tagolódik:

- **Tenantok** -- B2B adatszigetek kezelése
- **Felhasználók** -- dashboard-belépési fiókok, szerepkörök, mátrixok
- **Eszközkulcsok** -- párosított mobileszközök és Bridge-kapcsolatok
- **Tokenek** -- API-tokenek létrehozása, rotálása, visszavonása
- **Partner-küldők** -- föderált ágensek allowlist-kezelése
- **Skill-hozzáférés** -- melyik skill melyik ágens számára érhető el

---

## Szerepkörök és jogosultságok

A rendszer négy hozzáférési szintet különböztet meg. Egy flotta-ágens saját tokenjének van egy ötödik szerepköre, ez utoljára van leírva.

**Admin** -- teljes hozzáférés minden tenant adatához és az adminisztrációs felülethez, de csak globális fiók esetén (tenant nélkül, vagy a `default` tenanttal). Más tenanttal minden védett útvonal `403`-at ad, az olvasások is. A futó ágensek bearer tokenje admin jogosultsággal fut. Az `admin` token csak a `default` tenantot kaphatja: másik tenanthoz létrehozás vagy rotálás `400 invalid_value` (`field: tenant_id`), a visszavonás működik.

**Agent** -- egy tenant adataihoz teljes olvasási és írási hozzáférés (memóriák, kanban, üzenetváltások, blackboard, ütemezett feladatok). Nincs hozzáférés más tenantok adataihoz és az admin felülethez. B2B partnerek alapértelmezett jogköre.

**Read-only** -- csak olvasás: memóriák, kanban, ágensek, blackboard, ütemezett feladatok és jóváhagyások listázása. Sem létrehozás, sem törlés.

**Viewer** -- dashboard megtekintés: memóriák, kanban, ágensek, blackboard, ütemezett feladatok és jóváhagyások olvasása. Új felhasználó alapértelmezett szerepköre.

**Flotta-ágens** -- egy flotta-ágens saját API tokenjének szerepköre: ágensenként egy, az `agent_id` nevezi meg az ágenst. Az `npm run agent-tokens` állítja ki (lásd [Ágens API tokenek és az API wrapper](26-fleet.md#ágens-api-tokenek-és-az-api-wrapper)). Memóriák, kanban és blackboard: olvasás és írás. Ütemezések: gyakorlatilag csak olvasás, mert a token mindig a `default` tenanton ül, ahol az írás `403`, ezért az ütemezés-módosítás a főágensen át megy. Ágensek: csak olvasás. Jóváhagyások: kérést benyújthat, döntést sosem hoz. Üzenetek: csak küldés (`POST` és `PUT /api/messages`), a `GET /api/messages` `403`. Az ágensnek a saját működéséhez kellő gépi végpontok (főkönyv, ágens-állapot, napi napló, artifactok, skillek, hangválasz a saját csatornán) elérhetők, az ágens saját adataira szűkítve. A `GET /api/settings` és a `GET /api/v1/main-agent` nem-admin nézetét olvassa (`200`). Admin végpontot nem ér el (ágens-életciklus, vault, tokenek, RBAC). Nem tenant-felhasználói szerepkör: a token nem hordoz saját tenantot.

### Jogosultsági összefoglaló

| Funkció | admin | agent | read_only | viewer |
|---------|:-----:|:-----:|:---------:|:------:|
| Memóriák olvasása | X | X | X | X |
| Memóriák írása/törlése | X | X | | |
| Kanban olvasása | X | X | X | X |
| Kanban írása/törlése | X | X | | |
| Ágensek listázása | X | X | X | X |
| Üzenet küldése ágensnek | X | X | | |
| Jóváhagyások olvasása | X | X | X | X |
| Jóváhagyások írása | X | | | |
| Blackboard olvasása | X | X | X | X |
| Blackboard írása | X | X | | |
| Ütemezett feladatok olvasása | X | X | X | X |
| Ütemezett feladatok létrehozása/szerkesztése/szüneteltetése/futtatása/törlése | X | X | | |
| Ütemezett feladatok aktiválása (jóváhagyás) | X | | | |
| Ágens-beállítások (context-guard, auto-restart) | X | X | | |
| Föderáció olvasása | X | X | | |
| Föderáció írása | X | X | | |
| Admin felület | X | | | |

A dashboard Felhasználók fülének "Szerepkör-jogosultság mátrix" nézete a tényleges forráskódból tükrözött adaton fut -- ez a táblázat a kódot kövesse, nem fordítva.

---

## Token-kezelés

### Az alap bearer token

A telepítéskor generált `store/.dashboard-token` fájl egy admin szerepkörű, globális hatókörű tokent tartalmaz. Az ágensenkénti tokenek érvényesítéséig minden ágensnél tovább működik; az ágensek most már a saját tokenjükkel hívják az API-t (`agents/<id>/.agent-token`), és erre csak akkor esnek vissza, ha a saját fájljuk hiányzik (lásd a [26 - Fleet, tenant-kezelés és ütemezés](26-fleet.md) fejezetet).

### A dashboard megnyitása új böngészőben

A dashboard linkje már nem tartalmazza a közös tokent. Egyszer használható belépő kódot tartalmaz: `http://localhost:3420/?enroll=<kód>`. A szerver indításkor kiír egyet, az `npm run dashboard-url` bármikor újat (`--base https://a-te-hosztod` tunnelhez vagy LAN-címhez). Nyisd meg egyszer: a böngésző a kódot a saját tokenjére cseréli, elmenti, és a kódot kiveszi a címsorból.

- A kód **egyszer** használható és **10 perc** után lejár; a szerver újraindítása az el nem használtakat érvényteleníti. Ha a link lejártat jelez, kérj újat.
- Minden böngésző saját admin tokent kap, `browser <dátum> <címke>` néven. A **Tokenek** fülön látod, és ott visszavonhatod anélkül, hogy más böngészőt kijelentkeztetnél.
- A mobil-login QR (oldalsáv) ugyanígy működik: friss, egyszer használható kódot hordoz, így a telefon saját tokent kap.
- A már tokennel rendelkező böngésző tovább működik, és a régi `?token=` link is megnyílik. Ha a közös tokent rotálod (a token fájl törlése és újraindítás), a régi megszűnik működni.

### API-tokenek (Tokenek fül)

A **Tokenek** fülön további tokeneket hozhatsz létre. Minden tokennek van:

- **neve** -- emberi olvashatóságú azonosító
- **szerepköre** -- admin / agent / read_only / viewer / fleet_agent
- **tenant-hatóköre** -- melyik tenant adataihoz fér hozzá (globális admin esetén üres)
- **lejárati ideje** -- opcionális; ha nincs beállítva, a token nem jár le
- **visszavonási állapota** -- visszavont token azonnal érvénytelen, az adatok nem törlődnek

**Token létrehozása:** kattints az **+ Token** gombra, töltsd ki az adatokat. A token nyers értéke csak egyszer jelenik meg -- mentsd biztonságos helyre.

**Token rotálása:** a sor végén lévő gombbal új tokent generálhatsz. A régi token azonnal érvénytelen lesz.

**Token visszavonása:** a visszavonás azonnali hatályú. A visszavont tokennel érkező kérés 401-es hibát kap.

### Token útvonalak és szabályok

Az API tokenek a `/api/v1/admin/tokens` végponton kezelhetők (a régi `/api/admin/tokens` ugyanaz az útvonal). Mind a négy útvonalhoz `admin:all` kell. A nyers tokenértéket a létrehozás és a rotálás hívása adja vissza egyszer; a lista sosem tartalmazza.

| Útvonal | Mit csinál |
|---------|-----------|
| `GET /api/v1/admin/tokens` | A tokenek listája (`id`, `name`, `role`, `tenant_id`, `agent_id`, `created_at`, `expires_at`, `revoked_at`, `last_used_at`, `rotated_from`; hash és token nélkül) |
| `POST /api/v1/admin/tokens` | Új token. Törzs: `name` (kötelező), `role` (kötelező: `admin`, `agent`, `read_only`, `viewer` vagy `fleet_agent`), `tenant_id` (alapértelmezett `default`), `expires_in_days` (mostantól számított napok száma; elhagyva a token nem jár le), `agent_id` (`fleet_agent`-nél kötelező, `admin` tokenen elhagyható címke, a többi szerepkörnél elutasított; ismert ágenst kell megneveznie). A `fleet_agent` token a `tenant_id` értékétől függetlenül mindig a `default` tenantba kerül. 201-et ad a `token` mezővel és a sorral |
| `POST /api/v1/admin/tokens/<id>/rotate` | Új tokenérték, a régit ugyanabban a lépésben visszavonja. Törzs (elhagyható): `expires_in_days`; elhagyva az új token megtartja a régi lejáratát. `409 conflict`, ha a token már vissza van vonva |
| `DELETE /api/v1/admin/tokens/<id>/revoke` | Visszavonás csere nélkül. `409 conflict`, ha már vissza van vonva. Tokenre `PATCH` nincs |

Az `<id>` a listából vett numerikus `id`. A példák a [26 - Fleet, tenant-kezelés és ütemezés](26-fleet.md#token-kezelés) fejezetben vannak.

Egy flotta-ágens saját tokenjét általában az `npm run agent-tokens -- issue` állítja ki (lásd [26 - Fleet, tenant-kezelés és ütemezés](26-fleet.md#ágens-api-tokenek-és-az-api-wrapper)), nem kézzel. Amíg az `APPROVAL_HUMAN_ONLY_ENFORCE` be van kapcsolva, a létrehozás és a rotálás `403 human_session_required`-et ad az ágens hívónak (`fleet_agent` token, bármely `agent_id`-t hordozó token, eszközkulcs vagy föderációs társ), hacsak nincs személy bejelentkezve a dashboardra; a visszavonást ez nem korlátozza. Ugyanez az őr áll a többi hitelesítő-kiadó útvonalon is: `POST /api/admin/browser-enroll-codes`, `POST /api/auth/device-keys` és a Bridge-párosítás. Az operátor token (`admin` szerepkör, ágens nélkül) nem ágens.

---

## Tenant-kezelés

Egy tenant egy önálló adatszigetet jelent. Minden adat (memóriák, kanban, üzenetek, import-tartalmak) egy konkrét tenanthoz tartozik. Más tenant tokenjével ezek az adatok nem láthatók és nem módosíthatók. A rendszer többfelhasználós működésre is alkalmas. Az ágensekre ugyanez a szabály vonatkozik a nem adminnak: csak a saját tenantjára engedélyezett ágenseket látja (lásd lent).

**Tenant felvétele:** a **Tenantok** fülön az **+ Tenant** gombbal. Az azonosító (slug) a mentés után nem módosítható.

**Tenant letiltása:** a `PATCH /api/v1/admin/tenants/<id>` hívás `{"disabled": true}` törzzsel (csak globális admin; a `default` tenant nem tiltható le). A tenant API-tokenjeit, flottaágens-tokenjeit, böngésző-munkameneteit, belépéseit és eszközkulcsait a rendszer a következő kéréstől elutasítja (401), a nyitott élő nézetei pedig bezárulnak. Semmit nem von vissza, ezért ugyanazok a hozzáférések újra működnek, ha a tenantot ismét engedélyezed; ha egy tokent végleg meg akarsz szüntetni, vond vissza (lásd [Token útvonalak és szabályok](#token-útvonalak-és-szabályok)). A már futó ágens vagy bot nem áll le, és a közös dashboard-tokent használó folyamat hozzáférése megmarad. A tenant ütemezett feladatai nem futnak tovább, az ágensek pedig elvesztik a tenant kontextusát; az adatok megmaradnak. A `{"disabled": false}` újra engedélyezi.

### Tenant-izoláció és az RBAC-mód

Az RBAC-kapu **enforce módban fut** (`RBAC_MODE=enforce`, ez a beállítás hiányában az alapértelmezés is): amit a hívó szerepköre nem engedélyez, azt a rendszer elutasítja (403), és a lekérdezések a hívó tenant-hatóköre szerint szűrnek. A korábbi shadow mód csak naplózott, és minden kérést átengedett; ma már csak visszaállítási állapot, amelyet névvel kell kérni (lásd lent).

**Mit lát a nem admin hívó:**
- Az ágensek listáját és a szervezeti ábrát (org chart) a rendszer a saját tenantjára engedélyezett ágensekre szűri. Nincs benne főágens-csomópont, más tenant azonosítója vagy neve, és olyan kapcsolat sem, amely rejtett ágensre mutat.
- A blackboard a saját tenantra szűkül; a flotta teljes képe az adminé.
- A márka és a nyelv minden bejelentkezett szerepkörnek elérhető (`GET /api/v1/main-agent`, `GET /api/settings`), de a nem admin csak engedélyezőlistás mezőket kap: a nevet, a márkanevet, az ágens-azonosítót, a szerepkört, a csatorna-szolgáltatót és a kanban megjelenítési beállításait, a beállításokból pedig kizárólag a `DASHBOARD_LANG` értékét. Utasításfájlok, MCP-konfiguráció, a tulajdonos neve, a modell és a session nem látszik. Az írás (`PUT /api/v1/main-agent`, `POST /api/settings`) admin marad.
- Az ágens-export (`/api/agents/export-all`, `/api/agents/<név>/export`) csak adminnak érhető el.
- A dashboard elrejti azokat a menüpontokat, amelyeket a szerepkör nem használhat: az Üzenetek, Skillek, Ötletek, Artifactok, Token-monitor, Frissítések, Beállítások, Mentések, MCP-csatlakozók és Import (mind `admin:all`) a nem adminnak nem látszik, a Föderációt (`federation:read`) pedig a `read_only` és a `viewer` nem látja. Egy begépelt hash vagy könyvjelző ilyen oldalra az áttekintőre visz. Ez csak kezelőfelületi réteg: a szerver 403-a marad a végső szó.

**Megfigyelés: a shadow-napló.** A kapu minden döntését a `rbac_shadow_log` táblába írja, mindkét módban:

| Döntés | Jelentés |
|--------|----------|
| `would-deny` | shadow módban átengedte, enforce módban elutasítaná |
| `denied` | enforce módban elutasította |
| `permitted` | nem admin kérés, amely átment (az admin forgalmat nem rögzíti, mert nem hordoz jelet) |

A 30 napnál régebbi sorokat a rendszer törli, a tenant törlése pedig a tenant sorait is. Lekérdezés: `GET /api/v1/rbac/shadow-log` (csak admin) a `decision`, `tenant`, `principal`, `role`, `permission`, `route`, `from`, `to`, `since_hours`, `limit` és `offset` szűrőkkel, vagy `summary=1` esetén döntésenkénti összesítéssel és a leggyakoribb elutasítási mintákkal.

A `rbac-shadow-monitor` ütemezett parancs-feladat (naponta 07:30, LLM nélkül) az elmúlt 24 órát összesíti, és riaszt, ha van `would-deny` vagy `denied` sor, illetve ha az összesítés nem olvasható. Enforce módban egy `denied` sor a kapu normális működése is lehet (például egy `viewer` írási kísérlete), ezért a riasztás átnézésre hív: jogos elutasítás volt, vagy hamis pozitív. Az üres ablak azt jelenti, hogy nem érkezett nem admin forgalom, nem azt, hogy minden rendben van.

**Visszaállítás.** Az alapértelmezés az enforce, a shadow módot csak név szerint lehet kérni; minden más érték, az elírás és az üres is enforce. A mód egy beállítás (`RBAC_MODE`) a Beállítások oldalon, és néhány másodpercen belül, újraindítás nélkül érvényes. A shadow módra váltáshoz a dashboardra bejelentkezett, globális admin személy kell (token, a főágensé is, elutasítást kap), csak akkor megy, ha a csak-ember jóváhagyás kapcsolója (`APPROVAL_HUMAN_ONLY_ENFORCE`) be van kapcsolva, és megerősítést kér; az enforce-ra visszaváltás bármely adminnak engedett. Ha az enforce hibás elutasítást okoz, állítsd a beállítást shadow-ra, és amint végeztél, vissza. A szerver környezetében (`.env`) az `RBAC_MODE=enforce` mindig felülírja az oldalon beállított shadow-t (vészfék, újraindítás kell). A módtól független útvonal-szabályok (ütemezés, alapcsomag, ágens-export admin-ellenőrzése) shadow módban is érvényben maradnak.

**Elfogadott kockázatok:**
- A flotta bearer tokenje (`store/.dashboard-token`) admin szerepkörű, ezért egy ágens, ami erre esik vissza, nem tenant-korlátos. A tenant-határt a tenant-felhasználók saját tokenje és belépése kapja.
- A főágens szándékosan kívül van a tenant-skill kapun: egy fail-closed hook leállíthatná a flotta koordinációját.
- A rendszer nem üzemeltet saját MCP-szervert, ezért MCP-szinten nincs tenant-szűrés. A katalógus szerverei külsők, és nem ismerik a tenant-azonosítót.

### Tenant törlése

A tenant törlése (`DELETE /api/v1/admin/tenants/<tenant_id>`, csak admin; a `default` tenant nem törölhető) végleges, nem visszavonható. A törlés egy tranzakcióban eltávolítja a tenant adatait: memóriák, kanban, üzenetek, munkadokumentumok, skillek, ütemezett feladatok, titkok (vault), importált tudás, valamint az alábbiak, amelyeket a korábbi változatok még megtartottak: költségkeretek, a kimenő-hozzáférés (egress) engedélyezőlista bejegyzései, ötletek, vault-kötések, import-források a hozzájuk tartozó naplóval, a nyers token-használati sorok (az üzenet-előnézettel és a feladatcímmel együtt) és a blackboard-előzmények.

- **Ágens-szintű beállítások az ágenst követik, nem a tenantot.** Az ágens beállításai, állapota és blackboard-sora azzal a tenanttal van megcímkézve, amelyik írta, de nem az övé. Ha az ágens csak a törölt tenantnál volt engedélyezett, ezek a sorok törlődnek. Ha más tenantot is kiszolgál (megosztott ágens), a beállításai megmaradnak, `default` címkével.
- **A tenantról levett ágens nem kerül át a `default` tenantba.** Az a flotta-ágens, amelyet minden tenantján kikapcsoltak, nem lép be a tokenjével (401), amíg vissza nem kapcsolják, vagy a `default` tenantra nem engedélyezik; a kölcsönadott, majd levett flotta-ágensnek ezt a `default` engedélyezést kézzel kell megadni.
- **A tenant nélkül maradó ágensek tokenje visszavonódik.** Az az ágens (a tenant főágensét is beleértve), amelyet egyetlen másik tenant sem köt magához, a törlés után nem lép be a saját tokenjével (401): enélkül a `default` tenantban dolgozna tovább. A megosztott ágens, a tenanthoz sosem tartozó ágens és a flotta főágense megtartja a tokenjét. Az `agent-tokens check` és a `doctor.sh` az ilyen tokent visszavontnak jelzi. Az `npm run agent-tokens -- issue <ágens>` új tokent ad ki, amellyel az ágens a `default` tenantban dolgozik (vagy abban, amelyhez azóta hozzárendelted), ezért csak akkor futtasd, ha ezt akarod; ágens nélkül megadva a parancs minden ágensnek kiad tokent, a visszavontaknak is.
- **Ami megmarad.** Az API-tokenek visszavont (revoked) jelzéssel, naplózási célból; a napi és havi token-összesítők (csak számok, nincs bennük tenant-azonosító).
- **A válasz** a `purged` mezőben táblánként megadja a törölt sorok számát (`<tábla>_retagged` az átcímkézett sorokra), az `exclusive_agents` pedig azokat az ágenseket, amelyek a törlés után tenant nélkül maradtak. Az ágens folyamatát, botját és könyvtárát a törlés nem érinti: a leállításuk vagy eltávolításuk külön lépés. Az `admin.tenant.delete` audit bejegyzés ugyanezeket tartalmazza.

### Ütemezett feladatok és tenantok

Az ütemezett feladatoknak tenant a tulajdonosa (részletek: [06 - Feladatok](06-feladatok.md)):

- Minden feladat pontosan egy tenanthoz tartozik (`schedules.tenant_id`, sosem üres). A rendszer saját feladatai (adatmentés, karbantartás, figyelők) és az a feladat, amelyet bejelentkezett admin hoz létre tenant megnevezése nélkül, a `default` tenanthoz tartozik. Az az ágens, amelyet nem lehet tenanthoz kötni, elutasításra kerül (`400 tenant_required`).
- A tenant felhasználója csak a saját tenantja feladatait, a választható ágenseket és a függő újrapróbálkozásokat kapja. Az ágensek listáját a `GET /api/v1/schedules/agents` adja, amely csak a tenantot kiszolgáló ágenseket tartalmazza. Másik tenant feladata `404 not_found` választ ad, ugyanúgy, mint egy hiányzó név.
- A hozzáférést két jogosultság szabályozza: a `schedules:read` (a feladatok, futásaik és a függő újrapróbálkozások listázása) és a `schedules:write` (létrehozás, szerkesztés, szüneteltetés vagy folytatás, futtatás és törlés). Az `admin`, az `agent` és a `fleet_agent` szerepkör mindkettővel rendelkezik (a flotta-ágens tokenje a `default` tenanton ül, ahol az írásait a lenti útvonal-szabályok elutasítják), így minden tenant-felhasználó kezelheti a saját tenantja feladatait a dashboardon: az **Új feladat** gomb, a szerkesztő ablak és a Futtatás most, Szüneteltetés és Törlés művelet az övé. A `read_only` és a `viewer` csak `schedules:read` jogot kap: látja a feladatokat, az **Új feladat** gomb rejtett, a sorműveletek le vannak tiltva. Tenantonkénti kapcsoló nincs; a jogot a szerepkör adja.
- Az aktiválás és az ütemező-szívverés jelző admin-only marad (`admin:all`), az aktiváláshoz ráadásul bejelentkezett admin kell. A feladat másik tenantba áthelyezése szintén admin művelet. Az a feladat, amelyet a tenant felhasználója (vagy a nevében az ágens a csevegésen át) létrehoz, vázlat a felhasználó tenantjában, egy admin pedig aktiválja, miután látta, melyik tenanthoz tartozik. Egy tenantnak egyszerre legfeljebb 20 jóváhagyásra váró feladata lehet.
- Ha a tenant felhasználója megváltoztatja, amit egy jóváhagyott feladat végrehajt (prompt, parancs, ütemezés és így tovább), a feladat visszakerül jóváhagyásra: addig nem fut, amíg egy admin újra nem aktiválja. A részletek a pontos mezőkkel: [06 - Feladatok](06-feladatok.md).
- A `default` tenant a rendszer saját feladatait tartalmazza. Azon a nem admin semmit nem módosíthat, a tenant nélküli nem admin fiókot pedig az ütemezés minden végpontja elutasítja.
- A feladat csak olyan ágensen fut, amely kiszolgálja a tenantját. Ha az ágenst kikapcsolják a tenantnál, vagy a tenantot letiltják, a feladat nem tüzel tovább, és minden kimaradt előfordulás `skipped_tenant_mismatch` állapottal kerül a futási előzményeibe.
- A tenant törlése a feladatait, azok függő újrapróbálkozásait és a tükrözött fájljaikat is törli.
- **Audit és értesítés.** Minden ütemezés-írás egy sort ír az audit naplóba (entitás: `schedule`, az entitás azonosítója a feladat neve; akciók: `create`, `update`, `delete`, `toggle`, `activate`, `adopt`, `review_requested` vagy `retarget`). A sor rögzíti a tenantot, az `actor_kind`-ot (`session`, `token`, `device` vagy `other`) és az önbevallott `X-Agent-Id`-t `claimed_agent` néven, ami nem hitelesítés. Az `agent_id` a bejelentkezett felhasználó, scoped tokennél `token:<név>`, a fejléces megosztott tokennél `claimed:<id>`, fejléc nélkül `token:shared`. Szerkesztésnél a megváltozott mezőkhöz a régi és az új érték SHA-256 lenyomata kerül, az új értékről pedig legfeljebb 200 karakteres előnézet, soha nem a teljes érték, mert a prompt tenant-adatot is tartalmazhat. A visszautasított írás nem hagy sort. A főágensnek küldött üzenet (lásd [06 - Feladatok](06-feladatok.md#élő-feladat-szerkesztése-újabb-jóváhagyás)) feladatonként és okonként óránként legfeljebb egy; ez a korlát a memóriában él, ezért újraindítás után egy többlet-üzenet mehet. A `retargeted` ok csak akkor fordul elő, ha egy tenant alapcsomagját egy másik ágensre igazítják át, és csak akkor, ha a kiváltó nem bejelentkezett admin (lásd [Tenant alapcsomag](#tenant-alapcsomag)). Az audit vagy az értesítés hibája sosem buktatja el az írást.

A feladat-végpontok jogosultsági sorai, a kanonikus `/api/v1` útvonalakkal. Az RBAC-kapu csak `enforce` módban ellenőrzi őket; visszaállított shadow módban would-deny bejegyzést naplóz (a naplócímke `rbac:shadow`, és egy sor az `rbac_shadow_log` táblában).

| Kérés | Szükséges jog |
|-------|---------------|
| `GET /api/v1/schedules/tick-status` | `admin:all` |
| `GET /api/v1/schedules` (a lista, `agents`, `pending`, `<name>/runs`) | `schedules:read` |
| `POST /api/v1/schedules/<name>/activate` | `admin:all` |
| `POST /api/v1/schedules` (létrehozás, toggle, run, `expand-questions`, `expand-prompt`) | `schedules:write` |
| `PUT /api/v1/schedules/<name>` | `schedules:write` |
| `DELETE /api/v1/schedules` (egy feladat, vagy `pending/<id>`) | `schedules:write` |

A `schedules:read` jogot az `admin`, a `fleet_agent`, az `agent`, a `read_only` és a `viewer` szerepkör kapja; a `schedules:write` jogot az `admin`, a `fleet_agent` és az `agent` szerepkör. A Felhasználók fül szerepkör-jogosultság mátrixa és a képernyő-hozzáférési mátrixa felsorolja a két jogot, a Feladatok képernyő sora pedig követi őket.

> **Az ütemezett feladatok szabályai és az RBAC-mód.** Két réteg dönti el, ki mit tehet az ütemezés végpontjain, és csak az egyik függ a módtól.
>
> - **Útvonal-szabályok, mindkét módban** (shadow módban is). A megosztott dashboard-token és a bejelentkezett admin mentesül ezek alól; hogy mit írhatnak, azt a jóváhagyási kapu dönti el. Az a nem admin hívó (nem admin dashboard-belépés vagy API-token), akinek a fiókjához nincs tenant rendelve, 403-at kap, olvasásnál is. A nem admin nem módosíthat feladatot a `default` tenanton (a rendszer saját feladatai az adminoknál maradnak), eszközkulcs és föderációs principal pedig semmilyen feladatot nem módosíthat (403). Másik tenant feladata 404-gyel válaszol, mintha nem létezne. Az aktiváláshoz bejelentkezett admin kell (mindenki másnak 403, a megosztott ágens-tokennek is). Egy szerkesztés nem változtathatja a feladat státuszát, tenantját és a futtató szkript-opciókat (ezeket a kulcsokat eldobja; másik tenant kérése 403-at ad), a feladat ágensét csak admin változtatja (a nem admin `agent` kulcsa figyelmen kívül marad), a nem admin által létrehozott feladat pedig mindig vázlat a saját tenantjában, tenantonként legfeljebb 20 jóváhagyásra váró feladat keretén belül. Ha egy nem admin azt módosítja, amit egy élő feladat végrehajt, a feladat visszakerül jóváhagyásra (lásd [06 - Feladatok](06-feladatok.md)).
> - **A jogosultsági tábla, enforce módban.** A `schedules:read`, a `schedules:write` és az aktiváláshoz, valamint az ütemező-szívverés jelzőhöz az `admin:all` jogot az RBAC-kapu csak `RBAC_MODE=enforce` esetén ellenőrzi. Enforce módban a szerepkörök közti különbségek (például hogy a `read_only` és a `viewer` nem írhat) elutasításként jelennek meg. Ha a módot visszaállítod shadow-ra, a kapu csak naplózza, mit utasítana el, és ezek a különbségek nem érvényesülnek.
>
> Ha a módot visszaállítod shadow-ra, addig ne adj tenant-felhasználóknak API-t elérő belépést vagy tokent, amíg az enforce vissza nincs kapcsolva.

**Karbantartói megjegyzések.**

- A nem admin útvonal-szabályok a `nonAdminRefusal` a `src/web/routes/schedules.ts`-ben. Minden más ellenőrzés előtt futnak, és nem függnek a módtól. Az `isHumanAdmin` (`src/web/schedule-review-effects.ts`) választja el a bejelentkezett embert a megosztott tokentől, amely `admin` szerepkört hordoz.
- A jogosultsági sorok az `ENDPOINT_PERMISSION_TABLE`-ben vannak (`src/web/rbac.ts`). Az útvonalak már `/api/v1`-ről `/api`-ra normalizálva érnek ide, ezért nincs bennük `/api/v1/schedules` sor. A `tick-status` sor a GET prefix-sor előtt marad, az aktiválás sora pedig a regex-táblában (azt kérdezi le először). Egy új, admin-only ütemezés-útvonalat a metódusa prefix-sora elé kell illeszteni.
- Új jogosultság felvétele: az `ALL_PERMISSIONS` a `src/web/rbac.ts`-ben a forrás. A dashboard kézzel írt tükröket tart, amelyek nem importálhatják: `web/modules/rbac-client.js` (a `can()` szerepkör-térkép, `ROLE_PERMISSIONS`), `web/modules/rbac-permission-matrix-data.js` és `web/modules/rbac-screen-access-data.js`, valamint az `admin.b2b.perm.<erőforrás>.<akció>.label` és `.desc` kulcsú címkék és a kategória-címke a `web/lang/hu.js`-ben és a `web/lang/en.js`-ben. A `rbac-permission-matrix-data.test.ts` a mátrix-sor nélküli jogosultságnál elbukik, az `rbac-screen-access-data.test.ts` a Feladatok képernyő sorát, a `rbac-client-mirror.test.ts` pedig a szerepkör-térképet veti össze szerepkörönként az `rbac.ts`-sel. A szerepkör-térképet továbbra is az `rbac.ts`-sel együtt módosítsd.
- Az összehasonlítás a felülvizsgálati szabályhoz (`reviewTriggerFields`, `src/web/schedule-review.ts`): a sztringek trimmelve vannak; az üres sztring, a null és a hiányzó érték egyenlő; a `false` a `skipIfBusy` és a `forceSend` esetén a beállítatlannal egyenlő; a szám és a sztring típus szerint különbözik. A szabály a route-ban és ebben a segédfüggvényben él, nem a `writeScheduledTask`-ban, mert a seed, a flotta-import és a toggle-tükör közvetlenül azt az írót hívja.
- Aktiválási lenyomat: a `scheduleContentHash` a `REVIEWED_FIELDS` mezőin, rögzített sorrendben (`src/web/schedule-review.ts`). A `stale_revision` token a `src/api-error-catalog.ts`-ben van (409), az OpenAPI enumban és mindkét dashboard-nyelven.
- Piszkozat-korlát: a `MAX_OPEN_REVIEW_PER_TENANT` (20) a `src/web/routes/schedules.ts`-ben.

### Tenant alapcsomag

Az alapcsomag egy kész ütemezett feladat (napi összefoglaló) egy tenantnak. Hogy mit csinál a feladat, hogyan kell aktiválni és kinek megy a csatornaüzenet: [06 - Feladatok](06-feladatok.md#tenant-alapcsomag). A backend szabályai (létrehozás, újracélozás, API) a [26 - Fleet](26-fleet.md#tenant-alapcsomag) alatt vannak. Ez a szakasz azt írja le, hol van a gomb, és kinek mi érhető el.

**A gomb helye.** A **Tenantok** fülön minden tenant sorában, az **Agentkezelés** gomb mellett van az **Alapcsomag** gomb (a `default` tenantnál nincs). A gombra kattintva a tenant-lista alatt megnyílik az Alapcsomag panel, amely megmutatja:

- a feladat állapotát: még nincs létrehozva, rendben van, újracélozásra vár (az ágens megváltozott), vagy parkol (a feladat ágense már nem szolgálja ki a tenantot);
- a feladat nevét, ágensét, státuszát (piszkozat vagy aktív) és hogy engedélyezett-e;
- melyik ágenst választaná a rendszer automatikusan (a tenant fő ágense, ennek hiányában az egyetlen engedélyezett ágens).

Az ágens-választó csak akkor jelenik meg, ha a rendszer nem tud egyedül választani (nincs vagy több jelölt van). Olyan ágens nem választható, amely más tenantot is kiszolgál. A gomb neve **Alapcsomag létrehozása**, ha a feladat még nincs meg, egyébként **Ellenőrzés / újracélzás**. A panel az ágens-hozzáférés módosítása után frissül.

**Ismételt megnyomás.** A gomb idempotens: létező feladatot sosem ír felül, és ha semmi nem változott, nem csinál semmit ("Nincs változás"). Ha az ágens megváltozott, újracélozza a feladatot, és visszateszi piszkozat és szüneteltetett állapotba. Ha a feladatot időközben törölték, újra létrehozza.

**Ki mit lát és tehet.**

| | admin (globális) | agent | read_only | viewer |
|---|:---:|:---:|:---:|:---:|
| Alapcsomag gomb és panel a Tenantok fülön | X | | | |
| Alapcsomag létrehozása és állapotának lekérdezése (API) | X | | | |
| Az alapcsomag feladata a Feladatok listában (saját tenant) | X | X | X | X |
| Szerkesztés | X | X | | |
| Aktiválás (piszkozatból aktívvá) | X | | | |
| Folytatás, szüneteltetés, törlés | X | X | | |

A táblázat mellé:

- A tenant-felhasználó nem látja a gombot és a panelt: nem csak rejtve van, a lap felépítésében sincs ott. Az alapcsomag API-ját is csak admin szerepkör éri el; más szerepkör, az eszközkulcs és a föderációs principal 403-at kap. Ez módtól függetlenül így van (visszaállított shadow módban is), mert az admin-ellenőrzés az útvonalban is él, nem csak a jogosultsági táblában. A gomb és a panel csak globális adminnak jelenik meg (ugyanaz a feltétel, mint a Tenantok fül többi vezérlőjénél); ez csak megjelenítés, a védelmet az útvonal-ellenőrzés adja.
- A tenant-felhasználó a saját tenantja alapcsomag-feladatát a Feladatok listában látja, piszkozat jelvénnyel, amíg nincs aktiválva. Nem aktiválhatja (az aktiváláshoz bejelentkezett admin kell). Az aktiválás utáni Folytatásra az `agent` szerepkör is jogosult, ahogy bármelyik másik feladat szüneteltetésére és folytatására.
- Ha a tenant-felhasználó szerkeszti az alapcsomag feladatát, rá is a szokásos szabály vonatkozik: élő feladatnál a módosítás újabb jóváhagyást kér (lásd [06 - Feladatok](06-feladatok.md)).
- A tenant nélküli nem admin fiókot az ütemezés minden végpontja elutasítja, így az alapcsomag feladatát sem látja.
- A csatornaüzenet címzettjeit nem a felhasználó adja meg: a Telegram csatorna-kötéseket csak admin hozhatja létre (lásd [22 - Üzemeltetés](22-uzemeltetes.md#tenant-skill-kapu)). Aki nem szerepel a tenant kötései között, az az összefoglalót csatornán nem kapja meg, még ha látja is a feladatot.
- Az alapcsomag feladata csak a tenant saját memóriáját olvassa, a tenant hatókörével. Összefoglalója az ágens napi naplójába kerül, amelynek nincs tenant-oszlopa (ágens szerint kulcsolt): a napi napló útvonala az ágens tenantján keresztül ellenőrzi a hozzáférést (lásd [26 - Fleet](26-fleet.md#tenant-alapcsomag)).

### Külső MCP-szerverek és tenant-izoláció

Külső MCP-szervernek (pl. GitHub, Hetzner, fájlrendszer) nincs tenant-fogalma. Ha egy ilyen szervert hordozó ágenshez B2B tenant-tokent rendelnek, az a tenant a hitelesítő adat TELJES hatókörét látja -- ezt adatréteg-szűréssel nem lehet korlátozni, csak policy-val.

A magas kockázatú MCP-szerverek (`hetzner`, `github`, `gitlab`, `filesystem`, `ga4`-osztály) esetén a rendszer megerősítő dialógust jelenít meg a tenant-hozzárendeléskor.

---

## B2B partner bevezetési lépések `[tervezett]`

> Az alábbi lépések a tenant-enforcement bekapcsolása után válnak elvégezhetővé.

A partner `agent` szerepkörű tokent kap a saját `tenant_id`-jével, és csak az adott scope adatait látja (lásd: [Szerepkörök és jogosultságok](#szerepkörök-és-jogosultságok)).

1. **Tenant-azonosító meghatározása** -- egyedi, URL-biztos slug (pl. `acme-corp`).
2. **Tenant létrehozása** a Tenantok fülön.
3. **Agent token generálása** a partnernek (Tokenek fül), 90 napos lejárattal. API-n ez az `expires_in_days` (pl. `90`); az útvonalak szabályai a [Token útvonalak és szabályok](#token-útvonalak-és-szabályok) alatt vannak.
4. **A token átadása biztonságos csatornán**, nem nyílt szövegű emailben.
5. **Izolációs teszt** -- az új tokennel lekérdezni a `default` tenant memóriát: üres listát kell kapni.
6. **Rotációs folyamat egyeztetése** a partnerrel: a partner legalább 2 héttel lejárat előtt kérje az új tokent. A rotálás (`POST /api/v1/admin/tokens/<id>/rotate`) a régi értéket azonnal visszavonja, ezért az újat a hívás után rögtön át kell adni.

---

## Kapcsolódó fejezetek

- [12 - Vault](12-vault.md) -- titkosított hitelesítő adatok
- [13 - Audit napló](13-audit.md) -- token-használat naplózása
- [17 - Frissítések](17-frissitesek.md) -- break-glass jelszó-visszaállítás
