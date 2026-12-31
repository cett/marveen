# Felhasználói kézikönyv / User Guide

Ez a kézikönyv a dashboard minden nézetét dokumentálja, magyar és angol nyelven.
This guide documents every view of the dashboard, in Hungarian and English.

Telepítési és üzemeltetési útmutató a rendszer saját példányának futtatásához: a 19-26 fejezetek. / Installation and operations guide for running your own instance of the system: chapters 19-26.

---

## Magyar (HU)

| # | Fejezet | Leírás |
|---|---------|--------|
| 01 | [Áttekintés](hu/01-attekintes.md) | Főoldal, rendszerállapot, csapat-aktivitás |
| 02 | [Kanban](hu/02-kanban.md) | Feladatkezelő tábla - kártyák, szűrők, prioritások |
| 03 | [Jóváhagyások](hu/03-jovahagyasok.md) | Ágens-kérések kezelése |
| 04 | [Ágensek](hu/04-agensek.md) | Ágens-konfiguráció és csatornák |
| 05 | [Üzenetek](hu/05-uzenetek.md) | Ágensek közötti üzenetváltások |
| 06 | [Feladatok](hu/06-feladatok.md) | Ütemezett feladatok és heartbeat-ek |
| 07 | [Memória](hu/07-memoria.md) | Ágens-memória keresése és kezelése |
| 08 | [Készségek](hu/08-keszsegek.md) | Skill-könyvtár |
| 09 | [Tudástár](hu/09-tudastar.md) | Ötletláda, Artifaktek, Munkadokumentumok |
| 10 | [Statisztikák](hu/10-statisztikak.md) | Token-használat, költségek, modell-eloszlás |
| 11 | [Beállítások](hu/11-beallitasok.md) | Rendszerkonfiguráció (9 szekció) |
| 12 | [Vault](hu/12-vault.md) `[ADMIN]` | Titkosított titkos kulcsok tárolása |
| 13 | [Audit](hu/13-audit.md) `[ADMIN]` | Rendszer-eseménynapló |
| 14 | [Adatmentés](hu/14-adatmentes.md) | Biztonsági mentések kezelése |
| 15 | [Felhasználók](hu/15-felhasznalok.md) `[ADMIN]` | Felhasználók és szerepkörök |
| 16 | [Kapcsolatok](hu/16-kapcsolatok.md) | MCP connectorok, föderáció, import |
| 17 | [Frissítések](hu/17-frissitesek.md) | Verzióellenőrzés, changelog, auth-recovery |
| 18 | [Profil](hu/18-profil.md) | Felhasználói profil és hozzáférés |

### Telepítés és üzemeltetés

| # | Fejezet |
|---|---------|
| 19 | [Előfeltételek](hu/19-elofeltetelek.md) |
| 20 | [Telepítés](hu/20-telepites.md) |
| 21 | [Konfiguráció](hu/21-konfiguracio.md) |
| 22 | [Üzemeltetés](hu/22-uzemeltetes.md) |
| 23 | [Architektúra](hu/23-architektura.md) |
| 24 | [Csatornák konfigurálása](hu/24-csatornak.md) |
| 25 | [MCP connectorok](hu/25-mcp.md) |
| 26 | [Fleet és tenant-kezelés](hu/26-fleet.md) |

---

## English (EN)

| # | Chapter | Description |
|---|---------|-------------|
| 01 | [Overview](en/01-overview.md) | Dashboard home, system status, team activity |
| 02 | [Kanban](en/02-kanban.md) | Task board - cards, filters, priorities |
| 03 | [Approvals](en/03-approvals.md) | Agent action request management |
| 04 | [Agents](en/04-agents.md) | Agent configuration and channels |
| 05 | [Messages](en/05-messages.md) | Inter-agent message exchange |
| 06 | [Tasks](en/06-tasks.md) | Scheduled tasks and heartbeats |
| 07 | [Memories](en/07-memories.md) | Agent memory search and management |
| 08 | [Skills](en/08-skills.md) | Skill library |
| 09 | [Knowledge Base](en/09-knowledge.md) | Ideas, Artifacts, Workspace Docs |
| 10 | [Statistics](en/10-statistics.md) | Token usage, costs, model distribution |
| 11 | [Settings](en/11-settings.md) | System configuration (9 sections) |
| 12 | [Vault](en/12-vault.md) `[ADMIN]` | Encrypted secret storage |
| 13 | [Audit](en/13-audit.md) `[ADMIN]` | System event log |
| 14 | [Backups](en/14-backups.md) | Backup management |
| 15 | [Users](en/15-users.md) `[ADMIN]` | Users and roles |
| 16 | [Connections](en/16-connections.md) | MCP connectors, federation, import |
| 17 | [Updates](en/17-updates.md) | Version check, changelog, auth-recovery |
| 18 | [Profile](en/18-profile.md) | User profile and access |

### Installation and operations

| # | Chapter |
|---|---------|
| 19 | [Prerequisites](en/19-prerequisites.md) |
| 20 | [Installation](en/20-installation.md) |
| 21 | [Configuration](en/21-configuration.md) |
| 22 | [Operations](en/22-operations.md) |
| 23 | [Architecture](en/23-architecture.md) |
| 24 | [Channel configuration](en/24-channels.md) |
| 25 | [MCP connectors](en/25-mcp.md) |
| 26 | [Fleet and tenant management](en/26-fleet.md) |

---

## Gyors kezdés / Quick start

```bash
git clone https://github.com/cett/marveen.git
cd marveen
./install.sh          # macOS / Linux
```

A Windows (WSL 2) telepítés jelenleg nem működik, ne használd. / Installing on Windows (WSL 2) does not work at the moment; do not use it.

Dashboard: `http://localhost:3420`

---

> Az `[ADMIN]` jelölésű fejezetek csak rendszergazdák számára láthatók.
> Chapters marked `[ADMIN]` are visible to administrators only.
