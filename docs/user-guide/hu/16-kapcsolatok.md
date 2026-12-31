# 16 - Kapcsolatok

A Kapcsolatok nézet az összes külső integrációt egy helyen kezeli: MCP connectorok, föderált peer-kapcsolatok és memória-import forrásokat.

---

## MCP connectorok

Az MCP (Model Context Protocol) connectorok az ágensek számára elérhetővé tett külső eszközöket jelölik -- pl. fájlrendszer, GitHub, Hetzner, Gmail, Google Drive. A nézet két fülre tagolódik.

### Telepített connectorok

A **Telepített** fülön a rendszeren regisztrált MCP szerverek listája látható. Minden kártyán megjelenik:

- A connector neve és ikonja
- Az aktuális állapot (aktív / hibás / ismeretlen)
- Az ágenshez rendelt parancs és argumentumok (ha beállított)

A **Frissítés** gomb lefuttatja a szerver-oldali health-check-et és frissíti az állapotokat. A frissítés manuális, mert minden futás elindítja a konfigurált szervereket -- ezt kerüld sűrűn futtatni, ha sok stdio-típusú connector van telepítve.

### Connector katalógus (Galéria)

A **Galéria** fülön a telepíthető MCP connectorok böngészhető katalógusa látható. Szűrhetsz kategória szerint. Egy kártya kiválasztása megnyitja a telepítési ablakot, ahol megadhatod a szükséges konfigurációt (pl. API-kulcsok, elérési utak).

---

## Föderáció (kísérleti)

A Föderáció lehetővé teszi, hogy egymástól független rendszerek ágenseihez kapcsolódj. A föderált peer-kapcsolatokon keresztül az ágensek kölcsönösen látják egymás állapotát és üzeneteket küldhetnek egymásnak.

### Master-konfiguráció

Az oldal tetején a saját rendszer föderációs konfigurációja látható: a rendszer neve, a föderált hozzáférési URL és az aktuális összekapcsolt peer-ek száma.

### Peer-lista

A peer-ek táblázatban jelennek meg. Minden sor tartalmazza:

- A peer nevét és URL-jét
- Az aktuális kapcsolati állapotot (ok / hibás / ismeretlen)
- Az utolsó sikeres ping idejét

**Peer hozzáadása:** kattints a **+ Társ hozzáadása** gombra, add meg a nevet és az URL-t. A rendszer automatikusan próbál csatlakozni.

**Peer szerkesztése / törlése:** a sor végén lévő gombokkal.

### Működési elv

A föderáció két önálló telepítést köt össze úgy, hogy az adatbázisuk nem közös. A másik rendszer ágensének címzett üzenet először a helyi `agent_messages` táblába kerül. Az útválasztó ezután a peernek küldi `POST` kéréssel a peer `/api/federation/inbox` végpontjára, a peer kimenő tokenjével Bearer hitelesítésben. A forrás telepítés soha nem fér hozzá közvetlenül a peer adatbázisához.

A peer URL-jének `https`-nek kell lennie. Sima `http` csak loopback címnél fogadható el.

Kézbesítési szabályok:

- Ha a peer nem érhető el, 5xx állapottal válaszol, vagy 401-gyel elutasítja a tokent, az üzenet sorban marad és újrapróbálkozik. A sikertelen próbálkozások peerenként visszalépést indítanak: a várakozás 10 másodpercről indul, minden hibánál duplázódik, és legfeljebb 5 percig tart. A visszalépés alatt álló peer üzeneteit a rendszer nem próbálja újra, amíg a várakozás le nem telik.
- Minden más 4xx válasz azonnal hibásnak jelöli az üzenetet.
- Ha a sorban álló üzenetet a peer a peerhez tartozó türelmi ablakon belül sem fogadja el, az üzenet hibás lesz, a feladó pedig hibaértesítést kap. Az ablak alapértelmezése 60 perc. Peerenként a `abandonWindowMinutes` mezővel állítható, 5 perc és 7 nap között.

A föderáció alapból ki van kapcsolva. A főkapcsolóval kapcsolható be:

```bash
bash scripts/agent-api.sh --token admin POST /api/v1/federation/enabled '{"enabled": true}'
```

Kikapcsolt állapotban a bejövő föderációs kéréseket a rendszer elutasítja. A kikapcsolás minden függőben lévő kimenő üzenetet hibásnak jelöl.

### Kulcsregisztráció

A föderációnak nincs külön kulcscsere-parancsa. A peerek bearer tokenekkel hitelesítik egymást, ezeket kézzel kell kicserélni, mindkét irányban:

1. Vedd fel a partnert peerként az azonosítójával és az URL-jével. A válasz tartalmazza az adott peerhez tartozó `inboundToken` értéket. Ezt add oda a partnernek: ő a saját peer-bejegyzésében a neked szóló kimenő tokenként tárolja.

```bash
bash scripts/agent-api.sh --token admin POST /api/v1/federation/peers '{"id": "<peer-azonosito>", "baseUrl": "https://<partner-host>"}'
```

2. A partner ugyanezt elvégzi a saját oldalán, és elküldi neked a saját inbound tokenjét. Ezt a peer-bejegyzésed kimenő tokenjeként tárold:

```bash
bash scripts/agent-api.sh --token admin PATCH /api/v1/federation/peers/<peer-azonosito> '{"outboundToken": "<partner-inbound-token>"}'
```

3. Mindkét oldalnak el kell végeznie mindkét lépést. Kimenő token nélküli peer **párosítás folyamatban** állapotot kap, az neki szóló üzenetek pedig azonnal hibásak lesznek.

Ugyanez elvégezhető a Föderáció oldalon is: a **+ Társ hozzáadása** ablakban adható meg a kimenő token, a bejövő tokent pedig a peer sorából lehet megjeleníteni vagy újragenerálni.

Szabályok:

- A tokenek legalább 32 karakteresek.
- A peer-azonosítók kis- és nagybetűtől függetlenek, kisbetűvel tárolódnak. A saját rendszer-azonosítóval vagy már létező peer-azonosítóval megegyező azonosító nem fogadható el.
- Peerek hozzáadása, módosítása és token-rotálása admin tokennel (`--token admin`) történik.
- A bejövő token egy távoli rendszernek ad jogot üzenetet küldeni az ágenseidnek. Kezeld jelszóként.
- Bejövő token rotálása: `POST /api/v1/federation/peers/<peer-azonosito>/rotate-inbound-token`. A régi token azonnal érvénytelen, ezért a rotálás után azonnal értesítsd a partnert.

---

## Import

Az Import forrásokból rendszeres időközönként tölt be tartalmakat a memória-adatbázisba. Támogatott forrástípusok:

- **Helyi fájl** -- a szerveren elérhető könyvtárból
- **Google Drive** -- felvehető, de az importja még nem működik
- **SharePoint** -- felvehető, de az importja még nem működik
- **Confluence** -- Confluence oldalak

### Import-forrás kezelése

A források táblázatban jelennek meg. Minden soron látható a típus, a név, a szinkronizálási időköz, az utolsó szinkronizálás ideje és az állapot (aktív / inaktív).

**Forrás hozzáadása:** kattints a **+ Forrás hozzáadása** gombra.

**Manuális szinkron:** a **Szinkronizálás** gombbal azonnali szinkront indíthatsz.

**Szinkronnapló:** a **Napló** gombbal az adott forrás szinkronizálási előzményei tekinthetők meg.

**Letiltás / engedélyezés:** a forrás szüneteltetéséhez, az adatok törlése nélkül.

**Törlés:** az **Adatok törlése** gomb eltávolítja a forrásból betöltött összes memóriát; a **Törlés** gomb magát a forrás-bejegyzést is törli.

Globális adminként az oldalon megjelenik egy tenant-választó, amellyel a kiválasztott tenant import-forrásait kezelheted.

---

## Kapcsolódó fejezetek

- [12 - Vault](12-vault.md) -- connector hitelesítő adatok tárolása
- [04 - Ágensek](04-agensek.md) -- ágensekhez rendelt MCP connectorok
- [07 - Memória](07-memoria.md) -- importált tartalmak keresése
