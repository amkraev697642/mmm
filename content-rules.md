# mmm content rules

The rules every wiki page in `~/.mmm` follows — part of the tool, not the data, since they're
generic rules, not this user's personal content. `mmm import`, `mmm tidy`, the agent instructions
and the MCP `mmm_write` tool point here; `mmm doctor` checks the structural rules.

## Page format
- Bite-sized: one topic per page, at most 150 lines (`mmm doctor` fails a longer one).
- YAML frontmatter: `title`, `category`, `tags`, `updated` at minimum (`updated` as
  `YYYY-MM-DD`, bumped whenever the page's facts change, since doctor dates pages by it).
  Extra keys written by other tools are fine.
- Optional, project pages: `sources:` — the repo files (relative to the repo root, `path:line`
  allowed) the page's claims come from. `mmm doctor` warns once a cited file is deleted or has
  commits newer than `updated`; re-read the code, then fix the page or just bump `updated`.
  Repo paths only: a session id or URL there is reported as a missing file.
- Optional: `applies_to:` — globs relative to a repo root (`["src/billing/**", "*.sql"]`). The
  recall hook points the agent at the page when it touches a matching file (files in `sources:`
  count too). Use it for pages that should be read *before* editing that code.
- Optional: `superseded_by: "[[newer-slug]]"` when a page is kept for history but no longer
  true. Prefer updating the page in place; this is for decisions that were reversed.
- Cross-link with `[[slug]]` (resolves by bare filename stem, globally unique across the whole
  tree — don't use `[[index]]`, every tier has one and it can't disambiguate; link to `index.md`
  files with a real `[text](path/to/index.md)` link instead).
- No credentials: say where one is kept, never its value. `mmm doctor` fails on credential-shaped
  strings, and `mmm pack` then refuses to write an archive.
- Paths are relative, never absolute: repo-relative (`bin/mmm`), store-relative
  (`projects/<key>/…`), or home-relative (`~/.mmm`). The store travels with `mmm pack` to
  machines with other usernames and other checkout locations, so `/Users/<name>/…` is wrong
  everywhere but where it was written. This includes Claude Code's auto memory, which lives here too.

## Before writing
- Check whether an existing page already covers the topic — update it instead of creating a new
  one. `mmm query` is the fast way to check.
- Give every top-level page of a tier, `tasks.md` included, a one-line row in that tier's
  `index.md`. `mmm doctor` warns on an unmentioned page and fails on a link to a missing file.
- No page-count headers in any `index.md` — a hand-maintained count goes stale and misleads.
- No wiki-editorial meta-commentary in page content ("extracted from...", "moved from...",
  "this used to say..."). Git and each tier's `log.md` already own that history — a page states
  current facts, not how it got that way.

## The two exceptions to bite-sized
- **`deep-research/<topic>/`** — an investigation too long to compress into one page. Its own
  `index.md` as a table of contents, sub-pages still bite-sized individually.
- **`plans/`** — a design document worth keeping. Distinct from Claude Code's own ephemeral
  `~/.claude/plans/*.md`; this is the subset promoted to durable knowledge.

Both are exempt from the line budget. `plans/` is additionally exempt from the link checks,
since a design doc may use `[[...]]` to illustrate the syntax itself rather than as a real link.

## Files that are not pages
- `log.md` — one per tier, append-only notes (session harvest writes here). No frontmatter,
  budget or link checks. `mmm tidy` folds what is worth keeping into pages.
- `index.md` — the tier's table of contents. No frontmatter or budget.
- `memory/` (Claude Code's auto memory) and `skills/` (skill files) keep their own frontmatter.

## Placement rule
Would this help on a project outside this one's domain(s) too, or is it unrelated to any domain?
→ global (`~/.mmm/global`). Would it help every project of one domain but not projects outside
it? → that domain's wiki (`~/.mmm/domains/<name>`). Otherwise → that project's own wiki
(`~/.mmm/projects/<key>`). A domain is a cross-cutting concern (e.g. "video encoding" or
"this client's infra"), not a folder — see `mmm status`/`registry.json` for which domain(s), if
any, the current project belongs to; a project can belong to more than one. `tasks.md` is always project-local, never global,
even though it needs to travel with `mmm pack` like everything else. Likewise a project's
`CLAUDE.md`: the real file lives at `projects/<key>/CLAUDE.md` and the repo only gets a
git-ignored symlink (`mmm rebalance` maintains it), so it is never committed to the work repo.
An untracked `AGENTS.md` (the file Codex, Copilot and Cursor read) is handled the same way; a
committed one is the team's file and stays in the repo.

## Personal pages
The `personal` domain records a person, not code. It keeps dated changes of mind: add a new dated
line rather than rewriting the old one. Write only what the person said or confirmed, and mark
anything inferred as inferred.

## `tasks.md`
One per project, named exactly `tasks.md`, not `<project>-tasks.md`. No frontmatter needed. Two
sections only, in this order: `## To Implement`, `## To Test`. One line per item, `- [ ]`
checkbox, link out to the detailed page instead of inlining narrative. `(JIRA: KEY-123)` inline
once a ticket exists — never fabricate a ticket URL/key.

The session brief, `mmm weekly` and `mmm next` read only the checkbox's own line, so a wrapped
continuation is lost. `weekly` and `next` pick only from above `## To Test`.

## `goals.md`
Optional, `projects/<key>/goals.md` or `domains/personal/goals.md`. `mmm weekly` reports each
line starting `- ` or `1. ` as a goal, except one that starts with a `[[link]]`.
