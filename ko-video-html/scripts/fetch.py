#!/usr/bin/env python3
"""Fetch, parse, split, and merge video/podcast transcripts for ko-video-html.

Subcommands:
    fetch.py youtube <URL> --out <WORK> [--lang en] [--max-thumb-width 800]
    fetch.py podcast --out <WORK> [--rss URL --episode QUERY] [--audio-url URL]
                     [--source-url URL] [--thumb-url URL] [--title TITLE]
                     [--platform NAME] [--transcript FILE] [--max-thumb-width 800]
    fetch.py import-sub <FILE> --meta <source_meta.json> --out <source_en.json>
    fetch.py split <source_en.json> --chunks <N> --out <chunks_dir>
    fetch.py merge <chunk_ko.json...> --base <source_en.json> [--meta <meta_ko.json>] --out <transcript.json>
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any


USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36"


def fmt_time(sec: int | float | None) -> str:
    s = max(0, int(sec or 0))
    h, rem = divmod(s, 3600)
    m, sec_i = divmod(rem, 60)
    if h > 0:
        return f"{h:02d}:{m:02d}:{sec_i:02d}"
    return f"{m:02d}:{sec_i:02d}"


def fmt_duration(sec: int | float | None) -> str:
    s = max(0, int(sec or 0))
    if s <= 0:
        return ""
    h, rem = divmod(s, 3600)
    m, sec_i = divmod(rem, 60)
    if h > 0:
        return f"{h}:{m:02d}:{sec_i:02d}"
    return f"{m}:{sec_i:02d}"


def parse_timestamp(ts: str) -> int:
    ts = ts.strip().strip("[]()")
    parts = [p for p in ts.replace(",", ".").split(":")]
    if len(parts) == 3:
        return int(float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2]))
    if len(parts) == 2:
        return int(float(parts[0]) * 60 + float(parts[1]))
    if len(parts) == 1 and parts[0]:
        return int(float(parts[0]))
    return 0


def slugify(text: str, fallback: str = "video") -> str:
    s = re.sub(r"[^a-zA-Z0-9]+", "-", text.lower()).strip("-")
    return s[:64] or fallback


def download_file(url: str, dest: Path) -> bool:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=25) as resp:
            if resp.status >= 400:
                return False
            data = resp.read()
            if not data:
                return False
            dest.write_bytes(data)
            return True
    except Exception:
        return False


def resize_thumbnail(src: Path, dst: Path, max_width: int = 800) -> Path:
    """Resize cover image to JPEG <= max_width px using macOS sips or ffmpeg."""
    if not src.exists():
        return dst
    if shutil.which("sips"):
        cmd = ["sips", "-s", "format", "jpeg", "-s", "formatOptions", "82", "-Z", str(max_width), str(src), "--out", str(dst)]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if res.returncode == 0 and dst.exists() and dst.stat().st_size > 0:
            return dst
    if shutil.which("ffmpeg"):
        cmd = [
            "ffmpeg", "-y", "-i", str(src),
            "-vf", f"scale='min({max_width},iw)':-2",
            "-q:v", "4", str(dst),
        ]
        res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if res.returncode == 0 and dst.exists() and dst.stat().st_size > 0:
            return dst
    if src != dst:
        shutil.copyfile(src, dst)
    return dst


def extract_transcript_hints(description: str) -> list[str]:
    if not description:
        return []
    urls = re.findall(r"https?://[^\s<>\"')]+", description)
    keywords = ("transcript", "substack", "developing.dev", "lexfridman.com", "dwarkesh", "podscripts", "tapesearch", "show-notes", "shownotes", "episode", "notes")
    hints: list[str] = []
    seen: set[str] = set()
    for raw in urls:
        u = raw.rstrip(".,;:!?")
        low = u.lower()
        if any(k in low for k in keywords) and u not in seen:
            seen.add(u)
            hints.append(u)
    return hints


def clean_caption_text(text: str) -> str:
    text = html.unescape(text)
    text = text.replace("\n", " ").replace("\r", " ")
    text = re.sub(r"\[(?:Music|Applause|Laughter|음악|박수)\]", "", text, flags=re.I)
    text = re.sub(r"\s+", " ", text).strip()
    return text


def parse_json3_cues(path: Path) -> list[dict[str, Any]]:
    data = json.loads(path.read_text(encoding="utf-8"))
    raw_cues: list[dict[str, Any]] = []
    for ev in data.get("events", []):
        segs = ev.get("segs")
        if not segs:
            continue
        start_ms = ev.get("tStartMs", 0)
        text = "".join(s.get("utf8", "") for s in segs)
        speaker_change = ">>" in text
        text = text.replace(">>", " ")
        text = clean_caption_text(text)
        if not text:
            continue
        if raw_cues and raw_cues[-1]["text"] == text:
            continue
        raw_cues.append({
            "sec": int(start_ms // 1000),
            "text": text,
            "speaker_change": speaker_change,
        })
    return raw_cues


def parse_vtt_or_srt_cues(path: Path) -> list[dict[str, Any]]:
    raw = path.read_text(encoding="utf-8", errors="replace")
    blocks = re.split(r"\r?\n\r?\n+", raw)
    cues: list[dict[str, Any]] = []
    time_re = re.compile(r"(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?)\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?)")
    for block in blocks:
        lines = [ln.strip() for ln in block.splitlines() if ln.strip()]
        if not lines:
            continue
        t_idx = next((i for i, ln in enumerate(lines) if time_re.search(ln)), None)
        if t_idx is None:
            continue
        m = time_re.search(lines[t_idx])
        assert m is not None
        sec = parse_timestamp(m.group(1))
        body_lines = lines[t_idx + 1:]
        body = " ".join(re.sub(r"<[^>]+>", "", ln) for ln in body_lines)
        speaker_change = ">>" in body
        body = clean_caption_text(body.replace(">>", " "))
        if not body:
            continue
        if cues and (cues[-1]["text"] == body or body in cues[-1]["text"]):
            continue
        if cues and cues[-1]["text"] in body and len(body) > len(cues[-1]["text"]):
            cues[-1]["text"] = body
            continue
        cues.append({"sec": sec, "text": body, "speaker_change": speaker_change})
    return cues


def parse_plain_transcript(path: Path) -> list[dict[str, Any]]:
    """Parse timestamped text/markdown lines like:
       [00:13] Mitchell: These models...
       (00:13) Ryan Peterman: ...
       00:13 Some paragraph text...
    """
    lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    ts_line_re = re.compile(
        r"^(?:[-*]\s*)?(?:\*\*)?[\[(]?(\d{1,2}:\d{2}(?::\d{2})?)[\])]?(?:\*\*)?\s*(.*)$"
    )
    speaker_re = re.compile(r"^(?:\*\*)?([A-Za-z가-힣0-9 ._-]{1,36})(?:\*\*)?\s*:\s+(.+)$")
    speaker_only_re = re.compile(r"^(?:#{2,4}\s+)?(?:\*\*)?([A-Za-z가-힣0-9 ._-]{1,36})(?:\*\*)?\s*(?:\[(\d{1,2}:\d{2}(?::\d{2})?)\])?\s*$")

    items: list[dict[str, Any]] = []
    cur_speaker = ""
    for raw_ln in lines:
        ln = raw_ln.strip()
        if not ln:
            continue
        m = ts_line_re.match(ln)
        if m:
            sec = parse_timestamp(m.group(1))
            rest = m.group(2).strip()
            sp = cur_speaker
            sm = speaker_re.match(rest)
            if sm:
                sp = sm.group(1).strip()
                rest = sm.group(2).strip()
                cur_speaker = sp
            if rest:
                items.append({"sec": sec, "speaker": sp, "text": clean_caption_text(rest), "speaker_change": False})
            continue
        sm = speaker_re.match(ln)
        if sm:
            cur_speaker = sm.group(1).strip()
            rest = sm.group(2).strip()
            if rest:
                prev_sec = items[-1]["sec"] if items else 0
                items.append({"sec": prev_sec, "speaker": cur_speaker, "text": clean_caption_text(rest), "speaker_change": True})
            continue
        if items:
            items[-1]["text"] = (items[-1]["text"] + " " + clean_caption_text(ln)).strip()
        else:
            sm2 = speaker_only_re.match(ln)
            if sm2:
                cur_speaker = sm2.group(1).strip()
    return items


def merge_cues_into_segments(
    cues: list[dict[str, Any]],
    max_chars: int = 380,
    max_span_sec: int = 35,
    chapter_starts: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Merge tiny caption cues into natural ~20-40s reading paragraphs."""
    if not cues:
        return []
    chapter_starts = chapter_starts or set()
    # If cues already look like clean pre-formatted paragraphs (median len > 120), keep them as-is.
    lengths = sorted(len(c["text"]) for c in cues)
    if lengths[len(lengths) // 2] > 120:
        return [
            {
                "sec": c["sec"],
                "ts": fmt_time(c["sec"]),
                "speaker": c.get("speaker", ""),
                "speaker_change": bool(c.get("speaker_change")),
                "en": c["text"],
                "ko": "",
            }
            for c in cues
        ]

    merged: list[dict[str, Any]] = []
    buf: dict[str, Any] | None = None
    for c in cues:
        sec = int(c["sec"])
        text = c["text"]
        sp = c.get("speaker", "")
        sp_change = bool(c.get("speaker_change"))

        should_split = False
        if buf is None:
            should_split = True
        elif sp_change or (sp and sp != buf["speaker"]):
            should_split = True
        elif sec in chapter_starts and sec != buf["sec"]:
            should_split = True
        elif any(buf["sec"] < cs <= sec for cs in chapter_starts):
            should_split = True
        elif (sec - buf["sec"] >= max_span_sec or len(buf["en"]) >= max_chars) and re.search(r"[.?!\"']$", buf["en"]):
            should_split = True
        elif len(buf["en"]) >= int(max_chars * 1.45):
            should_split = True

        if should_split:
            if buf is not None:
                merged.append(buf)
            buf = {
                "sec": sec,
                "ts": fmt_time(sec),
                "speaker": sp,
                "speaker_change": sp_change,
                "en": text,
                "ko": "",
            }
        else:
            assert buf is not None
            buf["en"] = f"{buf['en']} {text}".strip()
    if buf is not None:
        merged.append(buf)
    return merged


def build_chapters(
    segments: list[dict[str, Any]],
    raw_chapters: list[dict[str, Any]],
    duration_sec: int,
    default_speaker: str = "speaker_1",
) -> tuple[list[dict[str, Any]], bool]:
    """Group segments into chapters -> turns -> segments."""
    auto_generated = False
    ch_defs: list[dict[str, Any]] = []

    if raw_chapters:
        for i, ch in enumerate(raw_chapters):
            start = int(ch.get("start_time", ch.get("sec", 0)) or 0)
            title = str(ch.get("title", ch.get("title_en", f"Chapter {i + 1}"))).strip()
            ch_defs.append({"id": f"ch-{i}", "sec": start, "ts": fmt_time(start), "title_en": title, "title_ko": ""})
        ch_defs.sort(key=lambda x: x["sec"])
        if ch_defs and ch_defs[0]["sec"] > 5 and segments and segments[0]["sec"] < ch_defs[0]["sec"]:
            ch_defs.insert(0, {"id": "ch-intro", "sec": 0, "ts": "00:00", "title_en": "Intro", "title_ko": "인트로"})
            for i, c in enumerate(ch_defs):
                c["id"] = f"ch-{i}"
    else:
        auto_generated = True
        total = duration_sec or (segments[-1]["sec"] if segments else 0)
        if total <= 480 or len(segments) <= 12:
            ch_defs = [{"id": "ch-0", "sec": 0, "ts": "00:00", "title_en": "Full Transcript", "title_ko": "전체 전사"}]
        else:
            block = 360  # 6-minute draft blocks; translator refines into topical chapters
            n_blocks = max(2, (total + block - 1) // block)
            for i in range(n_blocks):
                st = i * block
                ch_defs.append({
                    "id": f"ch-{i}",
                    "sec": st,
                    "ts": fmt_time(st),
                    "title_en": f"Part {i + 1}",
                    "title_ko": "",
                })

    buckets: list[list[dict[str, Any]]] = [[] for _ in ch_defs]
    for seg in segments:
        s_sec = int(seg.get("sec", 0))
        idx = 0
        for i, c in enumerate(ch_defs):
            if s_sec >= c["sec"]:
                idx = i
            else:
                break
        buckets[idx].append(seg)

    chapters_out: list[dict[str, Any]] = []
    for i, c in enumerate(ch_defs):
        segs = buckets[i]
        if not segs and len(ch_defs) > 1 and auto_generated:
            continue
        turns: list[dict[str, Any]] = []
        for seg in segs:
            sp = seg.get("speaker") or default_speaker
            sp_change = bool(seg.get("speaker_change"))
            clean_seg = {
                "sec": seg["sec"],
                "ts": seg["ts"],
                "ko": seg.get("ko", ""),
                "en": seg.get("en", ""),
            }
            if not turns or sp_change or turns[-1]["speaker"] != sp:
                turns.append({"speaker": sp, "segments": [clean_seg]})
            else:
                turns[-1]["segments"].append(clean_seg)
        chapters_out.append({
            "id": f"ch-{len(chapters_out)}",
            "sec": c["sec"],
            "ts": c["ts"],
            "title_ko": c["title_ko"],
            "title_en": c["title_en"],
            "turns": turns,
        })
    return chapters_out, auto_generated


def cmd_youtube(args: argparse.Namespace) -> None:
    if not shutil.which("yt-dlp"):
        sys.exit("ERROR: yt-dlp is required for YouTube fetching. Install it first (e.g. brew install yt-dlp).")

    work = Path(args.out).resolve()
    work.mkdir(parents=True, exist_ok=True)

    print(f"Fetching YouTube metadata: {args.url}", file=sys.stderr)
    res = subprocess.run(
        ["yt-dlp", "--dump-single-json", "--skip-download", "--no-playlist", args.url],
        capture_output=True, text=True,
    )
    if res.returncode != 0:
        sys.exit(f"ERROR: yt-dlp metadata fetch failed:\n{res.stderr.strip()}")
    info = json.loads(res.stdout)

    video_id = info.get("id", "")
    title_en = (info.get("title") or "").strip()
    channel = (info.get("channel") or info.get("uploader") or "").strip()
    duration_sec = int(info.get("duration") or 0)
    description = info.get("description") or ""
    raw_chapters = info.get("chapters") or []
    hints = extract_transcript_hints(description)

    # Download & resize thumbnail
    thumb_raw = work / "thumb_raw.jpg"
    thumb_out = work / "thumb.jpg"
    og_image = ""
    thumb_candidates = [
        f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/sddefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
    ]
    if info.get("thumbnail"):
        thumb_candidates.append(info["thumbnail"])
    for cand in thumb_candidates:
        if download_file(cand, thumb_raw):
            og_image = cand
            break
    if thumb_raw.exists():
        resize_thumbnail(thumb_raw, thumb_out, max_width=args.max_thumb_width)
        thumb_raw.unlink(missing_ok=True)

    # Download subtitles (manual first, then auto)
    sub_dir = work / "_subs"
    sub_dir.mkdir(exist_ok=True)
    lang = args.lang
    sub_cmd = [
        "yt-dlp", "--skip-download", "--no-playlist",
        "--write-subs", "--write-auto-subs",
        "--sub-langs", f"{lang}.*,{lang}",
        "--sub-format", "json3/vtt/srt",
        "-o", str(sub_dir / "cap.%(ext)s"),
        args.url,
    ]
    subprocess.run(sub_cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    sub_files = sorted(sub_dir.glob("cap.*"))
    chosen_sub: Path | None = None
    # Prefer json3 > vtt > srt, and prefer shorter lang codes (e.g. .en.json3 over .en-orig)
    for ext in (".json3", ".vtt", ".srt"):
        matches = [p for p in sub_files if p.suffix == ext]
        if matches:
            chosen_sub = sorted(matches, key=lambda p: (len(p.name), p.name))[0]
            break

    cues: list[dict[str, Any]] = []
    if chosen_sub:
        if chosen_sub.suffix == ".json3":
            cues = parse_json3_cues(chosen_sub)
        else:
            cues = parse_vtt_or_srt_cues(chosen_sub)

    ch_starts = {int(c.get("start_time", 0) or 0) for c in raw_chapters}
    segments = merge_cues_into_segments(cues, chapter_starts=ch_starts)

    # Infer default speaker keys
    speakers = {
        "speaker_1": {"ko": channel or "화자 1", "en": channel or "Speaker 1", "role": "primary"},
    }
    chapters, auto_gen = build_chapters(segments, raw_chapters, duration_sec, default_speaker="speaker_1")

    meta_obj = {
        "title_ko": "",
        "title_en": title_en,
        "subtitle_ko": channel,
        "subtitle_en": channel,
        "h1_en": title_en,
        "description_ko": "",
        "source_lang": lang,
        "source_lang_label": "English" if lang == "en" else lang.upper(),
        "duration": fmt_duration(duration_sec),
        "duration_sec": duration_sec,
        "credits": [
            {"label_ko": "채널", "label_en": "Channel", "value_ko": channel, "value_en": channel}
        ] if channel else [],
        "footer_note_ko": "비공식 한국어 전사·번역본",
        "footer_note_en": "Unofficial Korean transcript & translation",
    }
    media_obj = {
        "type": "youtube",
        "video_id": video_id,
        "audio_url": "",
        "source_url": f"https://www.youtube.com/watch?v={video_id}",
        "platform": "YouTube",
        "og_image": og_image,
    }
    source_meta = {
        "slug": slugify(title_en, fallback=video_id or "video"),
        "meta": meta_obj,
        "media": media_obj,
        "speakers": speakers,
        "raw_chapters": raw_chapters,
        "chapters_auto_generated": auto_gen,
        "subtitle_file": str(chosen_sub) if chosen_sub else "",
        "transcript_url_hints": hints,
        "description": description[:4000],
    }
    source_en = {
        "meta": meta_obj,
        "media": media_obj,
        "speakers": speakers,
        "chapters": chapters,
    }

    (work / "source_meta.json").write_text(json.dumps(source_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    (work / "source_en.json").write_text(json.dumps(source_en, ensure_ascii=False, indent=2), encoding="utf-8")

    thumb_kb = (thumb_out.stat().st_size / 1024) if thumb_out.exists() else 0
    total_segs = sum(len(t["segments"]) for ch in chapters for t in ch["turns"])
    print(f"OK youtube  id={video_id}  duration={meta_obj['duration']}  chapters={len(chapters)} (auto={auto_gen})  segments={total_segs}")
    print(f"  title: {title_en}")
    print(f"  thumb: {thumb_out} ({thumb_kb:.1f} KB)")
    print(f"  sub:   {chosen_sub.name if chosen_sub else 'NONE (check transcript_url_hints or provide transcript)'}")
    if hints:
        print("  transcript_url_hints:")
        for h in hints[:5]:
            print(f"    - {h}")


def cmd_podcast(args: argparse.Namespace) -> None:
    work = Path(args.out).resolve()
    work.mkdir(parents=True, exist_ok=True)

    title_en = args.title or ""
    source_url = args.source_url or ""
    audio_url = args.audio_url or ""
    thumb_url = args.thumb_url or ""
    platform = args.platform or "Podcast"
    duration_sec = 0
    show_title = ""
    description = ""

    if args.rss:
        rss_path = work / "_feed.xml"
        if not download_file(args.rss, rss_path):
            sys.exit(f"ERROR: failed to download RSS feed: {args.rss}")
        root = ET.parse(rss_path).getroot()
        channel = root.find("channel")
        if channel is None:
            sys.exit("ERROR: invalid RSS feed (no <channel>)")
        show_title = (channel.findtext("title") or "").strip()
        ns_itunes = "{http://www.itunes.com/dtds/podcast-1.0.dtd}"
        ch_img = channel.find(f"{ns_itunes}image")
        ch_thumb = ch_img.attrib.get("href", "") if ch_img is not None else ""

        items = channel.findall("item")
        chosen = None
        if args.episode:
            q = args.episode.lower()
            for it in items:
                t = (it.findtext("title") or "").lower()
                if q in t:
                    chosen = it
                    break
        if chosen is None and items:
            chosen = items[0]
        if chosen is None:
            sys.exit("ERROR: no episodes found in RSS feed")

        title_en = title_en or (chosen.findtext("title") or "").strip()
        source_url = source_url or (chosen.findtext("link") or "").strip()
        description = (chosen.findtext("description") or "").strip()
        enc = chosen.find("enclosure")
        if enc is not None and not audio_url:
            audio_url = enc.attrib.get("url", "")
        it_img = chosen.find(f"{ns_itunes}image")
        if not thumb_url:
            thumb_url = (it_img.attrib.get("href", "") if it_img is not None else "") or ch_thumb
        dur_str = (chosen.findtext(f"{ns_itunes}duration") or "").strip()
        if dur_str:
            duration_sec = parse_timestamp(dur_str) if ":" in dur_str else int(float(dur_str))
        rss_path.unlink(missing_ok=True)

    thumb_out = work / "thumb.jpg"
    og_image = ""
    if thumb_url:
        thumb_raw = work / "thumb_raw"
        if download_file(thumb_url, thumb_raw):
            resize_thumbnail(thumb_raw, thumb_out, max_width=args.max_thumb_width)
            thumb_raw.unlink(missing_ok=True)
            og_image = thumb_url

    cues: list[dict[str, Any]] = []
    if args.transcript:
        tpath = Path(args.transcript)
        if tpath.suffix == ".json3":
            cues = parse_json3_cues(tpath)
        elif tpath.suffix in (".vtt", ".srt"):
            cues = parse_vtt_or_srt_cues(tpath)
        else:
            cues = parse_plain_transcript(tpath)

    segments = merge_cues_into_segments(cues) if cues else []
    media_type = "audio" if audio_url else "external"
    speakers: dict[str, dict[str, str]] = {}
    for seg in segments:
        sp = seg.get("speaker")
        if sp and sp not in speakers:
            role = "primary" if len(speakers) == 0 else "secondary"
            speakers[sp] = {"ko": sp, "en": sp, "role": role}
    if not speakers:
        speakers = {"speaker_1": {"ko": show_title or "화자 1", "en": show_title or "Speaker 1", "role": "primary"}}
    default_sp = next(iter(speakers))
    chapters, auto_gen = build_chapters(segments, [], duration_sec, default_speaker=default_sp)

    meta_obj = {
        "title_ko": "",
        "title_en": title_en or "Untitled Episode",
        "subtitle_ko": show_title,
        "subtitle_en": show_title,
        "h1_en": title_en or "Untitled Episode",
        "description_ko": "",
        "source_lang": args.lang,
        "source_lang_label": "English" if args.lang == "en" else args.lang.upper(),
        "duration": fmt_duration(duration_sec),
        "duration_sec": duration_sec,
        "credits": [
            {"label_ko": "프로그램", "label_en": "Show", "value_ko": show_title, "value_en": show_title}
        ] if show_title else [],
        "footer_note_ko": "비공식 한국어 전사·번역본",
        "footer_note_en": "Unofficial Korean transcript & translation",
    }
    media_obj = {
        "type": media_type,
        "video_id": "",
        "audio_url": audio_url,
        "source_url": source_url or audio_url,
        "platform": platform,
        "og_image": og_image,
    }
    source_meta = {
        "slug": slugify(title_en or show_title, fallback="podcast"),
        "meta": meta_obj,
        "media": media_obj,
        "speakers": speakers,
        "raw_chapters": [],
        "chapters_auto_generated": auto_gen,
        "transcript_url_hints": extract_transcript_hints(description),
    }
    source_en = {
        "meta": meta_obj,
        "media": media_obj,
        "speakers": speakers,
        "chapters": chapters,
    }
    (work / "source_meta.json").write_text(json.dumps(source_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    (work / "source_en.json").write_text(json.dumps(source_en, ensure_ascii=False, indent=2), encoding="utf-8")

    total_segs = sum(len(t["segments"]) for ch in chapters for t in ch["turns"])
    print(f"OK podcast  type={media_type}  duration={meta_obj['duration'] or 'n/a'}  chapters={len(chapters)}  segments={total_segs}")
    print(f"  title: {meta_obj['title_en']}")
    if audio_url:
        print(f"  audio: {audio_url[:90]}")


def cmd_import_sub(args: argparse.Namespace) -> None:
    src = Path(args.file)
    meta_doc = json.loads(Path(args.meta).read_text(encoding="utf-8"))
    if src.suffix == ".json3":
        cues = parse_json3_cues(src)
    elif src.suffix in (".vtt", ".srt"):
        cues = parse_vtt_or_srt_cues(src)
    else:
        cues = parse_plain_transcript(src)

    raw_chapters = meta_doc.get("raw_chapters", [])
    ch_starts = {int(c.get("start_time", 0) or 0) for c in raw_chapters}
    segments = merge_cues_into_segments(cues, chapter_starts=ch_starts)

    speakers = dict(meta_doc.get("speakers", {}))
    found_speakers: dict[str, dict[str, str]] = {}
    for seg in segments:
        sp = seg.get("speaker")
        if sp and sp not in found_speakers:
            role = "primary" if len(found_speakers) == 0 else "secondary"
            found_speakers[sp] = {"ko": sp, "en": sp, "role": role}
    if found_speakers:
        speakers = found_speakers
    default_sp = next(iter(speakers), "speaker_1")
    duration_sec = int(meta_doc.get("meta", {}).get("duration_sec", 0) or 0)
    chapters, _ = build_chapters(segments, raw_chapters, duration_sec, default_speaker=default_sp)

    out_doc = {
        "meta": meta_doc["meta"],
        "media": meta_doc["media"],
        "speakers": speakers,
        "chapters": chapters,
    }
    Path(args.out).write_text(json.dumps(out_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    total_segs = sum(len(t["segments"]) for ch in chapters for t in ch["turns"])
    print(f"OK import-sub  chapters={len(chapters)}  segments={total_segs}  speakers={list(speakers.keys())}")


def cmd_split(args: argparse.Namespace) -> None:
    doc = json.loads(Path(args.source).read_text(encoding="utf-8"))
    chapters = doc.get("chapters", [])
    n = max(1, min(args.chunks, len(chapters)))
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Weight each chapter by character count and partition contiguously in order
    weights = [
        sum(len(s.get("en", "")) for t in ch.get("turns", []) for s in t.get("segments", [])) or 1
        for ch in chapters
    ]
    total_w = sum(weights)
    target = total_w / n

    groups: list[list[dict[str, Any]]] = []
    cur: list[dict[str, Any]] = []
    cur_w = 0
    for idx, (ch, w) in enumerate(zip(chapters, weights)):
        rem_chapters = len(chapters) - idx
        rem_groups = n - len(groups)
        if cur and len(groups) < n - 1 and (cur_w + w * 0.5 >= target or rem_chapters <= rem_groups - 1):
            groups.append(cur)
            cur = []
            cur_w = 0
        cur.append(ch)
        cur_w += w
    if cur:
        groups.append(cur)

    for i, grp in enumerate(groups, 1):
        chunk = {
            "chunk_index": i,
            "speakers": doc.get("speakers", {}),
            "chapters": grp,
        }
        p = out_dir / f"chunk_{i}_en.json"
        p.write_text(json.dumps(chunk, ensure_ascii=False, indent=2), encoding="utf-8")
        segs = sum(len(t.get("segments", [])) for ch in grp for t in ch.get("turns", []))
        chars = sum(len(s.get("en", "")) for ch in grp for t in ch.get("turns", []) for s in t.get("segments", []))
        print(f"  {p.name}: chapters={len(grp)} ({grp[0]['id']}..{grp[-1]['id']})  segments={segs}  chars={chars}")
    print(f"OK split -> {len(groups)} chunk(s) in {out_dir}")


def cmd_merge(args: argparse.Namespace) -> None:
    base = json.loads(Path(args.base).read_text(encoding="utf-8"))
    chunks_data = []
    for f in args.chunks:
        d = json.loads(Path(f).read_text(encoding="utf-8"))
        chunks_data.append((d.get("chunk_index", 0), f, d))
    chunks_data.sort(key=lambda x: (x[0], x[1]))

    merged_chapters: list[dict[str, Any]] = []
    for _, _, d in chunks_data:
        merged_chapters.extend(d.get("chapters", []))

    meta = base.get("meta", {})
    media = base.get("media", {})
    speakers = base.get("speakers", {})

    if args.meta:
        override = json.loads(Path(args.meta).read_text(encoding="utf-8"))
        if "meta" in override:
            meta = {**meta, **override["meta"]}
        if "media" in override:
            media = {**media, **override["media"]}
        if "speakers" in override:
            speakers = override["speakers"]

    out_doc = {
        "meta": meta,
        "media": media,
        "speakers": speakers,
        "chapters": merged_chapters,
    }

    base_segs = sum(len(t.get("segments", [])) for ch in base.get("chapters", []) for t in ch.get("turns", []))
    out_segs = sum(len(t.get("segments", [])) for ch in merged_chapters for t in ch.get("turns", []))
    empty_ko = sum(
        1 for ch in merged_chapters for t in ch.get("turns", [])
        if t.get("type") != "sponsor"
        for s in t.get("segments", [])
        if not str(s.get("ko", "")).strip()
    )
    Path(args.out).write_text(json.dumps(out_doc, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"OK merge -> {args.out}  chapters={len(merged_chapters)}  segments={out_segs} (base={base_segs})")
    if out_segs != base_segs:
        print(f"  warn  segment count differs from base ({out_segs} vs {base_segs})", file=sys.stderr)
    if empty_ko:
        print(f"  warn  {empty_ko} segment(s) have empty ko translation", file=sys.stderr)


def main() -> None:
    p = argparse.ArgumentParser(description="Fetch, split, and merge transcripts for ko-video-html.")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_yt = sub.add_parser("youtube", help="Fetch YouTube metadata, thumbnail, chapters, and subtitles")
    p_yt.add_argument("url")
    p_yt.add_argument("--out", required=True)
    p_yt.add_argument("--lang", default="en")
    p_yt.add_argument("--max-thumb-width", type=int, default=800)
    p_yt.set_defaults(func=cmd_youtube)

    p_pod = sub.add_parser("podcast", help="Initialize podcast/audio episode metadata and optional transcript")
    p_pod.add_argument("--out", required=True)
    p_pod.add_argument("--rss", default="")
    p_pod.add_argument("--episode", default="")
    p_pod.add_argument("--source-url", default="")
    p_pod.add_argument("--audio-url", default="")
    p_pod.add_argument("--thumb-url", default="")
    p_pod.add_argument("--title", default="")
    p_pod.add_argument("--platform", default="Podcast")
    p_pod.add_argument("--transcript", default="")
    p_pod.add_argument("--lang", default="en")
    p_pod.add_argument("--max-thumb-width", type=int, default=800)
    p_pod.set_defaults(func=cmd_podcast)

    p_imp = sub.add_parser("import-sub", help="Import external transcript/subtitle file into source_en.json")
    p_imp.add_argument("file")
    p_imp.add_argument("--meta", required=True)
    p_imp.add_argument("--out", required=True)
    p_imp.set_defaults(func=cmd_import_sub)

    p_sp = sub.add_parser("split", help="Split source_en.json into balanced translation chunks")
    p_sp.add_argument("source")
    p_sp.add_argument("--chunks", type=int, default=4)
    p_sp.add_argument("--out", required=True)
    p_sp.set_defaults(func=cmd_split)

    p_mg = sub.add_parser("merge", help="Merge translated chunk_*_ko.json files into transcript.json")
    p_mg.add_argument("chunks", nargs="+")
    p_mg.add_argument("--base", required=True)
    p_mg.add_argument("--meta", default="")
    p_mg.add_argument("--out", required=True)
    p_mg.set_defaults(func=cmd_merge)

    args = p.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
