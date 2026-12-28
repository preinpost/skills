#!/usr/bin/env node
// Zero-dependency skill installer: npx github:preinpost/skills [skill...] [options]
const fs = require("fs");
const os = require("os");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");
const PUBLIC_REPO = process.env.SKILLS_PUBLIC_REPO || "preinpost/skills";
const PRIVATE_REPO = process.env.SKILLS_PRIVATE_REPO || "preinpost/skills-private";
const LEGACY_META = ".skill-meta.json";
const SOURCE_FILE = ".ms-skills-source.json";
const IGNORE = /(__pycache__|\.pyc$|\.DS_Store$)/;
// 프로젝트(로컬)와 전역(~) 경로가 다른 에이전트는 { local, global } 객체로 적는다.
const TARGETS = {
  claude: ".claude/skills",
  agents: ".agents/skills",
  pi: ".pi/agent/skills",
  antigravity: { local: ".agents/skills", global: ".gemini/config/skills" },
};

function targetRel(agent, global) {
  const t = TARGETS[agent];
  return typeof t === "string" ? t : global ? t.global : t.local;
}

function allTargetRels() {
  return [...new Set(Object.values(TARGETS).flatMap((t) => (typeof t === "string" ? [t] : [t.local, t.global])))];
}

function targetDirs(base, global, agents) {
  return [...new Set(agents.map((a) => path.resolve(base, targetRel(a, global))))];
}

// update/sync/remove/list가 찾는 (base, global) 쌍. 같은 곳을 두 번 보지 않게 realpath로 중복만 거른다.
function scopes(opts) {
  const real = (p) => fs.realpathSync(p);
  if (opts.global) return [{ base: os.homedir(), global: true }];
  if (opts.explicitAgents) return [{ base: process.cwd(), global: false }];
  if (real(process.cwd()) === real(os.homedir())) return [{ base: os.homedir(), global: true }];
  return [
    { base: process.cwd(), global: false },
    { base: os.homedir(), global: true },
  ];
}

const HELP = `Usage: npx github:preinpost/skills [skill...] [options]
       npx github:preinpost/skills update [skill...] [options]
       npx github:preinpost/skills sync [skill...] [options]
       npx github:preinpost/skills add [skill|path...] [options]
       npx github:preinpost/skills remove <skill|path...> [options]
       npx github:preinpost/skills list [skill...] [options]

Commands:
  update               설치된 스킬 중 내용(hash)이 바뀐 것만 업데이트
                       (-g/-a를 안 주면 현재 디렉터리와 ~ 의 ${Object.keys(TARGETS).join("/")} 를 모두 찾음)
  sync                 설치본을 직접 고친 스킬을 원본 레포에 커밋·푸시하고
                       같은 스킬의 다른 설치 사본에도 반영 (찾는 범위는 update와 같음)
  add                  로컬에서 새로 만든(레포에 없는) 스킬을 찾아 원본 레포에 커밋·푸시하고
                       레지스트리에 등록 (찾는 범위는 update와 같음, 인자가 없으면 TUI로 고름.
                       경로를 주면 그 폴더를 바로 올림. README 목록 표에 행도 추가)
  remove               로컬 스킬 디렉터리를 지우고 레지스트리 항목도 뺌 (원본 레포는 건드리지 않음)
                       (이름이면 update와 같은 범위에서 찾고, 사본이 여럿이면 TUI로 고름.
                        경로를 주면 그 사본만 바로 지움)
  list                 이 설치기로 설치한 스킬과 위치를 표시 (찾는 범위는 update와 같음)

Options:
  -g, --global         홈 디렉터리(~)에 설치 (기본: 현재 디렉터리)
  -a, --agent <name>   설치 대상: ${Object.keys(TARGETS).join(", ")}, all (반복 가능, 기본: claude,agents)
  -l, --list           설치 가능한 스킬 목록 (설치된 목록은 list 명령)
  -f, --force          이미 있는 스킬 무조건 덮어쓰기 (로컬 수정 포함), remove에서는 로컬 수정본도 삭제
  -c, --check          update/sync/add/remove에서 바꾸지 않고 상태만 표시
  -m, --message <msg>  sync/add 커밋 메시지 (기본: "sync: <스킬들> (<호스트명>)")
  -p, --private        add에서 비공개 레포(${PRIVATE_REPO})로 올림 (기본: 공개)
  -v, --verbose        update에서 최신인 스킬도 사본별로 펼쳐 표시
  -y, --yes            TUI 없이 기본값으로 설치 (remove는 찾은 사본을 고르지 않고 모두 삭제)
      --no-private     비공개 레포(${PRIVATE_REPO})를 받지 않음
  -h, --help           도움말

설치·업데이트는 이 설치기가 관리하는 스킬의 hash·출처·설치·갱신 시각을
<base>/.ms-skills-source.json 한 파일에 기록한다(base는 전역이면 ~, 아니면 현재 디렉터리).
항목의 installedAt 은 최초 설치 시각, updatedAt 은 마지막으로 내용을 덮어쓴 시각이다.
스킬 폴더에는 메타 파일을 만들지 않으며, 예전 .skill-meta.json 은 로컬 수정 판별용으로만 읽는다.
다른 도구로 설치한 스킬은 이 파일에 나오지 않는다.

Examples:
  npx github:preinpost/skills                     # TUI 허브 (설치·업데이트·동기화·추가·삭제·목록)
  npx github:preinpost/skills -y                  # 모든 스킬을 ./.claude/skills, ./.agents/skills 에
  npx github:preinpost/skills orchestrator -g     # ~/.claude/skills, ~/.agents/skills 에
  npx github:preinpost/skills -a pi -g            # ~/.pi/agent/skills 에
  npx github:preinpost/skills -a antigravity -g   # ~/.gemini/config/skills 에 (프로젝트는 ./.agents/skills)
  npx github:preinpost/skills update              # 바뀐 스킬만 업데이트
  npx github:preinpost/skills update --check      # 업데이트할 것만 확인
  npx github:preinpost/skills sync                # 로컬에서 고친 스킬을 git에 커밋·푸시
  npx github:preinpost/skills sync --check        # 푸시할 것만 확인
  npx github:preinpost/skills add                 # 레포에 없는 로컬 스킬을 골라 커밋·푸시
  npx github:preinpost/skills add my-skill -p     # 비공개 레포로
  npx github:preinpost/skills add --check         # 올릴 수 있는 새 스킬만 확인
  npx github:preinpost/skills remove ko-article-html            # 사본이 여럿이면 골라서 삭제
  npx github:preinpost/skills remove ~/.pi/agent/skills/ko-article-html  # 그 사본만 삭제
  npx github:preinpost/skills remove ko-article-html --check    # 지울 대상만 확인
  npx github:preinpost/skills list                # 설치된 스킬 목록`;

function isExplicitRepo(repo) {
  return /^(file:\/\/|https?:\/\/|ssh:\/\/|git@|\.{1,2}[\\/])/.test(repo) || path.isAbsolute(repo);
}

// 로컬 경로나 명시적 URL이면 그대로 쓰고, owner/repo면 fetch는 HTTPS 우선, push는 SSH 우선 순서를 반환한다.
function repoUrls(repo, { preferSsh = false } = {}) {
  if (isExplicitRepo(repo)) return [repo];
  const https = `https://github.com/${repo}.git`;
  const ssh = `git@github.com:${repo}.git`;
  return preferSsh ? [ssh, https] : [https, ssh];
}

const tempDirs = new Set();
let exitHookInstalled = false;
let cursorHidden = false;

function cleanupTempDirs() {
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
  tempDirs.clear();
}

function restoreCursor() {
  if (cursorHidden && process.stdout.isTTY) {
    try {
      process.stdout.write("\x1b[?25h");
    } catch {}
    cursorHidden = false;
  }
}

function installExitHook() {
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", () => {
      restoreCursor();
      cleanupTempDirs();
    });
  }
}

function registerTempDir(dir) {
  installExitHook();
  tempDirs.add(dir);
  return dir;
}

function removeTempDir(dir) {
  tempDirs.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function runGitCloneAsync(url, dir, env, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const detached = process.platform !== "win32";
    const child = spawn("git", ["clone", "-q", "--depth", "1", url, dir], { env, stdio: "ignore", detached });
    const timer = setTimeout(() => {
      if (detached && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      } else {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      finish(false);
    }, timeoutMs);
    child.on("error", () => finish(false));
    child.on("close", (code) => finish(code === 0));
  });
}

// Shallow-clone a repo into a temp dir asynchronously. Returns null without prompting on failure.
async function fetchRepoAsync(repo, prefix = "skills-repo-") {
  const dir = registerTempDir(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  for (const url of repoUrls(repo, { preferSsh: false })) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const ok = await runGitCloneAsync(url, dir, env, 30000);
    if (ok) return dir;
  }
  removeTempDir(dir);
  return null;
}

// name -> { dir, private }. Private skills win on name clashes.
function listSkills(roots) {
  const skills = new Map();
  for (const { root, private: priv } of roots) {
    for (const d of fs.readdirSync(root, { withFileTypes: true })) {
      if (d.isDirectory() && fs.existsSync(path.join(root, d.name, "SKILL.md"))) {
        skills.set(d.name, { dir: path.join(root, d.name), private: priv });
      }
    }
  }
  return new Map([...skills].sort(([a, x], [b, y]) => x.private - y.private || a.localeCompare(b)));
}

// Content hash of a skill dir: sorted relative paths + file bytes, ignoring build junk and our meta file.
function hashDir(dir) {
  const h = crypto.createHash("sha256");
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, e.name);
      if (IGNORE.test(p) || (d === dir && e.name === LEGACY_META)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) h.update(`${path.relative(dir, p).split(path.sep).join("/")}\0`).update(fs.readFileSync(p)).update("\0");
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 12);
}

// 구버전 설치기가 스킬 폴더에 남긴 메타. 새 버전은 읽기만 하고 다시 쓰지 않는다.
// 스킬 폴더 안 파일의 상대 경로 집합 (hashDir과 같은 기준으로 무시)
function listFiles(dir) {
  const out = new Set();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (IGNORE.test(p) || (d === dir && e.name === LEGACY_META)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.add(path.relative(dir, p).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return out;
}

function readLegacyMeta(dest) {
  try {
    return JSON.parse(fs.readFileSync(path.join(dest, LEGACY_META), "utf8"));
  } catch {
    return null;
  }
}

function gitUrl(repo) {
  return isExplicitRepo(repo) ? repo : `git@github.com:${repo}.git`;
}

// 스킬 폴더에는 메타 파일을 쓰지 않는다. 레지스트리 갱신은 호출 측(installSkill)이 맡는다.
function copySkill(skill, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(skill.dir, dest, { recursive: true, filter: (src) => !IGNORE.test(src) });
}

// 홈 아래 경로를 ~로 축약한다. 레지스트리의 dir 표기에 쓴다.
function tilde(p) {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + path.sep) ? `~${p.slice(home.length)}` : p;
}

// 레지스트리에 적힌 ~ 경로를 현재 홈 기준 절대 경로로 되돌린다.
function expandTilde(p) {
  const home = os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith(`~${path.sep}`)) return path.join(home, p.slice(2));
  return p;
}

// <base>/.ms-skills-source.json 한 파일이 그 base 아래 모든 위치의 스킬을 담는다.
// base는 전역이면 홈, 프로젝트 설치면 현재 디렉터리다. `ms-` 접두사는 사용자 본인이 관리하는 파일임을 표시한다.
function loadRegistry(base) {
  const file = path.join(base, SOURCE_FILE);
  const skills = new Map();
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const entry of Array.isArray(data.skills) ? data.skills : []) {
      if (typeof entry?.dir !== "string" || typeof entry.hash !== "string") continue;
      const dir = path.resolve(expandTilde(entry.dir));
      skills.set(dir, {
        name: entry.name,
        dir,
        hash: entry.hash,
        source: entry.source,
        sourceUrl: entry.sourceUrl,
        installedAt: entry.installedAt,
        updatedAt: entry.updatedAt ?? entry.installedAt,
      });
    }
  } catch {
    // 파일이 없거나 깨졌으면 빈 레지스트리로 시작한다.
  }
  return { file, skills };
}

function putEntry(registry, name, dest, hash, skill, installedAt, updatedAt) {
  const dir = path.resolve(dest);
  const source = skill.private ? PRIVATE_REPO : PUBLIC_REPO;
  const stamp = new Date().toISOString();
  const first = installedAt || stamp;
  registry.skills.set(dir, {
    name,
    dir,
    hash,
    source,
    sourceUrl: gitUrl(source),
    installedAt: first,
    updatedAt: updatedAt || first,
  });
}

// 실행 중 메모리에서 갱신한 레지스트리를 한 번만 쓴다. --check 호출부는 이 함수를 부르지 않는다.
function saveRegistry(registry) {
  const skills = [...registry.skills.values()]
    .filter((s) => fs.existsSync(s.dir))
    .map((s) => ({
      name: s.name,
      dir: tilde(s.dir),
      hash: s.hash,
      source: s.source,
      sourceUrl: s.sourceUrl,
      installedAt: s.installedAt,
      updatedAt: s.updatedAt || s.installedAt,
    }))
    .sort((a, b) => a.dir.localeCompare(b.dir));
  // 기록할 것도 없고 기존 파일도 없으면 빈 디렉터리만 만들지 않는다.
  if (!skills.length && !fs.existsSync(registry.file)) return;
  const data = { updatedAt: new Date().toISOString() };
  // 실제 체크아웃에서 실행할 때만 repoPath를 남긴다. npx는 임시 클론이라 의미가 없다.
  if (fs.existsSync(path.join(ROOT, ".git"))) data.repoPath = ROOT;
  data.skills = skills;
  fs.mkdirSync(path.dirname(registry.file), { recursive: true });
  fs.writeFileSync(registry.file, JSON.stringify(data, null, 2) + "\n");
}

// mode: "update" (바뀐 것만, 로컬 수정은 보호) | "force" | "skip". check=true면 상태만 보고.
// 기존 hash는 레지스트리에서 읽고, 항목이 없으면 구버전 .skill-meta.json을 fallback으로 쓴다.
// 원본과 같으면 최신, 저장된 hash와 현재 hash가 다르면 로컬 수정으로 보고 건너뛴다. 그 외에는 덮어쓴다.
function installSkill(name, skill, dest, { mode, check = false, registry }) {
  const src = hashDir(skill.dir);
  const entry = registry.skills.get(path.resolve(dest));
  const legacy = entry ? null : readLegacyMeta(dest);
  const savedHash = entry?.hash ?? legacy?.hash;
  const installedAt = entry?.installedAt ?? legacy?.installedAt;
  const updatedAt = entry?.updatedAt ?? legacy?.updatedAt ?? legacy?.installedAt;
  const res = (state, extra = {}) => ({ name, skill, dest, src, state, ...extra });
  // copied=true는 내용을 실제로 복사한 경우다. 그때만 updatedAt을 now로 올린다.
  const record = (hash, copied = false) => {
    if (check) return;
    const stamp = copied ? new Date().toISOString() : null;
    putEntry(registry, name, dest, hash, skill, installedAt || stamp, stamp || updatedAt);
  };
  if (!fs.existsSync(dest)) {
    if (check) return res("missing");
    copySkill(skill, dest);
    record(src, true);
    return res("installed");
  }
  if (mode === "skip") return res("skipped");
  const cur = hashDir(dest);
  if (mode !== "force") {
    if (cur === src) {
      if (entry || legacy) record(src); // hash만 갱신하거나 구버전 meta를 레지스트리로 옮긴다
      return res("latest");
    }
    if (savedHash && savedHash !== cur) return res("modified", { cur });
  }
  const from = savedHash || cur;
  if (check) return res("outdated", { from });
  copySkill(skill, dest);
  record(src, true);
  return res("updated", { from });
}

// 설치 위치(dest)의 하네스 이름. .agents/skills 처럼 여럿이 공유하는 경로는 먼저 나온 이름을 쓴다.
function agentOf(dest) {
  const parent = path.dirname(dest);
  for (const [agent, t] of Object.entries(TARGETS)) {
    for (const rel of typeof t === "string" ? [t] : [t.local, t.global]) {
      if (parent.endsWith(path.sep + path.normalize(rel))) return agent;
    }
  }
  return "?";
}

// 표시용 경로: 현재 디렉터리 아래면 ./, 홈 아래면 ~
function shortPath(p) {
  const cwd = process.cwd();
  if (cwd !== os.homedir() && p.startsWith(cwd + path.sep)) return `.${p.slice(cwd.length)}`;
  return tilde(p);
}

// 상태별 기호·심각도·설명. 스킬 전체 상태는 사본 중 가장 심각한 것으로 정한다.
const STATES = {
  latest: { mark: "=", rank: 0 },
  skipped: { mark: "-", rank: 1, note: "이미 있음, 건너뜀" },
  installed: { mark: "✓", rank: 2, note: "설치함" },
  updated: { mark: "↑", rank: 3, note: (r) => `${r.from} → ${r.src}` },
  outdated: { mark: "↑", rank: 4, note: (r) => `${r.from} → ${r.src}, 업데이트 가능` },
  missing: { mark: "+", rank: 5, note: "미설치" },
  modified: { mark: "!", rank: 6, note: "로컬에서 수정됨" },
};

// installSkill 결과를 스킬별로 묶어 출력한다. 모든 사본이 최신이면 한 줄로 접는다(verbose면 펼침).
function report(results, { verbose = false } = {}) {
  const byName = new Map();
  for (const r of results) {
    if (!byName.has(r.name)) byName.set(r.name, []);
    byName.get(r.name).push(r);
  }
  const width = Math.max(0, ...[...byName.keys()].map((n) => n.length));
  const agentWidth = Math.max(0, ...results.map((r) => agentOf(r.dest).length));
  const hints = new Set();
  for (const [name, list] of byName) {
    const worst = list.reduce((a, b) => (STATES[b.state].rank > STATES[a.state].rank ? b : a));
    const lock = list[0].skill.private ? " 🔒" : "";
    const where = list.map((r) => agentOf(r.dest)).join(", ");
    const head = `${STATES[worst.state].mark} ${name.padEnd(width)}  ${list[0].src}  (${where})${lock}`;
    console.log(head);
    const uniform = list.every((r) => r.state === worst.state);
    if (uniform && worst.state === "latest" && !verbose) continue;
    for (const r of list) {
      const st = STATES[r.state];
      const note = typeof st.note === "function" ? st.note(r) : st.note;
      console.log(`    ${st.mark} ${agentOf(r.dest).padEnd(agentWidth)}  ${shortPath(r.dest)}${note ? `  ${note}` : ""}`);
    }
    if (list.some((r) => r.state === "modified")) hints.add(`${name}: 로컬 수정 있음 → \`sync\`로 올려 다른 사본에도 전파, 또는 \`update --force\`로 덮어쓰기`);
    if (list.some((r) => r.state === "outdated")) hints.add(`${name}: 원본이 바뀜 → \`update\``);
  }
  if (hints.size) {
    console.log();
    for (const h of hints) console.log(`→ ${h}`);
  }
}

function label(name, skill) {
  return skill.private ? `🔒 ${name}` : name;
}

function describe(skill) {
  const text = fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8");
  const m = text.match(/^description:\s*['"]?(.*?)['"]?\s*$/m);
  return m ? m[1] : "";
}

function parseArgs(argv) {
  const opts = { skills: [], agents: [], global: false, force: false, list: false, help: false, yes: false, private: true, check: false };
  if (["update", "sync", "add", "remove", "list"].includes(argv[0])) opts.command = argv.shift();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-g" || a === "--global") opts.global = true;
    else if (a === "-f" || a === "--force") opts.force = true;
    else if (a === "-l" || a === "--list") opts.list = true;
    else if (a === "-c" || a === "--check") opts.check = true;
    else if (a === "-y" || a === "--yes") opts.yes = true;
    else if (a === "-v" || a === "--verbose") opts.verbose = true;
    else if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--no-private") opts.private = false;
    else if (a === "-p" || a === "--private") opts.toPrivate = true;
    else if (a === "-m" || a === "--message") opts.message = argv[++i];
    else if (a === "-a" || a === "--agent") opts.agents.push(...String(argv[++i] || "").split(","));
    else if (a.startsWith("-")) throw new Error(`알 수 없는 옵션: ${a}`);
    else opts.skills.push(a);
  }
  opts.interactive = !opts.command && argv.length === 0 && process.stdin.isTTY && process.stdout.isTTY;
  opts.explicitAgents = opts.agents.length > 0;
  if (opts.agents.includes("all")) opts.agents = Object.keys(TARGETS);
  if (opts.agents.length === 0) opts.agents = ["claude", "agents"];
  for (const a of opts.agents) if (!TARGETS[a]) throw new Error(`알 수 없는 agent: ${a}`);
  return opts;
}

function stripAnsi(str) {
  return String(str).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

function charWidth(ch) {
  const cp = ch.codePointAt(0);
  if (
    cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x231a && cp <= 0x231b) ||
    (cp >= 0x23e9 && cp <= 0x23f3) ||
    (cp >= 0x23f8 && cp <= 0x23fa) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33bf) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

// 터미널 표시 폭 계산 (ANSI 코드 제거, 이모지·한글/CJK 전각 문자는 2칸, 결합/변이 선택자는 0칸)
function displayWidth(str) {
  let width = 0;
  for (const ch of stripAnsi(str)) {
    width += charWidth(ch);
  }
  return width;
}

function wrappedLineCount(str, cols) {
  const width = Math.max(1, cols || 80);
  let lines = 1;
  let col = 0;
  for (const ch of stripAnsi(str)) {
    const w = charWidth(ch);
    if (!w) continue;
    if (col + w > width) {
      lines += 1;
      col = w;
    } else {
      col += w;
    }
  }
  return lines;
}

function visibleWidth(str) {
  return displayWidth(str);
}

function formatSkillBadge(state) {
  if (state === "latest") return "\x1b[32m●\x1b[0m \x1b[2m최신\x1b[0m";
  if (state === "outdated") return "\x1b[33m↑ 업데이트\x1b[0m";
  if (state === "modified") return "\x1b[31m! 로컬 수정됨\x1b[0m";
  return "";
}

// 설치된 사본들의 상태를 읽기 전용으로 집계한다 (modified > outdated > latest, 사본 없음은 missing).
function inspectSkillStates(opts, available) {
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const states = new Map();
  for (const name of available.keys()) states.set(name, "missing");
  for (const { base, global } of scopes(opts)) {
    const registry = loadRegistry(base);
    for (const dir of targetDirs(base, global, agents)) {
      if (!fs.existsSync(dir)) continue;
      for (const [name, skill] of available) {
        const dest = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(dest);
        } catch {
          continue;
        }
        if (!stat.isDirectory()) continue;
        let state;
        try {
          ({ state } = installSkill(name, skill, dest, { mode: "update", check: true, registry }));
        } catch {
          continue;
        }
        const prev = states.get(name);
        if (!prev || prev === "missing" || STATES[state].rank > STATES[prev].rank) {
          states.set(name, state);
        }
      }
    }
  }
  return states;
}

const BACK = Symbol("BACK");

// Minimal arrow-key picker. multi: space toggles, enter confirms. Resolves to selected indices.
// pickCursor: multi에서 아무것도 체크하지 않고 enter를 누르면 커서가 있는 항목 하나를 고른다.
// allowBack: true이면 Backspace/Esc로 BACK 심볼을 반환하며 현재 프롬프트 영역만 지운다.
// header: 질문 줄 아래, 선택지 목록 위에 표시할 추가 안내 줄 배열.
function select(question, items, { multi = false, checked = [], allowEmpty = false, pickCursor = false, allowBack = false, cursor = 0, header = [] } = {}) {
  return new Promise((resolve) => {
    const out = process.stdout;
    const on = new Set(checked);
    let cur = Number.isInteger(cursor) ? Math.max(0, Math.min(cursor, Math.max(0, items.length - 1))) : 0;
    let lines = 0;
    let prevHasWrap = false;
    let error = "";
    const hint = (multi ? "↑↓ 이동 · space 선택 · a 전체 · enter 확인" : "↑↓ 이동 · enter 확인") + (allowBack ? " · ⌫/esc 뒤로" : "");
    const hasBadge = items.some((it) => it.badge);
    const maxLabelWidth = hasBadge ? Math.max(0, ...items.map((it) => displayWidth(it.label))) : 0;
    const hasBadgeAndHint = hasBadge && items.some((it) => it.hint);
    const maxBadgeWidth = hasBadgeAndHint ? Math.max(0, ...items.map((it) => displayWidth(it.badge || ""))) : 0;
    const render = () => {
      const rows = [`\x1b[1m? ${question}\x1b[0m \x1b[2m(${hint})\x1b[0m`, ...header];
      items.forEach((it, i) => {
        const pointer = i === cur ? "\x1b[36m❯\x1b[0m" : " ";
        const box = multi ? (on.has(i) ? "\x1b[36m◉\x1b[0m " : "◯ ") : "";
        const label = i === cur ? `\x1b[36m${it.label}\x1b[0m` : it.label;
        let badgeCol = "";
        if (hasBadge) {
          const labelPad = " ".repeat(maxLabelWidth - displayWidth(it.label));
          if (it.badge) {
            const badgePad = it.hint ? " ".repeat(maxBadgeWidth - displayWidth(it.badge)) : "";
            badgeCol = `${labelPad}  ${it.badge}${badgePad}`;
          } else if (it.hint) {
            badgeCol = `${labelPad}  ${" ".repeat(maxBadgeWidth)}`;
          }
        }
        const hintCol = it.hint ? `${hasBadge ? "  " : " "}\x1b[2m${it.hint}\x1b[0m` : "";
        rows.push(`${pointer} ${box}${label}${badgeCol}${hintCol}`);
      });
      if (error) rows.push(`\x1b[31m${error}\x1b[0m`);
      const cols = Math.max(1, out.columns || 80);
      const nextLines = out.isTTY
        ? rows.reduce((sum, r) => sum + wrappedLineCount(r, cols), 0)
        : rows.length;
      const hasWrap = out.isTTY && rows.some((r) => wrappedLineCount(r, cols) > 1);
      const prevLines = lines;
      let frame;
      if (prevLines > 0) {
        if (!hasWrap && !prevHasWrap) {
          const trailingClear = prevLines > nextLines ? "\x1b[0J" : "";
          frame = `\x1b[${prevLines}A${rows.map((r) => `\r${r}${displayWidth(r) < cols ? "\x1b[K" : ""}`).join("\n")}\n${trailingClear}`;
        } else {
          frame = `\x1b[${prevLines}A\x1b[0J${rows.join("\n")}\n`;
        }
      } else {
        const hideCursor = out.isTTY ? "\x1b[?25l" : "";
        if (out.isTTY) cursorHidden = true;
        frame = `${hideCursor}${rows.join("\n")}\n`;
      }
      out.write(out.isTTY ? `\x1b[?2026h${frame}\x1b[?2026l` : frame);
      lines = nextLines;
      prevHasWrap = hasWrap;
    };
    const cleanup = () => {
      process.stdin.off("keypress", onKey);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };
    const done = (result) => {
      cleanup();
      const shown = result.map((i) => items[i].label).join(", ") || "없음";
      const clear = lines ? `\x1b[${lines}A\x1b[0J` : "";
      const summary = `\x1b[32m✔\x1b[0m \x1b[1m${question}\x1b[0m \x1b[36m${shown}\x1b[0m\n`;
      if (out.isTTY) {
        out.write(`\x1b[?2026h${clear}${summary}\x1b[?25h\x1b[?2026l`);
        cursorHidden = false;
      } else {
        out.write(`${clear}${summary}`);
      }
      resolve(result);
    };
    const back = () => {
      cleanup();
      const clear = lines ? `\x1b[${lines}A\x1b[0J` : "";
      if (out.isTTY) {
        out.write(`\x1b[?2026h${clear}\x1b[?25h\x1b[?2026l`);
        cursorHidden = false;
      } else if (clear) {
        out.write(clear);
      }
      resolve(BACK);
    };
    const onKey = (_, key = {}) => {
      const hadError = Boolean(error);
      error = "";
      if (key.ctrl && key.name === "c") {
        process.stdin.off("keypress", onKey);
        process.stdin.setRawMode(false);
        if (out.isTTY) {
          out.write("\x1b[?25h\n");
          cursorHidden = false;
        } else {
          out.write("\n");
        }
        process.exit(130);
      }
      if (allowBack && (key.name === "backspace" || key.name === "escape")) return back();
      if (key.name === "up" || key.name === "k") cur = (cur - 1 + items.length) % items.length;
      else if (key.name === "down" || key.name === "j") cur = (cur + 1) % items.length;
      else if (multi && key.name === "space") on.has(cur) ? on.delete(cur) : on.add(cur);
      else if (multi && key.name === "a") {
        if (on.size === items.length) on.clear();
        else items.forEach((_, i) => on.add(i));
      } else if (key.name === "return") {
        if (!multi) return done([cur]);
        if (!on.size && pickCursor) return done([cur]);
        if (on.size || allowEmpty) return done([...on].sort((a, b) => a - b));
        error = "하나 이상 선택하세요";
      } else if (!hadError) {
        return;
      }
      render();
    };
    if (out.isTTY) installExitHook();
    readline.emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on("keypress", onKey);
    render();
  });
}

function input(question, { defaultValue = "", hint = "", allowBack = false } = {}) {
  return new Promise((resolve) => {
    const out = process.stdout;
    const baseSuffix = hint || (defaultValue ? `Enter: ${defaultValue}` : "");
    const suffix = allowBack ? (baseSuffix ? `${baseSuffix} · esc 뒤로` : "esc 뒤로") : baseSuffix;
    const promptText = `\x1b[1m? ${question}\x1b[0m${suffix ? ` \x1b[2m(${suffix})\x1b[0m` : ""} `;
    const rl = readline.createInterface({
      input: process.stdin,
      output: out,
      terminal: !!process.stdin.isTTY,
    });
    let finished = false;
    const onKeypress = (_, key = {}) => {
      if (!allowBack || key?.name !== "escape") return;
      if (finished) return;
      finished = true;
      const rawLine = rl.line || "";
      const rows =
        typeof rl.getCursorPos === "function"
          ? rl.getCursorPos().rows
          : Math.max(0, Math.ceil(displayWidth(promptText + rawLine) / Math.max(1, out.columns || 80)) - 1);
      cleanup();
      if (out.isTTY) {
        out.write(rows > 0 ? `\r\x1b[${rows}A\x1b[0J` : "\r\x1b[0J");
      }
      resolve(BACK);
    };
    const cleanup = () => {
      if (allowBack) process.stdin.off("keypress", onKeypress);
      rl.off("SIGINT", onSigint);
      rl.off("close", onClose);
      rl.close();
      if (typeof process.stdin.setRawMode === "function" && process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {}
      }
      if (typeof process.stdin.pause === "function") process.stdin.pause();
    };
    const writeSummary = (rawAnswer, shown) => {
      if (out.isTTY) {
        const cols = Math.max(1, out.columns || 80);
        const totalWidth = displayWidth(promptText + rawAnswer);
        const wrappedLines = Math.max(1, Math.ceil(totalWidth / cols));
        out.write(`\x1b[${wrappedLines}A\x1b[0J`);
      }
      out.write(`\x1b[32m✔\x1b[0m \x1b[1m${question}\x1b[0m \x1b[36m${shown}\x1b[0m\n`);
    };
    const onSigint = () => {
      if (finished) return;
      finished = true;
      cleanup();
      out.write("\n");
      process.exit(130);
    };
    const onClose = () => {
      if (finished) return;
      finished = true;
      const rawLine = rl.line || "";
      cleanup();
      const shown = defaultValue || hint.replace(/^Enter:\s*/, "") || "없음";
      out.write("\n");
      writeSummary(rawLine, shown);
      resolve(defaultValue);
    };
    if (allowBack) process.stdin.on("keypress", onKeypress);
    rl.on("SIGINT", onSigint);
    rl.on("close", onClose);
    rl.question(promptText, (answer) => {
      if (finished) return;
      finished = true;
      cleanup();
      const value = answer.trim() || defaultValue;
      const shown = value || hint.replace(/^Enter:\s*/, "") || "없음";
      writeSummary(answer, shown);
      resolve(value);
    });
  });
}

function summarizeCopies(copies) {
  const agents = [...new Set(copies.map((c) => agentOf(c.dest)))];
  return copies.length > 1 ? `${agents.join(", ")} (${copies.length}곳)` : `${agents[0]}  ${shortPath(copies[0].dest)}`;
}

// TUI 허브 첫 화면 배지용 요약 정보 (읽기 전용).
function inspectInteractiveSummary(opts, available) {
  const skillStates = inspectSkillStates(opts, available);
  let outdatedCount = 0;
  let modifiedCount = 0;
  for (const state of skillStates.values()) {
    if (state === "outdated") outdatedCount++;
    else if (state === "modified") modifiedCount++;
  }
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const scopeList = scopes(opts);
  const dirs = new Set(scopeList.flatMap(({ base, global }) => targetDirs(base, global, agents)));
  const installedNames = new Set();
  for (const { base } of scopeList) {
    for (const e of loadRegistry(base).skills.values()) {
      if (dirs.has(path.dirname(e.dir))) installedNames.add(e.name);
    }
  }
  const untrackedNames = new Set();
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith(".") || available.has(name)) continue;
      if (fs.existsSync(path.join(dir, name, "SKILL.md"))) untrackedNames.add(name);
    }
  }
  return {
    skillStates,
    outdatedCount,
    modifiedCount,
    installedCount: installedNames.size,
    untrackedCount: untrackedNames.size,
  };
}

// update TUI 체크리스트용으로 설치된 알려진 스킬을 이름별로 집계한다 (읽기 전용).
function collectUpdateSummary(opts, available) {
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const byName = new Map();
  for (const { base, global } of scopes(opts)) {
    const registry = loadRegistry(base);
    for (const dir of targetDirs(base, global, agents)) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!available.has(name) || (opts.skills.length && !opts.skills.includes(name))) continue;
        const skill = available.get(name);
        const dest = path.join(dir, name);
        let stat;
        try {
          stat = fs.statSync(dest);
        } catch {
          continue;
        }
        if (!stat.isDirectory()) continue;
        const res = installSkill(name, skill, dest, { mode: "update", check: true, registry });
        if (!byName.has(name)) byName.set(name, { name, skill, state: res.state, copies: [] });
        const item = byName.get(name);
        item.copies.push(res);
        if (STATES[res.state].rank > STATES[item.state].rank) item.state = res.state;
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.skill.private - b.skill.private || a.name.localeCompare(b.name));
}

function collectInstalledSummary(opts) {
  const scopeList = scopes(opts);
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const dirs = new Set(scopeList.flatMap(({ base, global }) => targetDirs(base, global, agents)));
  const byName = new Map();
  for (const { base } of scopeList) {
    for (const e of loadRegistry(base).skills.values()) {
      if (!dirs.has(path.dirname(e.dir))) continue;
      if (!byName.has(e.name)) byName.set(e.name, []);
      byName.get(e.name).push(e);
    }
  }
  const isPrivate = (name) => byName.get(name)[0].source === PRIVATE_REPO;
  return [...byName.keys()]
    .sort((a, b) => isPrivate(a) - isPrivate(b) || a.localeCompare(b))
    .map((name) => {
      const copies = byName.get(name).sort((a, b) => a.dir.localeCompare(b.dir));
      const modified = copies.some((e) => fs.existsSync(e.dir) && hashDir(e.dir) !== e.hash);
      return { name, isPrivate: isPrivate(name), copies, modified };
    });
}

// 인터랙티브 목록 화면용으로 설치된 스킬과 사본별 상태·미설치 하네스를 집계한다 (읽기 전용).
function collectInstalledDetail(opts, available = null) {
  const scopeList = scopes(opts);
  const allAgents = Object.keys(TARGETS);
  const agents = opts.explicitAgents ? opts.agents : allAgents;
  const dirs = new Set(scopeList.flatMap(({ base, global }) => targetDirs(base, global, agents)));
  const byName = new Map();
  for (const { base, global } of scopeList) {
    const registry = loadRegistry(base);
    for (const entry of registry.skills.values()) {
      if (!dirs.has(path.dirname(entry.dir)) || (opts.skills?.length && !opts.skills.includes(entry.name))) continue;
      if (!byName.has(entry.name)) byName.set(entry.name, []);
      byName.get(entry.name).push({ entry, base, global, registry });
    }
  }
  const isPrivateOf = (name) => byName.get(name)[0].entry.source === PRIVATE_REPO;
  const detailRank = { latest: 0, missing_dir: 1, outdated: 2, modified: 3 };
  return [...byName.keys()]
    .sort((a, b) => isPrivateOf(a) - isPrivateOf(b) || a.localeCompare(b))
    .map((name) => {
      const skill = available?.has(name) ? available.get(name) : null;
      const srcHash = skill ? hashDir(skill.dir) : null;
      const raw = byName.get(name).sort((a, b) => a.entry.dir.localeCompare(b.entry.dir));
      const entries = raw.map(({ entry, base, global, registry }) => {
        const dest = entry.dir;
        const missingDir = !fs.existsSync(dest);
        const curHash = missingDir ? null : hashDir(dest);
        let state;
        if (missingDir) state = "missing_dir";
        else if (curHash !== entry.hash) state = "modified";
        else if (skill && curHash !== srcHash) state = "outdated";
        else state = "latest";
        return {
          dest,
          entry,
          agent: agentOf(dest),
          base,
          global,
          updatedAt: entry.updatedAt,
          missingDir,
          curHash,
          state,
          registry,
        };
      });
      const state = entries.reduce((worst, e) => (detailRank[e.state] > detailRank[worst] ? e.state : worst), "latest");
      const badge = state === "missing_dir" ? "\x1b[33m? 폴더 없음\x1b[0m" : formatSkillBadge(state);
      const installedAgents = allAgents.filter((a) => entries.some((e) => e.agent === a));
      for (const e of entries) {
        if (!installedAgents.includes(e.agent)) installedAgents.push(e.agent);
      }
      const latestDate = entries
        .map((e) => (e.updatedAt || "").slice(0, 10))
        .filter(Boolean)
        .sort()
        .at(-1);
      const hint = latestDate ? `${installedAgents.join(", ")} · ${latestDate}` : installedAgents.join(", ");
      const missingSpots = [];
      if (skill) {
        const knownDests = new Set(entries.map((e) => path.resolve(e.dest)));
        const seenBases = new Map();
        for (const e of entries) {
          if (!seenBases.has(e.base)) seenBases.set(e.base, { base: e.base, global: e.global, registry: e.registry });
        }
        const seenDirs = new Set();
        for (const { base, global, registry } of seenBases.values()) {
          for (const dir of targetDirs(base, global, agents)) {
            if (seenDirs.has(dir)) continue;
            seenDirs.add(dir);
            const target = path.join(dir, name);
            if (!fs.existsSync(target) && !knownDests.has(path.resolve(target))) {
              missingSpots.push({ dir, base, global, registry, agent: agentOf(target) });
            }
          }
        }
      }
      return { name, isPrivate: isPrivateOf(name), skill, state, badge, hint, entries, missingSpots };
    });
}

async function runListAction(opts, available) {
  let listCursor = 0;
  let firstLoad = true;
  while (true) {
    const details = collectInstalledDetail(opts, available);
    if (!details.length) {
      console.log("설치된 스킬이 없습니다.");
      return firstLoad ? { action: "list", done: true } : BACK;
    }
    firstLoad = false;
    listCursor = Math.min(listCursor, details.length - 1);
    const picked = await select(
      "설치된 스킬 목록",
      details.map((d) => ({
        label: (d.isPrivate ? "🔒 " : "") + d.name,
        badge: d.badge,
        hint: d.hint,
      })),
      { allowBack: true, cursor: listCursor },
    );
    if (picked === BACK) return BACK;
    listCursor = picked[0];
    const item = details[listCursor];
    const header = item.entries.map((e) => {
      const statusLabel =
        e.state === "missing_dir"
          ? "폴더 없음"
          : e.state === "modified"
            ? "\x1b[31m로컬 수정됨\x1b[0m"
            : e.state === "outdated"
              ? "\x1b[33m업데이트 가능\x1b[0m"
              : e.entry.hash;
      const statusColored = e.state === "modified" || e.state === "outdated" ? `${statusLabel}\x1b[2m` : statusLabel;
      const date = (e.updatedAt || "").slice(0, 10);
      return `  \x1b[2m${tilde(e.dest)}  (${statusColored}, ${date})\x1b[0m`;
    });
    const actions = [];
    if (item.state === "outdated" && item.skill) {
      actions.push({ id: "update", label: "업데이트", hint: "원본의 최신 내용 반영" });
    }
    if (item.state === "modified" && item.skill) {
      actions.push(
        { id: "sync", label: "동기화", hint: "로컬 수정 내용을 원본 레포에 커밋·푸시" },
        { id: "force_update", label: "로컬 수정 덮어쓰기", hint: "원본 내용으로 되돌림 (--force)" },
      );
    }
    if (item.missingSpots.length > 0 && item.skill) {
      const missingAgents = [...new Set(item.missingSpots.map((s) => s.agent))].join(", ");
      actions.push({ id: "install_more", label: "다른 하네스에도 설치", hint: `${missingAgents} (${item.missingSpots.length}곳)` });
    }
    if (item.entries.some((e) => e.missingDir) && item.skill) {
      actions.push({ id: "reinstall", label: "다시 설치", hint: "사라진 폴더에 원본 다시 복사" });
    }
    actions.push(
      { id: "remove", label: "삭제", hint: "설치된 사본 제거 (로컬만)" },
      { id: "back", label: "목록으로 돌아가기" },
    );

    while (true) {
      const chosen = await select((item.isPrivate ? "🔒 " : "") + item.name, actions, { allowBack: true, header });
      if (chosen === BACK) break;
      const act = actions[chosen[0]].id;
      if (act === "back") break;

      if (act === "update") {
        update({ ...opts, skills: [item.name] }, available);
        console.log();
        break;
      }

      if (act === "force_update") {
        const confirm = await select(
          `${item.name}: 로컬 수정을 원본으로 덮어쓸까요?`,
          [
            { label: "취소", hint: "로컬 수정 유지" },
            { label: "덮어쓰기 (--force)" },
          ],
          { allowBack: true },
        );
        if (confirm === BACK || confirm[0] !== 1) continue;
        update({ ...opts, skills: [item.name], force: true }, available);
        console.log();
        break;
      }

      if (act === "sync") {
        const plan = planSync({ ...opts, skills: [item.name], force: false }, available);
        printSyncWarnings(plan);
        let force = false;
        if (plan.ready.length === 0 && plan.conflicted.length > 0) {
          const confirm = await select(
            "원본도 함께 바뀐 스킬입니다",
            [
              { label: "취소", hint: "로컬 변경 유지" },
              { label: "로컬 내용으로 덮어쓰기 (--force)", hint: "원격 변경을 무시하고 올림" },
            ],
            { allowBack: true },
          );
          if (confirm === BACK || confirm[0] !== 1) continue;
          force = true;
        } else if (plan.ready.length === 0) {
          continue;
        }
        const defaultMsg = `sync: ${item.name} (${os.hostname()})`;
        const customMsg = await input("커밋 메시지", { defaultValue: "", hint: `Enter: ${defaultMsg}`, allowBack: true });
        if (customMsg === BACK) continue;
        await sync({ ...opts, skills: [item.name], message: customMsg || undefined, force }, available);
        console.log();
        break;
      }

      if (act === "install_more") {
        const idx = await select(
          "추가 설치할 위치",
          item.missingSpots.map((s) => ({ label: s.agent, hint: tilde(s.dir) })),
          { multi: true, checked: item.missingSpots.map((_, i) => i), allowEmpty: true, allowBack: true },
        );
        if (idx === BACK) continue;
        if (!idx.length) {
          console.log("선택한 위치가 없습니다.");
          continue;
        }
        const touched = new Map();
        const results = [];
        for (const i of idx) {
          const spot = item.missingSpots[i];
          let registry = touched.get(spot.base);
          if (!registry) {
            registry = loadRegistry(spot.base);
            touched.set(spot.base, registry);
          }
          fs.mkdirSync(spot.dir, { recursive: true });
          results.push(installSkill(item.name, item.skill, path.join(spot.dir, item.name), { mode: "update", registry }));
        }
        for (const registry of touched.values()) saveRegistry(registry);
        report(results, { verbose: true });
        console.log();
        break;
      }

      if (act === "reinstall") {
        const touched = new Map();
        const results = [];
        for (const e of item.entries.filter((x) => x.missingDir)) {
          let registry = touched.get(e.base);
          if (!registry) {
            registry = loadRegistry(e.base);
            touched.set(e.base, registry);
          }
          fs.mkdirSync(path.dirname(e.dest), { recursive: true });
          results.push(installSkill(item.name, item.skill, e.dest, { mode: "force", registry }));
        }
        for (const registry of touched.values()) saveRegistry(registry);
        report(results, { verbose: true });
        console.log();
        break;
      }

      if (act === "remove") {
        const hasModified = item.entries.some((e) => e.state === "modified");
        let force = !!opts.force;
        if (!force && hasModified) {
          const confirm = await select(
            "로컬 수정된 사본이 포함되어 있습니다",
            [
              { label: "로컬 수정본은 건너뛰기", hint: "수정 안 된 사본만 삭제" },
              { label: "로컬 수정본도 강제 삭제 (--force)" },
            ],
            { allowBack: true, cursor: 0 },
          );
          if (confirm === BACK) continue;
          force = confirm[0] === 1;
        }
        const remRes = await remove({ ...opts, skills: [item.name], force }, { allowBack: true });
        if (remRes === BACK) continue;
        console.log();
        break;
      }
    }
  }
}

async function prompt(opts, available, { skillStates, allowBack = false } = {}) {
  // Public and private skills are picked in separate steps; either step may be left empty.
  const states = skillStates || inspectSkillStates(opts, available);
  const savedOpts = { skills: opts.skills, global: opts.global, agents: opts.agents, mode: opts.mode };
  const restoreOpts = () => {
    opts.skills = savedOpts.skills;
    opts.global = savedOpts.global;
    opts.agents = savedOpts.agents;
    opts.mode = savedOpts.mode;
  };
  const skillSteps = [false, true]
    .map((priv) => ({
      priv,
      names: [...available].filter(([, s]) => s.private === priv).map(([n]) => n),
    }))
    .filter((g) => g.names.length > 0);
  const skillChecked = skillSteps.map(() => []);
  const agents = Object.keys(TARGETS);
  let scopeIdx = 0;
  let agentChecked = [];
  let existsIdx = 0;

  opts.skills = [];
  let step = 0;
  while (true) {
    if (step < skillSteps.length) {
      const { priv, names } = skillSteps[step];
      const idx = await select(
        priv ? "설치할 비공개 스킬" : "설치할 공개 스킬",
        names.map((n) => ({
          label: label(n, available.get(n)),
          badge: formatSkillBadge(states.get(n) || "missing"),
        })),
        { multi: true, checked: skillChecked[step], allowEmpty: true, allowBack },
      );
      if (idx === BACK) {
        if (step === 0) {
          restoreOpts();
          return BACK;
        }
        step--;
        continue;
      }
      skillChecked[step] = idx;
      if (step === skillSteps.length - 1) {
        const picked = skillSteps.flatMap((g, i) => skillChecked[i].map((j) => g.names[j]));
        if (!picked.length) {
          console.log("선택한 스킬이 없습니다.");
          if (allowBack) {
            restoreOpts();
            return { empty: true };
          }
          process.exit(0);
        }
        opts.skills = picked;
      }
      step++;
      continue;
    }

    if (step === skillSteps.length) {
      if (!skillSteps.length) {
        console.log("선택한 스킬이 없습니다.");
        if (allowBack) {
          restoreOpts();
          return { empty: true };
        }
        process.exit(0);
      }
      const scope = await select(
        "설치 범위",
        [
          { label: "프로젝트", hint: process.cwd() },
          { label: "전역", hint: os.homedir() },
        ],
        { allowBack, cursor: scopeIdx },
      );
      if (scope === BACK) {
        step = skillSteps.length - 1;
        continue;
      }
      scopeIdx = scope[0];
      opts.global = scopeIdx === 1;
      step++;
      continue;
    }

    if (step === skillSteps.length + 1) {
      const base = opts.global ? "~" : ".";
      const idx = await select(
        "설치 위치",
        agents.map((n) => ({ label: n, hint: `${base}/${targetRel(n, opts.global)}` })),
        { multi: true, checked: agentChecked, allowBack },
      );
      if (idx === BACK) {
        step--;
        continue;
      }
      agentChecked = idx;
      opts.agents = agentChecked.map((i) => agents[i]);
      const exists = targetDirs(opts.global ? os.homedir() : process.cwd(), opts.global, opts.agents).some((dir) =>
        opts.skills.some((s) => fs.existsSync(path.join(dir, s))),
      );
      if (!exists) {
        opts.mode = savedOpts.mode;
        console.log();
        return { empty: false };
      }
      step++;
      continue;
    }

    const ow = await select(
      "이미 설치된 스킬이 있습니다",
      [
        { label: "바뀐 것만 업데이트", hint: "hash 비교, 로컬 수정은 보호" },
        { label: "덮어쓰기" },
        { label: "건너뛰기" },
      ],
      { allowBack, cursor: existsIdx },
    );
    if (ow === BACK) {
      step--;
      continue;
    }
    existsIdx = ow[0];
    opts.mode = ["update", "force", "skip"][existsIdx];
    console.log();
    return { empty: false };
  }
}

async function runInteractive(opts, available, { privateChecked = false } = {}) {
  while (true) {
    const summary = inspectInteractiveSummary(opts, available);
    const actions = [
      { key: "install", label: "설치", badge: "", hint: "공개/비공개 스킬 골라서 설치" },
      {
        key: "update",
        label: "업데이트",
        badge: summary.outdatedCount > 0 ? `\x1b[33m↑ ${summary.outdatedCount}개\x1b[0m` : "\x1b[2m최신\x1b[0m",
        hint: "설치된 스킬 중 바뀐 것만 반영",
      },
      {
        key: "sync",
        label: "동기화",
        badge: summary.modifiedCount > 0 ? `\x1b[31m! ${summary.modifiedCount}개\x1b[0m` : "",
        hint: "로컬 수정 내용을 원본 레포에 커밋·푸시",
      },
      {
        key: "add",
        label: "추가",
        badge: summary.untrackedCount > 0 ? `\x1b[32m+ ${summary.untrackedCount}개\x1b[0m` : "",
        hint: "새로 만든 로컬 스킬을 원본 레포에 올리기",
      },
      { key: "remove", label: "삭제", badge: "", hint: "설치된 스킬 제거 (로컬만)" },
      {
        key: "list",
        label: "목록",
        badge: summary.installedCount > 0 ? `\x1b[2m${summary.installedCount}개\x1b[0m` : "",
        hint: "설치된 스킬과 위치 확인",
      },
    ];

    const [actionIdx] = await select("무엇을 할까요?", actions);
    const action = actions[actionIdx].key;

    if (action === "install") {
      const res = await prompt(opts, available, { skillStates: summary.skillStates, allowBack: true });
      if (res === BACK) continue;
      if (res?.empty) return { action, done: true };
      return { action, done: false };
    }

    if (action === "update") {
      const items = collectUpdateSummary(opts, available);
      if (!items.length) {
        console.log("업데이트할 설치된 스킬이 없습니다.");
        return { action, done: true };
      }
      const outdated = items.filter((x) => x.state === "outdated");
      const modified = items.filter((x) => x.state === "modified");
      if (outdated.length) {
        if (modified.length) {
          console.log(`참고: 로컬 수정된 스킬 ${modified.length}개는 보호됩니다 (동기화 또는 --force 사용)`);
        }
        const idx = await select(
          "업데이트할 스킬",
          outdated.map((x) => ({
            label: label(x.name, x.skill),
            badge: formatSkillBadge("outdated"),
            hint: summarizeCopies(x.copies),
          })),
          { multi: true, checked: outdated.map((_, i) => i), allowEmpty: true, allowBack: true },
        );
        if (idx === BACK) continue;
        if (!idx.length) {
          console.log("선택한 스킬이 없습니다.");
          return { action, done: true };
        }
        update({ ...opts, skills: idx.map((i) => outdated[i].name) }, available);
        return { action, done: true };
      }
      if (modified.length) {
        console.log(`참고: 로컬 수정된 스킬 ${modified.length}개는 보호됩니다 (동기화 또는 --force 사용)`);
        let stage = "confirm";
        let modChoice = 0;
        let modChecked = [];
        let goBack = false;
        while (true) {
          if (stage === "confirm") {
            const res = await select(
              `업데이트할 스킬이 없습니다 (로컬 수정됨 ${modified.length}개)`,
              [
                { label: "취소", hint: "로컬 수정 유지" },
                { label: "로컬 수정 덮어쓰기", hint: "원본 내용으로 되돌림 (--force)" },
              ],
              { allowBack: true, cursor: modChoice },
            );
            if (res === BACK) {
              goBack = true;
              break;
            }
            modChoice = res[0];
            if (modChoice !== 1) return { action, done: true };
            stage = "select";
            continue;
          }
          const idx = await select(
            "원본으로 덮어쓸 스킬",
            modified.map((x) => ({
              label: label(x.name, x.skill),
              badge: formatSkillBadge("modified"),
              hint: summarizeCopies(x.copies),
            })),
            { multi: true, checked: modChecked, allowEmpty: true, allowBack: true },
          );
          if (idx === BACK) {
            stage = "confirm";
            continue;
          }
          modChecked = idx;
          if (!idx.length) {
            console.log("선택한 스킬이 없습니다.");
            return { action, done: true };
          }
          update({ ...opts, skills: idx.map((i) => modified[i].name), force: true }, available);
          return { action, done: true };
        }
        if (goBack) continue;
      }
      console.log("모든 설치된 스킬이 최신입니다.");
      return { action, done: true };
    }

    if (action === "sync") {
      const plan = planSync({ ...opts, force: false }, available);
      printSyncWarnings(plan);
      const conflictedOnly = !plan.ready.length && plan.conflicted.length > 0;
      if (!plan.ready.length && !plan.conflicted.length) {
        console.log("커밋할 로컬 수정이 없습니다.");
        return { action, done: true };
      }
      let stage = conflictedOnly ? "conflict" : "select";
      let force = false;
      let candidates = conflictedOnly ? plan.conflicted : plan.ready;
      let selectedChecked = conflictedOnly ? [] : candidates.map((_, i) => i);
      let goBack = false;
      while (true) {
        if (stage === "conflict") {
          const res = await select(
            "원본도 함께 바뀐 스킬이 있습니다",
            [
              { label: "취소", hint: "로컬 변경 유지" },
              { label: "로컬 내용으로 덮어쓰기 (--force)", hint: "원격 변경을 무시하고 올림" },
            ],
            { allowBack: true, cursor: force ? 1 : 0 },
          );
          if (res === BACK) {
            goBack = true;
            break;
          }
          if (res[0] !== 1) return { action, done: true };
          force = true;
          candidates = plan.conflicted;
          stage = "select";
          continue;
        }
        if (stage === "select") {
          const idx = await select(
            "동기화할 스킬",
            candidates.map((c) => ({
              label: label(c.name, c.skill),
              badge: formatSkillBadge("modified"),
              hint: `${shortPath(c.from.dest)}${c.others.length ? ` → +${c.others.length}곳 전파` : ""}`,
            })),
            { multi: true, checked: selectedChecked, allowEmpty: true, allowBack: true },
          );
          if (idx === BACK) {
            if (conflictedOnly) {
              stage = "conflict";
              continue;
            }
            goBack = true;
            break;
          }
          selectedChecked = idx;
          if (!idx.length) {
            console.log("선택한 스킬이 없습니다.");
            return { action, done: true };
          }
          stage = "message";
          continue;
        }
        const picked = selectedChecked.map((i) => candidates[i].name);
        const defaultMsg = `sync: ${picked.join(", ")} (${os.hostname()})`;
        const customMsg = await input("커밋 메시지", { defaultValue: "", hint: `Enter: ${defaultMsg}`, allowBack: true });
        if (customMsg === BACK) {
          stage = "select";
          continue;
        }
        await sync({ ...opts, skills: picked, message: customMsg || undefined, force }, available);
        return { action, done: true };
      }
      if (goBack) continue;
    }

    if (action === "add") {
      if (!privateChecked) {
        let goBack = false;
        while (true) {
          const res = await select(
            "비공개 레포에 접근할 수 없습니다",
            [
              { label: "취소" },
              { label: "공개 레포만 기준으로 진행", hint: PUBLIC_REPO },
            ],
            { allowBack: true },
          );
          if (res === BACK) {
            goBack = true;
            break;
          }
          if (res[0] !== 1) return { action, done: true };
          const addRes = await add({ ...opts, private: false }, available, { privateChecked: true, allowBack: true });
          if (addRes === BACK) continue;
          return { action, done: true };
        }
        if (goBack) continue;
      }
      const addRes = await add(opts, available, { privateChecked: true, allowBack: true });
      if (addRes === BACK) continue;
      return { action, done: true };
    }

    if (action === "remove") {
      const items = collectInstalledSummary(opts);
      if (!items.length) {
        console.log("지울 설치된 스킬이 없습니다.");
        return { action, done: true };
      }
      let pickedChecked = [];
      let prevPickedKey = "";
      let modChoice = 0;
      let needModConfirm = false;
      let stage = "select";
      let goBack = false;
      while (true) {
        if (stage === "select") {
          const idx = await select(
            "삭제할 스킬",
            items.map((item) => ({
              label: item.isPrivate ? `🔒 ${item.name}` : item.name,
              badge: item.modified ? formatSkillBadge("modified") : "",
              hint: summarizeCopies(item.copies.map((e) => ({ dest: e.dir }))),
            })),
            { multi: true, checked: pickedChecked, allowEmpty: true, allowBack: true },
          );
          if (idx === BACK) {
            goBack = true;
            break;
          }
          const pickedKey = idx.map((i) => items[i].name).sort().join("\0");
          if (pickedKey !== prevPickedKey) {
            modChoice = 0;
            prevPickedKey = pickedKey;
          }
          pickedChecked = idx;
          if (!idx.length) {
            console.log("선택한 스킬이 없습니다.");
            return { action, done: true };
          }
          needModConfirm = !opts.force && idx.some((i) => items[i].modified);
          stage = needModConfirm ? "confirmMod" : "run";
          continue;
        }
        if (stage === "confirmMod") {
          const res = await select(
            "로컬 수정된 사본이 포함되어 있습니다",
            [
              { label: "로컬 수정본은 건너뛰기", hint: "수정 안 된 사본만 삭제" },
              { label: "로컬 수정본도 강제 삭제 (--force)" },
            ],
            { allowBack: true, cursor: modChoice },
          );
          if (res === BACK) {
            stage = "select";
            continue;
          }
          modChoice = res[0];
          stage = "run";
          continue;
        }
        const picked = pickedChecked.map((i) => items[i].name);
        const force = !!opts.force || (needModConfirm && modChoice === 1);
        const remRes = await remove({ ...opts, skills: picked, force }, { allowBack: true });
        if (remRes === BACK) {
          stage = needModConfirm ? "confirmMod" : "select";
          continue;
        }
        return { action, done: true };
      }
      if (goBack) continue;
    }

    const listRes = await runListAction(opts, available);
    if (listRes === BACK) continue;
    return listRes;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return console.log(HELP);
  // remove는 원본 레포가 필요 없다. 레포에서 빠진 스킬도 지울 수 있게 비공개 레포도 받지 않는다.
  if (opts.command === "remove") return remove(opts);
  if (opts.command === "list") return listInstalled(opts);
  const isLocalCheckout = fs.existsSync(path.join(ROOT, ".git"));
  const offline = process.env.SKILLS_OFFLINE === "1";
  const shouldFetchPublic = (!isLocalCheckout || !!process.env.SKILLS_PUBLIC_REPO) && !offline;
  const shouldFetchPrivate = opts.private && !offline;
  const [publicFetched, privateRoot] = await Promise.all([
    shouldFetchPublic ? fetchRepoAsync(PUBLIC_REPO, "skills-public-") : null,
    shouldFetchPrivate ? fetchRepoAsync(PRIVATE_REPO, "skills-private-") : null,
  ]);
  const publicRoot = publicFetched || ROOT;
  const roots = [{ root: publicRoot, private: false }];
  if (privateRoot) roots.push({ root: privateRoot, private: true });
  const available = listSkills(roots);
  if (opts.list) {
    for (const [n, s] of available) console.log(`${label(n, s)}\n  ${describe(s).slice(0, 120)}`);
    return;
  }

  if (opts.command === "update") return update(opts, available);
  if (opts.command === "sync") return sync(opts, available);
  if (opts.command === "add") return add(opts, available, { privateChecked: !!privateRoot || !opts.private });
  if (opts.interactive && !opts.yes) {
    const res = await runInteractive(opts, available, { privateChecked: !!privateRoot || !opts.private });
    if (res.done) return;
  }
  const mode = opts.mode || (opts.force ? "force" : "update");

  const skills = opts.skills.length ? opts.skills : [...available.keys()];
  const missing = skills.filter((s) => !available.has(s));
  if (missing.length) throw new Error(`없는 스킬: ${missing.join(", ")} (목록: ${[...available.keys()].join(", ")})`);

  const base = opts.global ? os.homedir() : process.cwd();
  const registry = loadRegistry(base);
  const results = [];
  for (const dir of targetDirs(base, opts.global, opts.agents)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const skill of skills) {
      results.push(installSkill(skill, available.get(skill), path.join(dir, skill), { mode, registry }));
    }
  }
  if (!opts.check) saveRegistry(registry);
  // 설치 결과는 접지 않고 모두 펼쳐서 보여준다.
  report(results, { verbose: true });
}

// Find installed copies of known skills and refresh the ones whose hash differs from the source.
function update(opts, available) {
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const missing = opts.skills.filter((s) => !available.has(s));
  if (missing.length) throw new Error(`없는 스킬: ${missing.join(", ")}`);
  const results = [];
  for (const { base, global } of scopes(opts)) {
    const registry = loadRegistry(base);
    for (const dir of targetDirs(base, global, agents)) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!available.has(name) || (opts.skills.length && !opts.skills.includes(name))) continue;
        results.push(installSkill(name, available.get(name), path.join(dir, name), {
          mode: opts.force ? "force" : "update",
          check: opts.check,
          registry,
        }));
      }
    }
    if (!opts.check) saveRegistry(registry);
  }
  if (!results.length) return console.log("업데이트할 설치된 스킬이 없습니다.");
  report(results, { verbose: opts.verbose });
}

function git(cwd, args, opts = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", ...opts });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} 실패\n${(r.stderr || r.stdout || "").trim()}`);
  return (r.stdout || "").trim();
}

// 푸시할 수 있게 원본 레포를 임시 디렉터리에 클론한다. SSH를 먼저, 안 되면 HTTPS(gh 자격 증명)를 쓴다.
function cloneForPush(repo) {
  const dir = registerTempDir(fs.mkdtempSync(path.join(os.tmpdir(), "skills-sync-")));
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" };
  for (const url of repoUrls(repo, { preferSsh: true })) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const r = spawnSync("git", ["clone", "-q", "--depth", "1", url, dir], { env, stdio: "ignore", timeout: 60000 });
    if (r.status === 0) return dir;
  }
  removeTempDir(dir);
  throw new Error(`${repo} 를 클론할 수 없습니다 (SSH 키 또는 gh auth login 확인)`);
}

function planSync(opts, available) {
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const missing = opts.skills.filter((s) => !available.has(s));
  if (missing.length) throw new Error(`없는 스킬: ${missing.join(", ")}`);

  // name -> [{ dest, registry, entry, saved, cur }]
  const copies = new Map();
  const registries = [];
  for (const { base, global } of scopes(opts)) {
    const registry = loadRegistry(base);
    registries.push(registry);
    for (const dir of targetDirs(base, global, agents)) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        if (!available.has(name) || (opts.skills.length && !opts.skills.includes(name))) continue;
        const dest = path.join(dir, name);
        const entry = registry.skills.get(path.resolve(dest));
        const saved = entry?.hash ?? readLegacyMeta(dest)?.hash;
        if (!copies.has(name)) copies.set(name, []);
        copies.get(name).push({ dest, registry, entry, saved, cur: hashDir(dest) });
      }
    }
  }

  const ready = [];
  const diverged = [];
  const conflicted = [];
  for (const [name, list] of copies) {
    const skill = available.get(name);
    const src = hashDir(skill.dir);
    const edited = list.filter((c) => c.saved && c.cur !== c.saved && c.cur !== src);
    if (!edited.length) continue;
    const variants = new Set(edited.map((c) => c.cur));
    if (variants.size > 1) {
      diverged.push({ name, skill, edited });
      continue;
    }
    const from = edited[0];
    const others = list.filter((c) => c.cur !== from.cur);
    if (from.saved !== src && !opts.force) {
      conflicted.push({ name, skill, from, list, src, others });
      continue;
    }
    ready.push({ name, skill, from, list, src, others });
  }
  return { registries, ready, diverged, conflicted };
}

function printSyncWarnings(plan) {
  for (const { name, edited } of plan.diverged) {
    console.log(`! ${name}: 사본들이 서로 다르게 수정됨, 건너뜀`);
    for (const c of edited) console.log(`    ${agentOf(c.dest)}  ${shortPath(c.dest)}  (${c.cur})`);
  }
  for (const { name, from, src } of plan.conflicted) {
    console.log(`! ${name}: 원본도 설치 이후 바뀜 (${from.saved} → ${src}), --force로 로컬 내용으로 덮어쓰기`);
  }
}

// 설치본 중 레지스트리 hash와 현재 내용이 다른(=로컬에서 고친) 스킬을 원본 레포에 커밋·푸시한다.
// 원본도 설치 이후 바뀌었으면 양쪽 수정이므로 --force 없이는 건너뛴다.
// 푸시 직전에는 실제 클론된 최신 원격 hash와 한 번 더 비교해 stale ROOT 기준 회귀 푸시를 차단한다.
// 푸시 후에는 같은 스킬의 다른 설치 사본도 새 내용으로 맞추고 레지스트리 hash를 갱신한다.
async function sync(opts, available) {
  const plan = planSync(opts, available);
  printSyncWarnings(plan);

  // 레포별로 반영할 스킬을 모은다: repo -> [{ name, skill, from, list }]
  const plans = new Map();
  for (const { name, skill, from, list, src, others } of plan.ready) {
    // 설치본에 없는 파일은 레포에서 지워진다. 사본이 불완전한 경우가 많아 확인을 받는다.
    const local = listFiles(from.dest);
    const deleted = [...listFiles(skill.dir)].filter((f) => !local.has(f)).sort();
    if (deleted.length) {
      console.log(`! ${name}: 레포에서 파일 ${deleted.length}개가 삭제됨 (출처 ${shortPath(from.dest)}에 없음)`);
      for (const f of deleted) console.log(`    - ${f}`);
      if (opts.check) {
        console.log(`    (실제 sync 때 확인을 받음, --force면 묻지 않음)`);
      } else if (!opts.force) {
        if (!(process.stdin.isTTY && process.stdout.isTTY)) {
          console.log(`    건너뜀: 의도한 삭제면 --force로 다시 실행`);
          continue;
        }
        const [ok] = await select(`${name}: 삭제를 포함해 올릴까요?`, [
          { label: "건너뛰기", hint: "사본에 빠진 파일이 있으면 update로 먼저 받기" },
          { label: "삭제 포함해서 올리기" },
        ]);
        if (ok !== 1) continue;
      }
    }
    const repo = skill.private ? PRIVATE_REPO : PUBLIC_REPO;
    console.log(`↑ ${name}${skill.private ? " 🔒" : ""}  ${src} → ${from.cur}`);
    const w = Math.max(...[from, ...others].map((c) => agentOf(c.dest).length));
    console.log(`    출처  ${agentOf(from.dest).padEnd(w)}  ${shortPath(from.dest)}`);
    others.forEach((c, i) => console.log(`    ${i ? "    " : "전파"}  ${agentOf(c.dest).padEnd(w)}  ${shortPath(c.dest)}`));
    if (!plans.has(repo)) plans.set(repo, []);
    plans.get(repo).push({ name, skill, from, list });
  }
  if (!plans.size) return console.log("커밋할 로컬 수정이 없습니다.");
  if (opts.check) return;

  for (const [repo, items] of plans) {
    const dir = cloneForPush(repo);
    const toPush = [];
    const syncCopies = [];
    for (const item of items) {
      const { name, from } = item;
      const remoteSkillDir = path.join(dir, name);
      if (!fs.existsSync(remoteSkillDir)) {
        if (!opts.force) {
          console.log(`! ${name}: 원격 레포에서 삭제된 스킬입니다 (--force로 다시 올리기)`);
          continue;
        }
      } else {
        const remoteHash = hashDir(remoteSkillDir);
        if (from.cur === remoteHash) {
          syncCopies.push(item);
          continue;
        }
        if (from.saved !== remoteHash && !opts.force) {
          console.log(`! ${name}: 원격 레포가 설치 이후 바뀜 (${from.saved} → ${remoteHash}), --force로 로컬 내용으로 덮어쓰기`);
          continue;
        }
      }
      copySkill({ dir: from.dest }, remoteSkillDir);
      toPush.push(item);
      syncCopies.push(item);
    }

    if (toPush.length) {
      git(dir, ["add", "-A", ...toPush.map((i) => i.name)]);
      if (!git(dir, ["status", "--porcelain"])) {
        console.log(`= ${repo}: 원격과 같아 커밋할 것이 없음`);
      } else {
        const msg = opts.message || `sync: ${toPush.map((i) => i.name).join(", ")} (${os.hostname()})`;
        git(dir, ["commit", "-q", "-m", msg]);
        git(dir, ["push", "-q", "origin", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
        console.log(`✓ ${repo}: ${git(dir, ["log", "-1", "--format=%h %s"])}`);
      }
    } else if (syncCopies.length) {
      console.log(`= ${repo}: 원격과 같아 커밋할 것이 없음`);
    }

    // 푸시한 내용을 기준으로 다른 사본을 맞추고 hash를 기록한다.
    for (const { name, list } of syncCopies) {
      const pushed = { dir: path.join(dir, name), private: available.get(name).private };
      const hash = hashDir(pushed.dir);
      for (const c of list) {
        let copied = false;
        if (c.cur !== hash) {
          copySkill(pushed, c.dest);
          copied = true;
          console.log(`  → ${agentOf(c.dest)}  ${shortPath(c.dest)}`);
        }
        const stamp = new Date().toISOString();
        putEntry(c.registry, name, c.dest, hash, pushed, c.entry?.installedAt || stamp, copied ? stamp : c.entry?.updatedAt);
      }
      available.set(name, pushed);
    }
  }
  for (const registry of plan.registries) saveRegistry(registry);
}

// README 목록 표에 스킬 행을 이름순으로 끼워 넣는다. 표가 없거나 이미 있으면 그대로 둔다.
function addReadmeRow(repoDir, name, description) {
  const file = path.join(repoDir, "README.md");
  if (!fs.existsSync(file)) return false;
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const rowRe = /^\| \[`([^`]+)`\]\(\.\/[^)]+\) \|/;
  const rows = lines.map((l, i) => [l.match(rowRe)?.[1], i]).filter(([n]) => n);
  if (!rows.length || rows.some(([n]) => n === name)) return false;
  const after = rows.filter(([n]) => n.localeCompare(name) < 0).pop();
  const at = after ? after[1] + 1 : rows[0][1];
  const desc = description.replace(/\|/g, "\\|");
  lines.splice(at, 0, `| [\`${name}\`](./${name}) | ${desc} | |`);
  fs.writeFileSync(file, lines.join("\n"));
  return true;
}

// 설치 위치에 있지만 원본 레포(공개·비공개)에 없는 스킬을 레포에 새로 올리고 레지스트리에 등록한다.
// 같은 이름의 사본이 여러 위치에 있으면 내용이 모두 같을 때만 올리고, 다르면 경로로 하나를 고르게 한다.
async function add(opts, available, { privateChecked, allowBack = false }) {
  if (!privateChecked) {
    throw new Error(`비공개 레포(${PRIVATE_REPO})를 받을 수 없어 이미 있는 스킬인지 확인할 수 없습니다. 공개 레포만 기준으로 하려면 --no-private를 붙이세요`);
  }
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const registries = new Map();
  const registryOf = (base) => registries.get(base) || registries.set(base, loadRegistry(base)).get(base);
  const isSkill = (d) => fs.existsSync(path.join(d, "SKILL.md"));

  // name -> [{ dest, registry|null }]
  const found = new Map();
  const push = (name, dest, registry) => {
    if (!found.has(name)) found.set(name, []);
    if (!found.get(name).some((c) => c.dest === dest)) found.get(name).push({ dest, registry });
  };
  const names = opts.skills.filter((a) => !(a.includes("/") || a.includes(path.sep)));
  const rels = allTargetRels();
  for (const arg of opts.skills) {
    if (!(arg.includes("/") || arg.includes(path.sep))) continue;
    const dest = path.resolve(expandTilde(arg));
    if (!isSkill(dest)) throw new Error(`SKILL.md가 있는 스킬 폴더가 아닙니다: ${arg}`);
    const target = rels.find((t) => path.dirname(dest).endsWith(path.sep + path.normalize(t)));
    // 설치 위치 밖의 폴더는 레포에만 올리고 레지스트리에는 적지 않는다.
    const registry = target ? registryOf(path.dirname(dest).slice(0, -path.normalize(target).length - 1)) : null;
    push(path.basename(dest), dest, registry);
  }
  if (!opts.skills.length || names.length) {
    for (const { base, global } of scopes(opts)) for (const dir of targetDirs(base, global, agents)) {
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir).sort()) {
        const dest = path.join(dir, name);
        if (name.startsWith(".") || !isSkill(dest) || (names.length && !names.includes(name))) continue;
        push(name, dest, registryOf(base));
      }
    }
  }

  const exists = [...found.keys()].filter((n) => available.has(n));
  for (const n of exists) {
    if (opts.skills.length) console.log(`= ${n}: 이미 레포에 있음 → 고친 내용은 \`sync\``);
    found.delete(n);
  }
  const notFound = names.filter((n) => !found.has(n) && !exists.includes(n));
  if (notFound.length) throw new Error(`찾을 수 없는 스킬: ${notFound.join(", ")}`);

  const candidates = [];
  for (const [name, list] of [...found].sort(([a], [b]) => a.localeCompare(b))) {
    const variants = new Set(list.map((c) => hashDir(c.dest)));
    if (variants.size > 1) {
      console.log(`! ${name}: 사본들의 내용이 서로 달라 건너뜀, 경로로 하나를 지정하세요`);
      for (const c of list) console.log(`    ${agentOf(c.dest)}  ${shortPath(c.dest)}  (${hashDir(c.dest)})`);
      continue;
    }
    candidates.push({ name, list, hash: [...variants][0], description: describe({ dir: list[0].dest }) });
  }
  if (!candidates.length) return console.log("레포에 새로 올릴 로컬 스킬이 없습니다.");

  const show = (c) => {
    const where = c.list.map((x) => shortPath(x.dest)).join(", ");
    console.log(`+ ${c.name}  ${c.hash}  (${where})`);
  };
  if (opts.check) return candidates.forEach(show);

  // 이름·경로를 주지 않았으면 무엇을 올릴지 반드시 고르게 한다. 다른 도구로 설치한 스킬이 섞일 수 있다.
  const needSkillPick = !opts.skills.length;
  const needRepoPick = !opts.toPrivate && opts.private !== false && !opts.yes && process.stdin.isTTY && process.stdout.isTTY;
  if (needSkillPick && !(process.stdin.isTTY && process.stdout.isTTY)) {
    candidates.forEach(show);
    throw new Error("올릴 스킬 이름을 지정하세요 (예: add my-skill)");
  }
  let pickedChecked = [];
  let repoIdx = 0;
  let stage = needSkillPick ? "skill" : needRepoPick ? "repo" : "done";
  while (stage !== "done") {
    if (stage === "skill") {
      const idx = await select(
        "레포에 올릴 스킬",
        candidates.map((c) => ({ label: c.name, hint: c.description.slice(0, 60) })),
        { multi: true, checked: pickedChecked, pickCursor: true, allowBack },
      );
      if (idx === BACK) return BACK;
      pickedChecked = idx;
      stage = needRepoPick ? "repo" : "done";
      continue;
    }
    const r = await select(
      "올릴 레포",
      [
        { label: "공개", hint: PUBLIC_REPO },
        { label: "🔒 비공개", hint: PRIVATE_REPO },
      ],
      { allowBack, cursor: repoIdx },
    );
    if (r === BACK) {
      if (needSkillPick) {
        stage = "skill";
        continue;
      }
      return BACK;
    }
    repoIdx = r[0];
    stage = "done";
  }
  const picked = needSkillPick ? pickedChecked.map((i) => candidates[i]) : candidates;
  const toPrivate = opts.toPrivate ? true : needRepoPick ? repoIdx === 1 : false;
  const repo = toPrivate ? PRIVATE_REPO : PUBLIC_REPO;

  const dir = cloneForPush(repo);
  for (const c of picked) {
    if (fs.existsSync(path.join(dir, c.name))) throw new Error(`${repo}에 이미 ${c.name} 폴더가 있습니다`);
    copySkill({ dir: c.list[0].dest }, path.join(dir, c.name));
    if (addReadmeRow(dir, c.name, c.description)) console.log(`  README 목록에 ${c.name} 행 추가 (대표 요청 칸은 비어 있음)`);
  }
  git(dir, ["add", "-A"]);
  const msg = opts.message || `add: ${picked.map((c) => c.name).join(", ")} (${os.hostname()})`;
  git(dir, ["commit", "-q", "-m", msg]);
  git(dir, ["push", "-q", "origin", "HEAD"], { stdio: ["ignore", "pipe", "pipe"] });
  console.log(`✓ ${repo}: ${git(dir, ["log", "-1", "--format=%h %s"])}`);

  // 레포에 올라간 내용의 hash로 각 사본을 등록한다. 이후 update·sync 대상이 된다.
  const stamp = new Date().toISOString();
  for (const c of picked) {
    const pushed = { dir: path.join(dir, c.name), private: toPrivate };
    const hash = hashDir(pushed.dir);
    for (const x of c.list) {
      if (!x.registry) continue;
      putEntry(x.registry, c.name, x.dest, hash, pushed, stamp, stamp);
      console.log(`  등록  ${agentOf(x.dest)}  ${shortPath(x.dest)}`);
    }
  }

  // 사본이 있는 범위(base)에서 아직 이 스킬이 없는 다른 하네스 위치에도 설치할지 묻는다.
  const spots = new Map(); // targetDir -> { base, registry, names: [] }
  for (const c of picked) {
    for (const x of c.list) {
      if (!x.registry) continue;
      const base = path.dirname(x.registry.file);
      const global = base === os.homedir();
      for (const dir of targetDirs(base, global, Object.keys(TARGETS))) {
        if (fs.existsSync(path.join(dir, c.name))) continue;
        if (!spots.has(dir)) spots.set(dir, { registry: x.registry, names: [] });
        if (!spots.get(dir).names.includes(c.name)) spots.get(dir).names.push(c.name);
      }
    }
  }
  if (spots.size) {
    const dirs = [...spots.keys()];
    let chosen = [];
    if (process.stdin.isTTY && process.stdout.isTTY && !opts.yes) {
      console.log();
      const idx = await select(
        "다른 하네스에도 설치",
        dirs.map((d) => ({ label: `${agentOf(path.join(d, "x"))}  ${shortPath(d)}`, hint: spots.get(d).names.join(", ") })),
        { multi: true, checked: dirs.map((_, i) => i), allowEmpty: true },
      );
      chosen = idx.map((i) => dirs[i]);
    } else {
      console.log(`→ 다른 하네스에도 설치: npx github:preinpost/skills ${picked.map((c) => c.name).join(" ")} -g -a all`);
    }
    const results = [];
    for (const d of chosen) {
      fs.mkdirSync(d, { recursive: true });
      for (const name of spots.get(d).names) {
        const pushed = { dir: path.join(dir, name), private: toPrivate };
        results.push(installSkill(name, pushed, path.join(d, name), { mode: "update", registry: spots.get(d).registry }));
      }
    }
    if (results.length) report(results, { verbose: true });
  }
  for (const registry of registries.values()) saveRegistry(registry);
}

// 레지스트리(또는 구버전 meta)에 기록된 사본만 지운다. 다른 도구로 설치한 폴더는 건드리지 않는다.
// 로컬에서 수정된 사본은 sync 안 한 변경이 날아갈 수 있어 --force 없이는 건너뛴다.
async function remove(opts, { allowBack = false } = {}) {
  if (!opts.skills.length) throw new Error("지울 스킬 이름을 지정하세요 (예: remove ko-article-html)");
  const scopeList = scopes(opts);
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);

  // 경로 인자(/ 포함)는 그 사본 하나, 이름 인자는 찾는 범위의 모든 위치가 후보다.
  // 경로 사본의 레지스트리는 <base>/<target>/<name> 에서 base를 거꾸로 구한다.
  const candidates = [];
  const registries = new Map();
  const registryOf = (base) => registries.get(base) || registries.set(base, loadRegistry(base)).get(base);
  const rels = allTargetRels();
  for (const arg of opts.skills) {
    if (arg.includes("/") || arg.includes(path.sep)) {
      const dest = path.resolve(expandTilde(arg));
      const target = rels.find((t) => path.dirname(dest).endsWith(path.sep + path.normalize(t)));
      if (!target) throw new Error(`스킬 설치 위치가 아닙니다: ${arg} (${rels.join(", ")} 아래 경로)`);
      if (!fs.existsSync(dest)) throw new Error(`없는 경로: ${arg}`);
      candidates.push({ name: path.basename(dest), dest, registry: registryOf(path.dirname(dest).slice(0, -path.normalize(target).length - 1)) });
      continue;
    }
    for (const { base, global } of scopeList) for (const dir of targetDirs(base, global, agents)) {
      const dest = path.join(dir, arg);
      if (fs.existsSync(dest)) candidates.push({ name: arg, dest, registry: registryOf(base) });
    }
  }

  const targets = [];
  for (const { name, dest, registry } of candidates) {
    const entry = registry.skills.get(path.resolve(dest));
    const saved = entry?.hash ?? readLegacyMeta(dest)?.hash;
    if (!saved) {
      console.log(`- ${dest} (이 설치기로 설치한 기록 없음, 건너뜀)`);
      continue;
    }
    if (hashDir(dest) !== saved && !opts.force) {
      console.log(`! ${dest} (로컬에서 수정됨, sync하거나 --force로 삭제)`);
      continue;
    }
    targets.push({ name, dest, registry });
  }
  if (!targets.length) return console.log("지울 설치된 스킬이 없습니다.");
  if (opts.check) {
    for (const t of targets) console.log(`- ${t.dest} (삭제 예정)`);
    return;
  }

  // 사본이 하나면 묻지 않고 지운다. 여럿일 때만 고르게 한다.
  let picked = targets;
  if (!opts.yes && targets.length > 1) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      for (const t of targets) console.log(`- ${t.dest}`);
      throw new Error("사본이 여럿입니다. 경로로 하나를 지정하거나, 모두 지우려면 -y를 붙이세요");
    }
    const idx = await select(
      "삭제할 사본",
      targets.map((t) => ({ label: tilde(t.dest) })),
      { multi: true, pickCursor: true, allowBack },
    );
    if (idx === BACK) return BACK;
    picked = idx.map((i) => targets[i]);
  }

  for (const t of picked) {
    fs.rmSync(t.dest, { recursive: true, force: true });
    t.registry.skills.delete(path.resolve(t.dest));
    console.log(`✗ ${t.dest}`);
  }
  for (const registry of registries.values()) saveRegistry(registry);
}

// 레지스트리에 기록된 사본을 스킬 이름별로 묶어 보여준다. CLI list는 원본 레포를 받지 않으므로
// 기록된 hash와 비교한 로컬 수정·폴더 누락만 표시하고, TUI에서 available이 전달된 경우에만 업데이트 가능도 표시한다.
function listInstalled(opts, available = null) {
  const scopeList = scopes(opts);
  const agents = opts.explicitAgents ? opts.agents : Object.keys(TARGETS);
  const dirs = new Set(scopeList.flatMap(({ base, global }) => targetDirs(base, global, agents)));
  const byName = new Map();
  for (const { base } of scopeList) {
    for (const e of loadRegistry(base).skills.values()) {
      if (!dirs.has(path.dirname(e.dir)) || (opts.skills.length && !opts.skills.includes(e.name))) continue;
      if (!byName.has(e.name)) byName.set(e.name, []);
      byName.get(e.name).push(e);
    }
  }
  if (!byName.size) return console.log("설치된 스킬이 없습니다.");
  // 설치 TUI와 같이 공개 → 비공개 순, 그 안에서는 이름순.
  const isPrivate = (name) => byName.get(name)[0].source === PRIVATE_REPO;
  const names = [...byName.keys()].sort((a, b) => isPrivate(a) - isPrivate(b) || a.localeCompare(b));
  const srcHashes = new Map();
  const srcHashOf = (name) => {
    if (!srcHashes.has(name)) srcHashes.set(name, hashDir(available.get(name).dir));
    return srcHashes.get(name);
  };
  for (const [i, name] of names.entries()) {
    const list = byName.get(name);
    console.log(`${i + 1}. ${isPrivate(name) ? "🔒 " : ""}${name}`);
    for (const e of list.sort((a, b) => a.dir.localeCompare(b.dir))) {
      let state;
      if (!fs.existsSync(e.dir)) state = "폴더 없음";
      else {
        const cur = hashDir(e.dir);
        if (cur !== e.hash) state = "로컬 수정됨";
        else if (available?.has(e.name) && cur !== srcHashOf(e.name)) state = "업데이트 가능";
        else state = e.hash;
      }
      console.log(`   ${tilde(e.dir)}  (${state}, ${(e.updatedAt || "").slice(0, 10)})`);
    }
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`error: ${e.message}\n\n${HELP}`);
    process.exit(1);
  });
}

module.exports = {
  BACK,
  TARGETS,
  STATES,
  stripAnsi,
  displayWidth,
  wrappedLineCount,
  visibleWidth,
  formatSkillBadge,
  inspectSkillStates,
  inspectInteractiveSummary,
  collectUpdateSummary,
  collectInstalledDetail,
  runListAction,
  select,
  input,
  repoUrls,
  fetchRepoAsync,
  hashDir,
  loadRegistry,
  saveRegistry,
  installSkill,
  listSkills,
  parseArgs,
  scopes,
  targetDirs,
  prompt,
  planSync,
  runInteractive,
  update,
  sync,
  remove,
  listInstalled,
};
