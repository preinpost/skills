#!/usr/bin/env python3
"""Pre-flight verification for a generated visual-explainer HTML artifact.

Usage:
    python3 check.py my-explainer.html
"""

from __future__ import annotations

import json
import os
import re
import sys
from collections import Counter
from html.parser import HTMLParser

VOID = {
    "br", "img", "meta", "link", "hr", "input", "source", "path", "circle",
    "area", "base", "col", "embed", "track", "wbr", "stop", "rect", "line",
    "polyline", "polygon", "use", "ellipse", "animate", "animatemotion",
}
VALID_TYPES = {"title", "split", "code-step", "diagram", "decision", "custom-svg"}
VALID_THEMES = {"amber", "paper", "cobalt", "mint", "coral", "slate"}


class Balance(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.stack: list[tuple[str, tuple[int, int]]] = []
        self.errors: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag not in VOID:
            self.stack.append((tag, self.getpos()))

    def handle_endtag(self, tag):
        if tag in VOID:
            return
        if not self.stack:
            self.errors.append(f"stray </{tag}> at line {self.getpos()[0]}")
            return
        if self.stack[-1][0] == tag:
            self.stack.pop()
            return
        self.errors.append(
            f"</{tag}> at line {self.getpos()[0]} closes <{self.stack[-1][0]}> "
            f"from line {self.stack[-1][1][0]}"
        )
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i][0] == tag:
                del self.stack[i:]
                return


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    path = sys.argv[1]
    doc = open(path, encoding="utf-8").read()

    errors: list[str] = []
    warnings: list[str] = []

    # 1) Unresolved template placeholders outside embedded JSON
    doc_no_data = re.sub(
        r'<script id="explainer-data"[^>]*>.*?</script>',
        '<script id="explainer-data"></script>',
        doc,
        flags=re.S,
    )
    placeholders = sorted(set(re.findall(r"\{\{[A-Z0-9_]+\}\}", doc_no_data)))
    if placeholders:
        errors.append("unresolved placeholders: " + ", ".join(placeholders))

    # 2) External runtime dependencies (allow optional Pretendard stylesheet only)
    for m in re.finditer(r'<(?:script|img|video|iframe)\b[^>]*\bsrc="(https?://[^"]+)"', doc, re.I):
        errors.append(f"external runtime asset forbidden: {m.group(1)[:90]}")

    # 3) Basic document metadata
    if not re.search(r'<html[^>]+lang="ko"', doc):
        warnings.append('missing lang="ko" on <html>')
    if 'name="viewport"' not in doc:
        errors.append("missing viewport meta")
    if re.search(r"<title>\s*</title>", doc):
        errors.append("empty <title>")

    # 4) Balanced HTML structure (strip script/style bodies first so JS `<` is ignored)
    stripped = re.sub(r"(<script\b[^>]*>).*?(</script>)", r"\1\2", doc, flags=re.S | re.I)
    stripped = re.sub(r"(<style\b[^>]*>).*?(</style>)", r"\1\2", stripped, flags=re.S | re.I)
    parser = Balance()
    parser.feed(stripped)
    errors.extend(parser.errors[:5])
    if parser.stack:
        errors.append("unclosed tags: " + ", ".join(t for t, _ in parser.stack[:5]))

    ids = re.findall(r'\bid="([^"]+)"', stripped)
    dupes = [i for i, n in Counter(ids).items() if n > 1]
    if dupes:
        errors.append("duplicate ids: " + ", ".join(dupes[:8]))

    # 4b) Sandbox safety: localStorage must only be accessed inside try/catch helpers
    script_bodies = "\n".join(
        m.group(1) for m in re.finditer(r"<script\b(?![^>]*application/json)[^>]*>(.*?)</script>", doc, re.S | re.I)
    )
    for line in script_bodies.splitlines():
        code_part = line.split("//", 1)[0]
        if "localStorage" in code_part and "try" not in code_part:
            errors.append(f"unguarded localStorage access (breaks sandboxed iframes): {code_part.strip()[:80]}")

    # 5) Storyboard JSON payload verification
    m = re.search(r'<script id="explainer-data"[^>]*>(.*?)</script>', doc, re.S)
    scene_count = 0
    total_sec = 0.0
    if not m:
        errors.append("missing <script id=\"explainer-data\"> payload")
    else:
        try:
            data = json.loads(m.group(1))
        except Exception as exc:
            errors.append(f"invalid explainer-data JSON: {exc}")
            data = None

        if isinstance(data, dict):
            scenes = data.get("scenes") or []
            scene_count = len(scenes)
            if scene_count < 2:
                errors.append("storyboard must have at least 2 scenes")
            seen_sids: set[str] = set()
            file_refs = 0
            for i, sc in enumerate(scenes):
                sid = sc.get("id", f"#{i}")
                if sid in seen_sids:
                    errors.append(f"duplicate scene id: {sid}")
                seen_sids.add(sid)
                if sc.get("type") not in VALID_TYPES:
                    errors.append(f"scene {sid}: invalid type '{sc.get('type')}'")
                if sc.get("theme") not in VALID_THEMES:
                    errors.append(f"scene {sid}: invalid theme '{sc.get('theme')}'")
                total_sec += float(sc.get("durationSec") or 3.5)
                if sc.get("fileRef"):
                    file_refs += 1
                if sc.get("type") == "custom-svg":
                    svg = sc.get("svg", "")
                    if re.search(r"<script\b", svg, re.I):
                        errors.append(f"scene {sid}: <script> inside custom-svg")
                    if "viewBox" not in svg and "viewbox" not in svg.lower():
                        errors.append(f"scene {sid}: custom-svg missing viewBox (breaks mobile scaling)")
            if file_refs == 0:
                warnings.append("no scene cites a fileRef")
            if not data.get("decisions"):
                warnings.append("no AI decisions/tradeoffs section")
            if not data.get("checkpoints"):
                warnings.append("no human review checkpoints")
            if not data.get("followups"):
                warnings.append("no follow-up prompts")

    kb = os.path.getsize(path) / 1024
    if kb > 1024:
        warnings.append(f"file is {kb:.0f} KB; keep explainer lightweight")

    print(f"{os.path.basename(path)}  {kb:.1f} KB  {scene_count} scenes  {total_sec:.1f}s")
    for w in warnings:
        print(f"  warn  {w}")
    for e in errors:
        print(f"  ERROR {e}")
    print("OK" if not errors else f"{len(errors)} error(s)")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
