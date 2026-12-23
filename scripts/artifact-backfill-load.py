#!/usr/bin/env python3
"""Loads the read-back cloud artifacts (staged by the reader agents) into the artifacts table. Idempotent, keyed by slug.

Inputs, per artifact (one JSON line of a manifest):
  - the manifest: a workspace doc (--manifest-key, e.g. artifact-backfill/manifest-<reader>) or a local JSON-lines file
    (--manifest FILE); fields slug, title, url, version, sha256, reader, checks, agent_id_proposed;
  - the staged body: the workspace doc named by --key-template (default artifact-backfill/{slug}) of the reader agent,
    sha256 checked against the manifest; the server's wrapper lines are removed here when the staged body still has them;
  - optionally a second reading (--verify-key-template), which must match the first byte for byte once both are stripped;
  - the agent map (--agents FILE): a JSON object slug -> agent_id, approved by the coordinator. An artifact not in the map
    takes the proposed agent, or the --default-agent, and is marked meta.agent_guessed. With none of the three the artifact
    is skipped with a reason: no agent name is built into this script.

An artifact made from a type has no page to read back: its manifest line has "type_based": true, slug, title, url and version (no
sha256, reader or checks) and it is stored as a row without content, marked meta.type_based.

Per artifact the decision is: no row found = INSERT; a row whose meta.sha256 and meta.version match = SKIP; otherwise
UPDATE. A row is found by meta.slug, then by the slug UUID inside cloud_url, then by cloud_url (the same order the server
uses). Writes go through POST /api/artifacts with cloud_slug; the server upserts by that key, so a second run changes nothing.

--dry-run reads everything and writes nothing: it prints INSERT / UPDATE / SKIP per artifact and a summary. The first run
on a clean list should show every artifact as INSERT; the second run should show every artifact as SKIP.

The writes need the admin token (artifacts of several agents): run it from the main agent, with --token admin.

Exit status: 0 when the run finished (SKIPs with a reason are not failures), 1 when an artifact failed to write.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time

WRAPPER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agent-api.sh")
UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")


def api(method: str, path: str, body=None, token: str | None = None, agent: str | None = None, retries: int = 3):
    """One call through the agent API wrapper. The body goes on stdin, so a large page is never a command-line argument."""
    cmd = ["bash", WRAPPER]
    if agent:
        cmd += ["--agent", agent]
    if token:
        cmd += ["--token", token]
    cmd += [method, path]
    stdin = None
    if body is not None:
        cmd.append("-")
        stdin = json.dumps(body, ensure_ascii=False).encode("utf-8")
    last = None
    for attempt in range(retries):
        last = subprocess.run(cmd, input=stdin, capture_output=True)
        if last.returncode == 0:
            out = last.stdout.decode("utf-8", "replace")
            try:
                return json.loads(out)
            except ValueError:
                return {"_raw": out}
        # The PostgreSQL pool times out under load: retry with a growing pause, then report the failure.
        time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"{method} {path} failed: {last.stderr.decode('utf-8', 'replace')[:200]}")


def fetch_doc(doc_key: str, agent: str) -> str | None:
    """The content of one workspace doc of an agent, or None when it does not exist."""
    res = api("GET", f"/api/v1/workspace?doc_key={doc_key}&agent={agent}")
    items = res.get("items") or []
    return items[0].get("content") if items else None


def load_manifest(args) -> list[dict]:
    if args.manifest:
        with open(args.manifest, encoding="utf-8") as fh:
            text = fh.read()
    else:
        text = fetch_doc(args.manifest_key, args.manifest_agent) or ""
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def all_cloud_rows(token: str | None) -> list[dict]:
    """Every artifact in the list (all tenants for an admin token), paged."""
    rows: list[dict] = []
    offset = 0
    while True:
        page = api("GET", f"/api/artifacts?limit=100&offset={offset}", token=token)
        items = page.get("items") or []
        rows.extend(items)
        offset += len(items)
        if not items or offset >= int(page.get("total") or 0):
            return rows


def meta_of(row: dict) -> dict:
    try:
        parsed = json.loads(row.get("meta") or "{}")
        return parsed if isinstance(parsed, dict) else {}
    except ValueError:
        return {}


def find_existing(rows: list[dict], url: str, slug: str) -> dict | None:
    """The same order as the server: meta.slug, then the slug UUID inside cloud_url, then cloud_url."""
    for row in rows:
        if meta_of(row).get("slug") == slug:
            return row
    old_form = f"/code/artifact/{slug}"
    for row in rows:
        # An exact suffix, as on the server: a URL that only contains the slug is not this artifact.
        if slug and row.get("cloud_url") and row["cloud_url"].endswith(old_form):
            return row
    for row in rows:
        if row.get("cloud_url") == url:
            return row
    return None


SHELL_OPENER = "<!doctype html><html><head><meta charset=utf8>"
SHELL_TAIL = "</body></html>"


def strip_shell(content: str) -> tuple[str, bool]:
    """The staged body without the server's wrapper lines, and whether it had them.

    A reader may stage the page as read (shell line first, </body></html> last) or already stripped. Only a first line that
    starts with the opener AND a last line that is exactly the tail count as the wrapper, so a stripped body passes through.
    """
    lines = content.split("\n")
    if lines and lines[-1] == "":
        lines = lines[:-1]
    if len(lines) >= 2 and lines[0].startswith(SHELL_OPENER) and lines[-1] == SHELL_TAIL:
        return "\n".join(lines[1:-1]) + "\n", True
    return content, False


def decide(existing: dict | None, entry: dict, overwrite_synced: bool = False) -> tuple[str, str]:
    """(action, reason). A row the backfill did not write itself is never replaced by default: it was stored by a
    publish after the hook was installed (or by hand), which is newer than the reading, and an older page must not win."""
    if existing is None:
        return "INSERT", ""
    meta = meta_of(existing)
    if meta.get("sha256") == entry["sha256"] and meta.get("version") == entry["version"]:
        return "SKIP", "already loaded with the same version and sha256"
    if not meta.get("backfill") and not overwrite_synced:
        return "SKIP", "the row was not written by the backfill (a later publish or a manual row): not replaced, use --overwrite-synced to force"
    return "UPDATE", ""


def process_type_based(entry: dict, rows: list[dict], agents: dict, args, result: dict) -> dict:
    """An artifact made from a type has no page of its own to read back (its files are the type's runtime). It is stored as a
    row without content, marked meta.type_based, so that it shows in the list with its title and cloud URL."""
    slug = entry["slug"]
    agent_id = agents.get(slug) or entry.get("agent_id_proposed") or args.default_agent
    if not agent_id:
        return {**result, "action": "SKIP", "reason": "no agent for the artifact: not in --agents, no agent_id_proposed, no --default-agent"}
    existing = find_existing(rows, entry["url"], slug)
    result.update({"agent_id": agent_id, "agent_guessed": args.mark_guessed or slug not in agents, "type_based": True})
    if existing is None:
        action, reason = "INSERT", ""
    else:
        meta = meta_of(existing)
        if meta.get("type_based") and meta.get("version") == entry["version"]:
            action, reason = "SKIP", "already loaded with the same version"
        elif not meta.get("backfill") and not args.overwrite_synced:
            action, reason = "SKIP", "the row was not written by the backfill: not replaced, use --overwrite-synced to force"
        else:
            action, reason = "UPDATE", ""
    result["action"] = action
    if action == "SKIP":
        result["reason"] = reason
        return result
    if not args.dry_run:
        api("POST", "/api/artifacts", {
            "agent_id": agent_id,
            "title": entry["title"],
            "kind": "html",
            "content": "",
            "source": "cloud:artifact",
            "cloud_url": entry["url"],
            "cloud_slug": slug,
            "meta": {"version": entry["version"], "backfill": True, "type_based": True, "agent_guessed": result["agent_guessed"]},
        }, token=args.token)
    return result


def process(entry: dict, rows: list[dict], agents: dict, args) -> dict:
    slug = entry["slug"]
    result = {"slug": slug, "title": entry.get("title", "")}
    if entry.get("type_based"):
        return process_type_based(entry, rows, agents, args, result)
    if not entry.get("checks") or not all(entry["checks"].values()):
        return {**result, "action": "SKIP", "reason": "a check of the reading failed"}
    keys = {"slug": slug, "slug8": slug[:8]}
    content = fetch_doc(args.key_template.format(**keys), entry["reader"])
    if content is None:
        return {**result, "action": "SKIP", "reason": "no staged body"}
    if hashlib.sha256(content.encode("utf-8")).hexdigest() != entry["sha256"]:
        return {**result, "action": "SKIP", "reason": "staged body does not match the manifest sha256"}
    verify = fetch_doc(args.verify_key_template.format(**keys), args.verify_agent or entry["reader"])
    if verify is not None and strip_shell(verify)[0] != strip_shell(content)[0]:
        return {**result, "action": "SKIP", "reason": "second reading differs"}
    if verify is None and args.require_verify:
        return {**result, "action": "SKIP", "reason": "no second reading"}

    guessed = args.mark_guessed or slug not in agents
    agent_id = agents.get(slug) or entry.get("agent_id_proposed") or args.default_agent
    if not agent_id:
        return {**result, "action": "SKIP", "reason": "no agent for the artifact: not in --agents, no agent_id_proposed, no --default-agent"}
    existing = find_existing(rows, entry["url"], slug)
    action, reason = decide(existing, entry, args.overwrite_synced)
    result.update({"action": action, "agent_id": agent_id, "agent_guessed": guessed})
    if action == "SKIP":
        result["reason"] = reason
        return result
    body_content, was_wrapped = strip_shell(content)
    if not args.dry_run:
        body = {
            "agent_id": agent_id,
            "title": entry["title"],
            "kind": "html",
            "content": body_content,
            "source": "cloud:artifact",
            "cloud_url": entry["url"],
            "cloud_slug": slug,
            "meta": {
                "version": entry["version"],
                "sha256": entry["sha256"],
                "backfill": True,
                "shell_stripped": was_wrapped,
                "agent_guessed": guessed,
            },
        }
        api("POST", "/api/artifacts", body, token=args.token)
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--manifest", help="local JSON-lines manifest file")
    src.add_argument("--manifest-key", help="workspace doc key of the manifest")
    ap.add_argument("--manifest-agent", help="agent that owns the manifest doc (with --manifest-key)")
    ap.add_argument("--agents", help="JSON file: slug -> agent_id (the approved map)")
    ap.add_argument("--mark-guessed", action="store_true",
                    help="mark every row meta.agent_guessed=true, also the ones in --agents (a map that is a guess from titles, not an owner list)")
    ap.add_argument("--default-agent", help="agent for an artifact that is neither in --agents nor has an agent_id_proposed (marked agent_guessed)")
    ap.add_argument("--verify-agent", help="agent that owns the artifact-backfill-verify docs (default: the reader)")
    ap.add_argument("--key-template", default="artifact-backfill/{slug}",
                    help="workspace doc key of a staged body; {slug} is the whole slug, {slug8} its first 8 characters")
    ap.add_argument("--verify-key-template", default="artifact-backfill-verify/{slug}",
                    help="workspace doc key of the second reading, same placeholders")
    ap.add_argument("--overwrite-synced", action="store_true",
                    help="also replace a row the backfill did not write (default: such a row is left alone)")
    ap.add_argument("--require-verify", action="store_true", help="skip an artifact that has no second reading")
    ap.add_argument("--only", help="comma-separated slugs to process")
    ap.add_argument("--token", default="admin", help="agent API token kind for the list and the writes (default: admin)")
    ap.add_argument("--dry-run", action="store_true", help="read and decide, write nothing")
    args = ap.parse_args()
    if args.manifest_key and not args.manifest_agent:
        ap.error("--manifest-key needs --manifest-agent")

    agents: dict = {}
    if args.agents:
        with open(args.agents, encoding="utf-8") as fh:
            agents = json.load(fh)
    only = set(args.only.split(",")) if args.only else None

    entries = load_manifest(args)
    if only is not None:
        entries = [e for e in entries if e["slug"] in only]
    rows = all_cloud_rows(args.token)

    counts = {"INSERT": 0, "UPDATE": 0, "SKIP": 0, "FAILED": 0}
    failed = False
    for entry in entries:
        try:
            res = process(entry, rows, agents, args)
        except Exception as err:  # one artifact must not stop the run: record it and go on
            res = {"slug": entry.get("slug"), "action": "FAILED", "reason": str(err)[:200]}
            failed = True
        counts[res["action"]] += 1
        print(json.dumps(res, ensure_ascii=False))
    mode = "dry-run" if args.dry_run else "write"
    print(json.dumps({"mode": mode, "counts": counts}, ensure_ascii=False))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
