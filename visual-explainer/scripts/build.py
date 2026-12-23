#!/usr/bin/env python3
"""Assemble a self-contained interactive visual explainer HTML from storyboard.json.

Usage:
    python3 build.py storyboard.json --out my-explainer.html [--template PATH]
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys

VALID_TYPES = {"title", "split", "code-step", "diagram", "decision", "custom-svg"}
VALID_THEMES = {"amber", "paper", "cobalt", "mint", "coral", "slate"}
VALID_LINE_STATES = {"normal", "dim", "check", "add", "remove", "focus"}


def validate(data: dict) -> tuple[list[str], list[str]]:
    errors: list[str] = []
    warnings: list[str] = []

    for key in ("title", "subtitle", "scenes"):
        if not data.get(key):
            errors.append(f"missing required top-level field: {key}")

    scenes = data.get("scenes")
    if not isinstance(scenes, list) or len(scenes) < 2:
        errors.append("scenes must be a list with at least 2 scenes")
        return errors, warnings

    if len(scenes) > 12:
        warnings.append(f"{len(scenes)} scenes is long; 5-9 scenes is ideal for quick comprehension")

    seen_ids: set[str] = set()
    total_sec = 0.0
    file_refs = 0

    for i, sc in enumerate(scenes):
        prefix = f"scene[{i}]"
        if not isinstance(sc, dict):
            errors.append(f"{prefix} must be an object")
            continue

        sid = sc.get("id")
        if not sid or not isinstance(sid, str):
            errors.append(f"{prefix}: missing string id")
        elif sid in seen_ids:
            errors.append(f"{prefix}: duplicate scene id '{sid}'")
        else:
            seen_ids.add(sid)

        for req in ("stepLabel", "type", "theme", "headline", "summary", "detail"):
            if not sc.get(req):
                errors.append(f"{prefix} ({sid}): missing required field '{req}'")

        stype = sc.get("type")
        if stype and stype not in VALID_TYPES:
            errors.append(f"{prefix} ({sid}): invalid type '{stype}' (expected one of {sorted(VALID_TYPES)})")

        theme = sc.get("theme")
        if theme and theme not in VALID_THEMES:
            errors.append(f"{prefix} ({sid}): invalid theme '{theme}' (expected one of {sorted(VALID_THEMES)})")

        dur = sc.get("durationSec", 3.5)
        if not isinstance(dur, (int, float)) or dur <= 0:
            errors.append(f"{prefix} ({sid}): durationSec must be a positive number")
        else:
            total_sec += float(dur)

        if sc.get("fileRef"):
            file_refs += 1

        if isinstance(sc.get("stepLabel"), str) and len(sc["stepLabel"]) > 16:
            warnings.append(f"{prefix} ({sid}): stepLabel '{sc['stepLabel']}' > 16 chars may clip on mobile")
        if isinstance(sc.get("summary"), str) and len(sc["summary"]) > 110:
            warnings.append(f"{prefix} ({sid}): summary > 110 chars; move details into 'detail'")

        if stype == "split":
            if not isinstance(sc.get("left"), dict) or not isinstance(sc.get("right"), dict):
                errors.append(f"{prefix} ({sid}): split scene requires 'left' and 'right' objects")
        elif stype == "code-step":
            lines = sc.get("lines")
            if not isinstance(lines, list) or not lines:
                errors.append(f"{prefix} ({sid}): code-step requires non-empty 'lines' array")
            else:
                if len(lines) > 15:
                    warnings.append(f"{prefix} ({sid}): {len(lines)} lines in stage; aim for <= 14 lines")
                for li, ln in enumerate(lines):
                    if not isinstance(ln, dict) or "text" not in ln:
                        errors.append(f"{prefix} ({sid}): lines[{li}] must be an object with 'text'")
                    elif ln.get("state") and ln["state"] not in VALID_LINE_STATES:
                        errors.append(f"{prefix} ({sid}): lines[{li}] invalid state '{ln['state']}'")
        elif stype == "diagram":
            nodes = sc.get("nodes")
            edges = sc.get("edges", [])
            if not isinstance(nodes, list) or not nodes:
                errors.append(f"{prefix} ({sid}): diagram requires non-empty 'nodes' array")
            else:
                if len(nodes) > 7:
                    warnings.append(f"{prefix} ({sid}): {len(nodes)} nodes may crowd the diagram (3-6 ideal)")
                nids = set()
                for ni, n in enumerate(nodes):
                    if not isinstance(n, dict) or not n.get("id") or not n.get("label"):
                        errors.append(f"{prefix} ({sid}): nodes[{ni}] needs 'id' and 'label'")
                    else:
                        nids.add(n["id"])
                    if "x" not in n or "y" not in n:
                        errors.append(f"{prefix} ({sid}): nodes[{ni}] needs numeric 'x' and 'y' (0-100)")
                for ei, e in enumerate(edges):
                    if e.get("from") not in nids or e.get("to") not in nids:
                        errors.append(f"{prefix} ({sid}): edges[{ei}] references unknown node ({e.get('from')} -> {e.get('to')})")
        elif stype == "decision":
            opts = sc.get("options")
            if not isinstance(opts, list) or len(opts) < 2:
                errors.append(f"{prefix} ({sid}): decision scene needs at least 2 options")
        elif stype == "custom-svg":
            svg = sc.get("svg", "")
            if not isinstance(svg, str) or "<svg" not in svg:
                errors.append(f"{prefix} ({sid}): custom-svg requires inline '<svg ...>' string")
            if "viewbox" not in svg.lower():
                errors.append(f"{prefix} ({sid}): custom-svg must include viewBox for responsive scaling")
            if re.search(r"<script\b", svg, re.I):
                errors.append(f"{prefix} ({sid}): <script> is forbidden inside custom-svg")
            if re.search(r'(?:href|src)\s*=\s*["\']https?://', svg, re.I):
                errors.append(f"{prefix} ({sid}): external URLs are forbidden inside custom-svg")

    if file_refs == 0:
        warnings.append("no scene includes a 'fileRef'; ground scenes in real repository file paths where possible")
    if not data.get("decisions"):
        warnings.append("no 'decisions' included; surfacing AI tradeoffs helps humans review effectively")
    if not data.get("checkpoints"):
        warnings.append("no 'checkpoints' included; add 2-4 things the human should verify")
    if total_sec > 60:
        warnings.append(f"total duration is {total_sec:.1f}s; 18-45s keeps attention sharp")

    return errors, warnings


def _esc(val: object) -> str:
    return html.escape(str(val or ""), quote=True)


def render_ssr(data: dict) -> dict[str, str]:
    """Pre-render static fallback HTML so no-JS / restricted viewers still show content."""
    scenes = data.get("scenes") or []
    first = scenes[0] if scenes else {}

    stats_html = "".join(
        f'<div class="stat-pill"><span>{_esc(s.get("label"))}</span><b>{_esc(s.get("value"))}</b></div>'
        for s in (data.get("meta") or {}).get("summaryStats") or []
    )

    pills = "".join(f'<span class="sc-pill">{_esc(p)}</span>' for p in first.get("pills") or [])
    pills_block = f'<div class="sc-pills">{pills}</div>' if pills else ""
    kicker = f'<div class="sc-kicker">{_esc(first["kicker"])}</div>' if first.get("kicker") else ""
    stage_html = (
        '<div class="sc-title">'
        f"{kicker}<h2>{_esc(first.get('headline'))}</h2>"
        f"<p>{_esc(first.get('summary'))}</p>"
        f"{pills_block}"
        "</div>"
    )

    tl_html = "".join(
        f'<div class="seg{" active" if i == 0 else ""}"><div class="seg-track">'
        f'<div class="seg-fill" style="width:{"100%" if i == 0 else "0%"}"></div></div>'
        f'<div class="seg-label">{_esc(s.get("stepLabel"))}</div></div>'
        for i, s in enumerate(scenes)
    )

    nojs_cards = []
    for i, sc in enumerate(scenes):
        ref = f' <span class="file-chip">{_esc(sc["fileRef"])}</span>' if sc.get("fileRef") else ""
        nojs_cards.append(
            f'<div class="dec-card"><h3><span>{i + 1}. {_esc(sc.get("headline"))}</span>{ref}</h3>'
            f'<div class="dec-row"><b>요약:</b> {_esc(sc.get("summary"))}</div>'
            f'<div class="dec-row">{_esc(sc.get("detail"))}</div></div>'
        )
    nojs_html = (
        '<section class="panel"><div class="panel-head"><h2>전체 단계 요약 (정적 보기)</h2></div>'
        + "".join(nojs_cards)
        + "</section>"
    )

    dec_items = []
    for d in data.get("decisions") or []:
        fref = f'<span class="file-chip">{_esc(d["fileRef"])}</span>' if d.get("fileRef") else ""
        alt = f'<div class="dec-row"><b>대안:</b> {_esc(d["alternative"])}</div>' if d.get("alternative") else ""
        trd = f'<div class="dec-row"><b>트레이드오프:</b> {_esc(d["tradeoff"])}</div>' if d.get("tradeoff") else ""
        dec_items.append(
            f'<div class="dec-card"><h3><span>{_esc(d.get("title"))}</span>{fref}</h3>'
            f'<div class="dec-row"><b>선택:</b> {_esc(d.get("chosen"))}</div>'
            f'{alt}<div class="dec-row"><b>이유:</b> {_esc(d.get("why"))}</div>{trd}</div>'
        )
    dec_html = "".join(dec_items)

    sev_map = {"high": "핵심 확인", "medium": "주의", "low": "참고"}
    cp_html = "".join(
        f'<div class="cp-item"><div><div class="cp-title">'
        f'<span class="sev sev-{_esc(c.get("severity") or "medium")}">{_esc(sev_map.get(c.get("severity") or "medium", "주의"))}</span>'
        f'<span>{_esc(c.get("title"))}</span></div>'
        f'<div class="cp-desc">{_esc(c.get("detail"))}</div></div></div>'
        for c in data.get("checkpoints") or []
    )

    fq_html = "".join(
        f'<div class="fq-btn"><span>{_esc(q)}</span></div>'
        for q in data.get("followups") or []
    )

    return {
        "{{INITIAL_MOOD}}": _esc(first.get("theme") or "amber"),
        "{{SSR_STATS}}": stats_html,
        "{{SSR_STAGE}}": stage_html,
        "{{SSR_TIMELINE}}": tl_html,
        "{{SSR_DETAIL_TITLE}}": _esc(f"1. {first.get('headline', '')}"),
        "{{SSR_DETAIL_TEXT}}": _esc(first.get("detail") or first.get("summary") or ""),
        "{{SSR_NOJS_SCENES}}": nojs_html,
        "{{SSR_DECISIONS}}": dec_html,
        "{{SSR_CHECKPOINTS}}": cp_html,
        "{{SSR_FOLLOWUPS}}": fq_html,
    }


def main() -> None:
    default_tpl = os.path.abspath(
        os.path.join(os.path.dirname(__file__), "..", "assets", "template.html")
    )
    ap = argparse.ArgumentParser(description="Build visual-explainer HTML from storyboard.json")
    ap.add_argument("storyboard", help="Path to storyboard.json")
    ap.add_argument("--out", required=True, help="Output HTML file path")
    ap.add_argument("--template", default=default_tpl, help="Path to template.html")
    args = ap.parse_args()

    with open(args.storyboard, encoding="utf-8") as fh:
        data = json.load(fh)

    errors, warnings = validate(data)
    for w in warnings:
        print(f"  warn  {w}", file=sys.stderr)
    if errors:
        for e in errors:
            print(f"  ERROR {e}", file=sys.stderr)
        sys.exit(1)

    with open(args.template, encoding="utf-8") as fh:
        tpl = fh.read()

    # Escape </ inside embedded JSON so </script> can never terminate the tag.
    json_payload = json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/")

    replacements = {
        "{{TITLE}}": html.escape(str(data["title"]), quote=True),
        "{{DESCRIPTION}}": html.escape(str(data["subtitle"]), quote=True),
        "{{SUBTITLE}}": html.escape(str(data["subtitle"]), quote=True),
        "{{BADGE}}": html.escape(str(data.get("badge") or "VISUAL EXPLAINER"), quote=True),
        "{{STORYBOARD_JSON}}": json_payload,
        **render_ssr(data),
    }
    out_doc = tpl
    for k, v in replacements.items():
        out_doc = out_doc.replace(k, v)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        fh.write(out_doc)

    total_sec = sum(float(s.get("durationSec", 3.5)) for s in data["scenes"])
    kb = os.path.getsize(args.out) / 1024
    print(f"built {args.out}  ({kb:.1f} KB · {len(data['scenes'])} scenes · {total_sec:.1f}s)")


if __name__ == "__main__":
    main()
