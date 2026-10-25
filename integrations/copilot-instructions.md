# Memory (mmm)

Follow each repository's existing `CLAUDE.md` (or `AGENTS.md`) as its canonical guidance. Do not create per-project `copilot-instructions.md` files that duplicate it.

Cross-project knowledge lives at `~/.omc/wiki/`, project-specific at `<repo>/.omc/wiki/` —
both symlinked into the `~/.mmm` store. Read and write those paths as plain markdown files.

- **Before acting:** read `~/.omc/wiki/memory/MEMORY.md` (global preferences, always apply) and `~/.omc/wiki/index.md`.
- **Look something up:** run `mmm q "<term>"` first — instant, free, no model call — before grepping or re-deriving it.
- **Capture before finishing a task:** if it produced a durable finding (multi-file investigation, architecture decision, a bug's root cause), update the wiki page that already covers it — create one only if nothing does. Follow `~/mmm/content-rules.md` (bite-sized, one topic, cross-linked).
- **New project:** `mmm init <path>` links it in — idempotent, safe to re-run.
- **Health check:** `mmm doctor` before handing off or packing.
