# Fleetward

![Fleetward: autonómia, követhető lépésekkel](banner.png)

A Fleetward egy saját gépen futtatott szolgáltatás, amely Claude Code ágensek csapatát működteti közös állapottal és emberi irányítással. Egy főágens kapja a kéréseket, a szakosodott sub-ágensek végzik a feladatokat, te pedig egy webes felületen és a megszokott üzenetküldődben látod és irányítod őket.

A Fleetward a Marveen kódjából indult (MIT), ma önálló termék. Részletek: [LICENSE](./LICENSE), [ATTRIBUTIONS.md](./ATTRIBUTIONS.md).

Röviden: egyetlen PostgreSQL adatbázis, több bérlő egy telepítésen, OpenTelemetry telemetria, az adatvédelmi felkészülést segítő funkciók, saját gépen, kis- és középvállalkozások számára is kezelhető méretben.

## Amire épül

### Egyetlen PostgreSQL adatbázis

A feladatok, üzenetek, memória és embeddingek, jóváhagyások, skillek, munkadokumentumok és audit naplók ugyanabban az adatbázisban vannak (a szolgáltatások futási naplói fájlok).

- **Mentés:** az éjszakai mentés a fájlok (vault, `.env`, ágensfájlok) archívuma mellé az adatbázis `pg_dump`-mentését is elkészíti, azonos időbélyeggel; a visszaállítás kipróbálásához szkript van. Az adatbázis mentéséhez a mentő szerepkört és a jelszófájlt (passfile) egyelőre kézzel kell beállítani, és ha az adatbázis nem a helyi gépen, az alapértelmezett porton és néven fut, a címét és a nevét is. A `pg_dump` ne legyen régebbi az adatbázis-szervernél. A mentések a telepítés `backups/` mappájába kerülnek, másik gépre másolni az üzemeltető feladata.
- **Keresés:** teljes szöveges és vektoros (pgvector) keresés ugyanazon az adaton, külön keresőmotor nélkül.
- **Elkülönítés:** a sor-szintű védelmet (RLS) maga az adatbázis érvényesíti. A dashboard nem indul el olyan adatbázis-szerepkörrel, amely ezt megkerülhetné.

### Több bérlő (multi-tenant)

- Tenantok saját adatokkal, felhasználókkal és engedélyezett ágensekkel.
- Négy szerepkör: admin, agent, read_only, viewer.
- A tenant szerinti szűrést az API és az adatbázis (RLS) is érvényesíti.
- A tenant törlése a hozzá kulcsolt adatokat törli, a jóváhagyási események és az import naplójával együtt. Az ágensek írásainak és a hookok döntéseinek naplója, valamint az API-tokenek nyilvántartása megmarad.

### Telemetria

- Bekapcsolható OpenTelemetry (OTLP) export: trace-ek, token-használati metrikák és audit-naplók a saját megfigyelő rendszeredbe. Az eszközhívások tartalmi összefoglalója alapból nem megy ki.
- Nyomkövetés a dashboardon: egy munkamenet eszközhívásainak idővonala, és külön az ágensek közötti üzeneteké. A kettőt a dashboard egyelőre nem köti össze.
- Token-használat és becsült költség ágensenként, beállítható költségkeretekkel.

### Adatvédelmi és szabályozási szempontok

A Fleetward a GDPR, a NIS2 és az EU AI Act szempontjait szem előtt tartva készült. A felkészülést ezek a funkciók segíthetik:

| Funkció | Miben segít |
|---|---|
| Audit napló, JSON export, beállítható megőrzés | visszakereshetők az ágensek naplózott írásai (például kanban, memória, skillek, jóváhagyások) és a hookok naplózott döntései; nem minden művelet kerül bele |
| Jóváhagyások lejárati idővel | az emberi döntés rögzítése |
| Tenant-elkülönítés és szerepkörök | a hozzáférés korlátozása |
| Titoktár | hozzáférési adatok titkosított tárolása |
| Megőrzési idők, tenant törlése | adatok törlése (az ágensek írásainak és a hookok döntéseinek naplója, valamint az API-tokenek nyilvántartása a tenant törlésekor megmarad) |

A megfelelés az üzemeltető feladata. A jogalap, az adatkezelési nyilvántartás, a modellszolgáltatóval kötött adatfeldolgozói szerződés és a kockázatértékelés nem része a szoftvernek, és a használata önmagában nem tesz megfelelővé.

## Kis- és középvállalkozásoknak

Egy saját gépen futó telepítés, egy adatbázissal. Néhány tipikus helyzet:

- **Egy szolgáltató, több ügyfél.** Például egy könyvelőiroda vagy IT-szolgáltató ügyfelenként tenantot hoz létre, és az ügyfél felhasználója a saját tenantja adatait látja. Az ágensek futtatása és az MCP-kapcsolatok szintjén ez nem teljes elválasztás: ahol az ügyfeleket technikailag szigorúan el kell különíteni, külön telepítés kell.
- **Egy cég, több részleg.** Az értékesítés, a pénzügy és az ügyfélszolgálat külön tenantban dolgozik, a részlegre szabott ágensekkel.
- **Kimenő levél jóváhagyással.** A levelet bármelyik ágens előkészítheti, de jóváhagyást csak a főágens kérhet rá, és ő küldi el. A felismert küldési utakon a kiküldés a jóváhagyásod után történik, és a döntés visszakereshető. A kivételeket és a lefedetlen utakat a [SECURITY.md](./SECURITY.md) sorolja fel.
- **Látható költség.** Az ágensenkénti token-használat és becsült költség megmutatja, melyik feladatkör mennyit fogyaszt.

## Hogyan működik

- Minden ágens egy Claude Code munkamenet, saját tmux session-ben, saját utasításokkal, API-tokennel és beállításokkal.
- Egy háttérszolgáltatás adja a REST API-t és a webes felületet (alapértelmezett port: 3420), egy másik a főágens csatornakapcsolatát.
- A közös állapot (feladatok, üzenetek, memória, jóváhagyások, audit naplók) PostgreSQL adatbázisban van.
- Az ágensek adatbázis-alapú üzenetsoron és közös blackboardon keresztül egyeztetnek.
- A kockázatos eszközhívások elé kapuk (hookok) kerülnek, amelyek tilthatják a hívást.

```
  Te (üzenetküldő, dashboard)
          |
  Főágens ---- Sub-ágensek (tmux, Claude Code)
          |            |
      Fleetward API + kapuk (hookok)
          |
      PostgreSQL (pgvector)
```

## Szolgáltatások

**Ágensek és munkaszervezés**
- Ágensek létrehozása és beállítása személyiség-leírással, modellválasztással és eszközkorlátozással.
- Kanban tábla határidőkkel, címkékkel és idővonal-nézettel.
- Ütemezett feladatok: nyelvi modellt használó és modell nélkül futó parancsfeladatok.
- Ötletláda, munkadokumentumok és ágensek által mentett fájlkimenetek.

**Tudás**
- Rétegzett memória (aktív, tartós, archív, megosztott) szöveges és szemantikus kereséssel; az újrarangsorolás bekapcsolható, alapból ki van kapcsolva.
- Skill-könyvtár az adatbázisban, felülvizsgálati állapotokkal: a többi ágenshez csak az élő skill jut el. Annál az ágensnél, amelyik írta, a saját fájlja már a felülvizsgálat előtt is hat.
- Memória-import fájlrendszerből és Confluence Cloudból. A Google Drive és a SharePoint forrás felvehető, de az importja még nem működik.

**Irányítás és ellenőrzés**
- Jóváhagyási kérések kategóriánként állítható autonómia-szinttel és lejárati idővel.
- Audit napló az ágensek naplózott írásairól és a hookok naplózott döntéseiről. A hálózati kapu tiltásai külön fájlba kerülnek.
- Titoktár (vault), amely a titkokat titkosítva tárolja, és futáskor adja át az ágenseknek.

**Kapcsolódás**
- Telegram, Slack vagy Discord csatorna (egyszerre egy aktív).
- E-mail: Google, illetve egy Microsoft 365 postafiók (Graph API), ez utóbbi választható csatlakozó, parancssori segédeszközzel, dashboard-beállítás nélkül ([beállítás](docs/m365-mail.md)).
- Google Docs olvasása és szerkesztése: választható csatlakozó, parancssori segédeszközzel ([beállítás](docs/google-docs.md)).
- MCP connectorok katalógusból, föderáció más példányok ágenseivel.

A dashboard magyarul és angolul használható.

## Elvek

- **Hiba esetén tiltás.** Ha egy blokkoló kapu időtúllépés vagy hiba miatt nem tud dönteni, a hívás nem megy át.
- **Ember dönt a kényes lépésekről.** A kimenő levél a felismert küldési utakon csak egyszer felhasználható jóváhagyással indulhat el, két dokumentált kivétellel (lásd [SECURITY.md](./SECURITY.md)).
- **Egy forrás az igazságra.** A közös állapot az adatbázisban él; a vault, a `.env` és az ágens-beállítások egy része fájlban marad.
- **Követhetőség.** A jóváhagyások, valamint a hook-döntések és az ágensek írásainak nagy része naplóba kerül.
- **Saját azonosítás.** Minden ágens saját tokennel hív; a közös dashboard-token egy paranccsal visszavonható.

## Amit nem tud (2026-12-31-i állapot)

- Az ágensek alapból engedélykérés nélkül használják az eszközeiket (kivétel a strict profil). A védelem a tiltólistákon és a kapukon múlik.
- Az adatbázis mentéséhez a mentő szerepkört és a jelszófájlt egyelőre kézzel kell beállítani; addig az éjszakai mentés hibát jelez.
- Nincs SSO vagy LDAP bejelentkezés.
- Nincs SIEM- vagy ticketing-integráció.
- Nincs személy szerinti érintetti kéréseket (hozzáférés, törlés) kezelő funkció.
- Az ágensek nincsenek operációsrendszer-szinten elválasztva: ugyanazzal a felhasználóval futnak. A kapuk szöveg- és útvonal-alapúak, a véletlen vagy figyelmetlen műveletet fogják meg, az elszánt kijátszást nem. Részletek: [SECURITY.md](./SECURITY.md).
- Az autonómia-szintek az ágens utasításainak részei, nem minden kategória mögött áll technikai kapu.
- Nincs magas rendelkezésre állás, egy gépen fut.
- MCP-szinten nincs tenant-szűrés, és a főágens tokenje admin jogú.
- A modellhívások alapból az Anthropic API-n mennek; ágensenként OpenRouter, DeepSeek vagy helyi Ollama is beállítható. Helyi modell kivételével a feldolgozott tartalom elhagyja a gépet.
- A Windows (WSL 2) telepítés jelenleg nem működik, ne használd.
- A kódban és a dokumentációban több helyen még a korábbi név szerepel; az átnevezés folyamatban van.

## Telepítés

Amire szükség van:
- macOS vagy Linux, Node.js 20.19 vagy újabb, de 24-nél régebbi, python3, tmux, git
- Claude Code CLI 2.1.314 vagy újabb (régebbi verzióval a hiba esetén tiltás nem garantált)
- előre létrehozott PostgreSQL adatbázis pgvector és unaccent kiterjesztéssel, három szerepkörrel
- Anthropic-előfizetés (OAuth token) vagy API-kulcs
- ajánlott: Ollama a szemantikus kereséshez (nélküle kulcsszavas keresés működik)

Az adatbázist a telepítő nem hozza létre: előbb kövesd a [PostgreSQL-előkészítést](./docs/pg-provisioning.md). Utána:

```bash
git clone <a repository címe> fleetward
cd fleetward
./install.sh
```

Az adatbázis mentéséhez a telepítés után állítsd be a mentő szerepkört és a jelszófájlt, lásd [PostgreSQL-előkészítés](./docs/pg-provisioning.md).

## Dokumentáció

- [Előfeltételek](./docs/fork-guide/hu/F00-elofeltetelek.md), [telepítés](./docs/fork-guide/hu/F01-telepites.md), [konfiguráció](./docs/fork-guide/hu/F02-konfiguracio.md)
- [Üzemeltetés](./docs/fork-guide/hu/F03-uzemeltetes.md), [architektúra](./docs/fork-guide/hu/F04-architektura.md), [csatornák](./docs/fork-guide/hu/F05-csatornak.md)
- [Felhasználói kézikönyv](./docs/user-guide/README.md) (a dashboardból is elérhető)
- [Biztonsági leírás](./SECURITY.md), [közreműködés](./CONTRIBUTING.md)

## Licenc

MIT, lásd [LICENSE](./LICENSE).
