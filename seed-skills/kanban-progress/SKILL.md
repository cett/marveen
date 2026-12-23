---
name: kanban-progress
description: Set the phase and the percent of a kanban card, and decide when to change them or close the card. Use when you start or finish a stage of a card, when you create a subtask, or when a card's progress is asked for. Trigger on "kanban phase", "kanban progress", "fázis", "haladás", or a card that needs its phase or percent updated.
---

# Kanban progress: phase and percent

## When to use

- You start a stage of a card (planning, development, gates, CI, review, QA, merge, measurement).
- A stage of a card is finished and the work moves to the next one.
- You create a subtask under a card, or someone asks how far a card is.

## The two fields

- `phase`: one of `plan`, `dev`, `gates`, `ci`, `review`, `qa`, `merge`, `measure`, or `null` (not stated).
  - `plan`: the work is being planned (terv)
  - `dev`: the change is being written (fejlesztés)
  - `gates`: the local checks run (kapuk)
  - `ci`: the remote checks run (CI)
  - `review`: someone reads the change (review)
  - `qa`: the change is tested as a user would use it (QA)
  - `merge`: the change is merged (merge)
  - `measure`: the result is measured after the change (mérés)
- `progress`: a whole number from 0 to 100, or `null` (not stated).
  - Change it only when a stage is finished, roughly at 25, 50 and 75.
  - If you cannot estimate it, leave it `null`. Do not invent a number.

Nothing else is accepted. A value outside this list, a fraction (12.5), a number in quotes ("50"), or a number above
100 or below 0 is refused with HTTP 400 and nothing is written. Send a valid value; do not round or clamp it yourself.

## How to write them

Read the card first, so you know what is already stored:

    bash scripts/agent-api.sh --agent <your-agent-id> GET /api/kanban/<card-id>

Set one or both fields with PUT. A field you leave out keeps its stored value. An explicit `null` clears it:

    bash scripts/agent-api.sh --agent <your-agent-id> PUT /api/kanban/<card-id> '{"phase":"dev","progress":25}'
    bash scripts/agent-api.sh --agent <your-agent-id> PUT /api/kanban/<card-id> '{"progress":null}'

A new card takes the same two fields in its body:

    bash scripts/agent-api.sh --agent <your-agent-id> POST /api/kanban '{"title":"...","phase":"plan"}'

Send only the fields you change. Do not send a whole card back with values you did not read, because a stale value
would overwrite a newer one.

## When to change the phase

- Set the phase when a card or subtask starts, not when it ends.
- Move to the next phase when the previous one is actually finished (for example, `gates` only after the local checks
  pass, `ci` only after the change is pushed and the remote checks are running).
- A card that is `done` keeps its last phase and percent. The board shows a done card with a stated percent as 100%, so
  you do not need to set `progress` to 100 when you close it. A done card with no percent stated shows no percent.

## Subtasks

- Create a subtask only for real work. A card that moves to `in_progress` wakes the agent assigned to it.
- The CI and merge subtasks belong to the coordinator of the fleet, who keeps them on their own cards.

## Mistakes

- `400 invalid_value` with `field: "phase"` or `field: "progress"`: the value is not in the allowed set. Send one that is.
  Do not retry the same value.
- `404` on a card: the card is missing or belongs to another tenant. Check the card id; do not look for another way in.

## Check

After a write, read the card back with the GET call above. The `phase` and `progress` you sent must be there, and any
field you did not send must be unchanged.
