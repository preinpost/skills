#!/usr/bin/env python3
"""Build a self-contained bilingual video/podcast transcript HTML file.

    python3 build.py transcript.json --out <slug>-ko.html
        [--thumb thumb.jpg]
        [--template /path/to/template.html]
        [--og-base https://s3.preinpost.in/public/article-translate]
        [--export-md ./md_dir]
"""

from __future__ import annotations

import argparse
import base64
import html
import json
import mimetypes
import re
import sys
from pathlib import Path
from typing import Any


def esc(text: Any) -> str:
    return html.escape(str(text or ""), quote=True)


def fmt_time(sec: int | float | None) -> str:
    s = max(0, int(sec or 0))
    h, rem = divmod(s, 3600)
    m, sec_i = divmod(rem, 60)
    if h > 0:
        return f"{h:02d}:{m:02d}:{sec_i:02d}"
    return f"{m:02d}:{sec_i:02d}"


def build_fallback_cover_svg(title: str, subtitle: str, platform: str) -> str:
    """Minimal warm-charcoal editorial SVG cover when no thumbnail image is supplied."""
    short_title = (title or "Transcript")[:56]
    short_sub = (subtitle or platform or "")[:48]
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450" width="800" height="450">'
        '<rect width="800" height="450" fill="#1C1A18"/>'
        '<rect x="28" y="28" width="744" height="394" fill="none" stroke="rgba(245,242,235,0.14)" stroke-width="1"/>'
        f'<text x="56" y="88" fill="#D98A5F" font-family="system-ui,sans-serif" font-size="20" font-weight="600" letter-spacing="1">{esc(platform.upper())}</text>'
        f'<text x="56" y="232" fill="#ECE8E1" font-family="system-ui,sans-serif" font-size="30" font-weight="700">{esc(short_title)}</text>'
        f'<text x="56" y="276" fill="#9A9389" font-family="system-ui,sans-serif" font-size="20">{esc(short_sub)}</text>'
        '</svg>'
    )
    b64 = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{b64}"


def load_thumb_data_uri(thumb_path: Path | None, title: str, subtitle: str, platform: str) -> str:
    if thumb_path and thumb_path.exists() and thumb_path.is_file():
        raw = thumb_path.read_bytes()
        mime, _ = mimetypes.guess_type(thumb_path.name)
        if not mime or not mime.startswith("image/"):
            mime = "image/jpeg"
        b64 = base64.b64encode(raw).decode("ascii")
        return f"data:{mime};base64,{b64}"
    return build_fallback_cover_svg(title, subtitle, platform)


def render_bilingual_name(ko: str, en: str, source_lang: str) -> str:
    ko = (ko or "").strip()
    en = (en or "").strip()
    if not ko and not en:
        return ""
    if not ko or ko == en:
        return f'<span class="sp-same">{esc(en or ko)}</span>'
    if not en:
        return f'<span class="sp-same" lang="ko">{esc(ko)}</span>'
    return (
        f'<span class="sp-ko" lang="ko">{esc(ko)}</span>'
        f'<span class="sp-paren"> (</span>'
        f'<span class="sp-en" lang="{esc(source_lang)}">{esc(en)}</span>'
        f'<span class="sp-paren">)</span>'
    )


def export_markdown(doc: dict[str, Any], out_dir: Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    meta = doc.get("meta", {})
    media = doc.get("media", {})
    speakers = doc.get("speakers", {})
    chapters = doc.get("chapters", [])

    title_ko = meta.get("title_ko") or meta.get("title_en") or "전사본"
    title_en = meta.get("title_en") or title_ko
    src_url = media.get("source_url") or ""

    en_lines = [f"# {title_en}", ""]
    ko_lines = [f"# {title_ko}", ""]
    bi_lines = [f"# {title_ko}", f"> {title_en}", ""]
    if src_url:
        en_lines += [f"- Source: {src_url}", ""]
        ko_lines += [f"- 출처: {src_url}", ""]
        bi_lines += [f"- 출처: {src_url}", ""]

    for ch in chapters:
        ts = ch.get("ts") or fmt_time(ch.get("sec", 0))
        t_en = ch.get("title_en") or ch.get("title_ko") or ""
        t_ko = ch.get("title_ko") or t_en
        en_lines += [f"## [{ts}] {t_en}", ""]
        ko_lines += [f"## [{ts}] {t_ko}", ""]
        bi_lines += [f"## [{ts}] {t_ko} ({t_en})", ""]

        for turn in ch.get("turns", []):
            if turn.get("type") == "sponsor":
                s_en = turn.get("en") or "Sponsor break"
                s_ko = turn.get("ko") or "광고 구간"
                en_lines += [f"*{s_en}*", ""]
                ko_lines += [f"*{s_ko}*", ""]
                bi_lines += [f"*{s_ko} / {s_en}*", ""]
                continue
            sp_key = turn.get("speaker", "")
            sp = speakers.get(sp_key, {"ko": sp_key, "en": sp_key})
            sp_en = sp.get("en") or sp_key
            sp_ko = sp.get("ko") or sp_en
            if sp_en:
                en_lines.append(f"**{sp_en}**")
            if sp_ko:
                ko_lines.append(f"**{sp_ko}**")
            if sp_ko or sp_en:
                lbl = f"{sp_ko} ({sp_en})" if (sp_ko and sp_en and sp_ko != sp_en) else (sp_ko or sp_en)
                bi_lines.append(f"**{lbl}**")
            for seg in turn.get("segments", []):
                s_ts = seg.get("ts") or (fmt_time(seg["sec"]) if seg.get("sec") is not None else "")
                prefix = f"[{s_ts}] " if s_ts else ""
                en_lines += [f"{prefix}{seg.get('en', '').strip()}", ""]
                ko_lines += [f"{prefix}{seg.get('ko', '').strip()}", ""]
                bi_lines += [f"{prefix}{seg.get('ko', '').strip()}", f"> {seg.get('en', '').strip()}", ""]

    (out_dir / "transcript_en.md").write_text("\n".join(en_lines).rstrip() + "\n", encoding="utf-8")
    (out_dir / "transcript_ko.md").write_text("\n".join(ko_lines).rstrip() + "\n", encoding="utf-8")
    (out_dir / "transcript_bilingual.md").write_text("\n".join(bi_lines).rstrip() + "\n", encoding="utf-8")


def main() -> None:
    p = argparse.ArgumentParser(description="Build single-file ko-video-html transcript HTML.")
    p.add_argument("input_json", help="Path to unified transcript.json")
    p.add_argument("--out", required=True, help="Output HTML path")
    p.add_argument("--thumb", default="", help="Path to local thumbnail image (JPEG/PNG/WebP)")
    p.add_argument("--template", default="", help="Custom template.html path")
    p.add_argument("--og-base", default="", help="Public base URL for OG meta tags (e.g. https://s3.preinpost.in/public/article-translate)")
    p.add_argument("--export-md", default="", help="Optional directory to also export EN/KO/bilingual Markdown")
    args = p.parse_args()

    doc = json.loads(Path(args.input_json).read_text(encoding="utf-8"))
    template_path = Path(args.template) if args.template else (Path(__file__).resolve().parent.parent / "assets" / "template.html")
    if not template_path.exists():
        sys.exit(f"ERROR: template not found: {template_path}")
    tpl = template_path.read_text(encoding="utf-8")

    meta = doc.get("meta", {})
    media = doc.get("media", {})
    speakers = doc.get("speakers", {})
    chapters = doc.get("chapters", [])
    if not chapters:
        sys.exit("ERROR: transcript.json has no chapters.")

    source_lang = (meta.get("source_lang") or "en").strip()
    source_lang_label = (meta.get("source_lang_label") or ("English" if source_lang == "en" else source_lang.upper())).strip()

    title_ko = (meta.get("title_ko") or meta.get("title_en") or "전사본").strip()
    title_en = (meta.get("title_en") or title_ko).strip()
    subtitle_ko = (meta.get("subtitle_ko") or "").strip()
    subtitle_en = (meta.get("subtitle_en") or subtitle_ko).strip()
    doc_title_ko = (meta.get("doc_title_ko") or (f"{title_ko} | {subtitle_ko}" if subtitle_ko else title_ko)).strip()
    doc_title_en = (meta.get("doc_title_en") or (f"{title_en} | {subtitle_en}" if subtitle_en else title_en)).strip()
    h1_en = (meta.get("h1_en") or (f"{title_en} | {subtitle_en}" if subtitle_en and subtitle_en.lower() not in title_en.lower() else title_en)).strip()
    description_ko = (meta.get("description_ko") or f"{title_ko} 전체 영한 전사본").strip()
    duration = (meta.get("duration") or "").strip()
    footer_note_ko = (meta.get("footer_note_ko") or "비공식 한국어 전사·번역본").strip()
    footer_note_en = (meta.get("footer_note_en") or "Unofficial Korean transcript & translation").strip()
    hide_speakers = bool(meta.get("hide_speaker_labels", False))

    media_type = (media.get("type") or ("youtube" if media.get("video_id") else ("audio" if media.get("audio_url") else "external"))).strip()
    video_id = (media.get("video_id") or "").strip()
    audio_url = (media.get("audio_url") or "").strip()
    source_url = (media.get("source_url") or (f"https://www.youtube.com/watch?v={video_id}" if video_id else audio_url)).strip()
    platform = (media.get("platform") or ("YouTube" if media_type == "youtube" else "Podcast")).strip()
    og_image = (media.get("og_image") or (f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg" if video_id else "")).strip()

    has_inline = (media_type == "youtube" and bool(video_id)) or (media_type == "audio" and bool(audio_url))
    external_url_initial = f"https://www.youtube.com/watch?v={video_id}&t=0s" if (media_type == "youtube" and video_id) else (source_url or "#")

    thumb_path = Path(args.thumb) if args.thumb else None
    thumb_data_uri = load_thumb_data_uri(thumb_path, title_en, subtitle_en, platform)

    # OG metadata (inserted when --og-base is given)
    og_meta_html = ""
    if args.og_base:
        base_clean = args.og_base.rstrip("/")
        out_name = Path(args.out).name
        og_lines = [
            '  <meta property="og:type" content="article">',
            f'  <meta property="og:title" content="{esc(doc_title_ko)}">',
            f'  <meta property="og:description" content="{esc(description_ko)}">',
            f'  <meta property="og:url" content="{esc(base_clean + "/" + out_name)}">',
        ]
        if og_image.startswith("http"):
            og_lines.append(f'  <meta property="og:image" content="{esc(og_image)}">')
            og_lines.append('  <meta name="twitter:card" content="summary_large_image">')
        og_meta_html = "\n".join(og_lines) + "\n"

    brand_meta_html = f' <span class="brand-meta" id="brand-meta">· {esc(subtitle_ko)}</span>' if (subtitle_ko or subtitle_en) else ""

    # Hero metadata credits
    credit_spans: list[str] = []
    for c in meta.get("credits", []):
        l_ko = (c.get("label_ko") or "").strip()
        l_en = (c.get("label_en") or l_ko).strip()
        v_ko = (c.get("value_ko") or "").strip()
        v_en = (c.get("value_en") or v_ko).strip()
        if not (v_ko or v_en):
            continue
        lbl_html = f'<strong class="meta-label" data-ko="{esc(l_ko)}" data-en="{esc(l_en)}">{esc(l_ko)}</strong> ' if l_ko else ""
        credit_spans.append(f"<span>{lbl_html}{render_bilingual_name(v_ko, v_en, source_lang)}</span>")
    hero_meta_html = "\n              ".join(credit_spans)

    # TOC & Chapters HTML
    toc_items: list[str] = []
    chapter_blocks: list[str] = []
    seg_global_idx = 0
    total_turns = 0
    ko_em_dashes = 0

    first_ch = chapters[0]
    first_ts = (first_ch.get("ts") or fmt_time(first_ch.get("sec", 0))).strip()
    first_ch_ko = (first_ch.get("title_ko") or first_ch.get("title_en") or "").strip()

    for ch_idx, ch in enumerate(chapters):
        ch_id = (ch.get("id") or f"ch-{ch_idx}").strip()
        ch_sec = int(ch.get("sec", 0) or 0)
        ch_ts = (ch.get("ts") or fmt_time(ch_sec)).strip()
        ch_t_ko = (ch.get("title_ko") or ch.get("title_en") or f"챕터 {ch_idx + 1}").strip()
        ch_t_en = (ch.get("title_en") or ch_t_ko).strip()
        ko_em_dashes += ch_t_ko.count("—")

        toc_items.append(
            f'              <li><a href="#{esc(ch_id)}" class="toc-link" data-ch="{esc(ch_id)}" data-sec="{ch_sec}" data-ts="{esc(ch_ts)}">'
            f'<span class="toc-ts">{esc(ch_ts)}</span>'
            f'<span class="toc-title-wrap"><span class="toc-title-ko" lang="ko">{esc(ch_t_ko)}</span>'
            f'<span class="toc-title-en" lang="{esc(source_lang)}">{esc(ch_t_en)}</span></span></a></li>'
        )

        turn_blocks: list[str] = []
        last_sec = ch_sec
        for turn in ch.get("turns", []):
            if turn.get("type") == "sponsor":
                sp_ko = (turn.get("ko") or "광고 구간").strip()
                sp_en = (turn.get("en") or "Sponsor break").strip()
                ko_em_dashes += sp_ko.count("—")
                turn_blocks.append(
                    f'    <div class="sponsor-note">'
                    f'<span class="l-ko" lang="ko">{esc(sp_ko)}</span>'
                    f'<span class="l-en" lang="{esc(source_lang)}">{esc(sp_en)}</span></div>'
                )
                continue

            segs = turn.get("segments", [])
            if not segs:
                continue
            total_turns += 1
            sp_key = (turn.get("speaker") or "").strip()
            sp_info = speakers.get(sp_key) if sp_key else None
            if sp_info:
                sp_ko = (sp_info.get("ko") or "").strip()
                sp_en = (sp_info.get("en") or sp_ko).strip()
                role = "speaker-secondary" if sp_info.get("role") == "secondary" else "speaker-primary"
            elif sp_key:
                sp_ko, sp_en, role = sp_key, sp_key, "speaker-primary"
            else:
                sp_ko, sp_en, role = "", "", "speaker-primary"

            speaker_html = ""
            if not hide_speakers and (sp_ko or sp_en):
                speaker_html = (
                    f'      <div class="turn-speaker">\n'
                    f'        <span class="speaker-name">{render_bilingual_name(sp_ko, sp_en, source_lang)}</span>\n'
                    f'      </div>\n'
                )

            seg_blocks: list[str] = []
            for seg in segs:
                raw_sec = seg.get("sec")
                if raw_sec is None or raw_sec == "":
                    s_sec = last_sec
                    s_ts = (seg.get("ts") or "").strip()
                else:
                    s_sec = int(raw_sec)
                    last_sec = s_sec
                    s_ts = (seg.get("ts") or fmt_time(s_sec)).strip()

                if s_ts:
                    bm_aria = f"{s_ts} 책갈피 추가"
                    meta_btn = f'<button type="button" class="seg-ts play-at" data-sec="{s_sec}" data-ts="{esc(s_ts)}">{esc(s_ts)}</button>'
                else:
                    bm_aria = "책갈피 추가"
                    meta_btn = '<span class="seg-ts-empty" aria-hidden="true">·</span>'
                bm_btn = (
                    f'<button type="button" class="seg-bm" tabindex="-1" aria-pressed="false" '
                    f'aria-label="{esc(bm_aria)}" title="책갈피">'
                    '<svg viewBox="0 0 16 16" aria-hidden="true">'
                    '<path d="M4 2.5h8a.5.5 0 0 1 .5.5v10.5L8 10.6 3.5 13.5V3a.5.5 0 0 1 .5-.5z"/>'
                    '</svg></button>'
                )

                ko_text = (seg.get("ko") or "").strip()
                en_text = (seg.get("en") or "").strip()
                ko_em_dashes += ko_text.count("—")

                seg_blocks.append(
                    f'        <div class="segment" id="seg-{seg_global_idx}" data-sec="{s_sec}">\n'
                    f'          <div class="seg-meta">{bm_btn}{meta_btn}</div>\n'
                    f'          <div class="seg-content">\n'
                    f'            <p class="seg-ko" lang="ko">{esc(ko_text)}</p>\n'
                    f'            <p class="seg-en" lang="{esc(source_lang)}">{esc(en_text)}</p>\n'
                    f'          </div>\n'
                    f'        </div>'
                )
                seg_global_idx += 1

            turn_blocks.append(
                f'    <div class="turn {role}">\n'
                f'{speaker_html}'
                f'      <div class="turn-segments">\n'
                + "\n".join(seg_blocks) + "\n"
                f'      </div>\n'
                f'    </div>'
            )

        chapter_blocks.append(
            f'<section class="chapter" id="{esc(ch_id)}" data-sec="{ch_sec}" aria-labelledby="{esc(ch_id)}-title">\n'
            f'  <header class="chapter-header">\n'
            f'    <h2 id="{esc(ch_id)}-title"><span class="l-ko" lang="ko">{esc(ch_t_ko)}</span> '
            f'<span class="l-en" lang="{esc(source_lang)}">{esc(ch_t_en)}</span></h2>\n'
            f'  </header>\n'
            f'  <div class="chapter-body">\n'
            + "\n".join(turn_blocks) + "\n"
            f'  </div>\n'
            f'</section>'
        )

    footer_source_html = ""
    if source_url:
        footer_source_html = (
            f'<a href="{esc(source_url)}" target="_blank" rel="noopener noreferrer">'
            f'<span class="l-ko" lang="ko">원본 보기 ({esc(platform)})</span>'
            f'<span class="l-en" lang="{esc(source_lang)}">View original ({esc(platform)})</span></a>'
        )

    config_obj = {
        "mediaType": media_type,
        "videoId": video_id,
        "audioUrl": audio_url,
        "sourceUrl": source_url,
        "platform": platform,
        "sourceLang": source_lang,
        "sourceLangLabel": source_lang_label,
        "titleKo": title_ko,
        "titleEn": title_en,
        "subtitleKo": subtitle_ko,
        "subtitleEn": subtitle_en,
        "docTitleKo": doc_title_ko,
        "docTitleEn": doc_title_en,
    }
    config_json = json.dumps(config_obj, ensure_ascii=False).replace("</", "<\\/")

    media_panel_label_ko = "유튜브 영상" if media_type == "youtube" else ("오디오 플레이어" if media_type == "audio" else "원본 미디어")
    facade_aria_ko = "이 화면에서 재생" if has_inline else f"{platform}에서 열기"
    ext_link_aria_ko = f"새 탭에서 {platform} 열기"

    replacements = {
        "{{OG_META}}": og_meta_html,
        "{{DOC_TITLE_KO}}": esc(doc_title_ko),
        "{{BRAND_KO}}": esc(title_ko),
        "{{BRAND_META_HTML}}": brand_meta_html,
        "{{SOURCE_LANG}}": esc(source_lang),
        "{{SOURCE_LANG_LABEL}}": esc(source_lang_label),
        "{{SYNC_HIDDEN_ATTR}}": "" if has_inline else " hidden",
        "{{MEDIA_PANEL_LABEL_KO}}": esc(media_panel_label_ko),
        "{{FACADE_EXTRA_CLASS}}": "" if (has_inline or source_url) else " is-static",
        "{{FACADE_ARIA_KO}}": esc(facade_aria_ko),
        "{{THUMB_DATA_URI}}": thumb_data_uri,
        "{{THUMB_ALT_KO}}": esc(f"{title_ko} 썸네일"),
        "{{PLAY_CIRCLE_HIDDEN_ATTR}}": "" if has_inline else " hidden",
        "{{DURATION}}": esc(duration),
        "{{FIRST_TS}}": esc(first_ts),
        "{{FIRST_CH_KO}}": esc(first_ch_ko),
        "{{PLAY_BTN_HIDDEN_ATTR}}": "" if has_inline else " hidden",
        "{{EXTERNAL_URL_INITIAL}}": esc(external_url_initial),
        "{{EXT_LINK_ARIA_KO}}": esc(ext_link_aria_ko),
        "{{EXT_LINK_HIDDEN_ATTR}}": "" if source_url else " hidden",
        "{{PLATFORM_LABEL}}": esc(platform),
        "{{TOC_HTML}}": "\n".join(toc_items),
        "{{H1_KO}}": esc(title_ko),
        "{{H1_EN}}": esc(h1_en),
        "{{HERO_META_HTML}}": hero_meta_html,
        "{{CHAPTERS_HTML}}": "\n".join(chapter_blocks),
        "{{FOOTER_NOTE_KO}}": esc(footer_note_ko),
        "{{FOOTER_NOTE_EN}}": esc(footer_note_en),
        "{{FOOTER_SOURCE_HTML}}": footer_source_html,
        "{{CONFIG_JSON}}": config_json,
    }

    out_html = tpl
    for k, v in replacements.items():
        out_html = out_html.replace(k, v)

    unresolved = sorted(set(re.findall(r"\{\{[A-Z0-9_]+\}\}", out_html)))
    if unresolved:
        sys.exit(f"ERROR: unresolved template placeholder(s): {', '.join(unresolved)}")

    out_path = Path(args.out).resolve()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(out_html, encoding="utf-8")

    if args.export_md:
        export_markdown(doc, Path(args.export_md).resolve())

    size_kb = out_path.stat().st_size / 1024
    print(
        f"OK build -> {out_path.name}  {size_kb:.1f} KB  media={media_type}  "
        f"chapters={len(chapters)}  turns={total_turns}  segments={seg_global_idx}"
    )
    if ko_em_dashes:
        print(f"  warn  found {ko_em_dashes} em-dash(es) (—) in Korean text; remove before shipping", file=sys.stderr)


if __name__ == "__main__":
    main()
