#!/usr/bin/env python3
"""mmm query — rg with wiki-structure awareness: rank frontmatter hits over body hits,
group by page, surface tags/[[links]] for free, walk global first."""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n", re.DOTALL)
TAG_DISPLAY_CAP = 7
LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
TITLE_RE = re.compile(r'^title:\s*"?(.*?)"?\s*$', re.MULTILINE)
TAGS_RE = re.compile(r"^tags:\s*(\[.*\])\s*$", re.MULTILINE)


def parse_frontmatter(text: str):
    m = FRONTMATTER_RE.match(text)
    if not m:
        return "", []
    fm = m.group(1)
    title_m = TITLE_RE.search(fm)
    tags_m = TAGS_RE.search(fm)
    title = title_m.group(1) if title_m else ""
    tags = []
    if tags_m:
        try:
            tags = json.loads(tags_m.group(1).replace("'", '"'))
        except json.JSONDecodeError:
            tags = [t.strip(' "\'') for t in tags_m.group(1).strip("[]").split(",") if t.strip()]
    return title, tags


def rg_matches(term: str, dirs: list[Path]) -> dict[str, list[tuple[int, str]]]:
    existing = [str(d) for d in dirs if d.is_dir()]
    if not existing:
        return {}
    proc = subprocess.run(
        ["rg", "--json", "-i", "--glob", "*.md", "--", term, *existing],
        capture_output=True, text=True,
    )
    hits: dict[str, list[tuple[int, str]]] = {}
    for line in proc.stdout.splitlines():
        try:
            obj = json.loads(line)
        except json.JSONDecodeError:
            continue
        if obj.get("type") != "match":
            continue
        path = obj["data"]["path"]["text"]
        line_number = obj["data"]["line_number"]
        snippet = obj["data"]["lines"]["text"].strip()
        hits.setdefault(path, []).append((line_number, snippet))
    return hits


def subdirs(parent: Path) -> list[Path]:
    return sorted(p for p in parent.iterdir() if p.is_dir()) if parent.is_dir() else []


def project_domains(root: Path, project: str) -> list[str]:
    try:
        registry = json.loads((root / "registry.json").read_text())
    except (OSError, json.JSONDecodeError):
        return []
    return registry.get("projects", {}).get(project, {}).get("domains", [])


def search_dirs(root: Path, args) -> list[Path]:
    global_dir, domains, projects = root / "global", root / "domains", root / "projects"
    if args.global_only:
        return [global_dir]
    if args.domain:
        return [global_dir, domains / args.domain]
    if args.project:
        return [global_dir, *(domains / d for d in project_domains(root, args.project)), projects / args.project]
    return [global_dir, *subdirs(domains), *subdirs(projects)]


def page_result(path: str, line_hits: list[tuple[int, str]], terms: list[str]) -> dict:
    text = Path(path).read_text(errors="replace")
    title, tags = parse_frontmatter(text)
    header = FRONTMATTER_RE.match(text)
    header_lines = header.group(0).count("\n") if header else 0
    frontmatter_hit = any(t in field.lower() for t in terms for field in (title, *tags))
    # a hit inside the YAML header just re-shows title:/tags: already printed above —
    # only surface body snippets, so a frontmatter-only hit still scores 2 but shows nothing redundant
    body_snippets = sorted({(ln, s) for ln, s in line_hits if ln > header_lines})
    return {
        "file": path,
        "title": title,
        "tags": tags,
        "links": sorted(set(LINK_RE.findall(text))),
        "score": 2 if frontmatter_hit else 1,
        "snippets": [s for _, s in body_snippets[:3]],
    }


def tier_rank(root: Path, path: str) -> int:
    return next((i for i, tier in enumerate(("global", "domains")) if str(root / tier) in path), 2)


def top_pages(results: list[dict], terms: list[str], count: int) -> list[dict]:
    def rank(r: dict):
        text = r["text"].lower()
        head = f'{r["title"]} {" ".join(r["tags"])} {Path(r["file"]).stem}'.lower()
        return -sum((t in text) + 2 * (t in head) for t in terms), -sum(text.count(t) for t in terms)

    pages = [{"file": r["file"], "title": r["title"], "tags": r["tags"],
              "text": Path(r["file"]).read_text(errors="replace")} for r in results]
    return [{k: r[k] for k in ("file", "title", "text")} for r in sorted(pages, key=rank)[:count]]


def print_result(r: dict) -> None:
    print(f"\n{r['file']}")
    if r["title"]:
        print(f"  title: {r['title']}")
    if r["tags"]:
        rest = len(r["tags"]) - TAG_DISPLAY_CAP
        suffix = f" (+{rest} more)" if rest > 0 else ""
        print(f"  tags: {', '.join(r['tags'][:TAG_DISPLAY_CAP])}{suffix}")
    if r["links"]:
        print(f"  links: {', '.join(r['links'])}")
    for s in r["snippets"]:
        print(f"  > {s}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("mmm_home")
    ap.add_argument("terms", nargs="+", help="one term, or several bare words = must all appear (AND)")
    ap.add_argument("--project")
    ap.add_argument("--domain")
    ap.add_argument("--global-only", action="store_true")
    ap.add_argument("--json", action="store_true")
    ap.add_argument("--any", type=int, metavar="N", help="rank pages by how many terms they match, print the top N with full text")
    args = ap.parse_args()

    root = Path(args.mmm_home)
    dirs = search_dirs(root, args)

    def search(terms):
        hits = [rg_matches(t, dirs) for t in terms]
        combine = set.union if args.any else set.intersection
        return hits, combine(*(set(h) for h in hits))

    per_term_hits, common_files = search(args.terms)
    words = [w for t in args.terms for w in t.split()]
    if not common_files and len(words) > len(args.terms):
        print("mmm query: no exact phrase match, showing pages with all the words", file=sys.stderr)
        args.terms = words
        per_term_hits, common_files = search(words)
    if not common_files:
        print(f"mmm query: no matches for all of {args.terms!r}", file=sys.stderr)
        return 1

    terms = [t.lower() for t in args.terms]
    results = [page_result(path, [hit for h in per_term_hits for hit in h.get(path, [])], terms) for path in common_files]
    results.sort(key=lambda r: (-r["score"], tier_rank(root, r["file"]), r["file"]))

    if args.any:
        print(json.dumps(top_pages(results, terms, args.any), indent=2))
    elif args.json:
        print(json.dumps(results, indent=2))
    else:
        for r in results:
            print_result(r)
    return 0


if __name__ == "__main__":
    sys.exit(main())
