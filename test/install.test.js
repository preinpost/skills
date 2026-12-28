const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { spawnSync } = require("node:child_process");

const {
  BACK,
  stripAnsi,
  displayWidth,
  wrappedLineCount,
  visibleWidth,
  formatSkillBadge,
  inspectSkillStates,
  inspectInteractiveSummary,
  select,
  input,
  repoUrls,
  fetchRepoAsync,
  hashDir,
  loadRegistry,
  saveRegistry,
  listSkills,
  listInstalled,
  collectInstalledDetail,
  runInteractive,
  sync,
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

async function withFakeTTY(fn, { keys = [], steps = null } = {}) {
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const origLog = console.log;
  const logs = [];
  const chunks = [];

  const fakeOut = new EventEmitter();
  fakeOut.isTTY = true;
  fakeOut.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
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
  console.log = (...args) => {
    const line = args.map(String).join(" ") + "\n";
    logs.push(line);
    chunks.push(line);
  };

  try {
    const promise = Promise.resolve().then(fn);
    promise.catch(() => {});
    await new Promise((r) => setImmediate(r));
    if (steps) {
      for (const s of steps) {
        if (typeof s === "string") {
          for (const ch of s) fakeIn.emit("data", Buffer.from(ch));
          fakeIn.emit("data", Buffer.from("\r"));
        } else {
          fakeIn.emit("keypress", "", s);
        }
        await new Promise((r) => setImmediate(r));
      }
    } else {
      for (const key of keys) {
        fakeIn.emit("keypress", "", key);
        await new Promise((r) => setImmediate(r));
      }
    }
    const result = await promise;
    return { result, output: chunks.join(""), frames: chunks, logs: logs.join("") };
  } finally {
    console.log = origLog;
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }
}

async function runSelect(question, items, opts, keys) {
  return withFakeTTY(() => select(question, items, opts), { keys });
}

function runGit(cwd, args, env = {}) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
  });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return (r.stdout || "").trim();
}

function createBareRepoWithSkills(tmp, skills) {
  const bare = path.join(tmp, "remote.git");
  const work = path.join(tmp, "remote-work");
  fs.mkdirSync(bare, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  runGit(bare, ["init", "--bare", "-b", "main"]);
  runGit(work, ["init", "-b", "main"]);
  runGit(work, ["remote", "add", "origin", bare]);
  for (const [name, content] of Object.entries(skills)) {
    writeSkill(work, name, content);
  }
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "initial"]);
  runGit(work, ["push", "-q", "-u", "origin", "main"]);
  return { bare, work };
}

function loadInstallWithEnv(overrides) {
  const modPath = require.resolve("../bin/install.js");
  const prev = {};
  for (const [k, v] of Object.entries(overrides)) {
    prev[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  delete require.cache[modPath];
  try {
    return require(modPath);
  } finally {
    delete require.cache[modPath];
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(cwd, home, extraEnv, fn) {
  const prevCwd = process.cwd();
  const prevEnv = {};
  const merged = { HOME: home, ...extraEnv };
  for (const [k, v] of Object.entries(merged)) {
    prevEnv[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  process.chdir(cwd);
  try {
    return await fn();
  } finally {
    process.chdir(prevCwd);
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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
  const summaryLine = stripAnsi(output).trimEnd().split("\n").at(-1);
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
  assert.equal(stripAnsi(cleared.output).trimEnd().split("\n").at(-1), "✔ 옵션 없음");
});

test("select aligns hints when mixed with badges and omits trailing spaces without hint", async () => {
  const items = [
    { label: "설치", badge: "", hint: "공개/비공개 스킬 골라서 설치" },
    { label: "업데이트", badge: "\x1b[33m↑ 2개\x1b[0m", hint: "설치된 스킬 중 바뀐 것만 반영" },
    { label: "동기화", badge: "\x1b[31m! 12개\x1b[0m", hint: "로컬 수정 내용을 원본 레포에 커밋·푸시" },
    { label: "배지없음", badge: "" },
    { label: "힌트없음", badge: "\x1b[2m최신\x1b[0m" },
  ];
  const { frames } = await runSelect("무엇을 할까요?", items, {}, [{ name: "return" }]);
  const plainLines = stripAnsi(frames[0]).trimEnd().split("\n").slice(1);
  const col0 = visibleWidth(plainLines[0].slice(0, plainLines[0].indexOf("공개/비공개")));
  const col1 = visibleWidth(plainLines[1].slice(0, plainLines[1].indexOf("설치된 스킬")));
  const col2 = visibleWidth(plainLines[2].slice(0, plainLines[2].indexOf("로컬 수정")));
  assert.equal(col0, col1);
  assert.equal(col1, col2);
  assert.equal(plainLines[3], "  배지없음");
  assert.equal(plainLines[4], "  힌트없음  최신");
});

test("input returns defaultValue on empty Enter and trims custom text", async () => {
  const emptyRes = await withFakeTTY(
    () => input("커밋 메시지", { defaultValue: "default-msg", hint: "Enter: default-msg" }),
    { steps: [""] },
  );
  assert.equal(emptyRes.result, "default-msg");
  assert.match(stripAnsi(emptyRes.output), /✔ 커밋 메시지 default-msg/);

  const emptyNoDefault = await withFakeTTY(
    () => input("커밋 메시지", { defaultValue: "", hint: "Enter: sync: foo (host)" }),
    { steps: [""] },
  );
  assert.equal(emptyNoDefault.result, "");
  assert.match(stripAnsi(emptyNoDefault.output), /✔ 커밋 메시지 sync: foo \(host\)/);

  const customRes = await withFakeTTY(
    () => input("커밋 메시지", { defaultValue: "", hint: "Enter: sync: foo (host)" }),
    { steps: ["  my custom msg  "] },
  );
  assert.equal(customRes.result, "my custom msg");
  assert.match(stripAnsi(customRes.output), /✔ 커밋 메시지 my custom msg/);
});

test("repoUrls preserves explicit paths/URLs and owner/repo order", () => {
  assert.deepEqual(repoUrls("/tmp/bare.git"), ["/tmp/bare.git"]);
  assert.deepEqual(repoUrls("./local-repo"), ["./local-repo"]);
  assert.deepEqual(repoUrls("file:///tmp/bare.git", { preferSsh: true }), ["file:///tmp/bare.git"]);
  assert.deepEqual(repoUrls("https://example.com/a/b.git"), ["https://example.com/a/b.git"]);
  assert.deepEqual(repoUrls("git@example.com:a/b.git"), ["git@example.com:a/b.git"]);
  assert.deepEqual(repoUrls("owner/repo"), [
    "https://github.com/owner/repo.git",
    "git@github.com:owner/repo.git",
  ]);
  assert.deepEqual(repoUrls("owner/repo", { preferSsh: true }), [
    "git@github.com:owner/repo.git",
    "https://github.com/owner/repo.git",
  ]);
});

test("runInteractive renders 6 actions with status badges and handles update, list, remove", async (t) => {
  const tmp = makeTmpDir("skills-tui-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const oldRepo = path.join(tmp, "old-repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  writeSkill(repo, "alpha-outdated", "v2");
  const sMod = writeSkill(repo, "beta-modified", "v1");
  const sLat = writeSkill(repo, "gamma-latest", "v1");
  const oldAlpha = writeSkill(oldRepo, "alpha-outdated", "v1");

  // alpha-outdated installed globally in claude (v1, source is v2)
  const alphaDest = path.join(home, ".claude/skills", "alpha-outdated");
  fs.cpSync(oldAlpha, alphaDest, { recursive: true });
  registerCopy(home, "alpha-outdated", alphaDest, hashDir(oldAlpha));

  // beta-modified installed globally in claude and edited locally
  const betaDest = path.join(home, ".claude/skills", "beta-modified");
  fs.cpSync(sMod, betaDest, { recursive: true });
  registerCopy(home, "beta-modified", betaDest, hashDir(sMod));
  fs.writeFileSync(path.join(betaDest, "SKILL.md"), "local-edit");

  // gamma-latest installed globally in claude and up to date
  const gammaDest = path.join(home, ".claude/skills", "gamma-latest");
  fs.cpSync(sLat, gammaDest, { recursive: true });
  registerCopy(home, "gamma-latest", gammaDest, hashDir(sLat));

  // untracked local skill in home pi
  writeSkill(path.join(home, ".pi/agent/skills"), "local-new", "new");

  const available = listSkills([{ root: repo, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(cwd, home, {}, async () => {
    const summary = inspectInteractiveSummary(opts, available);
    assert.equal(summary.outdatedCount, 1);
    assert.equal(summary.modifiedCount, 1);
    assert.equal(summary.installedCount, 3);
    assert.equal(summary.untrackedCount, 1);

    // 1) Update branch: menu shows 6 actions + badges, then down->enter enters update checklist (default all checked), enter updates alpha only
    const upd = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [{ name: "down" }, { name: "return" }, { name: "return" }],
    });
    const firstMenu = stripAnsi(upd.frames[0]);
    for (const label of ["설치", "업데이트", "동기화", "추가", "삭제", "목록"]) {
      assert.ok(firstMenu.includes(label), `menu missing ${label}: ${firstMenu}`);
    }
    assert.match(firstMenu, /업데이트\s+↑ 1개/);
    assert.match(firstMenu, /동기화\s+! 1개/);
    assert.match(firstMenu, /추가\s+\+ 1개/);
    assert.match(firstMenu, /목록\s+3개/);
    assert.match(upd.logs, /로컬 수정된 스킬 1개는 보호됩니다/);
    assert.equal(fs.readFileSync(path.join(alphaDest, "SKILL.md"), "utf8"), "v2");
    assert.equal(fs.readFileSync(path.join(betaDest, "SKILL.md"), "utf8"), "local-edit");

    // 2) List branch: with available enters interactive list, shows badges & detail header, CLI list (available=null) shows hash only
    const oldAlpha2 = writeSkill(oldRepo, "alpha-outdated", "v1");
    fs.cpSync(oldAlpha2, alphaDest, { recursive: true });
    registerCopy(home, "alpha-outdated", alphaDest, hashDir(oldAlpha2));
    const listTui = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "return" }, // 목록
        { name: "return" }, // alpha-outdated 상세
        { name: "backspace" }, // 목록으로
        { name: "backspace" }, // 메인 허브로
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "return" }, // remove
        { name: "return" }, // 선택 없음으로 종료
      ],
    });
    const listPlain = stripAnsi(listTui.output);
    assert.match(listPlain, /alpha-outdated\s+↑ 업데이트/);
    assert.match(listPlain, /beta-modified\s+! 로컬 수정됨/);
    assert.match(listPlain, /alpha-outdated[\s\S]*업데이트 가능/);

    const listCli = await withFakeTTY(() => listInstalled({ ...opts }), {});
    assert.doesNotMatch(listCli.logs, /업데이트 가능/);
    assert.match(listCli.logs, new RegExp(`alpha-outdated[\\s\\S]*${hashDir(oldAlpha2)}`));

    // 3) Remove branch: select gamma-latest (index 2) and delete it
    const rem = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "down" },
        { name: "return" },
        { name: "down" },
        { name: "down" },
        { name: "space" },
        { name: "return" },
      ],
    });
    assert.equal(fs.existsSync(gammaDest), false);
    assert.equal(loadRegistry(home).skills.has(path.resolve(gammaDest)), false);
    assert.match(rem.logs, /gamma-latest/);
    assert.equal(fs.existsSync(betaDest), true);
  });
});

test("runInteractive sync branch pushes with default and custom commit messages", async (t) => {
  const tmp = makeTmpDir("skills-tui-sync-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, {
    "sync-a": "v1",
    "sync-b": "v1",
  });
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const destA = path.join(home, ".claude/skills", "sync-a");
  const destACopy = path.join(home, ".agents/skills", "sync-a");
  const destB = path.join(home, ".claude/skills", "sync-b");
  fs.cpSync(path.join(work, "sync-a"), destA, { recursive: true });
  fs.cpSync(path.join(work, "sync-a"), destACopy, { recursive: true });
  fs.cpSync(path.join(work, "sync-b"), destB, { recursive: true });
  const hashA1 = hashDir(destA);
  const hashB1 = hashDir(destB);
  registerCopy(home, "sync-a", destA, hashA1);
  registerCopy(home, "sync-a", destACopy, hashA1);
  registerCopy(home, "sync-b", destB, hashB1);

  fs.writeFileSync(path.join(destA, "SKILL.md"), "v2-a");
  fs.writeFileSync(path.join(destB, "SKILL.md"), "v2-b");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare });
  const available = mod.listSkills([{ root: work, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // First: select sync-a only (uncheck sync-b), press Enter for default commit message
      await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" },
          { name: "down" },
          { name: "return" },
          { name: "down" },
          { name: "space" },
          { name: "return" },
          "",
        ],
      });
      assert.equal(fs.readFileSync(path.join(destACopy, "SKILL.md"), "utf8"), "v2-a");
      assert.equal(loadRegistry(home).skills.get(path.resolve(destA)).hash, hashDir(destA));
      assert.equal(loadRegistry(home).skills.get(path.resolve(destACopy)).hash, hashDir(destA));
      const log1 = runGit(bare, ["log", "-1", "--format=%s"]);
      assert.match(log1, /^sync: sync-a \(.+\)$/);

      // Second: sync-b with custom commit message
      await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [{ name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, "custom: sync-b"],
      });
      const log2 = runGit(bare, ["log", "-1", "--format=%s"]);
      assert.equal(log2, "custom: sync-b");
    },
  );
});

test("sync blocks overwrite on stale ROOT conflict without --force and allows with --force", async (t) => {
  const tmp = makeTmpDir("skills-stale-sync-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "my-skill": "v1" });
  const staleRoot = path.join(tmp, "stale-root");
  fs.cpSync(path.join(work, "my-skill"), path.join(staleRoot, "my-skill"), { recursive: true });

  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const dest = path.join(home, ".claude/skills", "my-skill");
  fs.cpSync(path.join(work, "my-skill"), dest, { recursive: true });
  const v1Hash = hashDir(dest);
  registerCopy(home, "my-skill", dest, v1Hash);

  // Advance remote ahead of staleRoot
  fs.writeFileSync(path.join(work, "my-skill", "SKILL.md"), "v2-remote");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "remote v2"]);
  runGit(work, ["push", "-q", "origin", "main"]);
  const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

  // Local edit on top of v1
  fs.writeFileSync(path.join(dest, "SKILL.md"), "v2-local");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare });
  const staleAvailable = mod.listSkills([{ root: staleRoot, private: false }]);

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // Without --force: must detect remote conflict and NOT push
      const blocked = await withFakeTTY(
        () =>
          mod.sync(
            { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
            staleAvailable,
          ),
        {},
      );
      assert.match(blocked.logs, /원격 레포가 설치 이후 바뀜/);
      assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);

      // With --force: overwrites remote
      await withFakeTTY(
        () =>
          mod.sync(
            { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: true, message: "force override" },
            staleAvailable,
          ),
        {},
      );
      assert.notEqual(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(runGit(bare, ["show", "HEAD:my-skill/SKILL.md"]), "v2-local");
    },
  );
});

test("sync skips unexpected deletion on remote in non-TTY without --force", async (t) => {
  const tmp = makeTmpDir("skills-del-sync-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "del-skill": "v1" });
  fs.writeFileSync(path.join(work, "del-skill", "extra.txt"), "important");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "add extra"]);
  runGit(work, ["push", "-q", "origin", "main"]);
  const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

  // Stale root does NOT have extra.txt, so initial scan won't see it
  const staleRoot = path.join(tmp, "stale-root");
  writeSkill(staleRoot, "del-skill", "v1");

  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Installed copy matches remote (has extra.txt), then user edits SKILL.md and deletes extra.txt
  const dest = path.join(home, ".claude/skills", "del-skill");
  fs.cpSync(path.join(work, "del-skill"), dest, { recursive: true });
  registerCopy(home, "del-skill", dest, hashDir(dest));
  fs.writeFileSync(path.join(dest, "SKILL.md"), "v2");
  fs.unlinkSync(path.join(dest, "extra.txt"));

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare });
  const freshAvailable = mod.listSkills([{ root: work, private: false }]);
  const staleAvailable = mod.listSkills([{ root: staleRoot, private: false }]);

  // Simulate non-TTY stdout/stdin
  const origOut = process.stdout;
  const origIn = process.stdin;
  const origLog = console.log;
  const logs = [];
  Object.defineProperty(process, "stdout", { value: { isTTY: false, write: () => true }, configurable: true });
  Object.defineProperty(process, "stdin", { value: { isTTY: false }, configurable: true });
  console.log = (...args) => logs.push(args.join(" "));
  try {
    await withEnvAsync(cwd, home, {}, async () => {
      // Case 1: fresh available detects deleted extra.txt and skips in non-TTY without --force
      await mod.sync(
        { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
        freshAvailable,
      );
      // Case 2: stale root (missing extra.txt) also blocks because saved !== src
      await mod.sync(
        { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
        staleAvailable,
      );
    });
  } finally {
    console.log = origLog;
    Object.defineProperty(process, "stdout", { value: origOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: origIn, configurable: true });
  }
  const joined = logs.join("\n");
  assert.match(joined, /레포에서 파일 1개가 삭제됨/);
  assert.match(joined, /extra\.txt/);
  assert.match(joined, /건너뜀: 의도한 삭제면 --force로 다시 실행/);
  assert.match(joined, /원본도 설치 이후 바뀜/);
  assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
});

test("npx mode fetches remote SKILLS_PUBLIC_REPO and falls back to bundled ROOT when unreachable", async (t) => {
  const tmp = makeTmpDir("skills-npx-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare } = createBareRepoWithSkills(tmp, {
    "remote-only": "---\nname: remote-only\ndescription: from remote\n---\n# remote\n",
  });

  // Simulate npx cache directory (no .git directory)
  const fakePkg = path.join(tmp, "npx-pkg");
  fs.mkdirSync(path.join(fakePkg, "bin"), { recursive: true });
  fs.copyFileSync(BIN, path.join(fakePkg, "bin/install.js"));
  writeSkill(fakePkg, "bundled-only", "---\nname: bundled-only\ndescription: from bundle\n---\n# bundle\n");
  const fakeBin = path.join(fakePkg, "bin/install.js");
  const home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });

  // 1) Reachable SKILLS_PUBLIC_REPO -> shows remote-only
  const ok = spawnSync(process.execPath, [fakeBin, "-l", "--no-private"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, SKILLS_PUBLIC_REPO: bare },
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /remote-only/);
  assert.doesNotMatch(ok.stdout, /bundled-only/);

  // 2) Unreachable SKILLS_PUBLIC_REPO -> falls back to bundled ROOT without crashing
  const fallback = spawnSync(process.execPath, [fakeBin, "-l", "--no-private"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, SKILLS_PUBLIC_REPO: path.join(tmp, "does-not-exist-repo") },
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /bundled-only/);

  // 3) fetchRepoAsync returns null for missing repo
  const fetchedNull = await fetchRepoAsync(path.join(tmp, "does-not-exist-repo"), "skills-test-");
  assert.equal(fetchedNull, null);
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

test("sync blocks skill deleted from remote repo without --force and recreates with --force", async (t) => {
  const tmp = makeTmpDir("skills-remote-del-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "gone-skill": "v1" });
  const staleRoot = path.join(tmp, "stale-root");
  fs.cpSync(path.join(work, "gone-skill"), path.join(staleRoot, "gone-skill"), { recursive: true });

  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const dest = path.join(home, ".claude/skills", "gone-skill");
  const destCopy = path.join(home, ".agents/skills", "gone-skill");
  fs.cpSync(path.join(work, "gone-skill"), dest, { recursive: true });
  fs.cpSync(path.join(work, "gone-skill"), destCopy, { recursive: true });
  const v1Hash = hashDir(dest);
  registerCopy(home, "gone-skill", dest, v1Hash);
  registerCopy(home, "gone-skill", destCopy, v1Hash);

  // Delete skill folder completely on remote
  fs.rmSync(path.join(work, "gone-skill"), { recursive: true, force: true });
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "delete gone-skill"]);
  runGit(work, ["push", "-q", "origin", "main"]);
  const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

  // Local edit on top of v1
  fs.writeFileSync(path.join(dest, "SKILL.md"), "v2-local");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare });
  const staleAvailable = mod.listSkills([{ root: staleRoot, private: false }]);

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // Without --force: must warn and NOT recreate/push/propagate
      const blocked = await withFakeTTY(
        () =>
          mod.sync(
            { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
            staleAvailable,
          ),
        {},
      );
      assert.match(blocked.logs, /원격 레포에서 삭제된 스킬입니다/);
      assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(fs.readFileSync(path.join(destCopy, "SKILL.md"), "utf8"), "v1");

      // With --force: recreates, pushes, and propagates
      await withFakeTTY(
        () =>
          mod.sync(
            { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: true, message: "recreate gone-skill" },
            staleAvailable,
          ),
        {},
      );
      assert.notEqual(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(runGit(bare, ["show", "HEAD:gone-skill/SKILL.md"]), "v2-local");
      assert.equal(fs.readFileSync(path.join(destCopy, "SKILL.md"), "utf8"), "v2-local");
    },
  );
});

test("sync handles partial conflict (commits only clean skill) and propagates without empty commit when cur === remoteHash", async (t) => {
  const tmp = makeTmpDir("skills-partial-sync-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, {
    "skill-a": "v1-a",
    "skill-b": "v1-b",
    "skill-c": "v1-c",
  });
  const staleRoot = path.join(tmp, "stale-root");
  for (const name of ["skill-a", "skill-b", "skill-c"]) {
    fs.cpSync(path.join(work, name), path.join(staleRoot, name), { recursive: true });
  }

  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const destA = path.join(home, ".claude/skills", "skill-a");
  const destB = path.join(home, ".claude/skills", "skill-b");
  const destBCopy = path.join(home, ".agents/skills", "skill-b");
  const destC = path.join(home, ".claude/skills", "skill-c");
  const destCCopy = path.join(home, ".agents/skills", "skill-c");
  fs.cpSync(path.join(work, "skill-a"), destA, { recursive: true });
  fs.cpSync(path.join(work, "skill-b"), destB, { recursive: true });
  fs.cpSync(path.join(work, "skill-b"), destBCopy, { recursive: true });
  fs.cpSync(path.join(work, "skill-c"), destC, { recursive: true });
  fs.cpSync(path.join(work, "skill-c"), destCCopy, { recursive: true });
  registerCopy(home, "skill-a", destA, hashDir(destA));
  registerCopy(home, "skill-b", destB, hashDir(destB));
  registerCopy(home, "skill-b", destBCopy, hashDir(destBCopy));
  registerCopy(home, "skill-c", destC, hashDir(destC));
  registerCopy(home, "skill-c", destCCopy, hashDir(destCCopy));

  // Remote advances skill-a (conflict) and skill-c (matches local edit)
  fs.writeFileSync(path.join(work, "skill-a", "SKILL.md"), "v2-remote-a");
  fs.writeFileSync(path.join(work, "skill-c", "SKILL.md"), "v2-same-c");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "remote advance"]);
  runGit(work, ["push", "-q", "origin", "main"]);

  // Local edits
  fs.writeFileSync(path.join(destA, "SKILL.md"), "v2-local-a");
  fs.writeFileSync(path.join(destB, "SKILL.md"), "v2-local-b");
  fs.writeFileSync(path.join(destC, "SKILL.md"), "v2-same-c");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare });
  const staleAvailable = mod.listSkills([{ root: staleRoot, private: false }]);

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // 1) Partial conflict: skill-a blocked, skill-b committed and propagated
      const res1 = await withFakeTTY(
        () =>
          mod.sync(
            { skills: ["skill-a", "skill-b"], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
            staleAvailable,
          ),
        {},
      );
      assert.match(res1.logs, /skill-a: 원격 레포가 설치 이후 바뀜/);
      assert.equal(runGit(bare, ["show", "HEAD:skill-a/SKILL.md"]), "v2-remote-a");
      assert.equal(runGit(bare, ["show", "HEAD:skill-b/SKILL.md"]), "v2-local-b");
      assert.equal(fs.readFileSync(path.join(destBCopy, "SKILL.md"), "utf8"), "v2-local-b");

      // 2) cur === remoteHash: no empty commit, propagates to other copy
      const headBeforeC = runGit(bare, ["rev-parse", "HEAD"]);
      const res2 = await withFakeTTY(
        () =>
          mod.sync(
            { skills: ["skill-c"], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, check: false },
            staleAvailable,
          ),
        {},
      );
      assert.match(res2.logs, /원격과 같아 커밋할 것이 없음/);
      assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBeforeC);
      assert.equal(fs.readFileSync(path.join(destCCopy, "SKILL.md"), "utf8"), "v2-same-c");
      assert.equal(loadRegistry(home).skills.get(path.resolve(destCCopy)).hash, hashDir(destC));
    },
  );
});

test("fetchRepoAsync does not leak exit listeners across repeated failures", async (t) => {
  const tmp = makeTmpDir("skills-listener-leak-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const missingRepo = path.join(tmp, "definitely-missing-repo");

  const before = process.listenerCount("exit");
  for (let i = 0; i < 12; i++) {
    const res = await fetchRepoAsync(missingRepo, "skills-leak-test-");
    assert.equal(res, null);
  }
  const after = process.listenerCount("exit");
  assert.ok(after - before <= 1, `expected exit listener growth <= 1, got ${after - before} (${before} -> ${after})`);
});

test("SKILLS_OFFLINE=1 uses bundled ROOT without fetching remote in non-git package", (t) => {
  const tmp = makeTmpDir("skills-offline-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare } = createBareRepoWithSkills(tmp, {
    "remote-only": "---\nname: remote-only\ndescription: from remote\n---\n# remote\n",
  });

  const fakePkg = path.join(tmp, "npx-pkg");
  fs.mkdirSync(path.join(fakePkg, "bin"), { recursive: true });
  fs.copyFileSync(BIN, path.join(fakePkg, "bin/install.js"));
  writeSkill(fakePkg, "bundled-only", "---\nname: bundled-only\ndescription: from bundle\n---\n# bundle\n");
  const fakeBin = path.join(fakePkg, "bin/install.js");
  const home = path.join(tmp, "home");
  fs.mkdirSync(home, { recursive: true });

  const r = spawnSync(process.execPath, [fakeBin, "-l"], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      SKILLS_OFFLINE: "1",
      SKILLS_PUBLIC_REPO: bare,
      SKILLS_PRIVATE_REPO: bare,
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /bundled-only/);
  assert.doesNotMatch(r.stdout, /remote-only/);
});

test("input clears wrapped lines using terminal width and prints summary on EOF", async () => {
  // 1) Long wrapped input with columns=40
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const chunks = [];
  const fakeOut = new EventEmitter();
  fakeOut.isTTY = true;
  fakeOut.columns = 40;
  fakeOut.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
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
    const longAnswer = "a".repeat(60);
    const p = input("커밋 메시지", { defaultValue: "def", hint: "Enter: def" });
    await new Promise((r) => setImmediate(r));
    for (const ch of longAnswer) fakeIn.emit("data", Buffer.from(ch));
    fakeIn.emit("data", Buffer.from("\r"));
    const val = await p;
    assert.equal(val, longAnswer);
    const output = chunks.join("");
    const promptPlain = "? 커밋 메시지 (Enter: def) ";
    const expectedLines = Math.max(1, Math.ceil(displayWidth(promptPlain + longAnswer) / 40));
    assert.ok(expectedLines > 1, "test input must wrap across multiple lines");
    assert.ok(
      output.includes(`\x1b[${expectedLines}A\x1b[0J`),
      `expected clear sequence for ${expectedLines} wrapped lines, got ${JSON.stringify(output)}`,
    );
    assert.match(stripAnsi(output), new RegExp(`✔ 커밋 메시지 ${longAnswer}`));
  } finally {
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }

  // 2) EOF (Ctrl+D / rl close) resolves to defaultValue and prints summary line
  const eofChunks = [];
  fakeOut.columns = 80;
  fakeOut.write = (chunk) => {
    eofChunks.push(String(chunk));
    return true;
  };
  Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
  Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
  try {
    const p = input("커밋 메시지", { defaultValue: "fallback-msg", hint: "Enter: fallback-msg" });
    await new Promise((r) => setImmediate(r));
    fakeIn.emit("keypress", "\x04", { ctrl: true, name: "d" });
    const val = await p;
    assert.equal(val, "fallback-msg");
    const out = eofChunks.join("");
    assert.match(stripAnsi(out), /✔ 커밋 메시지 fallback-msg/);
    assert.match(out, /\x1b\[1A\x1b\[0J/);
  } finally {
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }
});

test("select supports allowBack with backspace and escape and ignores them when false", async () => {
  const items = [{ label: "a" }, { label: "b" }];

  // 1) allowBack=true: backspace returns BACK, shows hint, does not print checkmark
  const bs = await runSelect("메뉴", items, { allowBack: true }, [{ name: "backspace" }]);
  assert.equal(bs.result, BACK);
  assert.match(stripAnsi(bs.frames[0]), /⌫\/esc 뒤로/);
  assert.doesNotMatch(bs.output, /✔/);

  // 2) allowBack=true: escape returns BACK on multi checklist without checkmark
  const esc = await runSelect("체크", items, { multi: true, allowBack: true }, [{ name: "space" }, { name: "escape" }]);
  assert.equal(esc.result, BACK);
  assert.match(stripAnsi(esc.frames[0]), /⌫\/esc 뒤로/);
  assert.doesNotMatch(esc.output, /✔/);

  // 3) allowBack=false (default): backspace & escape are ignored, no back hint
  const ignored = await runSelect("고정", items, {}, [{ name: "backspace" }, { name: "escape" }, { name: "down" }, { name: "return" }]);
  assert.deepEqual(ignored.result, [1]);
  assert.doesNotMatch(stripAnsi(ignored.frames[0]), /뒤로/);
  assert.match(stripAnsi(ignored.output), /✔ 고정 b/);
});

test("input supports Esc back without leaking keypress listeners and keeps Backspace editing", async () => {
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const createFakeIO = (columns = 80) => {
    const chunks = [];
    const fakeOut = new EventEmitter();
    fakeOut.isTTY = true;
    fakeOut.columns = columns;
    fakeOut.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    const fakeIn = new EventEmitter();
    fakeIn.isTTY = true;
    fakeIn.setRawMode = () => {};
    fakeIn.resume = () => {};
    fakeIn.pause = () => {};
    fakeIn.setEncoding = () => {};
    fakeIn.read = () => null;
    fakeIn.listenerCount = EventEmitter.prototype.listenerCount.bind(fakeIn);
    return { fakeOut, fakeIn, chunks };
  };

  // 1) Esc returns BACK, clears single line without checkmark, cleans up keypress listener
  {
    const { fakeOut, fakeIn, chunks } = createFakeIO(80);
    Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
    try {
      const before = fakeIn.listenerCount("keypress");
      const p = input("커밋 메시지", { defaultValue: "", hint: "Enter: def", allowBack: true });
      await new Promise((r) => setImmediate(r));
      for (const ch of "ab") fakeIn.emit("data", Buffer.from(ch));
      fakeIn.emit("keypress", "\x1b", { name: "escape" });
      const res = await p;
      assert.equal(res, BACK);
      assert.equal(fakeIn.listenerCount("keypress"), before);
      const out = chunks.join("");
      assert.match(stripAnsi(out), /esc 뒤로/);
      assert.doesNotMatch(out, /✔/);
      assert.ok(out.includes("\r\x1b[0J"), `expected single-line clear sequence, got ${JSON.stringify(out)}`);
    } finally {
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  }

  // 2) Wrapped input + Esc uses wrappedLines - 1 cursor-up clear
  {
    const { fakeOut, fakeIn, chunks } = createFakeIO(40);
    Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
    try {
      const longText = "x".repeat(60);
      const p = input("커밋 메시지", { defaultValue: "", hint: "Enter: def", allowBack: true });
      await new Promise((r) => setImmediate(r));
      for (const ch of longText) fakeIn.emit("data", Buffer.from(ch));
      fakeIn.emit("keypress", "\x1b", { name: "escape" });
      const res = await p;
      assert.equal(res, BACK);
      const promptPlain = "? 커밋 메시지 (Enter: def · esc 뒤로) ";
      const expectedLines = Math.max(1, Math.ceil(displayWidth(promptPlain + longText) / 40));
      assert.ok(expectedLines > 1);
      const out = chunks.join("");
      assert.ok(out.includes(`\r\x1b[${expectedLines - 1}A\x1b[0J`), `expected clear for ${expectedLines} lines, got ${JSON.stringify(out)}`);
      assert.doesNotMatch(out, /✔/);
    } finally {
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  }

  // 3) Backspace deletes character instead of going back, summary omits 'esc 뒤로', no listener leak
  {
    const prevTerm = process.env.TERM;
    process.env.TERM = "xterm-256color";
    const { fakeOut, fakeIn, chunks } = createFakeIO(80);
    Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
    try {
      const before = fakeIn.listenerCount("keypress");
      const p = input("커밋 메시지", { defaultValue: "", hint: "Enter: def", allowBack: true });
      await new Promise((r) => setImmediate(r));
      for (const ch of "abc") fakeIn.emit("data", Buffer.from(ch));
      fakeIn.emit("data", Buffer.from("\x7f"));
      fakeIn.emit("data", Buffer.from("\r"));
      const res = await p;
      assert.equal(res, "ab");
      assert.equal(fakeIn.listenerCount("keypress"), before);
      const out = stripAnsi(chunks.join(""));
      assert.match(out, /✔ 커밋 메시지 ab/);
      assert.doesNotMatch(out, /✔ 커밋 메시지.*esc 뒤로/);
    } finally {
      if (prevTerm === undefined) delete process.env.TERM;
      else process.env.TERM = prevTerm;
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  }

  // 4) EOF (Ctrl+D) cleans up keypress listener
  {
    const { fakeOut, fakeIn } = createFakeIO(80);
    Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
    try {
      const before = fakeIn.listenerCount("keypress");
      const p = input("커밋 메시지", { defaultValue: "fb", hint: "Enter: fb", allowBack: true });
      await new Promise((r) => setImmediate(r));
      fakeIn.emit("keypress", "\x04", { ctrl: true, name: "d" });
      const res = await p;
      assert.equal(res, "fb");
      assert.equal(fakeIn.listenerCount("keypress"), before);
    } finally {
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  }
});

test("runInteractive supports multi-step back navigation across all actions", async (t) => {
  const tmp = makeTmpDir("skills-tui-back-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, {
    "alpha-outdated": "v2",
    "beta-sync": "v1",
  });
  const oldRepo = path.join(tmp, "old-repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // alpha-outdated installed in claude & agents (v1, source v2) -> outdated + multi-copy remove target
  const oldAlpha = writeSkill(oldRepo, "alpha-outdated", "v1");
  const alphaClaude = path.join(home, ".claude/skills", "alpha-outdated");
  const alphaAgents = path.join(home, ".agents/skills", "alpha-outdated");
  fs.cpSync(oldAlpha, alphaClaude, { recursive: true });
  fs.cpSync(oldAlpha, alphaAgents, { recursive: true });
  registerCopy(home, "alpha-outdated", alphaClaude, hashDir(oldAlpha));
  registerCopy(home, "alpha-outdated", alphaAgents, hashDir(oldAlpha));

  // beta-sync installed in claude and modified locally
  const betaDest = path.join(home, ".claude/skills", "beta-sync");
  fs.cpSync(path.join(work, "beta-sync"), betaDest, { recursive: true });
  registerCopy(home, "beta-sync", betaDest, hashDir(betaDest));
  fs.writeFileSync(path.join(betaDest, "SKILL.md"), "v2-local");

  // Untracked local skill for add
  writeSkill(path.join(home, ".pi/agent/skills"), "new-local", "new");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare, SKILLS_PRIVATE_REPO: bare });
  const available = mod.listSkills([{ root: work, private: false }]);
  const baseOpts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: true };

  await withEnvAsync(cwd, home, {}, async () => {
    const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

    // 1) add: skill pick -> back -> main -> add -> select skill -> repo pick -> back -> skill pick (preserves checked) -> back -> main -> exit
    const addRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // add
        { name: "backspace" }, // back from skill pick -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // add again
        { name: "space" }, { name: "return" }, // check new-local -> repo pick
        { name: "escape" }, // back from repo pick -> skill pick (should keep new-local checked)
        { name: "backspace" }, // back from skill pick -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(addRes.result.action, "remove");
    assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
    const addSkillReturnFrame = addRes.frames.find((f, idx) => idx > 0 && stripAnsi(f).includes("? 레포에 올릴 스킬") && stripAnsi(f).includes("◉ new-local"));
    assert.ok(addSkillReturnFrame, "expected add skill checklist to preserve checked state after back");

    // 2) sync: skill checklist -> commit msg -> Esc -> skill checklist (preserves checked) -> back -> main -> exit
    const syncRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "return" }, // sync
        { name: "return" }, // confirm default checked beta-sync -> commit msg
        { name: "escape" }, // Esc from commit msg -> skill checklist
        { name: "backspace" }, // back from skill checklist -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(syncRes.result.action, "remove");
    assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
    const syncFrames = syncRes.frames.filter((f) => stripAnsi(f).includes("? 동기화할 스킬") && stripAnsi(f).includes("◉ beta-sync"));
    assert.ok(syncFrames.length >= 2, "expected sync checklist to render twice with preserved check");

    // 3) install: public skills -> scope -> back -> public skills -> back -> main -> exit (no opts pollution)
    const installOpts = { ...baseOpts, skills: ["orig"] };
    const instRes = await withFakeTTY(() => mod.runInteractive(installOpts, available, { privateChecked: true }), {
      steps: [
        { name: "return" }, // install
        { name: "space" }, { name: "return" }, // select first skill -> scope
        { name: "backspace" }, // back from scope -> public skills
        { name: "backspace" }, // back from public skills -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(instRes.result.action, "remove");
    assert.deepEqual(installOpts.skills, ["orig"]);
    assert.equal(installOpts.global, false);

    // 4) remove: skill -> copy pick -> back (files untouched!) -> skill -> back -> main -> exit
    const remRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // remove
        { name: "space" }, { name: "return" }, // select alpha-outdated (2 copies) -> copy pick
        { name: "backspace" }, // back from copy pick -> skill pick
        { name: "backspace" }, // back from skill pick -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(remRes.result.action, "remove");
    assert.equal(fs.existsSync(alphaClaude), true);
    assert.equal(fs.existsSync(alphaAgents), true);

    // 5) update: outdated checklist -> back -> main -> exit
    const updRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "return" }, // update
        { name: "backspace" }, // back -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(updRes.result.action, "remove");
    assert.equal(fs.readFileSync(path.join(alphaClaude, "SKILL.md"), "utf8"), "v1");

    // 6) add (!privateChecked): warn -> proceed -> skill pick -> back -> warn -> back -> main -> exit
    const addPrivRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: false }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // add
        { name: "down" }, { name: "return" }, // 공개 레포만 기준으로 진행
        { name: "backspace" }, // back from skill pick -> private warning
        { name: "escape" }, // back from private warning -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(addPrivRes.result.action, "remove");
    const privWarnCount = addPrivRes.frames.filter((f) => stripAnsi(f).includes("? 비공개 레포에 접근할 수 없습니다")).length;
    assert.ok(privWarnCount >= 2, "expected private warning prompt to reappear after back from add()");
  });
});

test("runInteractive supports back navigation in modified-only update and conflicted-only sync", async (t) => {
  const tmp = makeTmpDir("skills-tui-back-edge-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "edge-skill": "v1" });
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  // Installed from v1, edited locally to v2-local, while remote moved to v2-remote (conflicted-only & modified-only)
  const dest = path.join(home, ".claude/skills", "edge-skill");
  fs.cpSync(path.join(work, "edge-skill"), dest, { recursive: true });
  registerCopy(home, "edge-skill", dest, hashDir(dest));
  fs.writeFileSync(path.join(dest, "SKILL.md"), "v2-local");

  fs.writeFileSync(path.join(work, "edge-skill", "SKILL.md"), "v2-remote");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "remote move"]);
  runGit(work, ["push", "-q", "origin", "main"]);

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare, SKILLS_PRIVATE_REPO: bare });
  const available = mod.listSkills([{ root: work, private: false }]);
  const baseOpts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(cwd, home, {}, async () => {
    const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

    // 1) update (modified-only): confirm -> overwrite -> skill list -> back -> confirm -> back -> main -> exit
    const updRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "return" }, // update
        { name: "down" }, { name: "return" }, // 로컬 수정 덮어쓰기
        { name: "backspace" }, // back from 원본으로 덮어쓸 스킬 -> confirm
        { name: "escape" }, // back from confirm -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(updRes.result.action, "remove");
    assert.equal(fs.readFileSync(path.join(dest, "SKILL.md"), "utf8"), "v2-local");
    const updConfirmFrames = updRes.frames.filter((f) => stripAnsi(f).includes("업데이트할 스킬이 없습니다 (로컬 수정됨 1개)"));
    assert.ok(updConfirmFrames.length >= 2);
    assert.ok(updRes.frames.some((f) => stripAnsi(f).includes("원본으로 덮어쓸 스킬")));

    // 2) sync (conflicted-only): conflict confirm -> force -> skill list -> back -> conflict confirm -> back -> main -> exit
    const syncRes = await withFakeTTY(() => mod.runInteractive({ ...baseOpts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "return" }, // sync
        { name: "down" }, { name: "return" }, // 로컬 내용으로 덮어쓰기
        { name: "backspace" }, // back from 동기화할 스킬 -> conflict confirm
        { name: "escape" }, // back from conflict confirm -> main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(syncRes.result.action, "remove");
    assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
    const conflictFrames = syncRes.frames.filter((f) => stripAnsi(f).includes("원본도 함께 바뀐 스킬이 있습니다"));
    assert.ok(conflictFrames.length >= 2);
  });
});

test("select clamps cursor for negative, out-of-range, and NaN values", async () => {
  const items = [{ label: "first" }, { label: "second" }, { label: "third" }];
  assert.deepEqual((await runSelect("커서", items, { cursor: -5 }, [{ name: "return" }])).result, [0]);
  assert.deepEqual((await runSelect("커서", items, { cursor: 99 }, [{ name: "return" }])).result, [2]);
  assert.deepEqual((await runSelect("커서", items, { cursor: NaN }, [{ name: "return" }])).result, [0]);
});

test("runInteractive remove resets modChoice cursor when selected skill changes", async (t) => {
  const tmp = makeTmpDir("skills-tui-rem-reset-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const sA = writeSkill(repo, "mod-a", "v1");
  const sB = writeSkill(repo, "mod-b", "v1");
  const dirs = [];
  for (const [name, src] of [
    ["mod-a", sA],
    ["mod-b", sB],
  ]) {
    for (const rel of [".claude/skills", ".agents/skills"]) {
      const dest = path.join(home, rel, name);
      fs.cpSync(src, dest, { recursive: true });
      registerCopy(home, name, dest, hashDir(src));
      fs.writeFileSync(path.join(dest, "SKILL.md"), "local-edit");
      dirs.push(dest);
    }
  }

  const available = listSkills([{ root: repo, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(cwd, home, {}, async () => {
    const res = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // remove
        { name: "space" }, { name: "return" }, // pick mod-a -> confirmMod
        { name: "down" }, { name: "return" }, // choose --force (1) -> 삭제할 사본
        { name: "backspace" }, // back to confirmMod (should keep cursor on --force)
        { name: "backspace" }, // back to 삭제할 스킬
        { name: "space" }, { name: "down" }, { name: "space" }, { name: "return" }, // switch to mod-b -> confirmMod (should reset cursor to 0)
        { name: "backspace" }, // back to 삭제할 스킬
        { name: "backspace" }, // back to main
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(res.result.action, "remove");
    for (const d of dirs) assert.equal(fs.existsSync(d), true);

    const confirmFrames = res.frames.filter((f) => stripAnsi(f).includes("? 로컬 수정된 사본이 포함되어 있습니다"));
    const returnedToModA = confirmFrames.find((f) => stripAnsi(f).includes("❯ 로컬 수정본도 강제 삭제 (--force)"));
    assert.ok(returnedToModA, "expected BACK from copy pick on same skill to preserve --force cursor");

    // The last confirmMod prompt opened after switching from mod-a to mod-b must start on option 0
    const lastConfirmPlain = stripAnsi(confirmFrames.at(-1));
    assert.match(lastConfirmPlain, /❯ 로컬 수정본은 건너뛰기/);
    assert.doesNotMatch(lastConfirmPlain, /❯ 로컬 수정본도 강제 삭제/);
  });
});

test("input Esc clear uses rl.getCursorPos().rows for exact_40 and cursor_left_after_wrap", async () => {
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const prevTerm = process.env.TERM;
  process.env.TERM = "xterm-256color";
  const runCase = async (events) => {
    const chunks = [];
    const fakeOut = new EventEmitter();
    fakeOut.isTTY = true;
    fakeOut.columns = 40;
    fakeOut.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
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
      const p = input("A", { allowBack: true });
      await new Promise((r) => setImmediate(r));
      for (const ev of events) {
        if (Buffer.isBuffer(ev)) fakeIn.emit("data", ev);
        else fakeIn.emit("keypress", "", ev);
      }
      fakeIn.emit("keypress", "\x1b", { name: "escape" });
      const res = await p;
      assert.equal(res, BACK);
      return chunks.join("");
    } finally {
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  };

  try {
    // "? A (esc 뒤로) " (15 cols) + 25 'a's = 40 cols -> readline moves cursor to row 1
    const exactOut = await runCase([Buffer.from("a".repeat(25))]);
    assert.ok(exactOut.endsWith("\r\x1b[1A\x1b[0J"), `expected exact_40 clear \\r\\x1b[1A\\x1b[0J, got ${JSON.stringify(exactOut)}`);
    assert.doesNotMatch(exactOut, /✔/);

    // 15 + 40 = 55 cols (wraps to row 1), then 30 Left arrows -> cursor returns to row 0
    const leftOut = await runCase([Buffer.from("d".repeat(40)), ...Array.from({ length: 30 }, () => ({ name: "left" }))]);
    assert.ok(leftOut.endsWith("\r\x1b[0J"), `expected cursor_left_after_wrap clear \\r\\x1b[0J, got ${JSON.stringify(leftOut)}`);
    assert.doesNotMatch(leftOut, /✔/);
  } finally {
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
  }
});

test("select renders header, clears wrapped header lines accurately on BACK and done", async () => {
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const runCase = async (columns, header, keys) => {
    const chunks = [];
    const fakeOut = new EventEmitter();
    fakeOut.isTTY = true;
    fakeOut.columns = columns;
    fakeOut.write = (chunk) => {
      chunks.push(String(chunk));
      return true;
    };
    const fakeIn = new EventEmitter();
    fakeIn.isTTY = true;
    fakeIn.setRawMode = () => {};
    fakeIn.resume = () => {};
    fakeIn.pause = () => {};
    fakeIn.setEncoding = () => {};
    fakeIn.read = () => null;
    Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
    Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
    try {
      const p = select("상세", [{ label: "a" }, { label: "b" }], { allowBack: true, header });
      await new Promise((r) => setImmediate(r));
      for (const k of keys) {
        fakeIn.emit("keypress", "", k);
        await new Promise((r) => setImmediate(r));
      }
      const result = await p;
      return { result, output: chunks.join(""), frames: chunks };
    } finally {
      Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
      Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
    }
  };

  // 1) Normal width: header appears between question and options, BACK clears exact row count with no checkmark
  const normal = await runCase(80, ["  ~/.claude/skills/foo  (최신, 2026-12-28)"], [{ name: "backspace" }]);
  assert.equal(normal.result, BACK);
  const firstPlain = stripAnsi(normal.frames[0]).trimEnd().split("\n");
  assert.match(firstPlain[0], /^\? 상세/);
  assert.equal(firstPlain[1], "  ~/.claude/skills/foo  (최신, 2026-12-28)");
  assert.match(firstPlain[2], /^❯ a$/);
  assert.ok(normal.output.endsWith("\x1b[4A\x1b[0J\x1b[?25h\x1b[?2026l"), `expected 4-line clear, got ${JSON.stringify(normal.output)}`);
  assert.doesNotMatch(normal.output, /✔/);

  // 2) Narrow columns=40: wrapped header row count is included on move and BACK
  const longHeader = "  /very/long/path/to/home/.claude/skills/morning-routine  (업데이트 가능, 2026-12-28)";
  const wrapped = await runCase(40, [longHeader], [{ name: "down" }, { name: "backspace" }]);
  assert.equal(wrapped.result, BACK);
  const qLine = "? 상세 (↑↓ 이동 · enter 확인 · ⌫/esc 뒤로)";
  const expectedLines =
    Math.max(1, Math.ceil(displayWidth(qLine) / 40)) +
    Math.max(1, Math.ceil(displayWidth(longHeader) / 40)) +
    1 +
    1;
  assert.ok(expectedLines > 4, `expected wrapped lines > 4, got ${expectedLines}`);
  assert.ok(
    wrapped.output.endsWith(`\x1b[${expectedLines}A\x1b[0J\x1b[?25h\x1b[?2026l`),
    `expected ${expectedLines}-line clear on BACK, got ${JSON.stringify(wrapped.output)}`,
  );

  // 3) done() clears header too and leaves only checkmark summary line
  const confirmed = await runCase(40, [longHeader], [{ name: "return" }]);
  assert.deepEqual(confirmed.result, [0]);
  assert.ok(confirmed.output.includes(`\x1b[${expectedLines}A\x1b[0J`));
  assert.equal(stripAnsi(confirmed.output.split("\x1b[0J").at(-1)).trim(), "✔ 상세 a");
});

test("collectInstalledDetail aggregates state priority, badges, hints, missing_dir, and missingSpots", (t) => {
  const tmp = makeTmpDir("skills-detail-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const oldRepo = path.join(tmp, "old-repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const sMorning = writeSkill(repo, "morning-routine", "v1");
  const sMissing = writeSkill(repo, "gone-local", "v1");
  const sOutdated = writeSkill(repo, "upd-me", "v2");
  const oldOutdated = writeSkill(oldRepo, "upd-me", "v1");
  const sMod = writeSkill(repo, "mod-me", "v2");
  const oldMod = writeSkill(oldRepo, "mod-me", "v1");

  // morning-routine: installed only in ~/.agents/skills -> 3 missingSpots (claude, pi, antigravity)
  const mDest = path.join(home, ".agents/skills", "morning-routine");
  fs.cpSync(sMorning, mDest, { recursive: true });
  registerCopy(home, "morning-routine", mDest, hashDir(sMorning));

  // upd-me: outdated in claude
  const uClaude = path.join(home, ".claude/skills", "upd-me");
  fs.cpSync(oldOutdated, uClaude, { recursive: true });
  registerCopy(home, "upd-me", uClaude, hashDir(oldOutdated));

  // mod-me: modified in claude + outdated in agents -> modified wins
  const modClaude = path.join(home, ".claude/skills", "mod-me");
  const modAgents = path.join(home, ".agents/skills", "mod-me");
  fs.cpSync(oldMod, modClaude, { recursive: true });
  fs.cpSync(oldMod, modAgents, { recursive: true });
  registerCopy(home, "mod-me", modClaude, hashDir(oldMod));
  registerCopy(home, "mod-me", modAgents, hashDir(oldMod));
  fs.writeFileSync(path.join(modClaude, "SKILL.md"), "local-edit");

  // Add non-existent registry entries AFTER all registerCopy() calls (saveRegistry prunes missing dirs)
  const regJson = JSON.parse(fs.readFileSync(path.join(home, ".ms-skills-source.json"), "utf8"));
  regJson.skills.push(
    {
      name: "gone-local",
      dir: "~/.claude/skills/gone-local",
      hash: hashDir(sMissing),
      source: "preinpost/skills",
      sourceUrl: "git@github.com:preinpost/skills.git",
      installedAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    },
    {
      name: "upd-me",
      dir: "~/.pi/agent/skills/upd-me",
      hash: hashDir(oldOutdated),
      source: "preinpost/skills",
      sourceUrl: "git@github.com:preinpost/skills.git",
      installedAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-22T00:00:00.000Z",
    },
  );
  fs.writeFileSync(path.join(home, ".ms-skills-source.json"), JSON.stringify(regJson, null, 2) + "\n");

  const available = listSkills([{ root: repo, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  const details = withEnv(cwd, home, () => collectInstalledDetail(opts, available));
  assert.deepEqual(
    details.map((d) => d.name),
    ["gone-local", "mod-me", "morning-routine", "upd-me"],
  );

  const byName = new Map(details.map((d) => [d.name, d]));
  assert.equal(byName.get("morning-routine").state, "latest");
  assert.equal(byName.get("morning-routine").badge, formatSkillBadge("latest"));
  assert.deepEqual(
    byName.get("morning-routine").missingSpots.map((s) => s.agent),
    ["claude", "pi", "antigravity"],
  );
  assert.match(byName.get("morning-routine").hint, /^agents · \d{4}-\d{2}-\d{2}$/);

  assert.equal(byName.get("gone-local").state, "missing_dir");
  assert.equal(byName.get("gone-local").badge, "\x1b[33m? 폴더 없음\x1b[0m");
  assert.equal(byName.get("gone-local").hint, "claude · 2026-12-21");
  assert.deepEqual(
    byName.get("gone-local").missingSpots.map((s) => s.agent),
    ["agents", "pi", "antigravity"],
  );

  assert.equal(byName.get("upd-me").state, "outdated");
  assert.equal(byName.get("upd-me").badge, formatSkillBadge("outdated"));
  assert.match(byName.get("upd-me").hint, /^claude, pi · \d{4}-\d{2}-\d{2}$/);

  assert.equal(byName.get("mod-me").state, "modified");
  assert.equal(byName.get("mod-me").badge, formatSkillBadge("modified"));
  assert.match(byName.get("mod-me").hint, /^claude, agents · \d{4}-\d{2}-\d{2}$/);
});

test("runInteractive list supports detail shortcuts: install_more, update, sync, remove, reinstall, and empty exit", async (t) => {
  const tmp = makeTmpDir("skills-tui-list-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, {
    "a-latest": "v1",
    "b-outdated": "v2",
    "c-modified": "v1",
    "d-missing": "v1",
  });
  const oldRepo = path.join(tmp, "old-repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare, SKILLS_PRIVATE_REPO: path.join(tmp, "private-none.git") });
  const available = mod.listSkills([{ root: work, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // 0) Empty initial list returns { action: "list", done: true } without looping back to main hub
      const emptyRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [{ name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }],
      });
      assert.deepEqual(emptyRes.result, { action: "list", done: true });
      assert.match(emptyRes.logs, /설치된 스킬이 없습니다/);

      // Populate fixtures for a-latest, b-outdated, c-modified, d-missing
      const aAgents = path.join(home, ".agents/skills", "a-latest");
      fs.cpSync(path.join(work, "a-latest"), aAgents, { recursive: true });
      registerCopy(home, "a-latest", aAgents, hashDir(aAgents));

      const oldB = writeSkill(oldRepo, "b-outdated", "v1");
      const bClaude = path.join(home, ".claude/skills", "b-outdated");
      fs.cpSync(oldB, bClaude, { recursive: true });
      registerCopy(home, "b-outdated", bClaude, hashDir(oldB));

      const cClaude = path.join(home, ".claude/skills", "c-modified");
      fs.cpSync(path.join(work, "c-modified"), cClaude, { recursive: true });
      registerCopy(home, "c-modified", cClaude, hashDir(cClaude));
      fs.writeFileSync(path.join(cClaude, "SKILL.md"), "v2-local");

      const dClaude = path.join(home, ".claude/skills", "d-missing");
      const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

      // 1) a-latest -> install_more (default all 3 missing checked) -> refreshes list with all 4 agents
      const installMoreRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "return" }, // a-latest 상세 (index 0)
          { name: "return" }, // 다른 하네스에도 설치 (index 0)
          { name: "return" }, // 기본 전체 선택 확인
          { name: "backspace" }, // 목록 -> 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(fs.existsSync(path.join(home, ".claude/skills", "a-latest")), true);
      assert.equal(fs.existsSync(path.join(home, ".pi/agent/skills", "a-latest")), true);
      assert.equal(fs.existsSync(path.join(home, ".gemini/config/skills", "a-latest")), true);
      const refreshedListA = installMoreRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
      assert.match(stripAnsi(refreshedListA), /a-latest\s+● 최신\s+claude, agents, pi, antigravity/);

      // 2) b-outdated -> update -> refreshes list to 최신
      const updRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "down" }, { name: "return" }, // b-outdated 상세 (index 1)
          { name: "return" }, // 업데이트 (index 0)
          { name: "backspace" }, // 목록 -> 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(fs.readFileSync(path.join(bClaude, "SKILL.md"), "utf8"), "v2");
      const refreshedListB = updRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
      assert.match(stripAnsi(refreshedListB), /b-outdated\s+● 최신/);

      // 3) c-modified -> sync -> Esc on commit msg (returns to detail, no push) -> re-enter sync & push -> refreshed list shows 최신
      const syncRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "down" }, { name: "down" }, { name: "return" }, // c-modified 상세 (index 2)
          { name: "return" }, // 동기화 (index 0)
          { name: "escape" }, // 커밋 메시지에서 Esc -> 상세 복귀
          { name: "return" }, // 동기화 다시 선택
          "list-sync: c-modified", // 커밋 메시지 입력 후 Enter
          { name: "backspace" }, // 목록 -> 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.notEqual(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(runGit(bare, ["log", "-1", "--format=%s"]), "list-sync: c-modified");
      const cDetailCount = syncRes.frames.filter((f) => stripAnsi(f).includes("? c-modified")).length;
      assert.ok(cDetailCount >= 2, "expected Esc from commit msg to return to c-modified detail");
      const refreshedListC = syncRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
      assert.match(stripAnsi(refreshedListC), /c-modified\s+● 최신/);

      // 4) d-missing -> reinstall -> folder restored & refreshed list shows 최신
      const regFile = path.join(home, ".ms-skills-source.json");
      const regData = JSON.parse(fs.readFileSync(regFile, "utf8"));
      regData.skills.push({
        name: "d-missing",
        dir: "~/.claude/skills/d-missing",
        hash: hashDir(path.join(work, "d-missing")),
        source: "preinpost/skills",
        sourceUrl: "git@github.com:preinpost/skills.git",
        installedAt: "2026-12-20T00:00:00.000Z",
        updatedAt: "2026-12-20T00:00:00.000Z",
      });
      fs.writeFileSync(regFile, JSON.stringify(regData, null, 2) + "\n");
      const reinstallRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // d-missing 상세 (index 3)
          { name: "down" }, { name: "return" }, // 다시 설치 (install_more 다음)
          { name: "backspace" }, // 목록 -> 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(fs.existsSync(dClaude), true);
      assert.equal(fs.readFileSync(path.join(dClaude, "SKILL.md"), "utf8"), "v1");
      const refreshedListD = reinstallRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
      assert.match(stripAnsi(refreshedListD), /d-missing\s+● 최신/);

      // 5) a-latest (4 copies) -> remove -> Backspace in 삭제할 사본 (keeps files!) -> re-enter remove & delete 1 copy -> refreshed list updates
      const remBackRes = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "return" }, // a-latest 상세 (index 0)
          { name: "return" }, // 삭제 (모두 설치돼 있어 index 0)
          { name: "backspace" }, // 삭제할 사본에서 Backspace -> 상세 복귀 (파일 유지)
          { name: "return" }, // 삭제 다시 선택
          { name: "space" }, { name: "return" }, // 첫 사본(.claude/skills)만 삭제
          { name: "backspace" }, // 목록 -> 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(fs.existsSync(path.join(home, ".claude/skills", "a-latest")), false);
      assert.equal(fs.existsSync(path.join(home, ".agents/skills", "a-latest")), true);
      const aDetailCount = remBackRes.frames.filter((f) => stripAnsi(f).includes("? a-latest")).length;
      assert.ok(aDetailCount >= 2, "expected Backspace in 삭제할 사본 to return to a-latest detail");
      const refreshedListRem = remBackRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
      assert.match(stripAnsi(refreshedListRem), /a-latest\s+● 최신\s+agents, pi, antigravity/);
    },
  );
});

test("runInteractive list returns to main hub when deleting the last installed skill", async (t) => {
  const tmp = makeTmpDir("skills-tui-list-last-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const sOnly = writeSkill(repo, "only-skill", "v1");
  const dest = path.join(home, ".claude/skills", "only-skill");
  fs.cpSync(sOnly, dest, { recursive: true });
  registerCopy(home, "only-skill", dest, hashDir(sOnly));

  const available = listSkills([{ root: repo, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(cwd, home, {}, async () => {
    const res = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
        { name: "return" }, // only-skill 상세
        { name: "down" }, { name: "return" }, // 삭제 (index 1, after 다른 하네스에도 설치)
        // 유일 사본이라 즉시 삭제 -> 0개가 되어 메인 허브 복귀 -> 다시 목록 선택하면 empty 종료
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" },
      ],
    });
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(res.result, { action: "list", done: true });
    const mainConfirmCount = res.frames.filter((f) => stripAnsi(f).includes("✔ 무엇을 할까요? 목록")).length;
    assert.equal(mainConfirmCount, 2, "expected deleting last skill to return to main hub");
    assert.match(res.logs, /설치된 스킬이 없습니다/);
  });
});

test("wrappedLineCount accounts for 2-cell CJK straddling terminal right edge and select uses it", async () => {
  assert.equal(wrappedLineCount("a".repeat(50), 50), 1);
  assert.equal(wrappedLineCount("가".repeat(25), 50), 1);
  assert.equal(wrappedLineCount("  \x1b[2m" + "a".repeat(48) + "\x1b[0m", 50), 1);
  assert.equal(wrappedLineCount("a".repeat(49) + "가", 50), 2);
  assert.equal(wrappedLineCount("a".repeat(49) + "가" + "b".repeat(49), 50), 3);

  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const chunks = [];
  const fakeOut = new EventEmitter();
  fakeOut.isTTY = true;
  fakeOut.columns = 50;
  fakeOut.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  const fakeIn = new EventEmitter();
  fakeIn.isTTY = true;
  fakeIn.setRawMode = () => {};
  fakeIn.resume = () => {};
  fakeIn.pause = () => {};
  fakeIn.setEncoding = () => {};
  fakeIn.read = () => null;
  Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
  Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
  try {
    const straddleHeader = "a".repeat(49) + "가" + "b".repeat(49);
    const p = select("상세", [{ label: "항목1" }, { label: "항목2" }], { allowBack: true, header: [straddleHeader] });
    await new Promise((r) => setImmediate(r));
    fakeIn.emit("keypress", "", { name: "down" });
    await new Promise((r) => setImmediate(r));
    fakeIn.emit("keypress", "", { name: "backspace" });
    assert.equal(await p, BACK);
    const output = chunks.join("");
    const qLine = "? 상세 (↑↓ 이동 · enter 확인 · ⌫/esc 뒤로)";
    const expectedLines = wrappedLineCount(qLine, 50) + wrappedLineCount(straddleHeader, 50) + 1 + 1;
    assert.equal(wrappedLineCount(straddleHeader, 50), 3);
    assert.ok(output.endsWith(`\x1b[${expectedLines}A\x1b[0J\x1b[?25h\x1b[?2026l`), `expected ${expectedLines}-line clear, got ${JSON.stringify(output)}`);
  } finally {
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }
});

test("list sync updates available snapshot so install_more installs latest and main hub shows 최신", async (t) => {
  const tmp = makeTmpDir("skills-tui-sync-snap-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "my-skill": "v1" });
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare, SKILLS_PRIVATE_REPO: path.join(tmp, "private-none.git") });
  const available = mod.listSkills([{ root: work, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  const claudeDest = path.join(home, ".claude/skills", "my-skill");
  fs.cpSync(path.join(work, "my-skill"), claudeDest, { recursive: true });
  registerCopy(home, "my-skill", claudeDest, hashDir(claudeDest));
  fs.writeFileSync(path.join(claudeDest, "SKILL.md"), "v2-synced");

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      const res = await withFakeTTY(() => mod.runInteractive({ ...opts }, available, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "return" }, // my-skill
          { name: "return" }, // 동기화
          "sync v2",
          { name: "return" }, // my-skill 다시 선택
          { name: "return" }, // 다른 하네스에도 설치
          { name: "return" }, // 기본 전체 선택 확인
          { name: "backspace" }, // 목록 -> 메인 허브
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(fs.readFileSync(path.join(home, ".agents/skills", "my-skill", "SKILL.md"), "utf8"), "v2-synced");
      assert.equal(fs.readFileSync(path.join(home, ".pi/agent/skills", "my-skill", "SKILL.md"), "utf8"), "v2-synced");
      assert.equal(fs.readFileSync(path.join(home, ".gemini/config/skills", "my-skill", "SKILL.md"), "utf8"), "v2-synced");
      assert.equal(hashDir(available.get("my-skill").dir), hashDir(claudeDest));

      const mainMenus = res.frames.filter((f) => stripAnsi(f).includes("? 무엇을 할까요?"));
      const lastMainPlain = stripAnsi(mainMenus.at(-1));
      assert.match(lastMainPlain, /업데이트\s+최신/);
      assert.doesNotMatch(lastMainPlain, /업데이트\s+↑ 1개/);
    },
  );
});

test("mixed-state skill (outdated + modified) keeps outdated state when sync is blocked by remote conflict", async (t) => {
  const tmp = makeTmpDir("skills-tui-mixed-conflict-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const { bare, work } = createBareRepoWithSkills(tmp, { "mix-skill": "v1" });
  const staleRoot = path.join(tmp, "stale-root");
  fs.cpSync(path.join(work, "mix-skill"), path.join(staleRoot, "mix-skill"), { recursive: true });

  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const claudeDest = path.join(home, ".claude/skills", "mix-skill");
  const agentsDest = path.join(home, ".agents/skills", "mix-skill");
  fs.cpSync(path.join(work, "mix-skill"), claudeDest, { recursive: true });
  fs.cpSync(path.join(work, "mix-skill"), agentsDest, { recursive: true });
  const v1Hash = hashDir(claudeDest);
  registerCopy(home, "mix-skill", claudeDest, v1Hash);
  registerCopy(home, "mix-skill", agentsDest, v1Hash);

  // Advance remote to v2-remote
  fs.writeFileSync(path.join(work, "mix-skill", "SKILL.md"), "v2-remote");
  runGit(work, ["add", "-A"]);
  runGit(work, ["commit", "-q", "-m", "remote v2"]);
  runGit(work, ["push", "-q", "origin", "main"]);
  const headBefore = runGit(bare, ["rev-parse", "HEAD"]);

  // Local edit in claude only; agents stays v1 (outdated against remote v2)
  fs.writeFileSync(path.join(claudeDest, "SKILL.md"), "v2-local");

  const mod = loadInstallWithEnv({ SKILLS_PUBLIC_REPO: bare, SKILLS_PRIVATE_REPO: path.join(tmp, "private-none.git") });
  const freshAvailable = mod.listSkills([{ root: work, private: false }]);
  const staleAvailable = mod.listSkills([{ root: staleRoot, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(
    cwd,
    home,
    {
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    async () => {
      // 1) Stale available blocked during clone check must NOT mutate available
      const staleBefore = hashDir(staleAvailable.get("mix-skill").dir);
      const blocked = await withFakeTTY(() => mod.sync({ ...opts, skills: ["mix-skill"], force: false }, staleAvailable), {});
      assert.match(blocked.logs, /원격 레포가 설치 이후 바뀜/);
      assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(hashDir(staleAvailable.get("mix-skill").dir), staleBefore);

      // 2) Fresh available (agents=outdated, claude=modified): cancel conflict in list keeps agents outdated
      const res = await withFakeTTY(() => mod.runInteractive({ ...opts }, freshAvailable, { privateChecked: true }), {
        steps: [
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
          { name: "return" }, // mix-skill
          { name: "return" }, // 동기화
          { name: "return" }, // 충돌 확인에서 취소
          { name: "backspace" }, // 목록
          { name: "backspace" }, // 메인
          { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
        ],
      });
      assert.equal(runGit(bare, ["rev-parse", "HEAD"]), headBefore);
      assert.equal(runGit(bare, ["show", "HEAD:mix-skill/SKILL.md"]), "v2-remote");
      const details = mod.collectInstalledDetail(opts, freshAvailable);
      const agentsEntry = details[0].entries.find((e) => e.agent === "agents");
      const claudeEntry = details[0].entries.find((e) => e.agent === "claude");
      assert.equal(agentsEntry.state, "outdated");
      assert.equal(claudeEntry.state, "modified");
      const detailFrames = res.frames.filter((f) => stripAnsi(f).includes("? mix-skill"));
      assert.match(stripAnsi(detailFrames.at(-1)), /\.agents\/skills\/mix-skill\s+\(업데이트 가능/);
      assert.match(stripAnsi(detailFrames.at(-1)), /\.claude\/skills\/mix-skill\s+\(로컬 수정됨/);
    },
  );
});

test("runInteractive list force_update preserves local edit on cancel/Backspace and overwrites on confirm", async (t) => {
  const tmp = makeTmpDir("skills-tui-list-force-");
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repo = path.join(tmp, "repo");
  const cwd = path.join(tmp, "project");
  const home = path.join(tmp, "home");
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  const sMod = writeSkill(repo, "mod-skill", "v1-orig");
  const dest = path.join(home, ".claude/skills", "mod-skill");
  fs.cpSync(sMod, dest, { recursive: true });
  registerCopy(home, "mod-skill", dest, hashDir(sMod));
  fs.writeFileSync(path.join(dest, "SKILL.md"), "local-edit");

  const available = listSkills([{ root: repo, private: false }]);
  const opts = { skills: [], agents: ["claude", "agents"], global: false, explicitAgents: false, force: false, private: false };

  await withEnvAsync(cwd, home, {}, async () => {
    // 1) Backspace and Cancel keep local-edit untouched
    const cancelRes = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
        { name: "return" }, // mod-skill 상세
        { name: "down" }, { name: "return" }, // 로컬 수정 덮어쓰기
        { name: "backspace" }, // 뒤로 -> 상세 복귀
        { name: "down" }, { name: "return" }, // 로컬 수정 덮어쓰기 다시 선택
        { name: "return" }, // 취소 (index 0) -> 상세 복귀
        { name: "backspace" }, // 목록
        { name: "backspace" }, // 메인
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(fs.readFileSync(path.join(dest, "SKILL.md"), "utf8"), "local-edit");
    const confirmFrames = cancelRes.frames.filter((f) => stripAnsi(f).includes("로컬 수정을 원본으로 덮어쓸까요?"));
    assert.ok(confirmFrames.length >= 2);

    // 2) Confirm overwrites with original and refreshes list to 최신
    const confirmRes = await withFakeTTY(() => runInteractive({ ...opts }, available, { privateChecked: true }), {
      steps: [
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, // 목록
        { name: "return" }, // mod-skill 상세
        { name: "down" }, { name: "return" }, // 로컬 수정 덮어쓰기
        { name: "down" }, { name: "return" }, // 덮어쓰기 (--force)
        { name: "backspace" }, // 목록 -> 메인
        { name: "down" }, { name: "down" }, { name: "down" }, { name: "down" }, { name: "return" }, { name: "return" }, // exit via empty remove
      ],
    });
    assert.equal(fs.readFileSync(path.join(dest, "SKILL.md"), "utf8"), "v1-orig");
    const refreshedList = confirmRes.frames.filter((f) => stripAnsi(f).includes("? 설치된 스킬 목록")).at(-1);
    assert.match(stripAnsi(refreshedList), /mod-skill\s+● 최신/);
  });
});

test("select renders atomically in single write with synchronized output, in-place overwrite, cursor hide/restore, and skips invalid keys", async () => {
  const items = [{ label: "alpha" }, { label: "beta" }, { label: "gamma" }];

  // 1) Non-wrapping TTY arrow moves + invalid keys + done()
  const moveRes = await runSelect(
    "항목",
    items,
    { allowBack: true },
    [{ name: "left" }, { name: "x" }, { name: "down" }, { name: "up" }, { name: "right" }, { name: "return" }],
  );
  assert.deepEqual(moveRes.result, [0]);
  // Expected exact writes: initial (1) + down (1) + up (1) + done (1) = 4 (left, x, right produce 0 writes)
  assert.equal(moveRes.frames.length, 4, `expected 4 atomic writes, got ${moveRes.frames.length}`);
  for (const [i, frame] of moveRes.frames.entries()) {
    assert.ok(frame.startsWith("\x1b[?2026h"), `frame ${i} missing sync start: ${JSON.stringify(frame)}`);
    assert.ok(frame.endsWith("\x1b[?2026l"), `frame ${i} missing sync end: ${JSON.stringify(frame)}`);
  }
  // Initial render hides cursor
  assert.ok(moveRes.frames[0].includes("\x1b[?25l"));
  assert.ok(!moveRes.frames[0].includes("\x1b[0J"));
  // Non-wrapping re-renders overwrite in-place with \x1b[K and NO \x1b[0J
  for (const frame of moveRes.frames.slice(1, 3)) {
    assert.ok(frame.includes("\x1b[4A\r"), `expected cursor-up in-place overwrite: ${JSON.stringify(frame)}`);
    assert.ok(frame.includes("\x1b[K"), `expected line-end clear \\x1b[K: ${JSON.stringify(frame)}`);
    assert.ok(!frame.includes("\x1b[0J"), `unexpected full-list clear \\x1b[0J on non-wrapping move: ${JSON.stringify(frame)}`);
  }
  // done() clears and restores cursor in a single atomic frame
  assert.ok(moveRes.frames[3].includes("\x1b[4A\x1b[0J"));
  assert.ok(moveRes.frames[3].includes("\x1b[?25h"));
  assert.equal(stripAnsi(moveRes.frames[3]).trim(), "✔ 항목 alpha");

  // 2) Error line growth & shrink uses trailing \x1b[0J only when prevLines > nextLines; back() restores cursor in 1 write
  const errRes = await runSelect(
    "필수",
    items,
    { multi: true, allowEmpty: false, allowBack: true },
    [{ name: "return" }, { name: "x" }, { name: "escape" }],
  );
  assert.equal(errRes.result, BACK);
  // initial (1) + error shown (1) + invalid key clears error (1) + back (1) = 4
  assert.equal(errRes.frames.length, 4);
  assert.ok(!errRes.frames[1].includes("\x1b[0J"), "growing error line must not emit \\x1b[0J");
  assert.match(errRes.frames[1], /하나 이상 선택하세요/);
  assert.ok(errRes.frames[2].includes("\x1b[5A\r"), "clearing error line must overwrite from prevLines=5");
  assert.ok(errRes.frames[2].endsWith("\x1b[0J\x1b[?2026l"), "shrinking line count must append trailing \\x1b[0J");
  assert.equal(errRes.frames[3], "\x1b[?2026h\x1b[4A\x1b[0J\x1b[?25h\x1b[?2026l");

  // 3) Exact-width non-wrapping row omits trailing \x1b[K so VT100 pending-wrap does not erase the last column
  const origOutExact = process.stdout;
  const origInExact = process.stdin;
  const exactChunks = [];
  const exactOut = new EventEmitter();
  exactOut.isTTY = true;
  exactOut.columns = 50;
  exactOut.write = (chunk) => {
    exactChunks.push(String(chunk));
    return true;
  };
  const exactIn = new EventEmitter();
  exactIn.isTTY = true;
  exactIn.setRawMode = () => {};
  exactIn.resume = () => {};
  exactIn.pause = () => {};
  Object.defineProperty(process, "stdout", { value: exactOut, configurable: true });
  Object.defineProperty(process, "stdin", { value: exactIn, configurable: true });
  try {
    const fullRow = "a".repeat(50);
    const p = select("정폭", [{ label: "x" }, { label: "y" }], { allowBack: true, header: [fullRow] });
    await new Promise((r) => setImmediate(r));
    exactIn.emit("keypress", "", { name: "down" });
    await new Promise((r) => setImmediate(r));
    exactIn.emit("keypress", "", { name: "backspace" });
    assert.equal(await p, BACK);
  } finally {
    Object.defineProperty(process, "stdout", { value: origOutExact, configurable: true });
    Object.defineProperty(process, "stdin", { value: origInExact, configurable: true });
  }
  assert.ok(exactChunks[1].includes(`\r${"a".repeat(50)}\n`), `expected exact-50 row to omit \\x1b[K: ${JSON.stringify(exactChunks[1])}`);
  assert.ok(!exactChunks[1].includes(`\r${"a".repeat(50)}\x1b[K`));
  assert.ok(!exactChunks[1].includes("\x1b[0J"));

  // 4) Non-TTY must not emit DEC 2026 or cursor hide/restore sequences
  const origStdout = process.stdout;
  const origStdin = process.stdin;
  const nonTtyChunks = [];
  const fakeOut = new EventEmitter();
  fakeOut.isTTY = false;
  fakeOut.write = (chunk) => {
    nonTtyChunks.push(String(chunk));
    return true;
  };
  const fakeIn = new EventEmitter();
  fakeIn.isTTY = false;
  fakeIn.setRawMode = () => {};
  fakeIn.resume = () => {};
  fakeIn.pause = () => {};
  Object.defineProperty(process, "stdout", { value: fakeOut, configurable: true });
  Object.defineProperty(process, "stdin", { value: fakeIn, configurable: true });
  try {
    const p = select("비TTY", items, {});
    await new Promise((r) => setImmediate(r));
    fakeIn.emit("keypress", "", { name: "down" });
    await new Promise((r) => setImmediate(r));
    fakeIn.emit("keypress", "", { name: "return" });
    const res = await p;
    assert.deepEqual(res, [1]);
  } finally {
    Object.defineProperty(process, "stdout", { value: origStdout, configurable: true });
    Object.defineProperty(process, "stdin", { value: origStdin, configurable: true });
  }
  const nonTtyOut = nonTtyChunks.join("");
  assert.equal(nonTtyChunks.length, 3);
  for (const seq of ["\x1b[?2026h", "\x1b[?2026l", "\x1b[?25l", "\x1b[?25h"]) {
    assert.ok(!nonTtyOut.includes(seq), `non-TTY output must not include ${JSON.stringify(seq)}`);
  }
});
