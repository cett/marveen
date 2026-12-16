#!/usr/bin/env python3
"""Checks one staged artifact body against what read_artifact reported, for the artifact backfill.

The reader (an agent) copies the page out of the read_artifact result into a file: it cannot hand the raw tool output to a
script, so this check works on the STAGED BODY and on the facts the reader noted from the result header (total_lines) and
from the first and last line (the mode). It never rewrites the content, and what it cannot explain is a failed check.

What read_artifact returns, as measured:
  - a WRAPPED page (the older, single-document artifacts): the server's head line first (it starts with SHELL_OPENER and its
    style block differs between server generations, so only the start is matched), the author's lines, then the line
    </body></html>. The body is the lines between the two wrapper lines.
  - a RAW page (published with publish_files): no wrapper lines; the body is every line.
  - total_lines is not the physical line count: a physical line longer than 4096 bytes counts as ceil(bytes / 4096) lines.
    The expected total is therefore  sum over the body lines of max(1, ceil(bytes / 4096))  plus 2 for a wrapped page.

The mode is decided by the reader from the first and last line of the result (--mode); a staged body may still carry the two
wrapper lines (a copy as read) or not (already stripped): both are accepted and --out writes the stripped body.

Exit status: 0 when every check passes, 2 otherwise. The JSON report on stdout names every check, so a failure says which.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from html.parser import HTMLParser

SHELL_OPENER = "<!doctype html><html><head><meta charset=utf8>"
SHELL_TAIL = "</body></html>"
LINE_UNIT = 4096
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}


class TagBalance(HTMLParser):
    """Tracks open and close tags; script and style content is raw text for HTMLParser, so it cannot hide a tag."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[str] = []
        self.ok = True

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag not in VOID:
            self.stack.append(tag)

    def handle_startendtag(self, tag: str, attrs) -> None:
        pass

    def handle_endtag(self, tag: str) -> None:
        if tag in VOID:
            return
        if not self.stack or self.stack[-1] != tag:
            self.ok = False
            return
        self.stack.pop()


def counted_lines(lines: list[str]) -> int:
    """How many lines read_artifact counts for these physical lines."""
    return sum(max(1, math.ceil(len(line.encode("utf-8")) / LINE_UNIT)) for line in lines)


def split_lines(text: str) -> list[str]:
    lines = text.split("\n")
    return lines[:-1] if lines and lines[-1] == "" else lines


def check(text: str, total_lines: int, mode: str) -> tuple[dict, str | None]:
    if mode not in ("wrapped", "raw"):
        raise ValueError("mode must be wrapped or raw")
    lines = split_lines(text)
    has_shell = len(lines) >= 2 and lines[0].startswith(SHELL_OPENER) and lines[-1] == SHELL_TAIL
    body_lines = lines[1:-1] if has_shell else lines
    expected = counted_lines(body_lines) + (2 if mode == "wrapped" else 0)

    checks: dict[str, bool] = {}
    checks["total_lines_ok"] = expected == total_lines
    # A raw page must not carry the wrapper: it would be stored with the server's head.
    checks["raw_has_no_wrapper"] = not (mode == "raw" and has_shell)
    # A first line that is the server's head without the closing wrapper line is a copy that lost its end: neither shape.
    checks["no_half_wrapper"] = has_shell or not (lines and lines[0].startswith(SHELL_OPENER))
    checks["no_wrapper_tag"] = "untrusted-document" not in text
    checks["ends_with_newline"] = text.endswith("\n")

    body = "\n".join(body_lines) + "\n"
    parser = TagBalance()
    parser.feed(body)
    parser.close()
    checks["html_balanced"] = parser.ok and not parser.stack
    # A page that opens an <html> element must close it. A body with a doctype but no <html> tag at all is an author's fragment
    # that the server wrapper's own </body></html> closes (measured on a published page), so it is not a failure.
    if body.lstrip().lower().startswith("<!doctype") and "<html" in body.lower():
        checks["doctype_closed"] = body.rstrip().lower().endswith("</html>")
    else:
        checks["doctype_closed"] = True

    report = {
        "mode": mode,
        "staged_has_wrapper": has_shell,
        "checks": checks,
        "passed": all(checks.values()),
        "physical_body_lines": len(body_lines),
        "lines_over_unit": sum(1 for line in body_lines if len(line.encode("utf-8")) > LINE_UNIT),
        "expected_total_lines": expected,
        "total_lines": total_lines,
        "bytes": len(text.encode("utf-8")),
        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
    }
    return report, body


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--body", required=True, help="the staged body file")
    ap.add_argument("--total-lines", type=int, required=True, help="total_lines from the read_artifact header")
    ap.add_argument("--mode", required=True, choices=["wrapped", "raw"], help="decided by the reader from the first and last line")
    ap.add_argument("--out", help="write the stripped body here when every check passes")
    args = ap.parse_args()

    with open(args.body, encoding="utf-8") as fh:
        text = fh.read()
    report, body = check(text, args.total_lines, args.mode)
    if report["passed"] and args.out and body is not None:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(body)
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 0 if report["passed"] else 2


if __name__ == "__main__":
    sys.exit(main())
