# 디자인 시스템

유튜브 영상·인터뷰·팟캐스트의 긴 전사본을 "편하게 오래 읽는 에디토리얼 문서"로 만드는 규칙이다. AI 대시보드 느낌(중첩 카드, 둥근 아바타, 색 알약, 과한 그림자, 다색 강조)을 걷어내고 지면 리듬, 명암 대비, 미디어 동기화 정밀도에 집중한다.

## 3패널 지면 구조

데스크톱(`> 920px`)은 고정 3패널 분할 레이아웃이다.

| 영역 | 폭 / 크기 | 역할 |
|---|---|---|
| 좌상단 `.video-panel` | `--left-w: clamp(340px, 33vw, 480px)` | 16:9 썸네일 파사드 / 인라인 플레이어 + 상태 바 |
| 좌하단 `.toc-panel` | 좌측 잔여 높이 스크롤 | 챕터 목차(타임스탬프 + 한국어/원문 제목) |
| `#resizer` | `14px` 거터 + `1px` 중앙선 | 마우스 드래그 및 키보드(`ArrowLeft/Right`, `Shift` 64px, `Home/End`) 너비 조절 |
| 우측 `<main>` | 잔여 너비 (`max-width: 1800px` 내) | 전사 본문 독립 스크롤 |

### 본문 행장과 타이포그래피

- `html { font-size: 100% }`을 유지한다. `A- / A+`는 `.transcript-panel`의 `--reading-size`(7단계: `13px` ~ `21px`, 기본 `15.5px` / `0.96875rem`)만 바꾼다. 상단바·목차·플레이어 바는 흔들리지 않는다.
- **공유 줄 상자**: `.seg-content`는 `line-height: calc(var(--reading-size) * 1.78)`을 계산 길이로 상속해 영한 대조 시 한국어와 원문 줄 높이가 어긋나지 않는다.
- **대조 비율**: 영한 대조는 `1.08fr 1fr`, 열 간격 `2.25rem` (`36px`), 중앙 세로 괘선 없음. `1280px` 이하에서는 1열 적층(`row-gap: 8px`).
- **단독 행장**: 한국어 / 원문 단독 모드는 `.transcript-inner`를 `620px`로 제한한다.
- **타임스탬프·책갈피 열**: `--seg-ts-col: calc(var(--reading-size) * 5.2)`, 타임스탬프 왼쪽에 1.5px 스트로크 인라인 SVG 책갈피 버튼(`.seg-bm`, 미저장=외곽선 / 저장=채움 테라코타) 배치. `localStorage`에 문서별로 저장하며, 상단바 책갈피 필터 버튼(`#bookmark-filter`)으로 저장된 구간만 모아 볼 수 있다. 타임스탬프는 산스 `tabular-nums`로 어떤 배율에서도 한 줄로 유지된다.
- **폰트**: 외부 CDN·base64 임베드 0바이트. 로컬 `Pretendard Variable`, `Pretendard`, `Apple SD Gothic Neo`, `Noto Sans KR`, `Malgun Gothic` 순으로 폴백한다.
- `word-break: keep-all`을 본문과 제목에 적용한다.

## 색과 대비 (WCAG AA+)

라이트는 웜 페이퍼, 다크는 웜 차콜. 강조색은 산화철 테라코타 **하나만** 쓴다.

| 토큰 | 라이트 | 다크 | 용도 |
|---|---|---|---|
| `--bg` | `#F4F1EA` | `#111110` | 앱 셸·상단바 바탕 |
| `--surface` | `#FCFBF8` | `#1C1A18` | 3개 패널 표면 |
| `--surface-elevated` | `#FFFFFF` | `#272420` | 활성 탭·스킵 링크 상승 표면 |
| `--surface-muted` | `#EFECE4` | `#23211E` | 컨트롤 트랙·호버·오디오 도크 |
| `--border` | `rgba(28,25,23,0.10)` | `rgba(245,242,235,0.12)` | 패널·구분선 헤어라인 |
| `--border-strong` | `#8B857D` | `#77736C` | 입력창·고스트 버튼 테두리 (비텍스트 3:1+) |
| `--text` | `#1C1917` | `#ECE8E1` | 본문·제목·주 화자 (14:1+) |
| `--text-secondary` | `#57534E` | `#B8B2A7` | 원문 병기·보조 화자 (7:1+) |
| `--text-muted` | `#6B645D` | `#9A9389` | 타임스탬프·메타 (4.7:1+ AA 통과) |
| `--accent` | `#9C4A1E` | `#D98A5F` | 현재 위치 전용 액센트 (5:1+) |
| `--mark-bg` / `--mark-bg-current` | `#F2E9D8` / `#E8D9BA` | `#3A342B` / `#463D2F` | 검색 하이라이트 (샌드·잉크 계열, 주황 금지) |

### 액센트 절제 규칙

- 포커스 링 예외를 빼면 화면에 동시에 점등되는 액센트는 **최대 3곳**(목차 활성 행 2px 바, 선택/재생 세그먼트 좌측 바, 재생 중 시간 텍스트)으로 제한한다.
- 이모지(`🌙`, `☀️`, `▶`, `↗`)는 일절 쓰지 않고 1.5–1.6px 스트로크 인라인 SVG만 쓴다.
- 중첩 카드(화자별 테두리 박스), 원형 이니셜 아바타, 화자 점, 챕터별 중복 `YouTube ↗` / 챕터 타임스탬프 알약, 2px 상단 진행 바를 넣지 않는다.

## 화자 계층

- 주 화자(게스트·강연자): `.speaker-primary` (`var(--text)`, `font-weight: 600`)
- 보조 화자(진행자·인터뷰어): `.speaker-secondary` (`var(--text-secondary)`, `font-weight: 500`)
- 화자 구분선(`border-top`)과 아바타 없이 여백 리듬(`turn` 상하 `20px / 14px`, 화자 하단 `5px`, 문단 간격 `11px`, 챕터 하단 `48px`)으로 대화를 가른다.

## 미디어 플레이어 계약

1. **초기 로드(S0)**: 네트워크 요청 0회, iframe / `<audio>` 0개. 썸네일은 base64 데이터 URI로 내장한다.
2. **타임스탬프·목차 클릭(미마운트 S0)**: 해당 세그먼트를 `.is-selected`로 선택하고 시간·챕터·외부 링크만 갱신한다. 자동 마운트·자동 재생하지 않는다.
3. **명시적 재생(썸네일 또는 `재생` 버튼)**:
   - YouTube: `referrerPolicy="strict-origin-when-cross-origin"`을 먼저 지정하고 `autoplay=1&mute=1&start={sec}&rel=0&playsinline=1&enablejsapi=1`로 iframe을 마운트한다.
   - Audio(팟캐스트): 썸네일 아래 `.audio-dock`에 `<audio controls muted playsinline>`을 마운트하고 `selectedSec`에서 무음 재생을 시작한다.
   - External(임베드·오디오 URL 없음): 새 탭으로 원본 플랫폼을 연다.
4. **마운트 후 일시정지 상태 탐색**:
   - YouTube는 `cueVideoById` + `keepPausedUntil` 가드로 버퍼링 자동 재개를 막는다.
   - Audio는 `audio.currentTime = sec`만 바꾸고 `play()`를 호출하지 않는다.
5. **외부 YouTube 링크**: 항상 `&t={sec}s`를 명시한다(`0초`도 `&t=0s`). 시청 기록 위치로 튀는 문제를 막는다.

## 반응형 & 모바일 정렬 (`≤ 920px`, `≤ 640px`)

- **태블릿(`641–920px`)**: 1열 스택, `.video-stage` 높이 `38vh` 상한, `.toc-panel` 높이 `min(240px, 28vh)` 상한.
- **모바일(`≤ 640px`)**:
  - `.workspace` 패딩 `12px 12px 24px`, 패널 간격 `12px`.
  - `.video-bar`, `#toc-toggle`, `.transcript-scroll` 모두 좌우 내부 패딩 `20px`로 통일해 `12px(외곽) + 1px(테두리) + 20px(내부) = 33px` 단일 좌측 정렬 축을 맞춘다.
  - 모바일 목차는 `aria-expanded` 접이식 disclosure(`Esc` 닫기, 챕터 클릭 후 자동 닫힘 + 해당 `h2` 포커스 이동).
  - 상단바 2행 컨트롤(검색창, 자동추적, `A-`/`A+`, 테마)은 `38px` 높이로 통일하고, 비활성 아이콘 버튼은 테두리 없는 고스트 스타일로 둔다.
- **접근성·인쇄**:
  - 챕터별 타임스탬프 로빙 `tabindex`(챕터당 탭 정류장 1개, `ArrowUp/Down/Home/End`).
  - `prefers-reduced-motion: reduce`에서 CSS 전환과 JS 스크롤 모두 `auto`로 즉시 이동한다.
  - `@media print`는 `:root[data-theme="dark"]`까지 라이트 토큰으로 강제 초기화하고 좌측 패널·상단바를 숨긴다.
