# Fork Guide

Telepítési és üzemeltetési útmutató a rendszer saját példányának futtatásához.

**Installation and operations guide for running your own instance of the system.**

---

## Tartalom / Contents

| # | Magyar | English |
|---|--------|---------|
| F00 | [Előfeltételek](hu/F00-elofeltetelek.md) | [Prerequisites](en/F00-prerequisites.md) |
| F01 | [Telepítés](hu/F01-telepites.md) | [Installation](en/F01-installation.md) |
| F02 | [Konfiguráció](hu/F02-konfiguracio.md) | [Configuration](en/F02-configuration.md) |
| F03 | [Üzemeltetés](hu/F03-uzemeltetes.md) | [Operations](en/F03-operations.md) |
| F04 | [Architektúra](hu/F04-architektura.md) | [Architecture](en/F04-architecture.md) |
| F05 | [Csatornák konfigurálása](hu/F05-csatornak.md) | [Channel configuration](en/F05-channels.md) |
| F06 | [MCP connectorok](hu/F06-mcp.md) | [MCP connectors](en/F06-mcp.md) |
| F07 | [Fleet és tenant-kezelés](hu/F07-fleet.md) | [Fleet and tenant management](en/F07-fleet.md) |

---

## Gyors kezdés / Quick start

```bash
git clone https://github.com/Szotasz/marveen.git
cd marveen
./install.sh          # macOS / Linux
```

A Windows (WSL 2) telepítés jelenleg nem működik, ne használd. / Installing on Windows (WSL 2) does not work at the moment; do not use it.

Dashboard: `http://localhost:3420`
