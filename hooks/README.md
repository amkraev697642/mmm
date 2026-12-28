# mmm hooks

Claude Code hooks that make the wiki self-maintaining. `install.sh` symlinks these into
`~/.claude/hooks/` and registers them in `~/.claude/settings.json` automatically; this page is
for manual setup (no `jq`, or a settings.json install.sh couldn't safely merge into).

- **`git-host-guard.mjs`** (`PreToolUse`, matcher `Bash`) — refuses commands that write to a git
  host (`git push`, `mmm push`, writing `gh`/`glab`/`curl` calls) and tells the agent to print
  them for you instead. Rule: `docs/SECURITY.md`.
- **`plan-tax-mark.mjs`** (`PostToolUse`, matcher `ExitPlanMode`) — marks a debt: plan mode was
  used, so a real finding or decision probably needs writing down somewhere.
- **`plan-tax-collect.mjs`** (`Stop`, matcher `*`) — if a debt exists and nothing under `~/.mmm`
  has changed since it was marked, nags once with a filing instruction. Clears itself silently
  once something *has* changed.
- **`wiki-brief.mjs`** (`SessionStart`, matcher `*`) — a ≤10-line brief for the agent: page
  count, the current project's open tasks, a pointer to the right `index.md`. You see the open
  tasks too; started in your home folder, you see every project that has some. Also snapshots
  `~/.mmm` into its local git repo first, so every session starts from a restore point.
  `session-harvest.mjs` commits again at session end, under the session's date and id.
- **`wiki-recall.mjs`** (`PostToolUse`, matcher `Read|Edit|Write|MultiEdit`) — when a touched
  file matches a page's `applies_to:` globs or is cited in its `sources:`, injects a one-line
  pointer to that page. Each page at most once per session. A newly written source file (tests
  aside) also gets asked what it reuses, also when a shell command wrote it (a second
  registration under `Bash`), so a copy is noticed while it is still one file.
- **`session-harvest.mjs`** (`SessionEnd`, matcher `*`) — one `claude -p --model haiku` call
  (in a detached child, so it never blocks session exit) pulls durable findings and
  judgment calls into the project's `log.md` (nothing for an unregistered directory) and reusable shell tricks into `global/terminal-fu/log.md`. Skips short
  sessions (< 20 turns) and no-ops on the nested call's own SessionEnd (`MMM_HARVESTING=1`).
  `mmm harvest [--since 30d]` backfills past transcripts the hook never saw.

Manual registration — add to `~/.claude/settings.json`'s `hooks` key:

```json
{
  "hooks": {
    "PreToolUse": [
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/git-host-guard.mjs"}]}
    ],
    "PostToolUse": [
      {"matcher": "ExitPlanMode", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/plan-tax-mark.mjs"}]},
      {"matcher": "Read|Edit|Write|MultiEdit", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/wiki-recall.mjs"}]},
      {"matcher": "Bash", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/wiki-recall.mjs"}]}
    ],
    "Stop": [
      {"matcher": "*", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/plan-tax-collect.mjs"}]}
    ],
    "SessionStart": [
      {"matcher": "*", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/wiki-brief.mjs"}]}
    ],
    "SessionEnd": [
      {"matcher": "*", "hooks": [{"type": "command", "command": "node ~/.claude/hooks/session-harvest.mjs"}]}
    ]
  }
}
```

If `settings.json` already has hooks under any of these events, merge the arrays — don't
replace the whole `hooks` key.
