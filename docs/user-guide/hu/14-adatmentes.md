# 14 - Adatmentés

Az Adatmentés nézet a telepítés fájlalapú biztonsági mentéseit kezeli (titkok, vault, skillek, ütemezett feladatok, ágens-fájlok). Innen indíthatsz manuális mentést, ellenőrizheted a mentések épségét, és törölheted a régi fájlokat.

Az adatbázis PostgreSQL, és **nincs benne** ezekben az archívumokban. PostgreSQL-telepítésen a `backup.sh` az archívum mellé az adatbázis-dumpot is elkészíti (lásd [22 - Üzemeltetés](22-uzemeltetes.md#postgresql-telepítés-mentés-és-visszaállítás)); a kiépítés leírása a `docs/pg-provisioning.md` fájlban van.

---

## A mentési lista

Az oldal betöltésekor megjelenik a mentések táblázata. Minden sor tartalmazza:

- **Fájlnév** -- a mentési fájl neve (időbélyeggel)
- **Méret** -- fájlméret (B / KB / MB)
- **Idő** -- a mentés készítésének helyi ideje
- **Ellenőrzőösszeg** -- SHA-256 hash (ha rögzítve lett); a hash első 12 karaktere látható, a teljes érték a cella fölé húzva jelenik meg

Az oldal tetején összesítő adatok láthatók: mentések száma és az utolsó mentés időpontja.

---

## Manuális mentés futtatása

A **Mentés futtatása** gomb azonnali biztonsági mentést indít. A mentés elkészülte után (kb. 3 másodperccel) a lista automatikusan frissül.

Parancssorból ugyanez a szkript futtatható a telepítési könyvtárban:

```bash
bash scripts/backup.sh
```

Az archívum a `backups/` könyvtárba kerül `fleet-archive-YYYYMMDD-HHMMSS.tar.gz` néven, SHA-256 sidecar fájllal (`.sha256`). Ha van vault, a mesterkulcsa a `fleet-archive-YYYYMMDD-HHMMSS.vault-key` fájlba kerül (0600 mód). A régebbi build `claudeclaw-YYYYMMDD-HHMMSS.tar.gz` néven írt archívumai is megmaradnak: listázzák, ellenőrzik, az archívumszámba beleszámítanak, és együtt törlődnek az újakkal. Ezt a fájlt az archívumtól külön tárold: lásd [Vault mesterkulcs](22-uzemeltetes.md#vault-mesterkulcs).

---

## Ellenőrzőösszeg-ellenőrzés

A **Verify** gomb az adott mentési fájl épségét ellenőrzi: a rendszer újraszámolja az SHA-256 hash-t és összeveti a tárolt értékkel. Az eredmény az oldal alján megjelenő panelen jelenik meg. Ha az ellenőrzőösszeg hiányzik (régi mentések esetén), a cella kötőjelet mutat.

---

## Ütemezett éjszakai mentés

A mentés minden éjjel automatikusan is lefuthat parancs típusú feladatként (lásd [06 - Feladatok](06-feladatok.md)). Egy ilyen feladat a telepítési könyvtár `scripts/backup.sh` szkriptjét futtatja közvetlenül, AI ágens nélkül, így a mentés nem függ attól, hogy elérhető-e egy modell vagy egy ágens-munkamenet. Tipikus beállítás:

- ütemezés: `0 3 * * *` (minden éjjel 03:00, a szerver időzónája szerint)
- típus: `command`, a parancs `bash <telepítési könyvtár>/scripts/backup.sh`
- `timeoutMs`: `1200000` (20 perc) a telepített feladatban. PostgreSQL-telepítésen a dump is ebben a keretben fut (lásd [22 - Üzemeltetés](22-uzemeltetes.md#postgresql-telepítés-mentés-és-visszaállítás)). A korábban létrehozott feladat a régi, 120000-es korlátot tarthatja, amíg nem frissül
- `failThreshold`: `1`, így a sikertelen mentés már az első hibánál Telegram-riasztást küld, nem csak a másodiknál; egy későbbi sikeres futás "helyreállt" üzenetet küld

A telepítő a fenti értékekkel `nightly-backup` néven létrehozza ezt a feladatot, így friss telepítésen megvan. Ha hiányzik, a Feladatok fejezetben leírtak szerint hozd létre. Az egyes futások eredménye a `store/command-task-health.json` fájlban rögzítődik. Az általa készített mentések a fenti listában ugyanúgy megjelennek, mint a kézi mentések.

---

## Megőrzési beállítás

A **Megőrzés** legördülő az automatikusan megőrzött mentések számát állítja be: 10, 30, 60 vagy 180 (alapérték 30). A beállítást a **Mentés** gombbal rögzítheted. A következő mentési futtatástól érvényes, újraindítás nem kell.

Minden futás a legfrissebb archívumokból ennyit tart meg, a régebbieket a hozzájuk tartozó `.sha256` fájlokkal együtt törli (PostgreSQL-telepítésen a régebbi dumpokat is). Ha még nincs korábbi szám, vagy az új szám kisebb a legutóbb alkalmazottnál, az első olyan futás, amely törölne, nem töröl semmit: a főágens értesítést kap, és ugyanezt a számot legalább 6 órával későbbi futás alkalmazza.

A parancssorból a `BACKUP_KEEP` egyetlen futásra állítja a számot: `BACKUP_KEEP=14 bash scripts/backup.sh`. A szkript a számot ebben a sorrendben veszi: a saját shell-környezetéből, aztán a mentett beállításból, majd a `.env` fájlból, végül 30-ból. A környezetben megadott érték, ha nem legfeljebb 9 jegyű pozitív egész szám, a futást még azelőtt leállítja, hogy bármit írna (kilépési kód: 2). Hibás mentett vagy `.env`-érték esetén nem töröl semmit.

---

## Mentés törlése

A **Törlés** gombra kattintva megerősítő ablak jelenik meg. Törlés után a fájl visszaállíthatatlan.

---

## Kapcsolódó fejezetek

- [06 - Feladatok](06-feladatok.md) -- parancs típusú feladatok és ütemezés
- [11 - Beállítások](11-beallitasok.md) -- mentés-megőrzési beállítás
- [13 - Audit napló](13-audit.md) -- rendszeresemények nyomon követése
- [22 - Üzemeltetés](22-uzemeltetes.md#mentés-és-visszaállítás) -- visszaállítási lépések, API-tokenek és skill-fájlok visszaállítás után
