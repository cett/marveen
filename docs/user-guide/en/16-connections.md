# 16 - Connections

The Connections view manages all external integrations in one place: MCP connectors, federated peer connections, and memory import sources.

---

## MCP connectors

MCP (Model Context Protocol) connectors expose external tools to agents -- e.g. filesystem, GitHub, Hetzner, Gmail, Google Drive. The view has two tabs.

### Installed connectors

The **Installed** tab lists the MCP servers registered on the system. Each card shows:

- The connector name and icon
- Current status (active / error / unknown)
- The command and arguments assigned to the agent (if configured)

The **Refresh** button runs the server-side health check and updates statuses. Refresh is manual because each run starts the configured servers -- avoid frequent refreshes when many stdio-type connectors are installed.

### Connector catalog (Gallery)

The **Gallery** tab shows a browsable catalog of installable MCP connectors. Filter by category. Selecting a card opens the installation dialog where you provide the required configuration (e.g. API keys, paths).

---

## Federation (experimental)

Federation lets you connect to agents running in separate, independent systems. Through federated peer connections, agents can see each other's status and exchange messages.

### Master configuration

The top of the page shows the local system's federation configuration: the system name, the federated access URL, and the current number of connected peers.

### Peer list

Peers are shown in a table. Each row shows:

- The peer name and URL
- Current connection state (ok / error / unknown)
- Time of the last successful ping

**Add a peer:** click **+ Add peer**, enter the name and URL. The system attempts to connect automatically.

**Edit / delete a peer:** use the buttons at the end of the row.

### How it works

Federation connects two independent installations without sharing a database. A message to an agent on a peer system is first stored in the local `agent_messages` table. The message router then sends it to the peer with a `POST` to the peer's `/api/federation/inbox` endpoint, authenticated with the peer's outbound token as a Bearer token. The source installation never has direct access to the peer's database.

Peer URLs must use `https`. Plain `http` is accepted only for loopback addresses.

Delivery rules:

- If the peer is unreachable, answers with a 5xx status, or rejects the token with 401, the message stays queued and is retried. Failed attempts back off per peer: the wait starts at 10 seconds, doubles with each failure, and is capped at 5 minutes. Messages to a peer in backoff are not attempted until the wait ends.
- Any other 4xx response fails the message at once.
- A queued message that the peer has not accepted within the peer's abandon window is failed, and the sender receives a failure notice. The window defaults to 60 minutes. Set it per peer with `abandonWindowMinutes` (5 minutes to 7 days).

Federation is off by default. Switch it on with the master switch:

```bash
bash scripts/agent-api.sh --token admin POST /api/v1/federation/enabled '{"enabled": true}'
```

While it is off, incoming federation requests are refused. Turning it off fails every pending outbound message.

### Key enrollment

Federation has no key-exchange command. Peers authenticate each other with bearer tokens, and you exchange them by hand, in both directions:

1. Add the partner as a peer with its ID and URL. The response contains the `inboundToken` for this peer. Give it to the partner: the partner stores it as the outbound token of its peer entry for you.

```bash
bash scripts/agent-api.sh --token admin POST /api/v1/federation/peers '{"id": "<peer-id>", "baseUrl": "https://<partner-host>"}'
```

2. The partner does the same on its side and sends you its inbound token. Store it as the outbound token of your peer entry:

```bash
bash scripts/agent-api.sh --token admin PATCH /api/v1/federation/peers/<peer-id> '{"outboundToken": "<partner-inbound-token>"}'
```

3. Each side must complete both steps. A peer without an outbound token is shown as **pairing in progress**, and messages to it fail at once.

The same steps are available on the Federation page: **+ Add peer** takes the outbound token, and the inbound token can be revealed or rotated from the peer's row.

Rules:

- Tokens must be at least 32 characters.
- Peer IDs are case-insensitive and stored in lowercase. An ID that equals your own system ID or an existing peer is refused.
- Adding, changing, and rotating peers needs the admin token (`--token admin`).
- An inbound token lets the partner's system deliver messages to your agents. Treat it like a password.
- To rotate an inbound token, call `POST /api/v1/federation/peers/<peer-id>/rotate-inbound-token`. The old token stops working at once, so update the partner right after rotating.

---

## Import

Import sources load content into the memory database on a regular schedule. Supported source types:

- **Local file** -- a directory accessible on the server
- **Google Drive** -- can be added, but the import does not work yet
- **SharePoint** -- can be added, but the import does not work yet
- **Confluence** -- Confluence pages

### Managing import sources

Sources are listed in a table. Each row shows the type, name, sync interval, last sync time, and status (active / inactive).

**Add a source:** click **+ Add source**.

**Manual sync:** the **Sync** button triggers an immediate sync.

**Sync log:** the **Log** button shows the sync history for that source.

**Disable / enable:** pause a source without deleting its data.

**Delete:** **Wipe source** removes all memories loaded from this source; **Delete** also removes the source entry itself.

As a global admin, a tenant selector appears on the page to manage import sources for the selected tenant.

---

## Related sections

- [12 - Vault](12-vault.md) -- storing connector credentials
- [04 - Agents](04-agents.md) -- MCP connectors assigned to agents
- [07 - Memories](07-memories.md) -- searching imported content
