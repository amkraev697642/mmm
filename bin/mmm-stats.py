#!/usr/bin/env python3
# mmm stats: code metrics of every registered project through km, worst first, against each project's saved base.
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from datetime import date

STORE = os.environ.get("MMM_HOME") or os.path.expanduser("~/.mmm")
REGISTRY = os.path.join(STORE, "registry.json")
LIMIT = 15
MANIFESTS = ("pubspec.yaml", "package.json", "pom.xml", "build.gradle", "pyproject.toml", "setup.py")
SAVED = ("score", "lines", "over15", "worst", "dup", "tests", "gone", "cycle", "leaks")
# git's own variables would point every command below at the repo a hook runs in
ENV = {**{k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, "GIT_LFS_SKIP_SMUDGE": "1"}


def run(cwd, *cmd):
    return subprocess.run(cmd, cwd=cwd, env=ENV, capture_output=True, text=True, errors="replace")


def km(cwd, *args):
    out = run(cwd, "km", *args, "--format", "json")
    try:
        return json.loads(out.stdout)
    except ValueError:
        return None


def git(cwd, *args):
    return run(cwd, "git", *args).stdout.strip()


def each(cwd, paths, command, *args):
    return [r for r in (km(cwd, command, p, *args) for p in paths) if r]


def share(part, whole):
    return round(100 * part / whole, 1) if whole else None


def quality(cwd, paths):
    scores = [s for s in each(cwd, paths, "score") if s.get("score") is not None]
    lines = sum(s["total_loc"] for s in scores)
    if not lines:
        return None
    # without a top, km lists only the first files
    functions = [{**f, "path": x["path"]} for r in each(cwd, paths, "cogcom", "--top", "1000000") for x in r for f in x["functions"]]
    dups = [d["metrics"] for d in each(cwd, paths, "dups")]
    return {
        "score": round(sum(s["score"] * s["total_loc"] for s in scores) / lines, 1),
        "lines": lines,
        "over15": sum(f["complexity"] > LIMIT for f in functions),
        "worst": max((f["complexity"] for f in functions), default=0),
        "dup": share(sum(d["duplicated_lines"] for d in dups), sum(d["total_code_lines"] for d in dups)),
        "functions": functions,
    }


def hotspots(cwd, paths, functions, top):
    found = [h for r in each(cwd, paths, "hotspots", "--since", "6m", "--complexity", "cogcom", "--top", str(top)) for h in r]
    worst = {}
    for f in sorted(functions, key=lambda f: f["complexity"]):
        worst[f["path"].removeprefix("./")] = {"name": f["name"], "complexity": f["complexity"]}
    return [{"path": h["path"], "commits": h["commits"], "complexity": h["complexity"], "worst": worst.get(h["path"].removeprefix("./"))}
            for h in sorted(found, key=lambda h: -h["score"])[:top]]


# tests often sit outside the measured paths, so they are counted in the package around each path
def package_roots(cwd, paths):
    def root(path):
        while path and not any(os.path.exists(os.path.join(cwd, path, m)) for m in MANIFESTS):
            path = os.path.dirname(path)
        return path or "."
    roots = {root("" if p == "." else p.rstrip("/")) for p in paths}
    return ["."] if "." in roots else [r for r in roots if not any(r.startswith(f"{o}/") for o in roots)]


def test_lines(cwd, paths):
    def code(*args):
        return sum(r["totals"]["code"] for r in each(cwd, package_roots(cwd, paths), "loc", "--kind", "code", *args))
    return code("--include-tests") - code()


# by name, not by email as km counts: a person with a second address would look gone
def owners(cwd, paths):
    lines, active = Counter(), set()
    for r in each(cwd, paths, "knowledge", "--bus-factor", "--since", "1y", "--no-copies"):
        for c in r["contributors"]:
            lines[c["author"]] += c["lines"]
            if c["active"]:
                active.add(c["author"])
    total = sum(lines.values())
    return {
        "gone": share(sum(n for a, n in lines.items() if a not in active), total),
        "authors": [{"name": a, "share": share(n, total), "active": a in active} for a, n in lines.most_common(3)],
    }


# None where km cannot read the imports: "no cycles" would be a false comfort there
def largest_cycle(cwd, paths):
    graphs = each(cwd, paths, "deps")
    if any(u["language"] in ("Dart", "Swift", "Objective-C") for g in graphs for u in g["unsupported"]):
        return None
    return max((len(c["files"] if isinstance(c, dict) else c) for g in graphs for c in g["cycles"]), default=0)


def secrets(cwd, *args):
    found = {f["path"]: sum(s["kind"] == "hard_coded_secret" for s in f["smells"]) for f in km(cwd, "infra", "smells", ".", *args) or []}
    return {p: n for p, n in found.items() if n}


def together(cwd, paths):
    pairs = [t for r in each(cwd, paths, "tc", "--min-strength", "0.5", "--min-shared", "5", "--since", "1y") for t in r
             if os.path.dirname(t["file_a"]) != os.path.dirname(t["file_b"])]
    return [{"files": [t["file_a"], t["file_b"]], "commits": t["shared_commits"]} for t in sorted(pairs, key=lambda t: -t["shared_commits"])[:3]]


def stale_docs(cwd):
    return [{"path": d["document"], "days": d["days_behind"], "commits": d["commits"]} for d in km(cwd, "docs", "stale", ".") or []
            if d["days_behind"] >= 30 and d["commits"] >= 3]


def measure(cwd, paths, top, deep):
    m = quality(cwd, paths)
    if not m:
        return None
    m["hotspots"] = hotspots(cwd, paths, m.pop("functions"), top)
    if deep:
        found = secrets(cwd)
        m.update(owners(cwd, paths), tests=share(test_lines(cwd, paths), m["lines"]), cycle=largest_cycle(cwd, paths),
                 leaks=sum(found.values()), leak_files=sorted(found), together=together(cwd, paths), stale_docs=stale_docs(cwd))
    return m


# a shared clone holds the committed code and its history, and leaves the checkout alone
def committed(repo, paths):
    with tempfile.TemporaryDirectory(prefix="mmm-stats.") as tmp:
        if run(tmp, "git", "clone", "-q", "--shared", repo, "code").returncode:
            return None
        m = measure(os.path.join(tmp, "code"), paths, 1, True)
    return m and {"date": date.today().isoformat(), "commit": git(repo, "rev-parse", "--short=9", "HEAD"), **{k: m[k] for k in SAVED}}


def detect_paths(cwd):
    def has(*parts):
        return os.path.exists(os.path.join(cwd, *parts))
    if has("pubspec.yaml") and has("lib"):
        return "lib"
    found = next((d for d in ("src/main", "src") if has(d)), ".")
    code = (km(cwd, "loc", found, "--kind", "code") or {}).get("totals", {}).get("code")
    return found if code else "none"


def save_registry(changes):
    with open(REGISTRY, encoding="utf-8") as f:
        registry = json.load(f)
    for key, change in changes.items():
        registry["projects"][key].update(change)
    with tempfile.NamedTemporaryFile("w", dir=STORE, delete=False, encoding="utf-8") as f:
        f.write(json.dumps(registry, indent=2, ensure_ascii=False) + "\n")
    os.replace(f.name, REGISTRY)


def cell(row, name, unit=""):
    value, before = row.get(name), row["base"].get(name)
    if value is None:
        return "-"
    delta = round(value - before, 1) if before is not None else 0
    return f"{value:,}{unit}" + (f" ({delta:+,})" if delta else "")


def hotspot_text(h):
    return f"{os.path.basename(h['path'])} ({h['commits']} commits)"


def table(rows):
    head = ["project", "score", "lines", f"over {LIMIT}", "worst", "dup", "tests/100", "gone", "cycle", "worst hotspot"]
    body = [[r["project"], cell(r, "score"), cell(r, "lines"), cell(r, "over15"), cell(r, "worst"), cell(r, "dup", "%"), cell(r, "tests"),
             cell(r, "gone", "%"), cell(r, "cycle"), hotspot_text(r["hotspots"][0]) if r["hotspots"] else "-"] for r in rows]
    widths = [max(map(len, column)) for column in zip(head, *body)]
    for line in [head, *body]:
        print("  ".join([line[0].ljust(widths[0]), *(c.rjust(w) for c, w in zip(line[1:-1], widths[1:-1])), line[-1]]))


def details(row, top):
    lines = [f"hotspot {h['path']}: {h['commits']} commits, complexity {h['complexity']}" + (f", worst {h['worst']['name']} {h['worst']['complexity']}" if h["worst"] else "")
             for h in (row["hotspots"] if top else [])]
    lines += [f"written by {a['name']} {a['share']}%" + ("" if a["active"] else ", no commit here for a year") for a in row.get("authors", [])]
    lines += [f"change together: {t['files'][0]} and {t['files'][1]}, {t['commits']} commits" for t in row.get("together", [])]
    lines += [f"behind its code: {d['path']}, {d['days']} days and {d['commits']} commits" for d in row.get("stale_docs", [])]
    files = row.get("leak_files", [])
    if files:
        lines.append(f"{row['leaks']} secrets in plain text: {', '.join(files[:3])}" + (f" and {len(files) - 3} more files (--json)" if files[3:] else ""))
    if lines:
        print(f"\n{row['project']}\n  " + "\n  ".join(lines))


def show(rows, args):
    table(rows)
    for r in rows:
        details(r, args.hotspots)
        if r.get("leaks") and "leak_files" not in r:
            print(f"\n{r['project']}: {r['leaks']} secrets in deployment files -- mmm stats {r['project']}")
    print(f"\nover {LIMIT}: functions above that complexity; worst: the highest; tests/100: test lines per 100 code lines; gone: written by people with"
          "\nno commit there for a year; cycle: files in the largest import cycle; (+/-): change from the base")


def set_base(projects, places, keys):
    found = {k: detect_paths(places[k]) for k in keys if k in places and "score" not in projects[k]}
    for key, paths in found.items():
        projects[key]["score"] = paths
        print(f"mmm: {key} code to measure = {paths} (change: mmm score --set '<paths|none>' {places[key]})")
    save_registry({k: {"score": p} for k, p in found.items()})
    bases = measure_all(projects, places, keys, lambda key, paths: committed(places[key], paths))
    save_registry({k: {"base": b} for k, b in bases.items()})
    for key, base in bases.items():
        print(f"mmm: {key} base = score {base['score']}, {base['lines']:,} lines at {base['commit']}")


def code_paths(info):
    paths = info.get("score", "none")
    return [] if paths == "none" else paths.split()


def measure_all(projects, places, keys, one):
    wanted = [k for k in keys if k in places and code_paths(projects[k])]
    with ThreadPoolExecutor(4) as pool:
        done = dict(zip(wanted, pool.map(lambda k: one(k, code_paths(projects[k])), wanted)))
    for key in (k for k, v in done.items() if not v):
        print(f"SKIP: {key} could not be measured in: {projects[key]['score']} -- mmm score --set '<paths|none>' {places[key]}", file=sys.stderr)
    return {k: v for k, v in done.items() if v}


def stats(projects, places, args):
    unknown = [k for k in args.projects if k not in projects]
    if unknown:
        sys.exit(f"mmm stats: not a registered project: {', '.join(unknown)}")
    keys = args.projects or list(projects)
    if args.set_base:
        return set_base(projects, places, keys)
    found = measure_all(projects, places, keys, lambda key, paths: measure(places[key], paths, args.hotspots or 1, bool(args.projects)))
    bases = {k: projects[k].get("base", {}) for k in found}
    rows = sorted(({"project": k, **{n: bases[k][n] for n in SAVED[5:] if n in bases[k]}, **m, "base": bases[k]} for k, m in found.items()), key=lambda r: r["score"])
    if args.json:
        print(json.dumps(rows, ensure_ascii=False))
    elif rows:
        show(rows, args)


# where the branch left the default branch, else the commit of the saved base
def compare_with(root, info, since=None):
    if since:
        return git(root, "rev-parse", "-q", "--verify", f"{since}^{{commit}}")
    return git(root, "merge-base", "origin/HEAD", "HEAD") or git(root, "rev-parse", "-q", "--verify", f"{info.get('base', {}).get('commit')}^{{commit}}")


# (files that got worse, reasons a path could not be compared)
def worse_files(root, info, ref):
    worse, skipped = [], []
    for path in code_paths(info):
        out = run(root, "km", "score", path, "--trend", ref, "--fail-if-worse", "--gate-scope", "changed", "--format", "terse")
        # km warns first when the path is new on the branch, so the verdict is not always the first line
        _, failed, places = out.stderr.partition("error: quality gate failed")
        if failed:
            worse += [line.strip() for line in places.splitlines() if line.startswith("  ")]
        elif out.returncode:
            skipped.append(f"code score did not run for {path}: {(out.stderr.strip() or 'no message').splitlines()[0]}")
    return worse, skipped


def compare(key, root, info, since=None):
    ref = compare_with(root, info, since)
    if not ref:
        print(f"SKIP: {key} code score has no commit to compare with" + (f": {since}" if since else f" -- mmm stats --set-base {key}"))
        return None, []
    worse, skipped = worse_files(root, info, ref)
    for reason in skipped:
        print(f"SKIP: {key} {reason}")
    return ref, worse


def files(key, root, info, since=None):
    if not code_paths(info):
        return None
    ref, worse = compare(key, root, info, since)
    for line in worse:
        print(f"WARN: {key} {line}")
    return ref


def new_secrets(root, ref):
    with tempfile.TemporaryDirectory(prefix="mmm-stats.") as tmp:
        now = secrets(root, "--since-ref", ref)
        for path in now:
            old = os.path.join(tmp, path)
            os.makedirs(os.path.dirname(old), exist_ok=True)
            with open(old, "w", encoding="utf-8") as f:
                f.write(git(root, "show", f"{ref}:{path}"))
        before = secrets(tmp) if now else {}
    return [p for p, n in now.items() if n > before.get(p, 0)]


def forgotten(root, ref):
    impact = km(root, "impact", ".", "--since-ref", ref, "--since", "1y", "--min-confidence", "0.75") or {}
    usual = [f"{m['path']} usually changes with {m['triggers'][0]['path']}" for m in impact.get("logical_radius", {}).get("missing", [])]
    documents = sorted((d for d in impact.get("documentation", {}).get("stale", []) if d["signal"] != "co_changed"), key=lambda d: not d["gone"])
    return usual[:3] + [f"{d['document']} names {d['describes'][0]}, which {'is gone' if d['gone'] else 'changed'}" for d in documents[:3]]


def branch(key, root, info, since=None):
    ref = files(key, root, info, since)
    if not ref:
        return
    for path in new_secrets(root, ref):
        print(f"WARN: {key} {path} has a new secret in plain text")
    for hint in forgotten(root, ref):
        print(f"HINT: {key} maybe forgotten: {hint}")


def drop(line):
    found = re.search(r"\(-([\d.]+)\)", line)
    return float(found.group(1)) if found else 0


# one line per project; 'mmm score' has the rest
def doctor(projects, places):
    for key, info in projects.items():
        if key not in places or info.get("status") == "deprecated":
            continue
        if "score" not in info:
            print(f"WARN: {key} has no code paths to measure -- mmm stats --set-base {key}")
        elif code_paths(info):
            _, worse = compare(key, places[key], info)
            if worse:
                print(f"WARN: {key} got worse on the branch in {len(worse)} place(s), most: {max(worse, key=drop).split(', below')[0]} -- mmm score {places[key]}")
        saved = info.get("base", {}).get("leaks")
        if saved is not None and sum(secrets(places[key]).values()) > saved:
            print(f"WARN: {key} has more secrets in deployment files than its base -- mmm stats {key}")


def main():
    with open(REGISTRY, encoding="utf-8") as f:
        projects = json.load(f)["projects"]
    places = json.loads(os.environ.get("MMM_PROJECT_PATHS") or "{}")
    mode, rest = sys.argv[1] if sys.argv[1:] else "", sys.argv[2:]
    if mode == "--doctor":
        return doctor(projects, places)
    if mode in ("--files", "--branch"):
        key, *since = rest
        return {"--files": files, "--branch": branch}[mode](key, places[key], projects[key], *since)
    parser = argparse.ArgumentParser(prog="mmm stats", description="code metrics of the registered projects, worst first")
    parser.add_argument("projects", nargs="*", help="only these; also shows authors, files that change together and documents behind their code")
    parser.add_argument("--hotspots", type=int, default=0, metavar="N", help="list the N worst hotspots per project")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--set-base", action="store_true", help="save the committed code's numbers as the base to compare with")
    return stats(projects, places, parser.parse_args())


if __name__ == "__main__":
    main()
