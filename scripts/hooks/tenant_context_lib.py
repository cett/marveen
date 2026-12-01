"""Resolve the tenant of the request an agent is serving, from the prompt it just received.

Shared by the UserPromptSubmit hook (tenant-context.py, writes the context) and the use-time
skill gate (reads it). Pure stdlib, no node startup.

The tenant is NEVER taken from free text. It comes from a database row that the source proves:
  <channel source=.. chat_id=..>       -> tenant_channel_bindings (agent, channel, chat_id)
  inter-agent delivery frame (msg_id:N) -> agent_messages row N (to_agent must be this agent):
                                          a tenant-stamped message wins, else the binding
                                          (agent, 'inter-agent', from_agent), else default
  <scheduled-task source="scheduled-task:NAME"> -> schedules row (id=NAME, agent=this agent)
  no source marker at all              -> the local operator: default tenant

Only the TOP-LEVEL structure of the prompt is read (tag blocks are consumed whole, so a marker
forged inside a chat message body is never seen as a source). Anything that cannot be identified
or verified is 'unknown'; sources of different tenants in one prompt are 'conflict'. Both mean
"no tenant skills" to the gate, which is the safe direction: a forged extra marker can only
turn a request into unknown/conflict, never widen it.
"""
import json
import os
import re
import time

DEFAULT_TENANT = "default"

# agent_tenant_context is owned by migration 0065. These hooks never run DDL: a missing table makes the prompt
# hook refuse the prompt and the gate deny (fail closed), it is not created here.

# Leftmost-first, non-overlapping: a tag block is consumed whole, so tags nested inside a
# chat/peer body are part of that body and never separate sources.
#
# Only the OPENER is a pattern. The old single pattern `<(..)\b([^>]*)>(.*?)</\1>` had no
# upper bound on either span, so a prompt full of openers and no '>' (or no closer) was
# quadratic: 550 kB held every UserPromptSubmit and every gate that parses the prompt for
# ~85 s, past the 10 s hook timeout. _iter_blocks() finds the closing '>' and the closing
# `</tag>` with forward str.find calls whose results are reused by every later opener.
BLOCK_OPEN_RX = re.compile(r'<(channel|trusted-peer|untrusted|scheduled-task)\b')
# A real envelope carries a handful of short attributes; the attribute span of a block that
# is accepted is at most this many characters (counted from the end of the tag name).
BLOCK_ATTRS_MAX = 2000
# Delivery frame written by the message router / drain endpoint OUTSIDE the wrapped body:
# `[Uzenet`, then anything but ']' and a newline, then the first ']'. Only the OPENER is a
# pattern. The old single pattern, a lazy bracket class closed by ']', looked for its ']' again
# from every opener that had none before the next newline, so a text of many `[Uzenet ` and no
# ']' (550 kB: 68 750 openers) held the hook for ~225 s. _frames() looks up the first ']' and
# the first newline once and reuses them for every later opener.
FRAME_OPEN_RX = re.compile(r'\[Uzenet\b')
MSG_ID_RX = re.compile(r'msg_id:(\d+)')
CHANNEL_RX = re.compile(r'^[a-z][a-z0-9_-]{0,31}$')


def _attr(attrs, name):
    m = re.search(r'(?<![\w-])' + name + r'="([^"]*)"', attrs)
    return m.group(1) if m else None


def _is_preamble_example(tag, attrs, body):
    """True for the literal `<tag source="..."> ... </tag>` the safety preambles quote as an example.

    The scheduled-task preamble (src/prompt-safety.ts) sits in front of every scheduled prompt and shows
    the tag shape once; read as a real block it has no task name and would resolve the whole prompt to
    unknown. Only the exact placeholder form is skipped: a real or forged block carries a real source.
    """
    return _attr(attrs, "source") == "..." and body.strip() == "..."


def channel_name(source):
    """plugin:telegram:telegram -> telegram, plugin:slack-channel:x -> slack-channel."""
    if not source:
        return None
    parts = source.split(":")
    name = parts[1] if parts[0] == "plugin" and len(parts) > 1 else parts[0]
    name = name.lower()
    return name if CHANNEL_RX.match(name) else None


def _iter_blocks(prompt):
    """Yield (start, end, tag, attrs, body) for each top-level tag block, left to right.

    attrs is None when the opener's attribute span is longer than BLOCK_ATTRS_MAX: the block
    is still consumed whole (as before, so its body is never read as sources) but its
    attributes are never parsed, and parse_sources() turns it into an 'unknown' source for the
    tags that decide a tenant. An opener with no '>' after it, or with no closing tag, is not a
    block and is skipped, as before.
    """
    pos = 0  # prompt[:pos] is outside every block already yielded
    gt = -2  # first '>' at or after the last probe; -1 = none left, -2 = not probed yet
    closes = {}  # tag -> first '</tag>' at or after the last probe for that tag; -1 = none left
    for m in BLOCK_OPEN_RX.finditer(prompt):
        start, end = m.start(), m.end()
        if start < pos:
            continue
        if gt != -1 and gt < end:
            gt = prompt.find('>', end)
        if gt == -1:
            return  # no '>' left, so no later opener can close either
        tag = m.group(1)
        closer = '</' + tag + '>'
        ci = closes.get(tag, -2)
        if ci != -1 and ci < gt + 1:
            ci = closes[tag] = prompt.find(closer, gt + 1)
        if ci == -1:
            continue
        attrs = prompt[end:gt] if gt - end <= BLOCK_ATTRS_MAX else None
        pos = ci + len(closer)
        yield start, pos, tag, attrs, prompt[gt + 1:ci]


def _frames(text):
    """Every delivery frame `[Uzenet ... ]` in the text, left to right, non-overlapping.

    An opener whose first ']' comes after a newline (or that has no ']' at all) is not a frame."""
    found = []
    pos = 0  # text[:pos] is inside a frame already taken
    rb = -2  # first ']' at or after the last probe; -1 = none left, -2 = not probed yet
    nl = -2  # first newline at or after the last probe; same convention
    for m in FRAME_OPEN_RX.finditer(text):
        start, end = m.span()
        if start < pos:
            continue
        if rb != -1 and rb < end:
            rb = text.find(']', end)
        if rb == -1:
            break  # no ']' left, so no later opener can close either
        if nl != -1 and nl < end:
            nl = text.find('\n', end)
        if nl != -1 and nl < rb:
            continue  # a newline comes before the ']': not a frame
        found.append(text[start:rb + 1])
        pos = rb + 1
    return found


def parse_sources(prompt):
    """List of source dicts found in the top-level structure of the prompt.

    kind: channel | message | scheduled ; a source that is present but unusable has kind
    'unknown' (with a reason).
    """
    sources = []
    frame_parts = []
    pos = 0
    for start, end, tag, attrs, body in _iter_blocks(prompt):
        frame_parts.append(prompt[pos:start])
        pos = end
        if attrs is None:
            # An over-long opener is never an accepted block. Only the tags that decide a
            # tenant need to say so: trusted-peer / untrusted blocks are message bodies and
            # contribute no source either way.
            if tag in ("channel", "scheduled-task"):
                sources.append({"kind": "unknown", "reason": "%s tag with an over-long attribute section" % tag})
            continue
        if _is_preamble_example(tag, attrs, body):
            continue
        if tag == "channel":
            channel = channel_name(_attr(attrs, "source"))
            ext = _attr(attrs, "chat_id")
            if channel and ext:
                sources.append({"kind": "channel", "channel": channel, "external_id": ext})
            else:
                sources.append({"kind": "unknown", "reason": "channel tag without a usable source/chat_id"})
        elif tag == "scheduled-task":
            src = _attr(attrs, "source") or ""
            name = src[len("scheduled-task:"):] if src.startswith("scheduled-task:") else ""
            if name:
                sources.append({"kind": "scheduled", "name": name})
            else:
                sources.append({"kind": "unknown", "reason": "scheduled-task tag without a task name"})
        # trusted-peer / untrusted blocks are message BODIES: only their frame line matters
    frame_parts.append(prompt[pos:])
    frame = "".join(frame_parts)
    for fm in _frames(frame):
        idm = MSG_ID_RX.search(fm)
        if idm:
            sources.append({"kind": "message", "msg_id": int(idm.group(1))})
        else:
            sources.append({"kind": "unknown", "reason": "inter-agent frame without a msg_id"})
    return sources


class FactsUnavailable(Exception):
    """A fact the policy asked for is not there (not prefetched, malformed answer, wrong agent). The caller treats it
    like any other lookup failure: the context is NOT recorded as resolved (fail closed).

    The only source of facts is the dashboard route (RouteFacts); the lookups themselves (binding, serves, message,
    schedule) live in src/db/hook-tenant-reads.ts. The policy (what a fact means) is in resolve_source /
    _tenant_result below."""


def route_sources(sources):
    """The sources the dashboard has to be asked about (channel | message | scheduled), de-duplicated, in order.
    An 'unknown' source is decided locally and needs no fact."""
    out, seen = [], set()
    for s in sources:
        if s["kind"] == "channel":
            item = {"kind": "channel", "channel": s["channel"], "external_id": s["external_id"]}
        elif s["kind"] == "message":
            item = {"kind": "message", "msg_id": s["msg_id"]}
        elif s["kind"] == "scheduled":
            item = {"kind": "scheduled", "name": s["name"]}
        else:
            continue
        key = json.dumps(item, sort_keys=True)
        if key not in seen:
            seen.add(key)
            out.append(item)
    return out


class RouteFacts:
    """The lookups of the resolver answered from ONE prefetched /hooks/tenant-facts response (PostgreSQL mode).

    It holds only what the dashboard returned for THIS agent: a lookup that was not prefetched, a lookup for another
    agent, or an answer that does not fit the request RAISES FactsUnavailable (the resolver then fails closed). There
    is no fallback to another source here: a missing fact is never answered from SQLite or from a guess."""

    def __init__(self, agent_id, requested, answer):
        self.agent_id = agent_id
        if not isinstance(answer, dict) or not isinstance(answer.get("sources"), list) or not isinstance(answer.get("serves"), dict):
            raise FactsUnavailable("malformed tenant-facts answer")
        if len(answer["sources"]) != len(requested):
            raise FactsUnavailable("tenant-facts answer does not match the request")
        self._bindings = {}   # (channel, external_id) -> tenant or None
        self._messages = {}   # msg_id -> (to_agent, from_agent, tenant_id) or None
        self._schedules = {}  # name -> (tenant_id,) or None
        self._serves = {}
        for req, got in zip(requested, answer["sources"]):
            if not isinstance(got, dict) or got.get("kind") != req["kind"]:
                raise FactsUnavailable("tenant-facts answer does not match the request")
            if req["kind"] == "channel":
                self._bindings[(req["channel"], req["external_id"])] = self._tenant_or_none(got, "binding")
            elif req["kind"] == "message":
                msg = got.get("message")
                if msg is None:
                    self._messages[req["msg_id"]] = None
                elif isinstance(msg, dict):
                    self._messages[req["msg_id"]] = (msg.get("to_agent"), msg.get("from_agent"), msg.get("tenant_id"))
                    self._bindings[("inter-agent", msg.get("from_agent") or "")] = self._tenant_or_none(got, "inter_agent_binding")
                else:
                    raise FactsUnavailable("malformed message fact")
            else:
                sched = got.get("schedule")
                if sched is None:
                    self._schedules[req["name"]] = None
                elif isinstance(sched, dict):
                    self._schedules[req["name"]] = (sched.get("tenant_id"),)
                else:
                    raise FactsUnavailable("malformed schedule fact")
        for tenant, ok in answer["serves"].items():
            if not isinstance(ok, bool):
                raise FactsUnavailable("malformed serves fact")
            self._serves[tenant] = ok

    @staticmethod
    def _tenant_or_none(got, field):
        v = got.get(field)
        if v is None or isinstance(v, str):
            return v
        raise FactsUnavailable("malformed %s fact" % field)

    def _own(self, agent_id):
        if agent_id != self.agent_id:
            raise FactsUnavailable("a fact for another agent was asked")

    def binding(self, agent_id, channel, external_id):
        self._own(agent_id)
        try:
            return self._bindings[(channel, external_id)]
        except KeyError:
            raise FactsUnavailable("binding not prefetched") from None

    def serves(self, agent_id, tenant_id):
        self._own(agent_id)
        try:
            return self._serves[tenant_id]
        except KeyError:
            raise FactsUnavailable("serves not prefetched for the tenant") from None

    def message(self, msg_id):
        try:
            return self._messages[msg_id]
        except KeyError:
            raise FactsUnavailable("message not prefetched") from None

    def schedule(self, agent_id, name):
        self._own(agent_id)
        try:
            return self._schedules[name]
        except KeyError:
            raise FactsUnavailable("schedule not prefetched") from None


def prefetch_facts(agent_id, prompt, fetch):
    """PostgreSQL mode: the facts of the prompt from ONE call. `fetch(request_sources) -> answer` does the HTTP.
    A prompt with no source to ask about (no marker at all, or only unidentifiable ones) makes no call: the operator's
    plain prompt resolves to the default tenant without any database lookup."""
    requested = route_sources(parse_sources(prompt or ""))
    if not requested:
        return RouteFacts(agent_id, [], {"sources": [], "serves": {}})
    return RouteFacts(agent_id, requested, fetch(requested))


def _tenant_result(facts, agent_id, tenant_id, desc):
    if not tenant_id or tenant_id == DEFAULT_TENANT:
        return ("default", DEFAULT_TENANT, desc)
    if not facts.serves(agent_id, tenant_id):
        return ("unknown", "", desc + " (agent not enabled for tenant %s)" % tenant_id)
    return ("bound", tenant_id, desc)


def resolve_source(facts, agent_id, src):
    """-> (status, tenant_id, description) for one source; status is bound|default|unknown.
    `facts` is a facts object (RouteFacts)."""
    kind = src["kind"]
    if kind == "channel":
        desc = "channel:%s:%s" % (src["channel"], src["external_id"])
        return _tenant_result(facts, agent_id, facts.binding(agent_id, src["channel"], src["external_id"]), desc)
    if kind == "message":
        desc = "message:%d" % src["msg_id"]
        row = facts.message(src["msg_id"])
        if not row or row[0] != agent_id:
            return ("unknown", "", desc + " (not found or not for this agent)")
        stamped = row[2]
        if stamped and stamped != DEFAULT_TENANT:
            return _tenant_result(facts, agent_id, stamped, desc)
        return _tenant_result(facts, agent_id, facts.binding(agent_id, "inter-agent", row[1] or ""), desc)
    if kind == "scheduled":
        desc = "scheduled:%s" % src["name"]
        row = facts.schedule(agent_id, src["name"])
        if not row:
            return ("unknown", "", desc + " (no such task for this agent)")
        return _tenant_result(facts, agent_id, row[0], desc)
    return ("unknown", "", src.get("reason", "unidentified source"))


def resolve_prompt(facts, agent_id, prompt):
    """-> (status, tenant_id, source_description) for a whole prompt.
    `facts` is a facts object (RouteFacts). No source marker at all: the local operator, default tenant,
    and no lookup of any kind."""
    sources = parse_sources(prompt or "")
    if not sources:
        return ("default", DEFAULT_TENANT, "local")
    results = [resolve_source(facts, agent_id, s) for s in sources]
    desc = ",".join(r[2] for r in results)[:500]
    if any(r[0] == "unknown" for r in results):
        return ("unknown", "", desc)
    tenants = {r[1] for r in results}
    if len(tenants) > 1:
        return ("conflict", "", desc)
    status = "bound" if any(r[0] == "bound" for r in results) else "default"
    return (status, tenants.pop(), desc)


# ── use-time skill access (read side, used by tenant-skill-gate.py) ─────────────────────────────

FLEET_TENANT = "fleet"
SAFE_SEGMENT = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]*$')
# A skill directory under ANY skill root: <..>/.claude/skills/<dir> (global, project-level, agent-local) or
# <..>/.claude-config/skills/<dir>, the config alias the harness gives each agent (a symlink onto the global
# root). Missing the alias made the gate see no directory there and wave the call through (fail-open).
# Case-insensitive: macOS volumes are case-insensitive by default, so .claude/Skills/<Dir> reaches the same
# directory; the gate compares directory names with casefold() for the same reason (over-blocking on a
# case-sensitive volume is the safe side).
SKILL_DIR_RX = re.compile(r'(?<![\w.-])\.claude(?:-config)?/skills/([^/\s\'"`;|&<>()$*?\[\]{}\\]+)', re.IGNORECASE)
FRONTMATTER_NAME_RX = re.compile(r'\A---\s*\n(.*?)\n---', re.DOTALL)
_NAME_LINE_RX = re.compile(r'^name:', re.MULTILINE)


def skill_dir_name(skill_id):
    """Same mapping as tenantSkillDirName() in src/web/skill-regen.ts."""
    d = re.sub(r'^[.-]+', '', re.sub(r'[^A-Za-z0-9._-]', '-', skill_id or ''))
    return d if SAFE_SEGMENT.match(d) else None


def _frontmatter_name(content):
    m = FRONTMATTER_NAME_RX.match(content or "")
    if not m:
        return None
    # LINEAR read. This was re.search(r'^name:\s*(.+?)\s*$', block, re.MULTILINE), which is quadratic: `(.+?)\s*$` re-scans a long
    # whitespace run at every step of the lazy run (a `name: x` line, 40000 spaces, then `y` cost seconds, and a tenant user writes
    # the skill content). Same result, proven on generated texts against the old expression (TestFrontmatterNameLinear):
    # the first `name:` line whose value can be read; the value is the rest of that line, stripped.
    block = m.group(1)
    n = len(block)
    for hit in _NAME_LINE_RX.finditer(block):
        start = hit.end()
        k = start
        while k < n and block[k].isspace():  # one whitespace run (it may cross lines, as `\s*` did)
            k += 1
        if k < n:
            end = block.find("\n", k)  # a `.` and a `$` here know the newline only
            return block[k:(n if end == -1 else end)].strip().strip('"\'')
        # only whitespace to the end of the block: a non-newline one in it is the character `.+?` could still take
        for i in range(k - 1, start - 1, -1):
            if block[i] != "\n":
                return ""
    return None


def gate_targets_request(targets):
    """The /hooks/skill-gate request body for the gate's targets [(kind, value)]: de-duplicated, in order.
    `folded` is value.casefold() computed HERE: Python's casefold is not JavaScript's toLowerCase (sharp s, long s,
    ligatures), and the gate's own matching below uses casefold(), so the server must be told the same fold."""
    out, seen = [], set()
    for kind, value in targets:
        if (kind, value) not in seen:
            seen.add((kind, value))
            out.append({"kind": kind, "value": value, "folded": value.casefold()})
    return {"targets": out}


def gate_facts_from_answer(answer):
    """The /hooks/skill-gate answer -> (skills, ctx, serves): skills [{id, tenant_id, dir, names(set), granted(set)}],
    ctx dict(status, tenant_id, source, session_id, updated_at) or None, serves bool. The answer is minimised by the server (a skill's owner is
    the caller's own tenant or '*', its grants the caller's own tenant or nothing), which is all skill_accessible()
    ever compares. Anything malformed raises FactsUnavailable: the gate then blocks."""
    if not isinstance(answer, dict) or not isinstance(answer.get("skills"), list) or not isinstance(answer.get("serves"), bool):
        raise FactsUnavailable("malformed skill-gate answer")
    ctx = answer.get("context")
    if ctx is not None:
        if not isinstance(ctx, dict) or not all(k in ctx for k in ("status", "tenant_id", "source", "session_id", "updated_at")):
            raise FactsUnavailable("malformed context fact")
        ctx = {k: ctx[k] for k in ("status", "tenant_id", "source", "session_id", "updated_at")}
    skills = []
    for s in answer["skills"]:
        if not isinstance(s, dict) or not isinstance(s.get("tenant_id"), str) or not isinstance(s.get("names"), list) \
                or not isinstance(s.get("granted"), list) or not (s.get("dir") is None or isinstance(s.get("dir"), str)):
            raise FactsUnavailable("malformed skill fact")
        skills.append({"id": s.get("id"), "tenant_id": s["tenant_id"], "dir": s.get("dir"),
                       "names": {n for n in s["names"] if isinstance(n, str)},
                       "granted": {g for g in s["granted"] if isinstance(g, str)}})
    return skills, ctx, answer["serves"]


def usable_context(ctx, now=None, max_age=None):
    """-> (tenant_id or None, reason). None = no tenant skill may be used."""
    if ctx is None:
        return None, "nincs rogzitett tenant-kontextus ehhez az agenshez"
    if ctx["status"] not in ("bound", "default") or not ctx["tenant_id"]:
        return None, "a keres tenantja nem azonosithato (%s)" % ctx["status"]
    if max_age is None:
        try:
            max_age = int(os.environ.get("TENANT_CONTEXT_MAX_AGE_SECONDS", "43200"))
        except ValueError:
            max_age = 43200
    age = (now if now is not None else int(time.time())) - int(ctx["updated_at"] or 0)
    if max_age > 0 and age > max_age:
        return None, "a rogzitett tenant-kontextus elavult (%d mp)" % age
    return ctx["tenant_id"], ""


def skill_accessible(skill, tenant_id):
    return skill["tenant_id"] == tenant_id or tenant_id in skill["granted"]
