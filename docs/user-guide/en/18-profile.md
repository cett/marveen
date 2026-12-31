# 18 - Profile

The Profile view manages your own account: display name, email, password, and session management. Settings here apply only to your own account.

---

## Personal details

The top of the page shows an initials-based avatar, your display name, username, and role.

**Edit display name and email:** click the field, make your changes, and save. Email is optional.

---

## Change password

Click **Change password** to open a dialog:

1. Enter your current password.
2. Enter the new password (minimum 12 characters).
3. Confirm the new password.

After saving, existing active sessions remain valid -- the new password only applies to new logins.

---

## Sessions

The **Sessions** section shows how many active browser sessions are open. The **Log out of all devices** button invalidates all active sessions -- including the current browser. You will need to log in again.

---

## Authentication recovery

This section describes recovery paths for situations where you forgot your password, locked yourself out, or a credential may have been compromised. The core principle: whoever can run commands on the host machine is the root authenticator.

### `npm run dashboard-user` -- the break-glass tool

The CLI writes directly to the database (no HTTP, no auth gate), so it works even when the web login is misconfigured or unreachable:

```bash
npm run dashboard-user -- add <user>                     # create a user; the FIRST user can only be made this way
npm run dashboard-user -- list                           # list existing users with role and tenant
npm run dashboard-user -- reset-password <user>          # reset a forgotten password
npm run dashboard-user -- remove <user>                  # delete a user
npm run dashboard-user -- sessions:clear [<user>]        # clear browser sessions
npm run dashboard-user -- security:reset                 # emergency reset (see below)
```

Run these from a normal terminal on the machine, as the owner, not from an agent session and not from an agent's tmux pane. Inside an agent session the mutating commands (`add`, `reset-password`, `remove`, `sessions:clear`, `security:reset`) exit with code 77 and print one line on stderr; the refusal is written to the audit log with the verb only. `list` is never refused. An owner who attaches to an agent's tmux pane and runs the command there is refused too: open a separate terminal instead.

`reset-password` does not require the old password -- every run produces an audit entry and a channel notification.

A revocation made by the CLI reaches the running dashboard within about a minute (the dashboard re-checks the session row), not instantly.

### `security:reset` -- the panic button

In one step:

- **revokes all device keys** (Bridge, phone -- re-pairing required),
- **clears all browser sessions** (everyone must log in again).

What it does not touch: passwords and user accounts remain, and the dashboard-token continues to work. This is the "some issued credential has gone rogue, cut them all now" lever -- not a factory reset.

The running server enforces the reset within 60 seconds; no restart is needed.

### HTTP break-glass (with token)

The holder of the dashboard-token can change a password via `POST /api/auth/password` without `current_password` by supplying a `username`. Only accessible with `token` authentication -- session, device key, or federation principal receives a 403.

When human-only approvals are enforced (`APPROVAL_HUMAN_ONLY_ENFORCE=1`, see [21 - Configuration](21-configuration.md)) and at least one dashboard user is enabled, this route is closed to every token too (`403`, `human_session_required`): resetting another user's password is then for a signed-in global admin only. The way back in is the CLI above, run on the machine.

### Human-only approvals and your login

Some approvals (sending email, for one) are decided only by a person signed in with username and password, never by a token, an agent or a chat reply. When one is waiting you get a channel message with the address of the Approvals page; it opens only on the machine the dashboard runs on. Sign in there with your password (a browser opened with an enrollment link holds a token, which can do everything else but not this), open **Approvals** and decide. To check which login can decide, open `/api/auth/status` after signing in: it shows `"method":"session"`, `"role":"admin"` and `"tenant_id":null`. If you cannot sign in, the request simply expires; reset the password with the CLI above and ask for it again.

### Audit trail

All recovery operations write to the `config_change_log` table (with `security.*` keys, metadata only: username and counts, never credentials). Events are searchable in the Audit Log view under the `config` source.

---

## Related sections

- [15 - Users](15-users.md) `[ADMIN]` -- user management, device keys
- [13 - Audit Log](13-audit.md) `[ADMIN]` -- searching recovery entries
