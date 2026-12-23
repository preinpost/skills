---
name: visual-explainer
description: >-
  Generate a self-contained interactive animated explainer HTML (plays like a
  motion-graphics walkthrough video with a segmented timeline bar, plus pause/scrub,
  file-grounded annotations, tradeoffs, and review checkpoints) so a human can
  quickly understand what AI built, changed, or analyzed. Use when the user asks
  to visualize or explain code, architecture, a pipeline, a PR/diff, a bug fix,
  or recent AI work—e.g., "방금 한 거 이해되게 시각화해줘", "이 코드 어떻게 돌아가는지
  영상/아티클로 설명해줘", "설명용 아티팩트 만들어줘", "PR 리뷰용 시각화",
  "visual explainer", "explanatory video/artifact", "walk me through what you built".
compatibility: Python 3.9+ (standard library only). Optional Playwright + ffmpeg only if the user explicitly asks to export MP4.
---

# AI 작업·코드 이해용 인터랙티브 설명 아티팩트

```text
PROCEDURE visual_explainer(TARGET):
    REQUIRE: Python 3.9+ (표준 라이브러리만 사용)
             TARGET ∈ {
               recent-work  (방금 AI가 구현·수정한 작업),
               diff-pr      (git diff / 커밋 범위 / PR),
               codebase     (특정 레포·모듈·파이프라인 구조),
               bug-fix      (버그 원인과 수정 전/후 흐름)
             }
    OUTPUT:  <slug>-explainer.html
        # 단일 HTML 파일, 외부 런타임 의존성 없음, file:// 로 오프라인 동작
        # 상단 16:9 인터랙티브 스테이지:
        #   자동 재생(영상처럼 감상) + 일시정지/배속(0.5x·1x·1.5x)/루프 +
        #   하단 세그먼트 파이프라인 바(클릭·키보드 ←/→/Space/1-9 탐색) +
        #   배경 컬러 전환 + 코드 애니메이션(체크마크·diff·포커스) + SVG 다이어그램
        # 하단 이해·검토 패널:
        #   현재 단계 해설 & 근거 파일 경로 + AI 설계 결정/트레이드오프 +
        #   사람이 확인할 체크포인트(체크박스) + 복사 가능한 후속 질문

    # ── 0. 준비 ─────────────────────────────────────────
    SKILL ← directory containing this SKILL.md
    TMP   ← python3 -c "import tempfile; print(tempfile.gettempdir())"
    WORK  ← TMP/visual-explainer-<slug>
    mkdir -p WORK
        # why: 중간 파일(storyboard.json 등)을 사용자 프로젝트 트리에 남기지 않는다
        # 사용자가 프로젝트 내부 경로를 명시한 경우에만 해당 위치에 최종 HTML을 저장한다

    # ── 1. 근거 수집 (코드·Diff 기반) ────────────────────
    CASE TARGET:
        recent-work / diff-pr:
            RUN git status / git diff / git log 로 실제 변경 파일과 심볼 확인
            READ 변경된 핵심 파일의 실제 코드
        codebase:
            READ 진입점 → 파이프라인/모듈 경계 → 출력까지의 실제 소스
        bug-fix:
            READ 재현 조건, 원인 코드, 수정 코드, 회귀 테스트

    EXTRACT:
        - 실제 파일 경로와 라인/심볼 (예: src/parser.ts:42)
        - 전체를 관통하는 **구체적 실행 예시 1개** (Running Example)
            # why: 추상적 박스 설명보다 실제 입력 1개가 단계마다 변하는 모습이
            #      사람의 멘탈 모델을 10배 빠르게 세운다 (예: User JSON → AST → TS)
        - 핵심 단계 4~9개 (가능하면 5~8개)
        - AI가 내린 설계 결정과 트레이드오프 2~4개 (고려한 대안 + 기각 이유 포함)
        - 사람이 꼭 검증해야 할 위험 지점·가정 2~5개 (리뷰 체크포인트)

    # ── 2. 스토리보드 설계 ───────────────────────────────
    READ $SKILL/references/design.md
    READ $SKILL/references/storyboard-schema.md

    WRITE WORK/storyboard.json:
        # 모든 설명 텍스트는 사용자 언어(기본 한국어), 코드·파일명·식별자는 원문 유지
        # 아키타입 자동 선택 (사람 이해에 가장 빠른 표현 우선):
        #   - 시간축/지연 비교(직렬→병렬 워터폴), 수치/성능·번들 비교 막대,
        #     자료구조/메모리/버퍼/캐시/락/UI 레이아웃 전·후 → custom-svg 적극 자동 채택
        #       # why: 시간 비례·공간 배치는 코드나 노드 그래프보다 직관 속도가 압도적이다
        #   - 모듈 연결·AST·데이터/상태 흐름 → diagram
        #   - 입출력·수정 전/후 대조 → split
        #   - 줄 단위 검증·diff·핵심 로직 강조 → code-step
        #   - 대안 비교·트레이드오프 → decision
        # 씬 구성 원칙:
        #   1) 첫 씬은 title 또는 split(Before/After, Input/Output)로 "이게 뭔지" 3초 안에 전달
        #   2) 중간 씬은 code-step / diagram / custom-svg / split 를 섞어 리듬감 유지
        #      (같은 레이아웃만 3번 이상 연속 반복하지 않는다)
        #   3) 각 씬의 stage 텍스트는 짧게 (코드 ≤ 14줄, 우측 설명 ≤ 2문장)
        #      긴 해설과 트레이드오프는 stage 밖 notes/decisions 영역으로 분리
        #   4) 각 단계 durationSec은 2.5~5.5초, 전체 재생 시간 18~45초 목표
        #   5) 모든 fileRef는 1단계에서 직접 읽은 실제 경로만 기재

    # ── 3. 빌드 & 검증 ──────────────────────────────────
    LOOP:
        TRY python3 $SKILL/scripts/build.py WORK/storyboard.json
                --template $SKILL/assets/template.html
                --out WORK/<slug>-explainer.html
        ON FAIL (스키마 오류 / 필수 필드 누락): fix storyboard.json; CONTINUE
        BREAK

    REPEAT python3 $SKILL/scripts/check.py WORK/<slug>-explainer.html; fix
    UNTIL errors == 0
        # 미해결 {{...}} 슬롯, 닫히지 않은 태그, 중복 id, 외부 스크립트/미디어,
        # JSON 무결성, 씬/파일참조 경고까지 점검

    # 시각 확인 (가능한 도구가 있을 때):
    IF html_preview / browser available:
        VERIFY 1280px 데스크톱 AND 390px 모바일:
            ASSERT 스테이지 텍스트·코드 잘림/겹침 없음
            ASSERT 하단 세그먼트 바 라벨 겹침 없음
            ASSERT 다크/라이트 모드 대비 정상
            ASSERT 씬 전환·일시정지·체크포인트·후속질문 복사 정상

    # ── 4. 전달 (& 선택적 MP4 내보내기) ──────────────────
    REPORT WORK/<slug>-explainer.html (절대 경로), 씬 개수, 총 재생 시간,
           핵심 포인트 3줄 요약
        # 임시 경로는 재부팅 시 사라질 수 있으므로 보관하려면 옮기라고 안내한다
        # 본문 전체를 채팅에 중복 붙여넣지 않는다

    OPTIONAL (사용자가 MP4/영상 파일을 명시적으로 요청한 경우에만):
        IF playwright AND ffmpeg installed:
            # 스테이지(?export=1&scene=N 또는 자동재생)를 1280x720으로 프레임 캡처 후
            # ffmpeg로 H.264 MP4 인코딩 (yuv420p, -movflags +faststart)
        ELSE:
            INFORM "HTML 파일 자체가 영상처럼 자동 재생되며, MP4 변환이 필요하면
                    ffmpeg + playwright(또는 macOS 화면 녹화)로 바로 뽑을 수 있습니다."

INVARIANTS:
    ✗ 직접 읽지 않은 파일 경로·함수명·동작을 추측해 넣기
        # why: 사람 이해용 문서에 환각이 섞이면 리뷰 신뢰가 무너진다
    ✗ 스테이지 안에 장문 설명(3문장 이상)이나 20줄짜리 코드 덤프 넣기
        # why: 스테이지는 화이트보드·모션 그래픽 영역이다. 자세한 맥락은 하단 해설로 뺀다
    ✗ 추상적인 "Input → Process → Output" 같은 공허한 예시만 쓰기
        # why: 실제 레포의 구체적 데이터 1개가 변하는 과정을 보여야 직관이 생긴다
    ✗ 트레이드오프·불확실성·검토 포인트를 숨기고 성공만 포장하기
        # why: 이 스킬의 목적은 AI를 신뢰하게 만드는 게 아니라 사람이 판단하게 돕는 것이다
    ✗ 외부 JS/CSS/이미지 CDN에 의존해 오프라인에서 깨지게 만들기 (웹폰트 폴백 제외)
    ✗ 사용자 동의 없이 프로젝트 디렉터리에 임시 파일을 남기기

FILES:
    references/design.md              색 무드, 씬 아키타입, 문체·가독성 규칙
    references/storyboard-schema.md   storyboard.json 정확한 스키마와 예시
    assets/template.html              독립 실행 인터랙티브 플레이어 셸
    scripts/build.py                  storyboard.json → 단일 HTML 조립 및 스키마 검사
    scripts/check.py                  생성된 HTML 무결성·품질 검증기
```
