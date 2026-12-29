#!/usr/bin/env python3
"""Pre-flight checks for a generated single-file video/podcast transcript HTML.

    python3 check.py <slug>-ko.html [--s3]

Errors (exit 1) catch broken markup, unresolved placeholders, network images,
em-dashes in Korean text, segment/language mismatches, pre-mounted iframes/audio,
or JS syntax errors. Warnings highlight judgment calls worth reviewing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from html.parser import HTMLParser
from pathlib import Path

VOID = {
    "br", "img", "meta", "link", "hr", "input", "source", "path", "circle",
    "area", "base", "col", "embed", "track", "wbr", "stop", "rect", "line",
    "polyline", "polygon", "use", "ellipse",
}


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


def check_js_syntax(script_body: str) -> str | None:
    if not shutil.which("node"):
        return None
    with tempfile.NamedTemporaryFile("w", suffix=".js", encoding="utf-8", delete=False) as tf:
        tf.write(script_body)
        tmp_path = tf.name
    try:
        res = subprocess.run(["node", "--check", tmp_path], capture_output=True, text=True)
        if res.returncode != 0:
            return (res.stderr or res.stdout).strip()[:300]
        return None
    finally:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def main() -> None:
    ap = argparse.ArgumentParser(description="Validate generated ko-video-html output.")
    ap.add_argument("html_file")
    ap.add_argument("--s3", action="store_true", help="Also require OG meta tags for S3 sharing")
    args = ap.parse_args()

    path = Path(args.html_file)
    doc = path.read_text(encoding="utf-8")

    errors: list[str] = []
    warnings: list[str] = []

    # Strip <script> and <style> when scanning static HTML DOM
    doc_no_script = re.sub(r"<script\b[^>]*>.*?</script>", "", doc, flags=re.S)
    doc_body = re.sub(r"<style\b[^>]*>.*?</style>", "", doc_no_script, flags=re.S)

    # 1. Unresolved placeholders
    placeholders = sorted(set(re.findall(r"\{\{[A-Z0-9_]+\}\}", doc)))
    if placeholders:
        errors.append("unresolved placeholders: " + ", ".join(placeholders)[:300])

    # 2. External image/stylesheet/webfont dependencies in static HTML/CSS
    for m in re.findall(r'<img\b[^>]*\bsrc="(https?://[^"]+)"', doc_body):
        errors.append(f"network image left in <img>: {m[:90]}")
    for m in re.findall(r'<link\b[^>]*\bhref="(https?://[^"]+)"', doc_no_script):
        errors.append(f"external stylesheet/font <link>: {m[:90]}")
    if "@font-face" in doc_no_script:
        warnings.append("contains @font-face (design system avoids embedded/external webfonts)")

    # 3. Initial DOM must not pre-mount <iframe> or <audio> (S0 zero-network contract)
    if re.search(r"<iframe\b", doc_body, re.I):
        errors.append("initial DOM contains <iframe> (violates click-to-play zero-network facade)")
    if re.search(r"<audio\b", doc_body, re.I):
        errors.append("initial DOM contains <audio> (violates click-to-play zero-network facade)")

    # 4. Empty media src or missing alt
    for tag in re.findall(r"<img\b[^>]*>", doc_body):
        if 'src=""' in tag or " src=" not in tag:
            errors.append(f"empty <img> source: {tag[:90]}")
        if "alt=" not in tag:
            errors.append(f"<img> missing alt attribute: {tag[:90]}")

    # 5. Basic HTML head requirements
    if not re.search(r'<html[^>]+lang="ko"', doc_no_script):
        errors.append('missing lang="ko" on <html>')
    if 'name="viewport"' not in doc_no_script:
        errors.append("missing viewport meta")
    if re.search(r"<title>\s*</title>", doc_no_script):
        errors.append("empty <title>")

    # 6. Balanced HTML tags
    parser = Balance()
    parser.feed(doc_no_script)
    errors.extend(parser.errors[:5])
    if parser.stack:
        errors.append("unclosed tags: " + ", ".join(t for t, _ in parser.stack[:5]))

    # 7. Duplicate IDs & broken internal links
    ids = re.findall(r'\bid="([^"]+)"', doc_body)
    id_set = set(ids)
    dupes = [i for i, n in Counter(ids).items() if n > 1]
    if dupes:
        errors.append("duplicate ids: " + ", ".join(dupes[:8]))
    for anchor in sorted(set(re.findall(r'href="#([^"]+)"', doc_body))):
        if anchor not in id_set:
            errors.append(f"broken internal link: #{anchor}")

    # 8. Chapters, TOC, and bilingual segment parity
    chapters = re.findall(r'<section\s+class="chapter"', doc_body)
    toc_links = re.findall(r'class="toc-link"', doc_body)
    seg_ko_list = re.findall(r'<p class="seg-ko"[^>]*>(.*?)</p>', doc_body, flags=re.S)
    seg_en_list = re.findall(r'<p class="seg-en"[^>]*>(.*?)</p>', doc_body, flags=re.S)

    if not chapters:
        errors.append("no <section class=\"chapter\"> found")
    if len(chapters) != len(toc_links):
        errors.append(f"chapter/TOC mismatch: {len(chapters)} chapters vs {len(toc_links)} TOC links")
    if len(seg_ko_list) != len(seg_en_list):
        errors.append(f"bilingual parity mismatch: {len(seg_ko_list)} .seg-ko vs {len(seg_en_list)} .seg-en")
    if not seg_ko_list:
        errors.append("no transcript segments (.seg-ko) found")

    empty_ko = sum(1 for s in seg_ko_list if not s.strip())
    empty_en = sum(1 for s in seg_en_list if not s.strip())
    if empty_ko:
        errors.append(f"{empty_ko} empty .seg-ko segment(s)")
    if empty_en:
        errors.append(f"{empty_en} empty .seg-en segment(s)")

    # 9. Zero em-dashes and middle dots in Korean text and static UI chrome
    ko_spans = re.findall(r'<(?:p|span)\b[^>]*\blang="ko"[^>]*>(.*?)</(?:p|span)>', doc_body, flags=re.S)
    title_m = re.search(r"<title>(.*?)</title>", doc_no_script, flags=re.S)
    brand_m = re.findall(r'<span[^>]*id="brand-(?:text|meta)"[^>]*>(.*?)</span>', doc_body, flags=re.S)
    ko_texts = ko_spans + ([title_m.group(1)] if title_m else []) + brand_m
    ko_em_count = sum(s.count("—") for s in ko_texts)
    ko_mid_count = sum(s.count("·") + s.count("ㆍ") for s in ko_texts)
    if ko_em_count > 0:
        errors.append(f"found {ko_em_count} em-dash(es) (—) in Korean text")
    if ko_mid_count > 0:
        errors.append(f"found {ko_mid_count} middle dot(s) (·) in Korean text; replace with commas or natural Korean particles")

    # 10. Config & YouTube t=0s check + JS syntax check
    scripts = re.findall(r"<script\b[^>]*>(.*?)</script>", doc, flags=re.S)
    cfg: dict = {}
    for i, sc in enumerate(scripts):
        js_err = check_js_syntax(sc)
        if js_err:
            errors.append(f"JS syntax error in <script> #{i + 1}: {js_err}")
        m_cfg = re.search(r"const CONFIG = (\{.*?\});", sc, flags=re.S)
        if m_cfg:
            try:
                cfg = json.loads(m_cfg.group(1).replace("<\\/", "</"))
            except Exception as exc:
                errors.append(f"invalid CONFIG JSON: {exc}")

    if cfg.get("mediaType") == "youtube":
        ext_m = re.search(r'id="yt-ext-link"[^>]*href="([^"]+)"', doc_body)
        if ext_m and "&t=" not in ext_m.group(1) and "&amp;t=" not in ext_m.group(1):
            errors.append("YouTube external link missing explicit &t=0s parameter")

    # 11. Anti-slop UI chrome emojis
    for ch in ("🌙", "☀️", "💡", "▶", "↗"):
        if ch in doc_body:
            warnings.append(f"UI chrome contains disallowed symbol/emoji: {ch}")

    # 12. S3 OG metadata checks
    if args.s3:
        for prop in ("og:title", "og:description", "og:url"):
            if f'property="{prop}"' not in doc_no_script:
                errors.append(f"--s3 check: missing <meta property=\"{prop}\">")
        if 'property="og:image"' not in doc_no_script:
            warnings.append("--s3 check: missing og:image (link previews will have no thumbnail)")

    size_kb = path.stat().st_size / 1024
    b64_count = len(re.findall(r"data:image/[^;]+;base64,", doc_body))
    if size_kb > 2048:
        warnings.append(f"file is {size_kb / 1024:.2f} MB (> 2 MB); check thumbnail resize or data bloat")

    print(
        f"{path.name}  {size_kb:.1f} KB  media={cfg.get('mediaType', '?')}  "
        f"embedded_imgs={b64_count}  chapters={len(chapters)}  segments={len(seg_ko_list)}  "
        f"ko_em_dash={ko_em_count}  ko_mid_dot={ko_mid_count}"
    )
    for w in warnings:
        print(f"  warn  {w}")
    for e in errors:
        print(f"  ERROR {e}")
    print("OK" if not errors else f"{len(errors)} error(s)")
    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
