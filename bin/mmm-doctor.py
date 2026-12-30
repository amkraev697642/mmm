#!/usr/bin/env python3
"""Structural checks over an ~/mmm tree: broken [[links]], unindexed pages, oversized pages,
frontmatter completeness, page age, links into superseded pages.

Referential completeness is checked per-tier (global's own index.md, each project's own
index.md) but [[slug]] links are checked against the WHOLE tree, since pages legitimately
cross-link between tiers (a project page linking to a global decision page, etc).
"""
import json
import os
import re
import subprocess
import sys
from datetime import date, timedelta
from pathlib import Path

LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
MD_LINK_RE = re.compile(r"\[[^\]]*\]\(([^)]+\.md)\)")
# environment.md is OMC's own reserved/auto-generated file — excluded from its index by design
SKIP_NAMES = {"index.md", "log.md", "README.md", "environment.md"}
# a project's CLAUDE.md lives in the store but is the repo's file, not a wiki page -- its relative links resolve against the repo
NOT_PAGES = {"CLAUDE.md", "AGENTS.md"}
PAGE_BUDGET = 150
# plans/: design-doc prose that may illustrate [[link]] syntax without meaning a real link, and
# is explicitly not bite-sized by design. deep-research/: allowed to be long, but its [[links]]
# between real sub-pages should still be checked normally.
EXEMPT_FROM_BUDGET = {"plans", "deep-research", "skills"}
EXEMPT_FROM_LINK_CHECK = {"plans"}
# memory/: Claude Code's own auto memory, adopted into the store by `mmm init` -- its files use
# Claude Code's frontmatter (name/description/type) and link to memories that may not exist yet
# on purpose, so none of the wiki-page rules apply to it
NOT_WIKI_DIRS = {"memory"}
# skills/: same situation as memory/ but only for frontmatter -- these are Claude Code skill
# files (name/description/triggers), not wiki pages, but their [[links]] and length are still
# real wiki concerns (already handled by EXEMPT_FROM_BUDGET above), so they stay in the link graph
EXEMPT_FROM_FRONTMATTER = {"skills"}
REQUIRED_FIELDS = ("title", "category", "tags", "updated")
# tasks.md has its own two-section format in content-rules.md, no frontmatter
NO_FRONTMATTER_NAMES = SKIP_NAMES | {"tasks.md"}
STALE_DAYS = int(os.environ.get("MMM_STALE_DAYS", "180"))
FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
DATE_RE = re.compile(r"(\d{4}-\d{2}-\d{2})")
LINE_SUFFIX_RE = re.compile(r":\d+(-\d+)?$")
# key -> checkout path, resolved by bin/mmm (registry + searchRoots) since only it knows how
PROJECT_PATHS = json.loads(os.environ.get("MMM_PROJECT_PATHS") or "{}")
# set by `mmm pack --project/--domain`: tier names (project keys and/or domain names) being
# shipped. Link resolution still runs over the WHOLE tree regardless (see module docstring) --
# only which pages' issues get reported/failed on is limited to this scope. Empty = everything,
# same as plain `mmm doctor`.
SCOPE = {s for s in os.environ.get("MMM_DOCTOR_SCOPE", "").split(",") if s}
# pack only: tiers that ship in the archive. A [[link]] from a shipped page to a page in a tier that
# doesn't ship resolves here (whole tree) but dangles on the receiving machine, where doctor fails on it.
SHIPPED = {s for s in os.environ.get("MMM_DOCTOR_SHIPPED", "").split(",") if s}


def check_sources(tier_name: str, fm, updated: str):
    """Copilot-style citation check: a page lists the repo files it describes in `sources:`,
    and it's suspect once one is gone or has commits newer than the page's `updated`."""
    repo = PROJECT_PATHS.get(tier_name)
    sources = fm.get("sources") if fm else None
    if not repo or not sources:
        return []
    if isinstance(sources, str):
        sources = [sources]
    problems = []
    for src in sources:
        rel = LINE_SUFFIX_RE.sub("", src)
        if not (Path(repo) / rel).exists():
            problems.append(f"{src} no longer exists")
            continue
        if not updated:
            continue
        last = subprocess.run(["git", "-C", repo, "log", "-1", "--format=%cs", "--", rel],
                              capture_output=True, text=True).stdout.strip()
        if last and last > updated:
            problems.append(f"{src} changed {last}, page updated {updated}")
    return problems


def frontmatter(text: str):
    """Just enough YAML for the flat keys content-rules.md asks for: `k: v`, `k: [a, b]`,
    and `k:` followed by `  - item` lines. None when the page has no header at all."""
    m = FRONTMATTER_RE.match(text)
    if not m:
        return None
    fields: dict[str, object] = {}
    key = None
    for line in m.group(1).splitlines():
        item = re.match(r"^\s+-\s*(.*)$", line)
        if item and key is not None:
            if not isinstance(fields.get(key), list):
                fields[key] = []
            fields[key].append(item.group(1).strip(" \"'"))
            continue
        kv = re.match(r"^([A-Za-z_][\w-]*):\s*(.*)$", line)
        if not kv:
            continue
        key, val = kv.group(1), kv.group(2).strip()
        if val.startswith("[") and val.endswith("]"):
            fields[key] = [v.strip(" \"'") for v in re.split(r",(?![^{]*})", val[1:-1]) if v.strip()]
        else:
            fields[key] = val.strip("\"'")
    return fields


def exempt(path: Path, dirnames: set[str]) -> bool:
    return not dirnames.isdisjoint(path.parts)


def tiers(root: Path):
    yield "global", root / "global"
    domains = root / "domains"
    if domains.is_dir():
        for d in sorted(domains.iterdir()):
            if d.is_dir():
                yield d.name, d
    projects = root / "projects"
    if projects.is_dir():
        for d in sorted(projects.iterdir()):
            if d.is_dir():
                yield d.name, d


def load_pages(root: Path) -> list[tuple[str, Path]]:
    return [(tier, f) for tier, d in tiers(root) if d.is_dir() for f in d.rglob("*.md")
            if f.name not in NOT_PAGES and not exempt(f, NOT_WIKI_DIRS)]


def linking(pages):
    # log.md is a historical record (like plans/) -- a link inside it was true when written,
    # not a claim the target still exists now
    return [f for _, f in pages if f.name != "log.md" and not exempt(f, EXEMPT_FROM_LINK_CHECK)]


def with_header(pages):
    return [(tier, f) for tier, f in pages
            if f.name not in NO_FRONTMATTER_NAMES and not exempt(f, EXEMPT_FROM_FRONTMATTER)]


def slug_links(pages, texts):
    return [(f, slug.strip()) for f in linking(pages) for slug in LINK_RE.findall(texts[f])]


def dangling_md_links(pages, texts):
    return [f"{f}: ({target})" for f in linking(pages) for target in MD_LINK_RE.findall(texts[f])
            if not target.startswith(("http://", "https://")) and not (f.parent / target).exists()]


def dangling_on_receiver(pages, texts, tier_of):
    shipped = [(tier, f) for tier, f in pages if tier in SHIPPED]
    slugs = {f.stem for _, f in shipped}
    lines = [f"{f}: [[{slug}]] lives in '{tier_of[slug]}'" for f, slug in slug_links(shipped, texts)
             if slug in tier_of and slug not in slugs]
    return list(dict.fromkeys(lines))


def oversized(pages, texts):
    lengths = [(f, texts[f].count("\n") + 1) for _, f in pages
               if f.name not in SKIP_NAMES and not exempt(f, EXEMPT_FROM_BUDGET)]
    return [f"{f}: {n} lines" for f, n in lengths if n > PAGE_BUDGET]


def missing_fields(pages, meta):
    missing = [(f, [k for k in REQUIRED_FIELDS if not (meta[f] or {}).get(k)]) for _, f in pages]
    return [f"{f}: {', '.join(keys)}" for f, keys in missing if keys]


def updated(fm) -> str:
    m = DATE_RE.search(str((fm or {}).get("updated", "")))
    return m.group(1) if m else ""


def stale(pages, meta, superseded):
    before = date.today() - timedelta(days=STALE_DAYS)
    dated = [(f, updated(meta[f])) for _, f in pages if f.stem not in superseded]
    old = [(f, d) for f, d in dated if d and date.fromisoformat(d) < before]
    return [f"{f}: updated {d}" for f, d in sorted(old, key=lambda x: x[1])]


def duplicates(pages):
    by_stem: dict[str, list[tuple[str, Path]]] = {}
    for tier, f in with_header(pages):
        by_stem.setdefault(f.stem, []).append((tier, f))
    return [", ".join(str(f) for _, f in same) for same in by_stem.values()
            if len(same) > 1 and in_scope(same)]


def unindexed(root: Path):
    def index_text(d: Path) -> str:
        idx = d / "index.md"
        return idx.read_text(errors="replace") if idx.is_file() else ""

    indexes = [(d, index_text(d)) for _, d in in_scope(tiers(root))]
    return [str(f) for d, text in indexes for f in d.glob("*.md")
            if f.name not in SKIP_NAMES | NOT_PAGES and f.stem not in text]


def in_scope(tiered):
    return [(tier, x) for tier, x in tiered if not SCOPE or tier in SCOPE]


def report(level: str, lines: list[str], bad: str, good: str = "") -> bool:
    if lines:
        print(f"{level}: {bad}", *lines, sep="\n  ")
    elif good:
        print(f"PASS: {good}")
    return level == "FAIL" and bool(lines)


def main() -> int:
    root = Path(sys.argv[1])
    pages = load_pages(root)
    texts = {f: f.read_text(errors="replace") for _, f in pages}
    meta = {f: frontmatter(t) for f, t in texts.items()}
    tier_of = {f.stem: tier for tier, f in pages}
    superseded = {f.stem: fm["superseded_by"] for f, fm in meta.items() if fm and fm.get("superseded_by")}

    checked = in_scope(pages)
    headed = with_header(checked)
    # tier_of covers every tier, so a link out of the scope still resolves
    links = slug_links(checked, texts)
    scope_note = f", resolved against the full {len(pages)}-page tree" if SCOPE else ""

    failed = [
        report("FAIL", [f"{f}: [[{slug}]] has no matching page" for f, slug in links if slug not in tier_of],
               "broken [[links]]:", f"all [[links]] resolve ({len(checked)} pages checked{scope_note})"),
        bool(SHIPPED) and report("FAIL", dangling_on_receiver(pages, texts, tier_of),
               "[[links]] to pages that are not in this archive (they would dangle for the receiver; --with-global ships global):",
               "every [[link]] in the archive resolves inside the archive"),
        report("FAIL", dangling_md_links(checked, texts),
               "[text](file.md) link to a file that doesn't exist:", "every [text](file.md) link resolves to a real file"),
        report("FAIL", oversized(checked, texts),
               f"pages over the {PAGE_BUDGET}-line budget:", f"no page exceeds {PAGE_BUDGET} lines"),
    ]

    # WARN, not FAIL: these judge upkeep rather than structure, and a store written before the
    # checks existed shouldn't suddenly block pack
    report("WARN", missing_fields(headed, meta),
           "pages missing required frontmatter (content-rules.md):", "every page has title/category/tags/updated")
    report("WARN", stale(headed, meta, superseded),
           f"pages not updated in {STALE_DAYS}+ days (MMM_STALE_DAYS) -- still true?", f"no page older than {STALE_DAYS} days")
    report("WARN", [f"{f}: {problem}" for tier, f in headed for problem in check_sources(tier, meta[f], updated(meta[f]))],
           "pages whose cited sources moved on (re-check them against the code):",
           "every cited source still exists and predates its page's update")
    report("WARN", [f"{f}: [[{slug}]] is superseded by {superseded[slug]}" for f, slug in links
                    if slug in superseded and f.name not in SKIP_NAMES],
           "links into superseded pages:")
    report("WARN", duplicates(pages),
           "pages sharing a name ([[links]] can only reach one of them):", "page names are unique")
    report("WARN", unindexed(root),
           "top-level pages not mentioned in their tier's index.md:", "every top-level page has an index.md mention")

    return 1 if any(failed) else 0


if __name__ == "__main__":
    sys.exit(main())
