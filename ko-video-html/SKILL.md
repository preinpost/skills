---
name: ko-video-html
description: Turn a YouTube video, interview, talk, or podcast episode into a complete bilingual Korean/original transcript packaged as one self-contained, editorial-grade HTML viewer for team sharing, with inline click-to-play YouTube/audio playback, synced chapters, visible-language search, and mobile alignment. Use when the user asks to transcribe/translate a YouTube video or podcast into Korean HTML, e.g. "유튜브 영상 번역 HTML로 만들어줘", "팟캐스트 전사 HTML", "영상 스크립트 한국어 문서로 정리해줘", "유튜브 인터뷰 전체 번역해서 공유용 HTML로", "팟캐스트 에피소드 영한 대조 HTML".
compatibility: Python 3.9+, yt-dlp (YouTube), node (optional JS check), rclone with article-translate remote (optional, for S3 sharing).
---

# 유튜브와 팟캐스트 → 영한 대조 한국어 전사 단일 HTML

```text
PROCEDURE ko_video_html(URL_OR_SOURCE):
    REQUIRE: Python 3.9+, yt-dlp (YouTube),
             node (선택, JS 문법 검증), rclone remote "article-translate" (선택, S3 공유)
    OUTPUT:  <slug>-ko.html
        # 코튼 화이트와 흑연 3패널 에디토리얼 뷰어([컴팩트 플레이어 바 + 목차] | [전사 본문])
        # 영한 대조(1.08fr:1fr) / 한국어(620px) / 원문(620px, EN UI 자동 전환)
        # 초기 썸네일 숨김(컴팩트 바), `영상 재생` 클릭 시 16:9 YouTube iframe 펼침/접기 / <audio> 마운트, 일시정지 시점 이동 시 자동재생 금지
        # 보이는 언어 한정 검색(n/N 이동, IME 안전), 세그먼트 로컬 책갈피(localStorage, 책갈피만 보기 필터), 본문 전용 7단계 글자 크기(--reading-size),
        # 다크 모드, 자동추적(수동 스크롤 즉시 해제), 리사이저(마우스+키보드), 인쇄 라이트 초기화,
        # 초기 로드 외부 요청 0회(S3 공유 시에만 og:image 메타 포함), 웹폰트, 이모지, 엠대시(—), 가운뎃점(·) 0건

    # ── 0. 준비 ─────────────────────────────────────────
    SKILL ← directory containing this SKILL.md
    TMP   ← python3 -c "import tempfile; print(tempfile.gettempdir())"
    WORK  ← TMP/ko-video-html-<slug>
    mkdir -p WORK; cd WORK
        # 중간 파일은 WORK에만 둔다. 사용자가 워크스페이스 저장을 요청한 경우 최종 파일만 복사
    # 스크립트는 항상 $SKILL/scripts/... 로 호출

    # ── 1. 메타와 원문 전사 확보 ──────────────────────────
    IF source is Podcast platform URL (Apple Podcasts / Spotify 등):
        iTunes Lookup API 또는 RSS 피드와 쇼노트에서 에피소드 메타, audio_url,
        공식 YouTube 미러 URL, 공식 웹 전사본 링크를 먼저 탐색
        IF 동일 길이의 공식 YouTube 영상 존재:
            source ← 공식 YouTube URL  # 아래 YouTube 분기로 진행 (인라인 영상과 자막 타임라인 확보)

    IF source is YouTube URL:
        python3 $SKILL/scripts/fetch.py youtube "$URL" --out "$WORK"
            # 생성: source_meta.json, source_en.json
        CHECK source_meta.json → transcript_url_hints (및 팟캐스트 쇼노트 링크)
        IF 공식 웹 전사본 링크 존재 (예: developing.dev, lexfridman.com, dwarkesh.com, Substack):
            공식 전사 페이지 수집 → 텍스트/마크다운 저장
            IF 공식 전사본에 문단별 타임스탬프가 없고 cap.*.json3 존재:
                공식 전사본 문단과 화자를 YouTube 자막 타임라인에 1:1 정렬 (생략된 스폰서 구간도 검출)
            ELSE:
                python3 $SKILL/scripts/fetch.py import-sub official.txt
                    --meta source_meta.json --out source_en.json
            # why: 공식 전사본은 화자 분리, 고유명사, 구두점이 유튜브 자동 자막보다 훨씬 정확하다
    ELSE (Podcast RSS / 오디오 URL / 외부 에피소드):
        python3 $SKILL/scripts/fetch.py podcast --out "$WORK"
            [--rss "$RSS" --episode "$QUERY"] [--audio-url "$MP3"]
            [--source-url "$URL"] [--thumb-url "$IMG"] [--platform "$NAME"]
            [--transcript "$FILE"]
            # 생성: source_meta.json, source_en.json, thumb.jpg (없으면 빌드 시 SVG 커버 자동 생성)
        IF 전사 텍스트가 아직 없음 AND 공식 웹 전사본 링크 존재:
            공식 전사 페이지 수집 → import-sub 실행
        IF 전사 텍스트가 아직 없음 AND audio_url 존재:
            # 3단계 OS 무관 STT 폴백 (로컬 설치 강요 금지)
            IF 로컬 STT가 이미 설치됨 (whisper / faster-whisper / whisper.cpp / mlx-whisper):
                로컬 STT로 .srt/.vtt 생성 → import-sub 실행
                # why: 음향 정렬 기반이라 초 단위 타임스탬프가 정확하고 긴 오디오 누락 위험이 적다
            ELSE IF 현재 에이전트가 네이티브 오디오 읽기 지원 (예: Antigravity/Gemini read_file AudioOptions):
                오디오 파일 다운로드 → 5분 단위 구간(StartTime/EndTime)으로 병렬 전사
                    → 타임스탬프 텍스트/.srt 병합 → import-sub 실행
                # why: Windows, Linux 등 whisper 미설치 환경에서도 무설치 동작; 5분 분할로 타임스탬프 밀림과 축약 방지
            ELSE IF 오디오 지원 모델로 위임 가능 (예: 오디오 미지원 모델에서 delegate_task로 Gemini 호출):
                오디오 지원 모델에 5분 단위 청크 전사만 위임 → import-sub 실행
            ELSE:
                사용자에게 전사본 파일 제공 또는 로컬 STT나 오디오 지원 모델 사용을 안내하고 중단

    INSPECT source_meta.json & source_en.json:
        - speakers 키를 실제 화자로 정리 (ko, en, role: "primary" | "secondary")
          # 단독 강연이나 모놀로그면 meta.hide_speaker_labels = true 선택 가능
        - meta.credits 정리 (진행/Host, 게스트/Guest, 발표/Speaker, 채널/Show 등)
        - chapters_auto_generated == true 면 주제 전환에 맞춰 챕터 제목과 시각을 정돈

    # ── 2. 전문 한국어 번역 ──────────────────────────────
    READ $SKILL/references/translation.md
    READ $SKILL/references/design.md

    IF chapters > 4 OR segments > 40:
        python3 $SKILL/scripts/fetch.py split source_en.json --chunks 4 --out chunks/
        PARALLEL FOR EACH chunk_i_en.json:
            translate every chapter title_ko and every segment ko fully
                → chunks/chunk_i_ko.json
            # 1:1 세그먼트 유지, 요약 금지, 자연스러운 구어 해요체, 엠대시(—)와 가운뎃점(·) 0건
            # 자동 자막 고유명사 오인식(en/ko 양쪽) 교정
            # 중간 광고 구간은 {"type":"sponsor","ko":"광고 구간 (MM:SS–MM:SS)","en":"..."} 처리
        WRITE meta_ko.json (title_ko, subtitle_ko, description_ko, credits, speakers)
        python3 $SKILL/scripts/fetch.py merge chunks/chunk_*_ko.json
            --base source_en.json --meta meta_ko.json --out transcript.json
    ELSE:
        source_en.json을 직접 완역해 transcript.json 작성

    # ── 3. 단일 HTML 빌드 ────────────────────────────────
    python3 $SKILL/scripts/build.py transcript.json
        --out <slug>-ko.html
        [--export-md .]        # 사용자가 마크다운 전사본도 원할 때만
        # media.type 자동 분기:
        #   youtube  → 기본 컴팩트 바(썸네일 숨김) + `영상 재생` 클릭 시 16:9 무음 YouTube iframe 펼침/접기 + cueVideoById
        #   audio    → 기본 컴팩트 바 + `오디오 재생` 클릭 시 .audio-dock <audio controls muted>
        #   external → 컴팩트 상태 바 + 외부 플랫폼 링크 (재생과 자동추적 버튼 자동 숨김)

    # ── 4. 검증 ──────────────────────────────────────────
    REPEAT python3 $SKILL/scripts/check.py <slug>-ko.html; fix
    UNTIL errors == 0
        # 미해결 슬롯, 초기 DOM iframe/audio 유입, 외부 이미지, 태그 불균형,
        # 중복 ID, 깨진 #앵커, 한영 세그먼트 불일치, 한국어 엠대시(—)와 가운뎃점(·), JS 문법 검사
    OPTIONAL (UI 변경이나 신규 미디어 타입일 때):
        Playwright로 1440×900(라이트/다크/EN/KO) + 390×844(모바일) 확인
        ASSERT console_errors == 0 AND horizontal_overflow == 0
        ASSERT 타임스탬프 클릭 시 iframe/audio 미생성(S0), 재생 버튼 클릭 시에만 마운트

    # ── 5. 전달 & S3 공유 ────────────────────────────────
    REPORT WORK/<slug>-ko.html (절대 경로), size, media_type, chapter/segment count, "비공식 번역"
        # YouTube 임베드는 file:// 에서 Referer 부재로 재생이 막힐 수 있으므로
        # HTTPS(S3 공유) 또는 로컬 HTTP 서버에서 열면 인라인 재생이 정상 동작함을 안내
        # 본문 전체를 채팅에 다시 붙이지 않음
    reachable ← rclone lsf article-translate:public/article-translate/ (silent)
    IF NOT reachable:
        APPEND "rclone에 `article-translate` 리모트를 설정해 두면 번역본을
                S3(`public/article-translate/`)에 올려 바로 공유할 수 있어요."
        RETURN
    ASK user "S3(article-translate:public/article-translate/)에 올릴까요?"
    IF NOT approved: RETURN

    FILE ← <slug>-ko.html
    BASE ← https://s3.preinpost.in/public/article-translate
    python3 $SKILL/scripts/build.py transcript.json
        --og-base "$BASE" --out "$FILE"
    python3 $SKILL/scripts/check.py "$FILE" --s3
        # og:type, og:title, og:description, og:url, og:image, twitter:card 검증

    DEST ← article-translate:public/article-translate/FILE
    IF rclone lsf DEST is non-empty:
        ASK user "덮어쓸까요?"
        IF NOT approved: RETURN
    rclone copyto "$FILE" "$DEST"
        --header-upload "Content-Type: text/html; charset=utf-8"
    ASSERT curl -sI "$BASE/$FILE" → HTTP 200 AND content-type text/html
    OUTPUT "$BASE/$FILE" + "버킷이 공개라 링크를 아는 누구나 볼 수 있음"

INVARIANTS:
    ✗ 요약이나 발췌 전사를 "전체 번역"이라 부르기
    ✗ 한국어 번역문(본문, 제목, 목차, 메타)에 엠대시(—)나 가운뎃점(·) 사용
    ✗ 초기 DOM에 <iframe> 또는 <audio> 미리 마운트 (S0 네트워크 0회 원칙 위반)
    ✗ 타임스탬프나 목차 클릭 시 미마운트 자동 마운트 또는 일시정지 상태 강제 자동 재생
    ✗ YouTube 인라인 재생 시 mute=1 생략 또는 외부 링크에 &t={sec}s(&t=0s 포함) 누락
    ✗ 초기 DOM에 유튜브 썸네일 <img>, 외부 이미지, 외부 웹폰트 CDN, base64 폰트 임베드 추가
    ✗ 승인 없이 S3 업로드 / 확인 없이 기존 파일 덮어쓰기

FILES:
    references/design.md        3패널 에디토리얼 디자인, 토큰, 플레이어, 모바일 규칙
    references/translation.md   구어체 전사 번역 원칙, 고유명사, 스폰서 처리
    assets/template.html        범용 CSS/JS 셸 (youtube / audio / external 지원)
    scripts/fetch.py            YouTube/팟캐스트 수집, 자막 파싱, 청크 분할과 병합
    scripts/build.py            transcript.json → 단일 HTML(+선택 MD) 빌더
    scripts/check.py            빌드 전후 무결성, 엠대시, 가운뎃점, JS, S3 OG 검증기
```
