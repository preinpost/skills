# skills

개인용 에이전트 스킬 모음. Pi(`~/.pi/agent/skills`), Claude Code, Codex, Antigravity(`~/.gemini/config/skills`, 프로젝트 `.agents/skills`) 등에서 같은 형식(`SKILL.md` + `references/` + `scripts/`)으로 쓸 수 있게 관리한다.

## 목록

| 스킬 | 하는 일 | 대표 요청 |
|---|---|---|
| [`book-photo-to-typst`](./book-photo-to-typst) | 책/문서를 사진으로 찍은 이미지를 워드프로세서 스타일의 Typst PDF로 재조판한다. 사진 속 한글을 옮기고 도표는 크롭·원근 교정해 넣으며, 페이지별로 서브에이전트를 병렬 스폰해 합친다 (오케스트레이터 워크플로) | "책 사진 PDF로 만들어줘", "이 이미지들 typst로 조판해줘" |
| [`docs-site-translate`](./docs-site-translate) | 문서/매뉴얼 사이트(Sphinx 등) 전체를 크롤링·추출해 서브에이전트로 번역하고, 구조 검증 후 정적 미러 사이트로 빌드한다. 자동 위험 신호(triage)와 표본·전수 에이전트 검수, 용어 일괄 정리, 사이드바 동기화까지 포함한다 | "이 문서 사이트 한국어로 번역해서 정적 사이트로 만들어줘", "번역본 전수 검수해줘" |
| [`english-tutor-ko`](./english-tutor-ko) | 화상영어 준비·복습용 코치. 한국어 문장을 영어로 옮기고, 내 영어 문장을 첨삭해 반복되는 오류 패턴과 스스로 고치는 팁, 관련 어휘·연어·문장 틀까지 알려준다. 한국 고유 음식·장소·문화도 원어민에게 설명할 수 있게 풀어준다 | "이거 영어로 뭐라고 해?", "이 문장 맞아? 첨삭해줘" |
| [`incremental-commits`](./incremental-commits) | Break coding work down into stacked, incremental, reviewable git commits—neither tiny one-liners nor a single mega commit. Enforces proposing a commit plan before coding, implementing and committing step by step, keeping every commit green, and safely splitting already-written changes when needed. Use when the user asks for "incremental commits", "stacked commits", "reviewable commits", "점진적 커밋", "커밋 쪼개서 작업해줘", or "커밋 나눠서 진행해줘". | |
| [`jetkvm`](./jetkvm) | JetKVM·JetKVM Mini에 연결된 물리/에어갭 장비(Linux·macOS·Windows)를 대상 PC에 아무것도 설치하지 않고 USB HID와 HDMI 화면만으로 조작한다. 화면 캡처·영역 대기·녹화, 키보드·마우스, 한글/유니코드 입력, 키 입력을 통한 파일 송신, 화면 텍스트·2D 바코드 수신, 가상 미디어를 단일 번들(`scripts/jetkvm.mjs`)로 처리하며, `serve` 프록시로 실시간 시청과 제어권 전환도 지원한다. 비밀번호·토큰은 저장하지 않는다. 원본 TS 소스는 [`src/jetkvm`](./src/jetkvm)에 둔다 | "jetkvm 화면 봐줘", "에어갭 서버 디스크 상태 확인해줘", "에어갭 PC로 이 파일 보내줘" |
| [`ko-article-html`](./ko-article-html) | 웹 아티클을 빠짐없이 한국어로 번역하고, 원문 그림·애니메이션까지 담은 단일 HTML로 패키징한다 | "이 글 전체 번역해서 팀에 공유할 HTML로 만들어줘" |
| [`ko-video-html`](./ko-video-html) | 유튜브 영상·인터뷰·강연·팟캐스트를 영한 대조 한국어 전사본으로 번역하고, 클릭 시 무음 인라인 재생(YouTube/오디오)·동기화 목차·보이는 언어 검색을 갖춘 3패널 단일 HTML 뷰어로 패키징한다 | "유튜브 영상 번역 HTML로 만들어줘", "팟캐스트 전사 HTML" |
| [`orchestrator`](./orchestrator) | 메인 에이전트는 사용자 의도 파악과 계획만 맡고, 구현·조사·테스트·리뷰는 반드시 서브에이전트에 위임한다. 스폰 전에 모델과 thinking effort를 묻는다 | "오케스트레이터로 진행해줘" |
| [`pseudocodify`](./pseudocodify) | Convert a skill (SKILL.md) or any procedural document (README, runbook, guide) into structured pseudocode showing flow, branches, loops, approval points, and invariants at a glance, optionally with "why" comments. Read-only by default. Use when the user asks e.g. "pseudocodify this", "convert this skill to pseudocode", "이 스킬 수도 코드로 바꿔줘", "이유는 주석으로 달아줘". | |
| [`socratic-tutor`](./socratic-tutor) | 소크라테스식 문답법으로 주제를 마스터할 때까지 가르치는 개인 튜터. 진단 평가·0~5레벨 스킬 맵·한 번에 한 질문·간격 복습·최종 평가로 진행한다. 원본: [janestreet/agent_skills](https://github.com/janestreet/agent_skills/tree/master/socratic-tutor) ([`45a7e47`](https://github.com/janestreet/agent_skills/commit/45a7e47ad18b692e0df94df5619bc38b482f3d51), MIT) | "가르쳐줘", "퀴즈 내줘", "teach me" |
| [`visual-explainer`](./visual-explainer) | AI가 만든 코드·변경사항(git diff/PR)·파이프라인·버그 수정을 사람이 30초 안에 이해하고 검증할 수 있도록 단일 오프라인 HTML 인터랙티브 설명 아티팩트로 만든다. 자동 재생 16:9 모션 스테이지, 하단 세그먼트 타임라인, `custom-svg` 자동 도식, 실제 `fileRef` 근거, AI 트레이드오프, 리뷰 체크포인트, 클릭 복사 후속 질문을 포함한다 | "방금 한 거 이해되게 시각화해줘", "이 코드 어떻게 돌아가는지 설명용 아티팩트 만들어줘", "PR 리뷰용 시각화" |

## 설치

Node 18+만 있으면 된다. 별도 npm 배포 없이 GitHub에서 바로 실행한다.

```bash
# TUI 허브로 설치 · 업데이트 · 동기화 · 추가 · 삭제 · 목록 선택
npx github:preinpost/skills

# 묻지 않고 모든 스킬을 ./.claude/skills, ./.agents/skills 에 설치
npx github:preinpost/skills -y

# 홈(~/.claude/skills, ~/.agents/skills)에 전역 설치
npx github:preinpost/skills -g

# 특정 스킬만 / 특정 에이전트만 (claude, agents, pi, antigravity, all)
npx github:preinpost/skills orchestrator -a claude -g
npx github:preinpost/skills -a pi -g           # ~/.pi/agent/skills
npx github:preinpost/skills -a antigravity -g  # ~/.gemini/config/skills (프로젝트는 ./.agents/skills)

# 목록 보기, 덮어쓰기
npx github:preinpost/skills --list
npx github:preinpost/skills -g --force
```

인자 없이 실행하면 터미널 TUI 첫 화면에서 6개 작업(`설치`, `업데이트`, `동기화`, `추가`, `삭제`, `목록`)을 상태 배지(`↑ N개`, `! N개`, `+ N개`, `N개`)와 함께 고를 수 있다. `업데이트`·`동기화`는 대상 스킬이 기본 전체 선택된 체크리스트로 먼저 확인받으며(`동기화` 커밋 메시지는 Enter로 기본값 사용 또는 직접 입력), `목록`은 인터랙티브 스킬 목록에서 스킬을 골라 설치 사본 상세와 바로가기 액션(업데이트·동기화·로컬 수정 덮어쓰기·다른 하네스에도 설치·다시 설치·삭제)을 실행할 수 있다. 모든 하위 프롬프트에서 메뉴·체크리스트는 `Backspace`/`Esc`, 텍스트 입력은 `Esc`로 이전 단계나 첫 화면으로 돌아갈 수 있다. `npx`로 실행할 때는 공개/비공개 레포의 최신 내용을 병렬로 받아온다(오프라인·실패 시 번들 내용으로 폴백, `SKILLS_OFFLINE=1`로 원격 조회 생략).

[vercel-labs/skills](https://github.com/vercel-labs/skills) CLI로도 설치할 수 있다: `npx skills add preinpost/skills`

### 업데이트

설치·업데이트할 때 스킬 디렉터리 내용의 sha256 hash를 `<base>/.ms-skills-source.json`에 기록해 둔다. `base`는 전역 설치면 홈(`~`), 프로젝트 설치는 현재 디렉터리다. `update`는 이 hash와 레포의 현재 hash를 비교해서 바뀐 스킬만 다시 설치한다.

```bash
npx github:preinpost/skills update            # ./ 와 ~ 의 claude/agents/pi/antigravity 전부 확인 후 바뀐 것만 업데이트
npx github:preinpost/skills update --check    # 확인만 (바꾸지 않음)
npx github:preinpost/skills update orchestrator -g
```

- `=` 최신 · `↑` 업데이트됨 · `!` 설치본을 로컬에서 직접 고쳐서 건너뜀 (`--force`로 덮어쓰기)
- 일반 설치도 기본 동작은 똑같다. 이미 있으면 바뀐 경우에만 덮어쓴다.

### 설치본에서 고친 스킬을 git에 반영 (sync)

설치된 스킬(`~/.claude/skills/...` 등)을 직접 고친 뒤 원본 레포에 바로 커밋·푸시한다. 다른 PC에서는 `update`로 받으면 된다.

```bash
npx github:preinpost/skills sync --check      # 푸시할 것만 확인
npx github:preinpost/skills sync              # 커밋·푸시 (🔒 스킬은 비공개 레포로)
npx github:preinpost/skills sync orchestrator -m "orchestrator: 규칙 추가"
```

- 레지스트리 hash와 현재 내용이 다른 스킬만 올린다. 푸시 후 같은 스킬의 다른 사본(claude/agents/pi/antigravity)도 맞추고 hash를 갱신한다.
- 원본도 설치 이후 바뀌었으면(양쪽 수정) 건너뛴다. 먼저 `update`로 받거나 `--force`로 로컬 내용을 올린다.
- 같은 스킬의 사본들이 서로 다르게 수정됐으면 건너뛴다.
- 설치본에 없는 파일이 있으면(레포에서 지워지게 되면) 목록을 보여 주고 확인을 받는다. 터미널이 아니면 건너뛰고, 의도한 삭제면 `--force`로 올린다.
- 푸시 권한은 SSH 키 또는 `gh auth login`을 쓴다.

### 새로 만든 스킬을 레포에 추가 (add)

로컬 설치 위치에서 직접 만든, 레포에 아직 없는 스킬을 찾아 원본 레포에 커밋·푸시하고 레지스트리에 등록한다. 이후에는 `update`·`sync`로 관리된다.

```bash
npx github:preinpost/skills add                              # 레포에 없는 로컬 스킬을 TUI로 골라 올림
npx github:preinpost/skills add pseudocodify                 # 이름으로 (공개/비공개는 TUI로 물음)
npx github:preinpost/skills add pseudocodify -p              # 비공개 레포로
npx github:preinpost/skills add ~/work/my-skill              # 설치 위치 밖 폴더도 경로로 올림 (레지스트리 등록은 안 함)
npx github:preinpost/skills add --check                      # 올릴 수 있는 새 스킬만 확인
```

- 찾는 범위는 `update`와 같다. 이름 없이 실행하면 다른 도구로 설치한 스킬도 후보에 보이므로 반드시 골라야 한다(터미널이 아니면 이름을 지정해야 한다).
- 같은 이름의 사본들이 서로 다르면 건너뛴다. 경로로 하나를 지정한다.
- 올린 뒤에는 같은 범위(전역/프로젝트)에서 아직 그 스킬이 없는 다른 하네스 위치를 TUI로 보여 주고, 고른 곳에 바로 설치한다(기본: 전부 선택). 터미널이 아니면 설치 명령만 안내한다.
- 공개 레포에 올리면 README 목록 표에 행을 이름순으로 추가한다. 대표 요청 칸은 비워 두므로 필요하면 채운다.
- 비공개 레포를 받을 수 없으면 중복 여부를 확인할 수 없어 멈춘다. 공개 레포만 기준으로 하려면 `--no-private`를 붙인다.

### 삭제 (remove)

로컬 스킬 디렉터리를 지우고 `.ms-skills-source.json`의 항목도 뺀다. 원본 레포는 건드리지 않는다.

```bash
npx github:preinpost/skills remove ko-article-html                       # 사본이 하나면 바로, 여럿이면 TUI로 골라서 삭제
npx github:preinpost/skills remove ~/.pi/agent/skills/ko-article-html   # 경로로 그 사본만 삭제
npx github:preinpost/skills remove ko-article-html --check               # 지울 대상만 확인
```

- 이름으로 주면 `update`와 같은 범위(./ 와 ~ 의 claude/agents/pi/antigravity)에서 찾는다. 사본이 여럿인데 터미널이 아니면 멈추며, 모두 지우려면 `-y`를 붙인다.
- 이 설치기로 설치한 기록이 없는 폴더는 건드리지 않는다.
- 로컬에서 고친 사본은 건너뛴다. 먼저 `sync`하거나 `--force`로 지운다.

### 설치된 스킬 목록 (list)

이 설치기로 설치한 스킬을 이름별로 묶어 위치·hash·갱신일을 보여준다. 로컬에서 고친 사본은 `로컬 수정됨`으로 표시된다. 설치 가능한 스킬 목록은 `-l`이다.

```bash
npx github:preinpost/skills list                 # ./ 와 ~ 의 claude/agents/pi/antigravity 전부
npx github:preinpost/skills list orchestrator -g
```

### 원본 저장소 안내

설치한 스킬의 hash·출처(`source`)·클론 URL(`sourceUrl`)·설치 시각(`installedAt`, `updatedAt`)은 `<base>/.ms-skills-source.json` 한 파일에 모아 기록한다. 이 파일 하나가 그 base 아래 모든 위치(`.claude/skills`, `.agents/skills`, `.pi/agent/skills`, 전역 `.gemini/config/skills`)의 스킬을 모두 담는다. 실제 체크아웃에서 실행하면 `repoPath`도 함께 남는다. 스킬 폴더 안에는 메타 파일을 만들지 않으므로 원본 파일만 남는다.
항목의 `installedAt`은 최초 설치 시각, `updatedAt`은 마지막으로 내용을 덮어쓴 시각이며, 복사 없이 hash만 갱신할 때는 둘 다 바뀌지 않는다.
예전 버전이 스킬 폴더에 남긴 `<스킬>/.skill-meta.json`은 따로 지우지 않고, 레지스트리에 항목이 없을 때 로컬 수정 판별용 fallback으로만 읽는다. 이 설치기가 설치·갱신한 스킬만 기록하며, 다른 도구(예: `npx skills`)로 설치한 스킬은 이 파일에 나오지 않는다. 이 설치기는 `AGENTS.md`, `CLAUDE.md` 같은 사용자 소유 지침 파일은 쓰지 않는다. 스킬을 고칠 때는 레지스트리의 정보로 원본 저장소를 찾아 수정하고 커밋한 뒤 사본에 반영한다.

### 비공개 스킬

비공개 레포 [`preinpost/skills-private`](https://github.com/preinpost/skills-private)에 접근 권한이 있으면(`gh auth login` 또는 SSH 키) 같은 명령으로 그 레포의 스킬도 `🔒`로 함께 표시·설치된다. 권한이 없으면 묻지 않고 건너뛴다. 다른 레포를 쓰려면 `SKILLS_PUBLIC_REPO` / `SKILLS_PRIVATE_REPO` 환경 변수(`owner/repo` 또는 로컬 경로/URL), 비공개 레포만 끄려면 `--no-private`, 모든 원격 조회를 끄려면 `SKILLS_OFFLINE=1`.

Pi에서 스킬을 수정한 뒤에는 `/reload`로 다시 읽는다.

## 새 스킬 추가

1. `<name>/SKILL.md`에 frontmatter를 쓴다. `name`은 디렉터리명과 같게, `description`에는 "무엇을 하는지"와 "언제 쓰는지"를 함께 적는다.
2. 긴 참고 자료는 `references/`, 실행 코드는 `scripts/`, 템플릿은 `assets/`에 둔다.
3. `SKILL.md`에서 경로는 스킬 디렉터리 기준 상대 경로로 적는다.
4. 스크립트는 표준 라이브러리만으로 돌아가게 하고, 외부 의존성은 `compatibility`에 밝힌다.

## 저장소

```bash
git clone git@github.com:preinpost/skills.git
```
