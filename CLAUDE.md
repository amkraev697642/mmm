# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`mmm` (aka meta³) is a portable, shareable, multi-project, agent-native memory layer on cruise 
control. Just make sure you plan things - i.e., use plan mode. a canonical markdown wiki store at
`~/.mmm` (private data, dotted like `~/.ssh`), symlinked into `~/.omc/wiki` (global) and each
project's `<repo>/.omc/wiki` (project-local) — the paths Claude Code's own `wiki_*` MCP tools
and Cursor's rules already read/write. `~/mmm` (no dot, this repo) is the tool itself: safe to
publish, no user data in it.

No package manager, no lockfile, no build step. Everything shells out to already-common CLI
tools (`jq`, `git`, `rsync`, `rg`, `7z`, `claude`) or language stdlib.

## Architecture

- **`bin/mmm`** — the CLI, plain bash (`set -euo pipefail`). Single dispatch at the bottom;
  each subcommand is a `cmd_*` function. Holds the project registry (`~/.mmm/registry.json`,
  keyed by git remote URL, not path — path is just a cached hint) and all symlink-adoption
  logic (`init_one`), plus `link_claude_md` (`init` and `rebalance`): a project's `CLAUDE.md`
  lives in the store, the repo gets a git-ignored symlink; and `link_auto_memory` (same two
  commands): Claude Code's machine-local auto memory dir moves to `projects/<key>/memory`, a
  symlink left in its place. A **domain** (`cmd_init_domain`, `host_owner`) is a third,
  cross-cutting tier between global and project — an AOP-style aspect whose pointcut is a list
  of `host/owner` strings (`sources`) rather than a folder, woven into every matching project
  (many-to-many: `registry.json`'s `projects[k].domains` is an array). Requires `jq`, `git`,
  `rsync`, `python3`, `rg` on `PATH`.
  `push`/`pull` sync through a git repo holding one encrypted `mmm.7z` (clone in `~/.mmm-sync`, outside
  the store): pull builds a "remote" commit from the archive, 3-way merges it against the `mmm-synced`
  branch, and merges `registry.json` by jq instead (per-machine paths). `~/.mmm` itself is still never pushed.
  Identity: `registry.json`'s top-level `identity` ({name, email}) is the default and `domains[d].identity`
  overrides it; `init`/`doctor` apply it as repo-local git config and install an untracked pre-commit hook
  that runs `mmm identity`. Scoped packs strip it so a recipient never inherits your email.
  `verify` runs the project's `registry.json` `verify` command (`none` = no tests; a run with zero
  tests fails); `init` asks for it, `doctor` warns when it is missing.
  `score` and `stats` go through the optional `km` in `bin/mmm-stats.py`; without it they print one line and nothing else changes.
- **`bin/mmm-stats.py`** — `mmm stats` (all projects, worst first), `mmm score`, and the score lines of `verify` and
  `doctor`; all warn only. `registry.json` holds each project's code paths (`score`) and `base`, the numbers of the
  committed code (measured in a shared temporary clone). `init` sets both; after that `base` moves only by
  `mmm stats --set-base`, so a slow decline shows. `score` compares with the merge base of `origin/HEAD`, else with
  `base.commit`. The saved count of secrets is called `leaks`, because doctor's keyword scan reads `registry.json`.
- **`bin/mmm-weekly.mjs`** (`mmm weekly`) — report only: budget, scored open tasks, code metrics, goals and an
  upstream review, configured by `registry.json` `weekly`; `--install` adds a launchd job.
- **`bin/mmm-next.mjs`** (`mmm next`) — picks a project's best open task and runs `claude -p "/goal …"`
  in a worktree under `~/.mmm-next`, with no git credentials; leaves an uncommitted diff and a report that
  lists files that got worse.
- **`bin/mmm-tasks.mjs`** — the one task picker `weekly` and `next` share: eligible projects, open
  tasks, and the score (the model answers yes/no, code adds the points).
- **`bin/mmm-query.py`** / **`bin/mmm-doctor.py`** / **`bin/mmm-links.py`** — stdlib-only Python 3 (no pip installs).
  `mmm-query.py` is `rg --json` with wiki-structure awareness (frontmatter hits ranked over
  body hits, results grouped by page). `mmm-doctor.py` does structural checks: broken
  `[[wikilink]]`s (checked tree-wide, since pages cross-link between tiers), dangling
  `[text](file.md)` links, oversized pages (150-line budget), unindexed pages, plus `WARN`-only
  frontmatter/age/`superseded_by`/`sources:` checks. `mmm-links.py` is backlinks and orphans.
- **`hooks/*.mjs`** — Claude Code hooks, plain Node ESM, no dependencies, speaking Claude
  Code's hook JSON contract (stdin JSON in, `{continue: true, ...}` JSON out on stdout).
  Symlinked by `install.sh` into `~/.claude/hooks/` and registered in `~/.claude/settings.json`.
  See `hooks/README.md` for the manual-registration JSON if `install.sh` can't merge safely.
  - `git-host-guard.mjs` (`PreToolUse`, matcher `Bash`) — refuses writes to a git host.
  - `wiki-brief.mjs` (`SessionStart`) — ≤10-line session brief for the agent: page count, current
    project's open tasks, pointer to the relevant `index.md`; open tasks also go to the user
    (`systemMessage`), and in `$HOME` an overview across projects.
  - `wiki-recall.mjs` (`PostToolUse`, matcher `Read|Edit|Write|MultiEdit`) — one-line pointer
    to a page whose `applies_to:` globs or `sources:` match the touched file, once per session; a new source file is also asked what it reuses.
  - `plan-tax-mark.mjs` (`PostToolUse`, matcher `ExitPlanMode`) — marks that a plan-mode task
    just got approved (knowledge debt).
  - `plan-tax-collect.mjs` (`Stop`) — nags once if nothing under `~/.mmm` changed since the
    debt was marked ("paid" = any file mtime under `~/.mmm` newer than the mark).
  - `session-harvest.mjs` (`SessionEnd`) — one detached `claude -p --model haiku` call
    (`--harvest`, never blocks exit) harvests findings and judgment calls into the
    project's `log.md` (nothing when unregistered) and shell
    tricks into `global/terminal-fu/log.md`. `MMM_HARVESTING=1` stops the nested call's own
    SessionEnd from recursing. `mmm harvest [--since 30d]` backfills past transcripts.
- **`install.sh`** — POSIX `sh` on purpose (piped through `sh`, which is `dash` on many
  systems: no `set -o pipefail`, no arrays, no `[[`, no `local`). Refuses without `brew`. A
  keyboard/mouse setup screen (raw `stty` + `dd` byte reads, numbered `R<n>_*` vars in place of
  arrays) picks deps, Claude Code and companion plugins (greyed out until node+jq+claude), all
  installed via one `brew install`. Then https-clones/updates this repo, symlinks hooks, merges
  hook registration into `~/.claude/settings.json` via `jq`, adds `bin/` to `PATH`, and — given
  a seed archive (arg, `MMM_SEED`, or prompt) — runs `mmm unpack`. Idempotent — same command
  installs and updates. `MMM_NONINTERACTIVE=1` skips the screen.
- **`integrations/mcp-server.mjs`** — dependency-free stdio MCP server (hand-rolled JSON-RPC,
  no SDK): `mmm_query`/`mmm_list`/`mmm_read`/`mmm_write`, paths confined to `~/.mmm`. For MCP
  clients without file access to the store; `install.sh` registers it for Cursor.
- **`integrations/bootstrap.mdc`** — Cursor rule (symlinked to `~/.cursor/rules/`) giving
  Cursor the same wiki-routing awareness Claude Code gets from `CLAUDE.md` + hooks, since
  Cursor has no MCP access to the wiki paths.
- **`content-rules.md`** — the actual rules every wiki page follows (page format, placement
  rule, `tasks.md` convention). The `mmm import`/`mmm tidy` prompts, agent instructions and MCP
  `mmm_write` point here rather than duplicating it.

## Key design points

- **Two roots, deliberately**: `~/mmm` (tool, no data) vs `~/.mmm` (data, private). `mmm pack`
  only ever archives `~/.mmm`.
- **`~/.mmm` is a local git repo** (`snapshot()` in `bin/mmm`, which the hooks and MCP
  server call): committed at session start and end and before pack/unpack (`mmm snapshot`), never pushed. `.git` is
  not archived by pack and is skipped by every tree walk (plan-tax "paid" check, page count).
- **Registry keyed by git remote** (compared via `remote_id()`/`remoteId()`, so ssh and https spellings of one repo match; an ssh host alias does not), not filesystem path — `resolve_path()` in `bin/mmm` walks
  `searchRoots` to relocate a project if its cached `pathHint` no longer matches. A second
  worktree/clone of an already-registered remote shares that project's wiki (one project, one
  wiki); `mmm init --merge` is required if it grew independent content, to avoid silently
  clobbering same-named files.
- **A domain's root is an optional, per-machine hint**, like `pathHint` — `registry.json`'s
  `domains[d].sources` (the `host/owner` pointcut) is what's portable. A domain matches only its
  own `sources`, never host alone: a folder can hold both your org's repos and third-party
  clones on the same host, and the first `mmm init --domain` with no `--from` lists the
  `host/owner` groups found instead of guessing which ones are yours.
- **`mmm doctor` is the only enforced gate** — nothing about wiki content is enforced on
  commits; `pack` runs the full doctor battery first and refuses to write an archive if it
  fails. `pack --project`/`--domain`/`--global` scopes which pages' FAIL/WARN block it to the shipped
  tiers (`MMM_DOCTOR_SCOPE`), but `[[wikilink]]` resolution always runs whole-tree.
- **`mmm ask`** reduces the natural-language question to an `rg` alternation pattern
  (stopword-filtered) before calling `mmm-query.py --json`, then pipes those excerpts into one
  scoped `claude -p` call — never a raw semantic search.
- **`mmm import`** and **`mmm tidy`** hand off to an interactive `claude` session (not scripted) with
  `content-rules.md` as its instructions, since placement/normalization is a judgment call.

## Testing / verification

`tests/smoke.sh` (plain bash, throwaway `HOME`, never touches the real `~/.mmm`) runs
`init`, `doctor` and `q` end to end, with rsync/7z/claude hidden from `PATH` for the commands
that shouldn't need them. `tests/install.sh` drives `install.sh` through a pty (`script`) with a
stub `brew`: no-brew refusal, setup-screen keyboard/mouse/cascade, non-interactive mode, seeded
install (unpack + linking), and `unpack`'s registry merge. Beyond that, `mmm doctor` (`cmd_doctor` in `bin/mmm`) is the closest thing to CI: secret
scan, git-ignore check, symlink health (`cmd_status`), structural checks (`mmm-doctor.py`),
companion-plugin check. Run it after any change touching `bin/mmm`, `bin/mmm-*.py`, or
`content-rules.md`. There's no separate lint/build command — `bash -n bin/mmm` and
`python3 -m py_compile bin/*.py` are reasonable syntax-only sanity checks before relying on
`mmm doctor` for the rest.

`hooks/*.mjs` have no automated test (`node --check` only). Verify by hand: throwaway `HOME`
(hooks use `os.homedir()`, not `$MMM_HOME`), stub `claude` on `PATH` recording its prompt, feed
stdin JSON.

## Working in this repo

- Security rules: `docs/SECURITY.md`.
- Read the function you're closest to touching before adding a new one alongside it — the
  codebase is deliberately small and flat (one file per concern), not a framework.
- Don't add a dependency or package manager for what a stdlib call or an already-common CLI
  tool already does — this is a hard constraint here, not just a style preference (see `need`
  calls at the top of `bin/mmm` and the tool list in `install.sh`).
- Comments in this codebase explain *why*, never *what* — match that style in any new code
  (see existing comments in `bin/mmm` and the hooks for the tone).
