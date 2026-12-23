# storyboard.json 스키마

`scripts/build.py`가 받아서 `assets/template.html`에 주입하는 JSON 형식이다.

## 최상위 구조

```json
{
  "title": "json-schema-to-typescript 파이프라인",
  "subtitle": "JSON Schema 1개가 9단계를 거쳐 TypeScript 타입으로 컴파일되는 과정",
  "badge": "CODEBASE WALKTHROUGH",
  "meta": {
    "target": "json-schema-to-typescript",
    "mode": "codebase",
    "date": "2026-12-24",
    "summaryStats": [
      { "label": "파이프라인", "value": "9단계" },
      { "label": "핵심 파일", "value": "src/*.ts" },
      { "label": "예시 입력", "value": "User Schema" }
    ]
  },
  "scenes": [ /* 3~12개, 권장 5~9개 */ ],
  "decisions": [
    {
      "title": "문자열 치환 대신 중간 AST 도입",
      "chosen": "Schema → 내부 AST → TS 생성 (2단계 분리)",
      "alternative": "JSON Schema를 순회하며 TS 문자열을 바로 이어 붙이기",
      "why": "중복 타입 제거(optimizer)와 교차/유니온 단순화를 코드 생성기와 분리해야 버그가 줄어듭니다.",
      "tradeoff": "AST 노드 타입 정의와 유지보수 비용이 추가됩니다.",
      "fileRef": "src/parser.ts"
    }
  ],
  "checkpoints": [
    {
      "id": "cp-1",
      "severity": "high",
      "title": "순환 $ref 처리 여부 확인",
      "detail": "dereferencer가 자기 참조 스키마에서 무한 루프에 빠지지 않고 심볼 링크로 넘기는지 확인하세요.",
      "fileRef": "src/dereferencer.ts"
    }
  ],
  "followups": [
    "순환 참조($ref)가 있는 스키마는 linker와 parser에서 어떻게 처리돼?",
    "optimizer가 실제로 제거하는 중복 타입 패턴 3가지만 예시로 보여줘",
    "여기에 새 JSON Schema 키워드를 추가하려면 어느 파일들을 수정해야 해?"
  ]
}
```

### 최상위 필드 규칙
- `title` (string, 필수): 문서 및 브라우저 탭 제목.
- `subtitle` (string, 필수): 한 문장 핵심 요약.
- `badge` (string, 선택): 상단 카테고리 라벨 (예: `AI CHANGE REVIEW`, `BUG ROOT CAUSE`, `CODEBASE WALKTHROUGH`).
- `meta` (object, 선택):
  - `target` (string): 레포/브랜치/PR 이름
  - `mode` (`"recent-work" | "diff-pr" | "codebase" | "bug-fix"`)
  - `date` (string): `YYYY-MM-DD`
  - `summaryStats` (array, 최대 4개): `{ "label": "...", "value": "..." }`
- `scenes` (array, 필수, 2~12개): 스테이지에 순서대로 재생되는 씬 목록.
- `decisions` (array, 선택): AI가 내린 설계 결정과 트레이드오프 목록.
- `checkpoints` (array, 선택): 사람이 확인할 검토 체크리스트 (`severity`: `"high" | "medium" | "low"`).
- `followups` (array, 선택): 클릭-복사 후속 질문 문자열 목록.

---

## 씬 공통 필드

모든 씬 객체는 아래 필드를 가진다.

| 필드 | 타입 | 필수 | 설명 |
|---|---|---|---|
| `id` | string | 예 | 고유 슬러그 (`intro`, `validator`, `parser` 등) |
| `stepLabel` | string | 예 | 하단 세그먼트 바 라벨 (14자 이내 권장) |
| `type` | string | 예 | `"title" \| "split" \| "code-step" \| "diagram" \| "decision" \| "custom-svg"` |
| `theme` | string | 예 | `"amber" \| "paper" \| "cobalt" \| "mint" \| "coral" \| "slate"` |
| `durationSec` | number | 예 | 자동 재생 시 머무는 시간 (초, 권장 `2.5`~`5.5`) |
| `headline` | string | 예 | 씬의 큰 제목 |
| `summary` | string | 예 | 스테이지에 표시할 1~2문장 요약 (90자 이내 권장) |
| `fileRef` | string | 선택 | 실제 코드 근거 경로 (예: `src/parser.ts:14-68`) |
| `detail` | string | 예 | 하단 해설 패널에 표시할 자세한 설명 (왜 이 단계가 필요한지) |
| `tags` | string[] | 선택 | 단계 핵심 키워드 칩 (최대 4개) |

---

## 아키타입별 전용 필드

### 1. `type: "title"`
```json
{
  "id": "intro",
  "stepLabel": "개요",
  "type": "title",
  "theme": "amber",
  "durationSec": 2.8,
  "headline": "json-schema-to-typescript",
  "summary": "JSON Schema를 정적 TypeScript 선언으로 바꾸는 9단계 컴파일러",
  "detail": "입력 스키마를 곧바로 문자열로 바꾸지 않고, 정규화·검증·AST 파싱·최적화를 거쳐 안전한 타입 선언을 출력합니다.",
  "kicker": "CODEBASE EXPLAINER",
  "pills": ["9-stage pipeline", "AST-based", "Prettier output"]
}
```

### 2. `type: "split"`
```json
{
  "id": "before-after",
  "stepLabel": "입출력",
  "type": "split",
  "theme": "paper",
  "durationSec": 3.5,
  "headline": "JSON Schema → TypeScript",
  "summary": "하나의 User 스키마가 타입 선언 두 개로 변환됩니다.",
  "detail": "좌측의 JSON Schema 정의가 파이프라인 전체를 통과하면 우측의 export type/interface 코드로 바뀝니다.",
  "left": {
    "label": "INPUT · JSON Schema",
    "theme": "amber",
    "code": "{\n  \"title\": \"User\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"role\": { \"$ref\": \"#/definitions/role\" }\n  }\n}"
  },
  "right": {
    "label": "OUTPUT · TypeScript",
    "theme": "cobalt",
    "code": "export type Role = \"admin\" | \"member\";\n\nexport interface User {\n  role?: Role;\n}"
  }
}
```

### 3. `type: "code-step"`
```json
{
  "id": "validator",
  "stepLabel": "validator",
  "type": "code-step",
  "theme": "amber",
  "durationSec": 3.8,
  "headline": "validator",
  "fileRef": "src/validator.ts",
  "summary": "잘못된 스키마를 파이프라인 초반에 거절합니다.",
  "detail": "파서나 생성기에서 모호한 런타임 에러가 나지 않도록 지원하지 않는 키워드 조합과 잘못된 타입 선언을 먼저 검사합니다.",
  "codeTitle": "User.schema.json",
  "lines": [
    { "text": "{", "state": "check" },
    { "text": "  \"title\": \"User\",", "state": "check" },
    { "text": "  \"type\": \"object\",", "state": "check" },
    { "text": "  \"properties\": {", "state": "check" },
    { "text": "    \"role\": { \"enum\": [\"admin\", \"member\"] }", "state": "focus", "note": "인라인된 enum 검증 통과" },
    { "text": "  }", "state": "normal" },
    { "text": "}", "state": "normal" }
  ]
}
```
- `lines[].state`: `"normal" | "dim" | "check" | "add" | "remove" | "focus"` (기본 `"normal"`).
- `lines[].note` (선택): 라인 호버/우측 배지에 짧은 힌트 표시.

### 4. `type: "diagram"`
좌표는 `0~100` 백분율 그리드(`x`, `y`)로 지정한다. 렌더러가 `620x360` SVG 캔버스에 자동으로 둥근 카드와 3차 베지어 화살표를 배치한다.

```json
{
  "id": "parser",
  "stepLabel": "parser",
  "type": "diagram",
  "theme": "paper",
  "durationSec": 4.2,
  "headline": "parser",
  "fileRef": "src/parser.ts",
  "summary": "정규화된 스키마를 내부 AST 트리로 변환합니다.",
  "detail": "각 JSON Schema 프로퍼티를 INTERFACE, UNION, ENUM 같은 내부 AST 노드로 바꿔 후속 optimizer와 generator가 스키마 문법에 종속되지 않게 합니다.",
  "nodes": [
    { "id": "user", "x": 50, "y": 22, "kind": "INTERFACE", "label": "User", "tone": "navy", "note": "루트 객체 인터페이스" },
    { "id": "role", "x": 26, "y": 68, "kind": "UNION", "label": "role", "tone": "blue", "note": "\"admin\" | \"member\"" },
    { "id": "contact", "x": 74, "y": 68, "kind": "UNION", "label": "contact", "tone": "blue", "note": "anyOf email | uri" }
  ],
  "edges": [
    { "from": "user", "to": "role", "label": "property", "animated": true },
    { "from": "user", "to": "contact", "label": "anyOf", "animated": true }
  ]
}
```
- `nodes[].tone`: `"navy" | "blue" | "amber" | "mint" | "coral" | "slate"` (기본 `"navy"`).
- `edges[].animated`: `true`이면 화살표를 따라 흐르는 펄스 점 애니메이션 표시.

### 5. `type: "decision"`
```json
{
  "id": "tradeoff-ast",
  "stepLabel": "설계 결정",
  "type": "decision",
  "theme": "slate",
  "durationSec": 4.5,
  "headline": "왜 중간 AST를 뒀을까?",
  "fileRef": "src/types/AST.ts",
  "summary": "문자열 직접 생성 대신 AST를 거쳐 최적화와 포맷팅을 분리했습니다.",
  "detail": "중복 익명 타입 병합과 이름 충돌 해결은 텍스트 치환으로 처리하면 엣지 케이스가 급증합니다.",
  "options": [
    {
      "name": "중간 AST 파이프라인",
      "verdict": "chosen",
      "pros": ["optimizer 단계 독립", "중복 타입·순환 참조 안전"],
      "cons": ["AST 스키마 유지 비용"]
    },
    {
      "name": "직접 문자열 생성",
      "verdict": "rejected",
      "pros": ["초기 구현 단순"],
      "cons": ["복잡한 anyOf/allOf 조합에서 깨짐"]
    }
  ]
}
```

### 6. `type: "custom-svg"`
시간축 워터폴, 성능·크기 비교 차트, 메모리·버퍼 슬롯 레이아웃, 레이스 컨디션 시퀀스, UI 와이어프레임처럼 `diagram`/`code-step`보다 직접 도식이 훨씬 직관적일 때 **자동으로 채택**한다.

```json
{
  "id": "waterfall",
  "stepLabel": "병렬화",
  "type": "custom-svg",
  "theme": "paper",
  "durationSec": 4.5,
  "headline": "직렬 420ms → 병렬 160ms",
  "fileRef": "src/api/dashboard.ts:24-41",
  "summary": "의존성 없는 조회 3개를 Promise.all로 묶어 대기 시간을 62% 줄였습니다.",
  "detail": "시간 눈금 위에 Before/After 막대를 비례하게 그려 성능 개선 폭을 직관적으로 보여줍니다.",
  "svg": "<svg viewBox=\"0 0 600 300\" xmlns=\"http://www.w3.org/2000/svg\" font-family=\"ui-monospace,monospace\"><text x=\"12\" y=\"36\" font-size=\"12\" font-weight=\"700\" fill=\"#b91c1c\">BEFORE · 420ms</text><rect x=\"120\" y=\"48\" width=\"126\" height=\"20\" rx=\"5\" fill=\"#f97316\"/><rect x=\"246\" y=\"76\" width=\"147\" height=\"20\" rx=\"5\" fill=\"#ea580c\"/><text x=\"12\" y=\"152\" font-size=\"12\" font-weight=\"700\" fill=\"#0f766e\">AFTER · 160ms</text><rect x=\"120\" y=\"164\" width=\"126\" height=\"20\" rx=\"5\" fill=\"#0d9488\"/><rect x=\"120\" y=\"192\" width=\"147\" height=\"20\" rx=\"5\" fill=\"#0f766e\"/></svg>"
}
```
- `svg`는 반응형 축소를 위해 반드시 `viewBox`를 포함해야 한다 (`check.py`가 검사).
- `svg`는 `<script>`나 외부 `href="http..."`를 포함해서는 안 된다 (`check.py`가 차단).
