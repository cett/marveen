#!/usr/bin/env python3
"""UserPromptSubmit hook: capture inbound Telegram messages into the rolling
transcript (direction='in') BEFORE the agent processes the prompt. Deterministic
and agent-independent. agent_id is derived from the session's cwd so the hook is
generic across all three channel agents and never cross-contaminates. Never
blocks the prompt (always exit 0).
"""
import sys
import os
import json
import re

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ledger_lib  # noqa: E402

# <channel source="plugin:telegram:telegram" chat_id="X" message_id="Y" ... ts="Z">
#   TEXT
# </channel>
#
# A delivery by the plugin IS the whole prompt: nothing but whole envelopes, also for a message that arrives during
# a turn. Text that merely quotes an envelope (an agent message, a scheduled task, a pasted text) has its own frame
# around it, so a prompt with anything outside the envelopes records NOTHING. Claude Code does not escape "<" in a
# body, so a body may close its own envelope and open a forged one: see channel_blocks().
CHANNEL_OPEN = '<channel source="plugin:telegram:telegram"'
CHANNEL_CLOSER = '</channel>'
CHANNEL_ATTRS_MAX = 2000
# Where one envelope may end and the next begin. Linear: the lookbehind fails at once everywhere else.
CHANNEL_BOUNDARY_RX = re.compile(r'(?<=</channel>)\s*(?=' + CHANNEL_OPEN + ')')


def _attr(attrs, name):
    """The value of the attribute called exactly `name`, or None when it is absent or repeated."""
    found = re.findall(r'(?<![A-Za-z0-9_])' + name + r'="([^"]*)"', attrs)
    return found[0] if len(found) == 1 else None


def _opening(prompt, start):
    """(attrs, index of the body) of the envelope opening at `start`, or None when it is not one: no '>' within
    CHANNEL_ATTRS_MAX characters, or not exactly one chat_id and one message_id."""
    first = start + len(CHANNEL_OPEN)
    gt = prompt.find('>', first, first + CHANNEL_ATTRS_MAX + 1)
    if gt == -1:
        return None
    attrs = prompt[first:gt]
    if not _attr(attrs, "chat_id") or not _attr(attrs, "message_id"):
        return None
    return attrs, gt + 1


def channel_blocks(prompt, owner):
    """[(attrs, text)] of the delivered envelopes. `owner` is ledger_lib.owner_chat_id().

    The first envelope is the delivery's own. A later one is taken as its own only while every envelope before it
    is the owner's, or while all that follow a non-owner envelope are from that same chat: otherwise it may be
    typed by that sender, so everything from that envelope on stays ONE message of that sender."""
    prompt = prompt.strip()
    if not (prompt.startswith(CHANNEL_OPEN) and prompt.endswith(CHANNEL_CLOSER)):
        return []
    starts = [0] + [m.end() for m in CHANNEL_BOUNDARY_RX.finditer(prompt)]
    opened = [(start, _opening(prompt, start)) for start in starts]
    if opened[0][1] is None:
        return []
    opened = [(start, o) for start, o in opened if o is not None]
    chats = [_attr(attrs, "chat_id") for _, (attrs, _body) in opened]
    other = next((i for i, chat in enumerate(chats) if chat != owner), None)
    if other is not None and any(chat != chats[other] for chat in chats[other + 1:]):
        opened = opened[:other + 1]
    ends = [start for start, _ in opened[1:]] + [len(prompt)]
    return [(attrs, prompt[body:end].rstrip()[:-len(CHANNEL_CLOSER)]) for (_, (attrs, body)), end in zip(opened, ends)]


def main():
    try:
        payload = json.load(sys.stdin)
    except Exception:
        sys.exit(0)
    agent_id = ledger_lib.ledger_agent_id_from_cwd(payload.get("cwd"))
    if not agent_id:
        sys.exit(0)  # unknown cwd: not an agent, nothing to record
    prompt = payload.get("prompt") or ""
    for attrs, text in channel_blocks(prompt, ledger_lib.owner_chat_id()):
        try:
            ledger_lib.log_inbound(agent_id, _attr(attrs, "chat_id"), _attr(attrs, "message_id"), text.strip(),
                                   _attr(attrs, "ts"))
        except Exception:
            pass  # never block the prompt on a ledger error
    sys.exit(0)


if __name__ == "__main__":
    main()
