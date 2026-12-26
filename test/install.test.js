const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");

const {
  displayWidth,
  formatSkillBadge,
  inspectSkillStates,
  select,
  hashDir,
  loadRegistry,
  saveRegistry,
  listSkills,
} = require("../bin/install.js");

const BIN = path.resolve(__dirname, "../bin/install.js");

function makeTmpDir(prefix = "skills-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSkill(baseDir, name, content = `---\nname: ${name}\ndescription: test\n---\n# ${name}\n`) {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), content);
  return dir;
}

function withEnv(cwd, home, fn) {
  const prevCwd = process.cwd();
  const prevHome = process.env.HOME;
  process.chdir(cwd);
  process.env.HOME = home;
  try {
    return fn();
  } finally {
    process.chdir(prevCwd);
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
}

function registerCopy(base, name, dest, hash, priv = false) {
  const registry = loadRegistry(base);
  const now = new Date().toISOString();
  registry.skills.set(path.resolve(dest), {
    name,
    dir: path.resolve(dest),
    hash,
    source: priv ? "preinpost/skills-private" : "preinpost/skills",
    sourceUrl: priv ? "git@github.com:preinpost/skills-private.git" : "git@github.com:preinpost/skills.git",
    installedAt: now,
    updatedAt: now,
  });
  saveRegistry(registry);
}

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

async function runSelect(question, items, opts, keys) {
  const origStdout = process.stdout;
  const origStdin = process.stdin;

  const chunks = [];
  const fakeOut = {
    isTTY: true,
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
  };

  const fakeIn = new EventEmitter();
  fakeIn.isTTY = true;
  fakeIn.setRawMode = () => {};
  fakeIn.resume = () => {};
  fakeIn.pause = () => {};
  fakeIn.setEncoding = () => {};
  fakeIn.read = () => null;
  fakeIn.listenerCount = EventEmitter.prototype.listenerCount.bind(fakeIn);

  Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
  Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });

  try {
    const promise = select(question, items, opts);
    // Allow initial render
    await new Promise((r) => setImmediate(r));
    for (const key of keys) {
      fakeIn.emit("keypress", "", key);
      await new Promise((r) => setImmediate(r));
    }
    const result = await promise;
    return { result, output: chunks.join(""), frames: chunks };
  } finally {
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }
}

test("formatSkillBadge returns exact labels and ANSI codes", () => {
  assert.equal(formatSkillBadge("latest"), "\x1b[32m●\x1b[0m \x1b[2m최신\x1b[0m");
  assert.equal(formatSkillBadge("outdated"), "\x1b[33m↑ 업데이트\x1b[0m");
  assert.equal(formatSkillBadge("modified"), "\x1b[31m! 로컬 수정됨\x1b[0m");
  assert.equal(formatSkillBadge("missing"), "");
  assert.equal(formatSkillBadge("unknown"), "");
});

test("displayWidth handles ASCII, Hangul/CJK, emoji, ANSI, and zero-width marks", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("🔒 secret"), 9); // 2 + 1 + 6
  assert.equal(displayWidth("한글"), 4);
  assert.equal(displayWidth("\x1b[32m●\x1b[0m \x1b[2m최신\x1b[0m"), 6);
  assert.equal(displayWidth("a\u0301"), 1); // combining acute accent
  assert.equal(displayWidth("⚠\ufe0f"), 1); // variation selector 16 has width 0
});

test("inspectSkillStates classifies missing, latest, outdated, modified, and priority", (t) => {
  const tmp = makeTmpDir();
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  writeSkill(repo, "alpha-missing", "v1");
  const sLatestAll = writeSkill(repo, "beta-latest-all", "v1");
  const sLatestSome = writeSkill(repo, "gamma-latest-some", "v1");
  const sOutdated = writeSkill(repo, "delta-outdated", "v2");
  const sOutdatedMix = writeSkill(repo, "epsilon-outdated-mix", "v2");
  const sModified = writeSkill(repo, "zeta-modified", "v2");
  const sFileClash = writeSkill(repo, "eta-file-clash", "v1");
  const sLegacyMod = writeSkill(repo, "theta-legacy-mod", "v2");
  const sLegacyLatest = writeSkill(repo, "iota-legacy-latest", "v1");
  writeSkill(repo, "kappa-broken-symlink", "v1");

  const available = listSkills([{ root: repo, private: false }]);

  // beta-latest-all: installed in both global claude & agents, up to date
  for (const rel of [".claude/skills", ".agents/skills"]) {
    const dest = path.join(home, rel, "beta-latest-all");
    fs.cpSync(sLatestAll, dest, { recursive: true });
    registerCopy(home, "beta-latest-all", dest, hashDir(sLatestAll));
  }

  // gamma-latest-some: installed only in local pi, up to date
  const gammaDest = path.join(cwd, ".pi/agent/skills", "gamma-latest-some");
  fs.cpSync(sLatestSome, gammaDest, { recursive: true });
  registerCopy(cwd, "gamma-latest-some", gammaDest, hashDir(sLatestSome));

  // delta-outdated: installed in global claude with v1 matching registry v1 (source is v2)
  const oldRepo = path.join(tmp, "old-repo");
  const oldDelta = writeSkill(oldRepo, "delta-outdated", "v1");
  const deltaDest = path.join(home, ".claude/skills", "delta-outdated");
  fs.cpSync(oldDelta, deltaDest, { recursive: true });
  registerCopy(home, "delta-outdated", deltaDest, hashDir(oldDelta));

  // epsilon-outdated-mix: local is latest, global is outdated -> outdated wins
  const epsLocal = path.join(cwd, ".agents/skills", "epsilon-outdated-mix");
  fs.cpSync(sOutdatedMix, epsLocal, { recursive: true });
  registerCopy(cwd, "epsilon-outdated-mix", epsLocal, hashDir(sOutdatedMix));
  const oldEps = writeSkill(oldRepo, "epsilon-outdated-mix", "v1");
  const epsGlobal = path.join(home, ".gemini/config/skills", "epsilon-outdated-mix");
  fs.cpSync(oldEps, epsGlobal, { recursive: true });
  registerCopy(home, "epsilon-outdated-mix", epsGlobal, hashDir(oldEps));

  // zeta-modified: local is latest, global is outdated, pi is modified -> modified wins
  const zetaLocal = path.join(cwd, ".claude/skills", "zeta-modified");
  fs.cpSync(sModified, zetaLocal, { recursive: true });
  registerCopy(cwd, "zeta-modified", zetaLocal, hashDir(sModified));
  const oldZeta = writeSkill(oldRepo, "zeta-modified", "v1");
  const zetaGlobal = path.join(home, ".agents/skills", "zeta-modified");
  fs.cpSync(oldZeta, zetaGlobal, { recursive: true });
  registerCopy(home, "zeta-modified", zetaGlobal, hashDir(oldZeta));
  const zetaPi = path.join(home, ".pi/agent/skills", "zeta-modified");
  fs.cpSync(oldZeta, zetaPi, { recursive: true });
  registerCopy(home, "zeta-modified", zetaPi, hashDir(oldZeta));
  fs.writeFileSync(path.join(zetaPi, "SKILL.md"), "local-edit");

  // eta-file-clash: regular file with skill name must be ignored -> missing
  const clashDir = path.join(home, ".claude/skills");
  fs.mkdirSync(clashDir, { recursive: true });
  fs.writeFileSync(path.join(clashDir, "eta-file-clash"), "not a directory");

  // theta-legacy-mod: no registry entry, legacy .skill-meta.json hash differs from cur -> modified
  const legacyDir = path.join(home, ".claude/skills", "theta-legacy-mod");
  fs.cpSync(sLegacyMod, legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, ".skill-meta.json"), JSON.stringify({ hash: "000000000000" }));
  fs.writeFileSync(path.join(legacyDir, "SKILL.md"), "edited-legacy");

  // iota-legacy-latest: legacy meta matches source -> latest
  const legacyLatestDir = path.join(home, ".claude/skills", "iota-legacy-latest");
  fs.cpSync(sLegacyLatest, legacyLatestDir, { recursive: true });
  fs.writeFileSync(path.join(legacyLatestDir, ".skill-meta.json"), JSON.stringify({ hash: hashDir(sLegacyLatest) }));

  // kappa-broken-symlink: dangling symlink must be ignored -> missing
  fs.symlinkSync(path.join(tmp, "does-not-exist"), path.join(home, ".claude/skills", "kappa-broken-symlink"));

  // Check read-only: record mtime/content of registries before calling inspectSkillStates
  const homeRegPath = path.join(home, ".ms-skills-source.json");
  const cwdRegPath = path.join(cwd, ".ms-skills-source.json");
  const beforeHomeReg = fs.readFileSync(homeRegPath, "utf8");
  const beforeCwdReg = fs.readFileSync(cwdRegPath, "utf8");

  const states = withEnv(cwd, home, () =>
    inspectSkillStates({ global: false, explicitAgents: false, agents: ["claude", "agents"] }, available),
  );

  assert.equal(states.get("alpha-missing"), "missing");
  assert.equal(states.get("beta-latest-all"), "latest");
  assert.equal(states.get("gamma-latest-some"), "latest");
  assert.equal(states.get("delta-outdated"), "outdated");
  assert.equal(states.get("epsilon-outdated-mix"), "outdated");
  assert.equal(states.get("zeta-modified"), "modified");
  assert.equal(states.get("eta-file-clash"), "missing");
  assert.equal(states.get("theta-legacy-mod"), "modified");
  assert.equal(states.get("iota-legacy-latest"), "latest");
  assert.equal(states.get("kappa-broken-symlink"), "missing");

  // Verify zero writes occurred
  assert.equal(fs.readFileSync(homeRegPath, "utf8"), beforeHomeReg);
  assert.equal(fs.readFileSync(cwdRegPath, "utf8"), beforeCwdReg);

  // Explicit agent filter restricts inspection to specified agent/cwd only
  const piOnly = withEnv(cwd, home, () =>
    inspectSkillStates({ global: false, explicitAgents: true, agents: ["pi"] }, available),
  );
  assert.equal(piOnly.get("gamma-latest-some"), "latest");
  assert.equal(piOnly.get("beta-latest-all"), "missing");
});

test("select aligns badges, uses cyan checked circle, and keeps summary label unpadded", async () => {
  const items = [
    { label: "short", badge: formatSkillBadge("latest") },
    { label: "🔒 private-skill", badge: formatSkillBadge("outdated") },
    { label: "very-long-name", badge: formatSkillBadge("modified") },
    { label: "uninstalled", badge: formatSkillBadge("missing") },
  ];

  const { result, output, frames } = await runSelect(
    "설치할 스킬",
    items,
    { multi: true, allowEmpty: true },
    [{ name: "space" }, { name: "down" }, { name: "space" }, { name: "return" }],
  );

  assert.deepEqual(result, [0, 1]);

  // First rendered frame checks initial unselected state
  const firstFrame = frames[0];
  assert.match(firstFrame, /◯ \x1b\[36mshort\x1b\[0m/);
  assert.match(firstFrame, /\x1b\[32m●\x1b\[0m \x1b\[2m최신\x1b\[0m/);
  assert.match(firstFrame, /\x1b\[33m↑ 업데이트\x1b\[0m/);
  assert.match(firstFrame, /\x1b\[31m! 로컬 수정됨\x1b\[0m/);

  // Verify column alignment of badge starts using displayWidth
  const plainLines = stripAnsi(firstFrame).trimEnd().split("\n").slice(1);
  const badgeCol0 = displayWidth(plainLines[0].slice(0, plainLines[0].indexOf("●")));
  const badgeCol1 = displayWidth(plainLines[1].slice(0, plainLines[1].indexOf("↑")));
  const badgeCol2 = displayWidth(plainLines[2].slice(0, plainLines[2].indexOf("!")));
  assert.equal(badgeCol0, badgeCol1);
  assert.equal(badgeCol1, badgeCol2);
  // Missing badge must have no trailing spaces
  assert.equal(plainLines[3], "  ◯ uninstalled");

  // Checked circle must be cyan (\x1b[36m◉\x1b[0m), never green (\x1b[32m◉\x1b[0m)
  assert.match(output, /\x1b\[36m◉\x1b\[0m /);
  assert.doesNotMatch(output, /\x1b\[32m◉\x1b\[0m/);

  // Summary line must contain exact labels without padding spaces
  const summaryLine = stripAnsi(output.trimEnd().split("\n").at(-1));
  assert.equal(summaryLine, "✔ 설치할 스킬 short, 🔒 private-skill");
});

test("select handles 'a' toggle all, allowEmpty=false validation, and badge-free items", async () => {
  const { result, output } = await runSelect(
    "옵션",
    [
      { label: "one", hint: "first" },
      { label: "two", hint: "second" },
    ],
    { multi: true, allowEmpty: false },
    [{ name: "return" }, { name: "a" }, { name: "return" }],
  );

  assert.deepEqual(result, [0, 1]);
  assert.match(output, /하나 이상 선택하세요/);
  assert.match(output, /\x1b\[36mone\x1b\[0m \x1b\[2mfirst\x1b\[0m/);
  assert.match(output, /\x1b\[36m◉\x1b\[0m /);

  // Toggle all on then off with allowEmpty=true
  const cleared = await runSelect(
    "옵션",
    [{ label: "one" }, { label: "two" }],
    { multi: true, allowEmpty: true },
    [{ name: "a" }, { name: "a" }, { name: "return" }],
  );
  assert.deepEqual(cleared.result, []);
  assert.equal(stripAnsi(cleared.output.trimEnd().split("\n").at(-1)), "✔ 옵션 없음");
});

test("CLI smoke commands succeed", (t) => {
  const home = makeTmpDir("skills-smoke-home-");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home };

  for (const args of [["--help"], ["list"], ["-l", "--no-private"]]) {
    const opts = args[0] === "list" ? { encoding: "utf8", env } : { encoding: "utf8" };
    const r = spawnSync(process.execPath, [BIN, ...args], opts);
    assert.equal(r.status, 0, `${args.join(" ")} failed: ${r.stderr}`);
    assert.ok(r.stdout.trim().length > 0, `${args.join(" ")} produced empty stdout`);
  }
});
