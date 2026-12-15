---
name: incremental-commits
description: Break coding work down into stacked, incremental, reviewable git commits—neither tiny one-liners nor a single mega commit. Enforces proposing a commit plan before coding, implementing and committing step by step, keeping every commit green, and safely splitting already-written changes when needed. Use when the user asks for "incremental commits", "stacked commits", "reviewable commits", "점진적 커밋", "커밋 쪼개서 작업해줘", or "커밋 나눠서 진행해줘".
---

# incremental-commits

Ship changes as a stack of coherent, reviewable commits on top of each other—neither tiny one-line churn nor a single mega commit.

## Core principles

- **Coherent, reviewable unit**: Group each commit around one logical slice of work (code together with its tests), not mechanically by file type (`types` → `utils` → `UI`) where early commits contain unused/disconnected code.
- **Stacked in dependency order**: Build bottom-up so each commit rests cleanly on the previous one and a reviewer can read the branch sequentially like a story.
- **Separate prep refactors from behavior changes**: When existing code needs cleanup or restructuring to accommodate the new work, isolate that in a preceding refactor commit with no behavioral change.
- **Every commit is green**: Each commit must compile/typecheck and pass relevant tests on its own. Never commit broken code intending to fix it in a later commit.
- **Right granularity**: Avoid trivial per-file/one-liner commits and avoid cramming multiple independent concerns into one commit. If a task is genuinely atomic, a single commit is fine.

## Mode A: Implementing from scratch (default)

### 1. Inspect and propose a commit plan

Before editing any code:
- Check `git status`, `git log -n 5 --oneline` (to match existing commit message style), relevant files, and the repo's build/typecheck/test commands.
- Present a concise numbered commit plan:
  - Proposed commit title/type
  - Goal and scope (key files/modules)
  - Verification command(s) to run for that commit
- **Wait for user approval** before editing code, unless the user explicitly asked to proceed without waiting.

### 2. Implement and commit step by step

Do **not** write all changes first and try to split commits at the end. For each planned commit in order:
1. Implement **only** the scope of the current commit (plus its tests). Do not silently drift into the next commit's changes.
2. Run build/typecheck and relevant tests; confirm they pass before committing.
3. Inspect `git status` and `git diff` to verify no stray edits, debug artifacts, or next-commit work slipped in.
4. Stage only the intended paths (`git add <paths>`, avoiding blind `git add -A` when unrelated/untracked files exist) and commit using the repo's message convention.

### 3. Re-plan when reality diverges

If an unexpected prerequisite or cleaner split surfaces mid-implementation, pause to update the remaining commit plan instead of stuffing unrelated work into the current commit. Note minor adjustments briefly; ask the user before making a substantial scope change.

### 4. Final report

Run `git log --stat <base>..HEAD` and summarize each commit alongside the verification run at each step.

## Mode B: Splitting already-written changes (retroactive split)

Use this mode only when the user already has uncommitted changes or an existing mega commit and asks to break them into incremental commits.

1. **Create a safety net first**: Record the exact starting tree before touching git history (e.g., a temporary backup branch/ref or saved patch) so nothing can be lost.
2. **Propose the split plan** and wait for approval (unless told to proceed).
3. **Rebuild commits in dependency order**:
   - Stage and commit each slice cleanly (avoid interactive `git add -p` in non-interactive shells; stage distinct files directly or reconstruct overlapping files cleanly per commit).
   - Verify build/typecheck and relevant tests **at every commit**, not just at the final commit.
4. **Verify tree equivalence**: Confirm `git diff <backup-ref>` is completely empty so the final working tree matches the original changes 100%, then clean up any temporary backup ref/file (or tell the user if kept).

## Don'ts

- Do not implement the entire task first and split commits at the end in Mode A.
- Do not leave intermediate commits that fail compilation, typecheck, or tests.
- Do not bundle unrelated formatting, lint sweeps, or opportunistic cleanups into feature/fix commits.
- Do not use `--no-verify` to bypass git hooks unless the user explicitly asks.
- Do not amend, rebase, force-push, or rewrite commits that are already pushed/shared unless the user explicitly asks.
