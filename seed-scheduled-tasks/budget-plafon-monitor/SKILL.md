---
name: budget-plafon-monitor
description: 6 óránkénti, LLM nélküli ellenőrzés: a havi tokenkeretek (cost_budgets) és a heti Claude-előfizetési keret. Csak küszöb elérésekor küld üzenetet.
---

# Budget- és heti Claude-keret ellenőrzés (6 óránként)

## Mikor fut
Cron `0 */6 * * *` (naponta 4x). `command` típusú feladat: a dashboard LLM és
tmux session nélkül futtatja, ezért elfoglalt ágens mellett sem marad ki.

## Mit futtat
```bash
cd {{INSTALL_DIR}} && node_modules/.bin/tsx scripts/with-config.ts budget-alert-check
```
(Kézzel ugyanez: `npm run budget-alert-check`.)

## Havi tokenkeret
A budgeteket a `cost_budgets` tábla adja, a parancs a folyó havi
tokenfogyasztást veti össze velük. Riasztás a `warning_threshold` és a
`hard_threshold` elérésekor, cooldownnal (warning 24h, hard 6h,
`store/budget-alert-state.json`).

## Heti Claude-keret
A dashboard által mutatott heti keret (`quota.sevenDay`) 80 és 100 százaléknál
egyszer jelez keretidőszakonként (`store/quota-alert-state.json`). Több
előfizetésnél a fő ágens aktív előfizetése számít, és az üzenet megnevezi; ha
nem azonosítható, azt írja ki. Nincs riasztás, ha az adat hiányzik, 6 óránál
régebbi (`QUOTA_MAX_AGE_SEC`), vagy az időszak már lejárt.

## Hiba
Elküldöttnek csak a csatorna által visszaigazolt üzenet számít, a többit a
következő futás újra próbálja. Nem 0 kilépési kódnál (valódi hiba, vagy egy
esedékes riasztás nem jutott el) a command-feladat egyszer riaszt, és jelzi a
helyreállást is. Állapot: `store/command-task-health.json`.

## Buktatók
- A budget `amount` mezője TOKEN MENNYISÉG, nem pénzösszeg. A
  `store/costops-config.json.example` a helyes formátumot mutatja.
- A folyó hónap fogyasztása a `token_usage` és a `token_usage_monthly` táblák
  összege.
- `block_on_hard: true` jelenleg csak a riasztás szövegébe kerül bele, nincs
  tényleges blokkolás.
- A hibariasztás Telegramon megy; más csatornánál a hiba a health-fájlban
  látszik.
