# Tasks

The Tasks view manages scheduled tasks. Each task is assigned to a specific agent and runs automatically on a cron schedule - the task runner checks for due tasks every 15 seconds. The exception is the command type, which runs a shell command directly and does not involve an agent (see below).

---

## Task types

| Type | Description |
|------|-------------|
| **Task** | Always delivers a result notification after each run |
| **Heartbeat** | Notifies only when something important or urgent is found; silent runs produce no output |
| **Command** | Runs a shell command directly, with no AI agent involved; sends a Telegram alert after repeated failures |

Use the heartbeat type for continuous background monitoring (e.g. calendar, email, kanban watching), and the plain task type when you always want to see the result. Use the command type for plain infrastructure jobs that need no AI, such as a nightly backup.

---

## Views

Tasks can be viewed in three layouts:

- **List** - a table of all tasks
- **Timeline** - daily breakdown showing runs on a horizontal track
- **Week** - calendar-style weekly view

---

## List columns

| Column | Description |
|--------|-------------|
| **Type** | Task, Heartbeat or Command |
| **Name** | Unique identifier (cannot be changed after creation) |
| **Description** | Optional short text |
| **Schedule** | Cron expression in human-readable form |
| **Agent** | Which agent runs it (not used for execution by command tasks) |
| **Status** | Live (no badge), or a badge: **draft** (never approved yet) or **awaiting review** (approved before, changed since; see [Editing a live task: re-review](#editing-a-live-task-re-review)) |
| **Tenant** | The tenant the task belongs to, shown as a small badge next to the agent (global admins only, see [Tenants and tasks](#tenants-and-tasks)) |
| **Actions** | Activate (draft and awaiting-review tasks only, admins only) / Run now / Pause / Resume / Run history / Delete; click the row to edit |

---

## Creating a new task

1. Click the **+ Task** button.
2. Global admins: pick the **Tenant** the task belongs to (the field is at the top of the dialog; see [Tenants and tasks](#tenants-and-tasks)). Everyone else has no such field, the task goes to their own tenant.
3. Enter a name (unique, cannot be changed later) and an optional description.
4. Select the task type (Task / Heartbeat / Command). A command task asks for a shell command, an optional timeout and the number of consecutive failures after which an alert is sent, instead of a prompt; see [Command tasks](#command-tasks).
5. For heartbeat tasks, you can choose a built-in template as a starting point:
   - **Calendar** - watch for upcoming events (every 15 minutes)
   - **Email** - watch for urgent messages (every 30 minutes)
   - **Kanban** - watch for overdue cards (every 2 hours)
   - **Full** - calendar + email + kanban combined (every 15 minutes)
6. Write the prompt (instruction) the agent will receive.
7. Set the schedule:
   - **Daily** / **Weekdays** / **Mondays** / **Fridays** - with a specific time
   - **Hourly** / **Every 2 h** / **Every 4 h** / **Every 30 min** - fixed interval
   - **Custom** - any cron expression
8. Select the target agent. When the dialog has a tenant field, the list only offers the agents that serve the picked tenant.
9. Click **Save**.

Who creates a live task: only a signed-in admin. A task that anyone else creates (a tenant user in the dashboard, a user with an API token, an agent) starts as a **draft** and does not run until a signed-in admin activates it. A tenant can have at most **20** tasks waiting for review (drafts plus tasks awaiting review) at the same time: the 21st draft is refused with a 400 error (token `limit_exceeded`, "This tenant already has N schedules waiting for review (max 20); an admin must activate or delete some first"). Live tasks do not count, deleting a task frees a slot, editing a task the tenant already has is never blocked by the cap, and a signed-in admin creating a live task is not subject to it.

---

## Running a task now

The **Run now** button in the list row runs the task immediately, outside its schedule. It is disabled for tasks that are not live yet, and a paused task cannot be run.

- For a task or heartbeat, the prompt is delivered to the assigned agent. If the agent is busy, the delivery is parked and retried.
- For a command task, the shell command is executed directly and the request returns at once with `command: started` (the confirmation toast shows it too). The outcome is not part of that response; it is recorded asynchronously (see [Command tasks](#command-tasks)). The same is available through `POST /api/schedules/{name}/run`.

---

## Command tasks

A command task runs a raw shell command (`bash -lc`) on the server. There is no AI model and no agent session involved, so it costs no tokens and works even when the agent is stopped or busy. It is meant for checks and jobs that must not depend on an AI: a nightly backup, a token refresh, a disk check.

| Setting | Meaning |
|---------|---------|
| `command` | The shell command to run |
| `timeoutMs` | Time limit in milliseconds (default 10000). It counts the time the computer was awake: a sleep in the middle of a run is not charged to the command |
| `failThreshold` | Consecutive failures before an alert is sent (default 2) |

How it behaves:

- **Success and failure** - exit code 0 is a success. Any other exit code, a failure to start, or hitting the time limit is a failure. Standard output is discarded; the first 200 characters of the error output are kept as the failure detail.
- **Not held back** - a command task ignores the skip-if-busy option, the usage-quota hold-back and the pre-check that apply to agent tasks.
- **Asynchronous** - the command runs in the background and never blocks the dashboard, so it may even call the dashboard's own API. When the time limit is reached, the whole process tree the command started is stopped (a polite stop first, a forced kill after 2 seconds), not just the shell.
- **No overlap** - if the previous run is still going when the next one is due, or when you press Run now, the new run is skipped instead of started twice.
- **After downtime** - if the dashboard was down when a command task was due, the run is caught up on the next start as long as it is at most 24 hours old by default (tasks: 3 hours, heartbeats: 30 minutes). Older occurrences are recorded as missed.

### Health file and failure alerts

Every run updates `store/command-task-health.json`, which holds one entry per command task: the number of consecutive failures, whether an alert has already been sent, the last status (`ok`, `findings` or `fail`), the time of the last run (milliseconds since the epoch) and `lastDetail`, why the last run ended as it did (the exit code with the start of the error output, or the timeout).

- A success resets the failure counter.
- When the counter reaches `failThreshold`, one Telegram alert goes to the owner with the failure detail. Further failures do not repeat the alert.
- The first success after an alert sends a single "recovered" message and clears the alert state.
- A command that checks something and has a report (a monitor) can exit with code `42`. That is a **finding**, not a failed run: it does not count as an error on the Overview, does not touch the failure counter, and sends one "finding" alert when the findings start (and a "recovered" message after the first clean run). Any other non-zero exit stays a failure.
- Alerts need the Telegram bot token and the owner chat to be configured; otherwise the alert is skipped and only written to the log. The alert text is currently always Hungarian.

Each finished run is also added to the task's run history. The badge in the list (`command ran`) only tells that the run was started; read the health file for the result.

### Setting one up

Choose the **Command (shell, no LLM)** type in the New task dialog. The dialog then asks for the **Command** (required), the **Timeout (ms)** and **Alert after this many consecutive failures**, and the prompt is not required and is not sent. The Edit dialog shows an existing command task the same way with the type selector disabled, and keeps its type when you save it.

Through the API, `POST /api/schedules` with `type` set to `command` needs a `command` and no `prompt`; `timeoutMs` and `failThreshold` are optional positive integers.

The server refuses a change that would turn a command task into another type unless the request explicitly sends `allowTypeChange: true`, so an older client cannot convert it by accident.

---

## Required MCP servers

A task that works through an MCP server (for example email or calendar) can declare the servers it needs with `requires.mcp_servers` in its configuration. Before the prompt is delivered, the scheduler checks that each named server has a live process under the agent's session.

- If a required server is proven to be missing, the prompt is not delivered. The run is held and retried on later checks until the server is back, and the dashboard log names the missing server.
- The check sees servers configured at user level, in the project and in the agent's own configuration. If the same server name is defined in more than one of them, the agent's own configuration wins, then the project, then user level. Servers started through `npx`, `bunx` or `pnpm dlx` are recognised by their package name.
- Servers that cannot be identified by a process (remote URL-based servers, an unreadable configuration) and sessions on a remote host are not checked and count as available.
- Command tasks have no MCP requirements check.

---

## Run history and skipped runs

The **Run history** action in the list row shows the latest 10 runs of a task: the time, the status and an estimated token use. The usual statuses are shown as OK, Error and Skipped; any other status is shown under its stored name.

The scheduler does not let a due occurrence of an enabled task disappear without a trace. When an occurrence is due but the task is held back, one row is added to the run history, once per occurrence and once for every agent the task would have run on:

| Status | Meaning |
|--------|---------|
| `skipped_not_live` | The task is enabled but still a draft or awaiting review, so the review gate holds it back. Every due occurrence is recorded. |
| `skipped_disabled` | The task was switched off together with most of the other tasks at once (see below). Every due occurrence is recorded for as long as it stays off, for at most 24 hours. |
| `skipped_tenant_mismatch` | The task is enabled and live, but its tenant and agent no longer fit together: the agent was switched off for the task's tenant, the tenant was disabled or its main agent changed, or the agent no longer exists. Every due occurrence is recorded until the pair is valid again. |
| `skipped_author_inactive` | The task is enabled and live, but the user who last wrote its content may no longer write schedules: the account was deleted or disabled, or its role lost schedule access (a tenant user only counts on its own tenant, never on the default one). Every due occurrence is recorded until the author is valid again or an admin takes the task over. |
| `skipped_author_unverifiable` | The same check could not be made at that moment (the user lookup failed), and the scheduler does not run what it cannot check. The task runs again by itself at the next occurrence once the lookup works. |

These rows only record that the occurrence was held back; the task is not run. A task you pause on your own, or a single toggle, is the normal switch: it leaves no row.

`skipped_author_*` exists because a task runs with the authority of whoever wrote it: when that person leaves, is disabled or loses the right to write schedules, their tasks must not go on running unseen. A task with no user behind it (a built-in task, one made through an API token or by an agent) is not checked. The owner gets one Telegram alert per task when it stops (the text is currently always Hungarian), the occurrences show in the dead-letter view and in the run history, and the **Schedules** list marks the row with an **author inactive** or **author not verifiable** badge. An admin fixes it with **Take over** on that row (or `POST /api/v1/schedules/<name>/adopt`): the admin becomes the author, and nothing else changes - the task keeps its status, its content, its pause state and its approval record, so taking over never approves a draft or a held task. The task then runs again at its next occurrence; a task whose author becomes valid again (the account is re-enabled) also resumes without any admin action. **Run now** answers 409 `author_inactive` or `author_unverifiable` for a live task in this state, an admin included. Taking over ties the task to your account: it stops if your account is disabled or loses the admin role. Each row shows who wrote the task and who approved it (admins), or only that it was approved and when (everyone else). Such rows count towards the mass-held-back alert below.

`skipped_tenant_mismatch` exists because a task of a tenant has to run on an agent that serves that tenant: the agent's session takes the tenant, and with it the tenant's skills, from the task. Before this check such a task kept running and its skills stayed locked without anyone noticing. Now it does not run, and the owner gets one notification when the breakage starts (a Telegram message, if the Telegram bot token and owner chat are configured, naming the task, the agent and the tenant; the text is currently always Hungarian; plus an audit log entry). The notification is not repeated while the task stays broken, and it comes again after a later breakage (or after a dashboard restart, since the flag is kept in memory). To fix it, enable the agent for the tenant again, or edit the task and move it to a tenant and agent that fit. Command tasks run no agent and are never held back by this check. Such rows count towards the mass-held-back alert below.

When most enabled tasks are held back at the same time (at least 4 tasks in play and more than half of them), the scheduler treats it as a fault instead of a deliberate pause. The owner then gets one Telegram alert listing the held tasks (if the Telegram bot token and owner chat are configured; the alert text is currently always Hungarian), and the event is also written to the audit log. There is no new alert until the situation has ended. If you see such an alert, check the **Status** and enabled state of the tasks, and that each task's tenant and agent still fit together.

---

## Pausing and resuming

The pause or play button in the list row temporarily pauses or resumes a task. A paused task does not run, but its configuration is preserved.

---

## Editing

Click a task row or select its edit icon to open the edit modal. The task name cannot be changed; all other fields can be edited. Global admins can also change the tenant here, which has a consequence: see [Moving a task to another tenant](#moving-a-task-to-another-tenant). Whoever is not a signed-in admin can edit the tasks of their own tenant too, with one consequence for live tasks: see the next section.

---

## Editing a live task: re-review

An approved (live) task is only trusted for the content that was approved. When someone other than a signed-in admin changes what the task executes, the change is saved but the task goes back to review.

**Who triggers it.** Every caller who is not a signed-in admin: a tenant user in the dashboard, a user with an API token, and an agent calling with the shared dashboard token (the shared token carries the admin role, but it is not a person looking at the screen). A device key or a federation principal cannot change scheduled tasks at all. A signed-in admin editing a task never sends it back to review.

**Which changes trigger it.** A change to any of: the prompt, the command, the type, the schedule, the agent, the target session, the timeout, the failure threshold, and the skip-if-busy and force-send options. These do not: the **description** and the **enabled** state (pause and resume). Sending back the values the task already has, which the dashboard does on every save, is not a change and does not trigger it. A task that is not live (a draft, or already awaiting review) keeps its status when edited, and nobody is notified again.

**What happens.**

- The edit is written, so the admin reviews the new content, not a lost one. The task status becomes `pending_review` and the task stops running: the scheduler skips every due occurrence and records each one in the run history as `skipped_not_live` (see [Run history and skipped runs](#run-history-and-skipped-runs)). Run now and Pause are disabled in the dashboard for a task that is not live, and the API refuses a manual run from a non-admin (`409 not_live`); only a signed-in admin may run a task that is not live yet, to preview it. The task stays this way until an admin activates it.
- The list shows the badge **awaiting review**. After saving, the dashboard says: "Saved. The task is paused until an admin approves the change". Through the API, the save answers `{ ok: true, status: "pending_review", review_required: true, changed: [...] }` with the names of the fields that triggered the review; a save that does not trigger it answers a plain `{ ok: true }`.
- The main agent gets one message from the system that starts with `[SCHEDULE_REVIEW]` and names the task, the tenant, the reason (`edited`, or `created` for a draft a non-admin created), the changed fields and who made the change. It is sent at most once an hour per task and reason, and a message that cannot be delivered never makes the save fail. What the main agent does with it, for example telling the owner on Telegram, depends on its own instructions.
- Every task write (create, edit, pause or resume, delete, activate) is recorded in the audit trail with who did it and which fields changed. A task sent back to review is recorded as `review_requested`.

**How an admin approves.** A signed-in admin clicks **Activate** on the row of the draft or awaiting-review task; nobody else can (a non-admin gets 403, with or without the button). The dashboard sends along the content fingerprint it displayed (`contentHash`, which `GET /api/schedules` returns for every task; it covers the prompt, command, type, schedule, agent, target session, timeout, failure threshold and the two busy options, not the description or the enabled state). If the task was edited again after the admin loaded the list, the activation is refused with `409 stale_revision` and nothing changes: the dashboard says "The task changed after you opened it -- review the current version and activate again", reloads the list, and the admin activates what is now on screen. So a task edited between looking at it and clicking cannot be approved unseen. A caller without a screen, for example a script run by an admin, may omit the fingerprint (`expected_hash`, a query parameter of `POST /api/schedules/{name}/activate`); activation then works without the check.

**Moving a task to another tenant** is a separate rule (the task becomes a draft, see below) and does not go through this one.

---

## Tenants and tasks

Every scheduled task belongs to exactly one tenant. There is no tenant-less "fleet" scope: the tasks that keep the system itself running (nightly backup, memory maintenance, the monitors) belong to the `default` tenant, and so does a task a signed-in admin creates without naming a tenant. An agent that creates a task without a tenant it can be tied to is refused. The server-side rule is in [26 - Fleet](26-fleet.md#tenant-ownership-of-scheduled-tasks).

### What each user sees

- **Global admins** get a tenant selector at the top of the view, a **Tenant** field in the task dialog and a tenant badge on every row. The selector offers **All tenants** or one tenant; the "fleet only" option no longer exists.
- **Everyone else** sees no selector, no field and no badge. They only get the tasks of their own tenant, and anything they create belongs to it. A task of another tenant does not show up, and asking for it directly answers as if it did not exist.

### The tenant field in the dialog

The field sits at the top of the New task and Edit task dialogs (global admins only). A new task starts on the tenant the list is currently filtered to, or on `default` when the filter shows all tenants. When you pick another tenant, the agent list narrows to the agents that serve it; the current agent stays selected only if it is still on the list.

Which agents a task may name:

- **`default` tenant** - the main agent, plus any agent that is not enabled for a specific tenant or is explicitly enabled for `default`.
- **Any other tenant** - only an agent enabled for that tenant (or that tenant's own main agent). The fleet main agent is not allowed there, and neither is the API-only value `all` (a fan-out to every agent cannot belong to one tenant). A task of such a tenant must name its agent.

The server checks the same rule on save, so a combination that is not valid is refused with a 400 error (also for admins), and an unknown or disabled tenant is refused too.

### Moving a task to another tenant

Only a signed-in global admin can change the tenant of an existing task. Anyone else who sends a different tenant gets a `403`, the shared agent token included. The dialog warns about the consequence as soon as you pick a different tenant: **the task goes back to Draft and has to be activated again**. After saving, a notice says so ("Task moved (tenant name), now a draft: activate it again"). The move is checked like a new task: the agent has to serve the new tenant, so change both together when the old agent does not. A move does not send a `[SCHEDULE_REVIEW]` message to the main agent; the audit log records it as an ordinary task update with the new tenant. The `retargeted` message is a different thing: it belongs to the starter pack's own re-aim, see [When the tenant's agent changes](#when-the-tenants-agent-changes). An edit that leaves the tenant alone does not move the task; its status changes only through the [re-review rule](#editing-a-live-task-re-review).

### Tasks created through a chat or by an agent

A tenant user with write access to scheduled tasks (the `agent` role, see [15 - Users](15-users.md)) can create and edit tasks of their own tenant in the dashboard too: the **+ Task** button, the edit dialog and the Run now, Pause and Delete actions are available to them, and every task they create is a draft. Users with a read-only role (`read_only`, `viewer`) see the tasks but the **+ Task** button is hidden and the row actions are disabled. For everyone who is not an admin the **Activate** button is disabled, because activation is the approval step itself. A user can also ask their agent in the chat, and the agent creates the task through the API. A task created by an agent:

- belongs to the tenant of the request the agent is serving at that moment (the tenant the chat is bound to), or to the agent's only tenant when it serves just one;
- is always created as a **Draft**: it does not run until a signed-in admin activates it. The row shows the tenant badge, and the Activate button's tooltip names the tenant, so the admin sees whose task it is before approving it;
- is refused with a 400 error ("The task needs a tenant", token `tenant_required`) when the tenant cannot be determined, for example when an agent that serves several tenants has no request in progress. In that case the admin creates the task in the dashboard, or asks the agent again from inside a tenant's chat.

The tenant is recorded from what the agent reports about itself, which is why the task never goes live on its own: the activation step is where a wrong tenant is caught.

### What an edit can change

Besides the tenant move, the fields an edit can change are the description, prompt, schedule, enabled state, type, the busy and send options, the target session and the command settings. Changing most of these on a live task as a non-admin sends it back to review (see [Editing a live task: re-review](#editing-a-live-task-re-review)). The review status (Draft, Live), the tenant and the runner script options (pre-check, catch-up and stuck limits, required MCP servers) are never set by the fields of an edit, even when a request sends them: the status changes through Activate (or to pending review, see above), the tenant only through an admin's move. The accepted field list is in [26 - Fleet](26-fleet.md#tenant-ownership-of-scheduled-tasks). The agent of an existing task can only be changed by an admin, and only to one that serves the task's tenant. This holds whether or not role enforcement is switched on; see [15 - Users](15-users.md) for what only enforcement adds.

---

## Evening daily-log summary

Every install has a ready-made task named `daily-log-summary`. It is a command task (no LLM, so it costs nothing and does not need a running session) that runs every day at 22:30 in the server time zone, as the main agent, and writes one entry headed `## Napi összefoglaló <date>` to that agent's daily log (Memories view, Daily log). The entry lists, for the default tenant only:

- the memories saved that day: how many per agent and the most frequent keywords (up to 8). The text of a memory is never copied into the log, because it is free private text and no filter can promise to catch every secret in it,
- the kanban cards created, finished and moved that day,
- the workspace documents written or changed that day,
- the pull requests merged that day (the merge commits of this installation's checkout).

A list is cut at 8 rows ("and N more"), and each quoted text (a card or document title, a merge subject) at about 90 characters. A keyword is kept only if it is short and plain: one with a secret or an e-mail address in it, with more than 4 digits, or longer than 40 characters is left out. Before a text is quoted, credentials in it (API keys, tokens, `Bearer` values, `password=` and `jelszó:` assignments, passwords inside URLs, private key blocks, long key-like strings) and the home directory are replaced by `***`, and e-mail addresses by `[email]`. Hyphenated and snake_case names such as document keys stay readable. On a day with none of these the entry is a single line, "Nem volt rögzített aktivitás" (no recorded activity), so that a gap in the log can only mean the task did not run. The task writes once a day: if the log already holds the day's header (a manual run after the scheduled one) it does nothing. A run missed because the computer was asleep is made up until 23:55; after that the day is not filed late.

The task is created once, the first time an installation starts with this version, also on an existing installation. It is an ordinary task: you can change its time, pause it or delete it in the Tasks list, and a deleted or edited task is not put back or overwritten by a restart. Two failed runs in a row raise an alert. Run it by hand from the task's menu to write today's entry early.

## Tenant starter pack

Every tenant other than `default` can be given a ready-made scheduled task, the **starter pack**. For now it consists of a single task, a daily summary named `<tenant>-starter-daily-summary`. A tenant created from now on gets it by itself, as soon as an agent can be chosen for it: at creation if the tenant already has one, otherwise when the first agent is enabled for it on the Users view. For an existing tenant, to repair a task, or to pick the agent when the system cannot choose one, a global admin uses the **Starter pack** button on the Tenants tab of the Users view (see [15 - Users](15-users.md#tenant-starter-pack)); after that the task also appears in the Tasks list like any other. An automatically created task is a draft and paused, like one made by hand, so nothing goes out before someone has looked at it; a task an admin deleted is not created again.

| Setting | Value |
|---------|-------|
| Type | Task |
| Schedule | daily at 21:30 (in the server time zone) |
| Language | Hungarian |
| Agent | the tenant's main agent; failing that, the only agent enabled for the tenant (the fleet's main agent does not count, and neither does an agent that also serves another tenant); with several candidates, or none, the admin picks one on the Starter pack panel |
| Initial state | draft, paused |

### What the task does

1. It reads the tenant's memory with the tenant scope and uses the entries of the last 24 hours (at most 50 rows). It works from no other source: not from recollection, another conversation or another tenant's data.
2. If there is no new entry, it writes and sends nothing.
3. If the agent's daily log already holds a "Napi összefoglaló" (daily summary) entry for today, it stops, so at most one summary is made per day.
4. It writes a 5-8 sentence summary to the agent's daily log.
5. A channel message goes out only when the runner gave the task a Telegram delivery instruction (see below). The same text is then sent as plain text, at most 1500 characters.

The starter pack does not create a heartbeat task. The backend rules (creation, re-aim, the API) are in [26 - Fleet](26-fleet.md#tenant-starter-pack).

### Activation in two steps

The task starts as a draft and paused so that nothing goes out before a person has looked at it.

1. **Activate.** A signed-in admin clicks **Activate** on the draft row in the Tasks list, the usual approval step (see [Editing a live task: re-review](#editing-a-live-task-re-review)).
2. **Resume.** After activation the task is still paused. The **Resume** button enables it; anyone who may manage the tenant's tasks (the admin or `agent` role) holds the right to do so.

The first channel message can go out at the next 21:30 after both steps.

Until then the draft takes one place in the tenant's limit of 20 tasks waiting for review (see [Creating a new task](#creating-a-new-task)): one slot is taken, 19 remain. Activating or deleting it frees the slot.

### The channel message and its recipients

The summary's channel message goes only to Telegram, to the tenant's own chats. A recipient is someone for whom all of these hold:

- a Telegram channel binding exists for the tenant and the task's agent (see [22 - Operations](22-operations.md#tenant-skill-gate)),
- the binding is a private chat (group chats are left out), and
- the same chat is also on the agent's Telegram allowlist: the adopted chat list once the channel has been adopted, until then the `allowFrom` list of the agent's `access.json`.

At most 3 recipients get the message. Another tenant's binding is never a recipient. With no such binding the task sends no message, and the result goes to the daily log only. Only an admin can create a binding (a tenant user cannot), so the admin decides who the recipients are. Bindings are made only through the admin API (`PUT` and `DELETE /api/v1/admin/channel-bindings`, see [22 - Operations](22-operations.md#tenant-skill-gate)); there is no screen for them. For now the only channel is Telegram.

This rule holds for the tasks of every tenant other than `default`, not just the starter pack: the result used to go to the first entry of the agent's allowlist, which could be the fleet owner. Tasks of the `default` tenant still go to the agent's bound chat, and heartbeats never get a delivery instruction.

### When the tenant's agent changes

The task follows the agent:

- After every change in the Agent access matrix the system re-checks the tenant's starter pack. If the tenant now clearly has a different agent, the task moves to the new agent and **returns to draft and paused**: it has to be activated and resumed again. It touches no other field (prompt, schedule, description), so manual edits stay.
- If the task's agent no longer serves the tenant and no new one is clear, the task is parked (draft, paused), the agent stays as it was, and the Starter pack panel on the Tenants tab asks for an agent.
- If the move is triggered by someone other than a signed-in admin (for example an agent calling with the shared token), the main agent gets a `[SCHEDULE_REVIEW]` message with the reason `retargeted`, with the usual one-per-hour limit. A signed-in admin knows from their own action, so no message goes out.
- Enabling a second agent for the tenant moves nothing and demotes nothing: the task stays with its current agent as long as that agent still serves the tenant and is not shared with another tenant.

### Editing, deleting, creating again

The task can be edited and deleted like any other. Pressing the Starter pack button again never overwrites the existing task (a manually edited prompt or schedule stays); it does create a deleted task again. Deleting the tenant deletes the starter-pack task too.

---

## Tips

- For heartbeat prompts, include a clear decision condition ("if X, notify on Telegram; if nothing found, do not write anything") to avoid unnecessary notification noise.
- Scheduled tasks and auto-restart idle-flush can interact: if a task fires more often than the agent's idle window, the idle threshold can never be reached. The agent detail panel shows a warning when this is the case.
- Custom cron expressions are evaluated in the server's timezone (Europe/Budapest).
