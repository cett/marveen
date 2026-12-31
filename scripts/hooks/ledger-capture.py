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
WHITESPACE_RX = re.compile(r'\s*')


def _attr(attrs, name):
    """The value of the attribute called exactly `name`, or None when it is absent or repeated."""
    found = re.findall(r'(?<![A-Za-z0-9_])' + name + r'="([^"]*)"', attrs)
    return found[0] if len(found) == 1 else None


def _opening(prompt, start):
    """(attrs, index of the body) of the Telegram envelope opening at `start`, or None when it is not one: something
    else stands there, no '>' within CHANNEL_ATTRS_MAX characters, or not exactly one chat_id and one message_id."""
    if not prompt.startswith(CHANNEL_OPEN, start):
        return None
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

    The owner's envelope ends at its FIRST closer, and only another whole envelope of the owner may follow it:
    whatever else comes next is dropped, so nobody else's words are written down as the owner's. An owner message
    that spells the closer out is therefore stored only up to it.

    Somebody else's message keeps everything: a later envelope is taken as its own only while all of them are from
    that same chat, otherwise it may be typed by that sender and the whole prompt stays ONE message of that sender."""
    prompt = prompt.strip()
    if not (prompt.startswith(CHANNEL_OPEN) and prompt.endswith(CHANNEL_CLOSER)):
        return []
    opening = _opening(prompt, 0)
    if opening is None:
        return []
    chat = _attr(opening[0], "chat_id")
    if chat == owner:
        blocks = []
        while opening is not None and _attr(opening[0], "chat_id") == owner:
            attrs, body = opening
            end = prompt.find(CHANNEL_CLOSER, body)
            if end == -1:  # the final closer was part of the opening itself
                break
            blocks.append((attrs, prompt[body:end]))
            opening = _opening(prompt, WHITESPACE_RX.match(prompt, end + len(CHANNEL_CLOSER)).end())
        return blocks
    starts = [0] + [m.end() for m in CHANNEL_BOUNDARY_RX.finditer(prompt)]
    opened = [(start, _opening(prompt, start)) for start in starts]
    opened = [(start, o) for start, o in opened if o is not None]
    if any(_attr(attrs, "chat_id") != chat for _, (attrs, _body) in opened):
        del opened[1:]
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
