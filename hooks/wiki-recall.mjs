#!/usr/bin/env node
// PostToolUse(Read|Edit|Write|MultiEdit, Bash): the SessionStart brief can't know which files a session
// will touch, so this points at the page covering a file at the moment it's touched -- a page
// covers the files matched by its `applies_to:` globs or cited in its `sources:`. One line, only
// a pointer (never a page body), and each page at most once per session.
// A new source file also gets asked what it reuses, one written by a shell command included.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, relative } from 'node:path';
import { execSync } from 'node:child_process';
import { remoteId } from './remote-id.mjs';

const mmmData = join(homedir(), '.mmm');
const statePath = join(homedir(), '.omc', 'state', 'mmm-recall.json');
const SOURCE = /\.(dart|[cm]?[jt]sx?|java|kt|swift|m|mm|c|cc|cpp|h|hpp|rs|go|rb|py|sh)$/;
const TEST = /(^|\/)(tests?|__tests__|integration_test)\/|[._](test|spec)\./;

let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  try { run(JSON.parse(input)); } catch { done(); }
});

function done(context) {
  const out = { continue: true };
  if (context) out.hookSpecificOutput = { hookEventName: 'PostToolUse', additionalContext: context };
  process.stdout.write(JSON.stringify(out));
}

const reuse = (rel) => `[mmm] new file ${rel}: what did you search for to reuse? Say "Reuse: X; extracting: Y", or what you searched. If it imitates an existing file, extract the shared part instead.`;
const isSource = (rel) => SOURCE.test(rel) && !TEST.test(rel);

// a command names no file: look for fresh untracked sources where it ran and wherever it cd'ed
function runShell(data) {
  const command = data.tool_input?.command || '';
  const dirs = [data.cwd, ...[...command.matchAll(/(?:^|[;&|]\s*)cd\s+([^\s;&|)]+)/gm)].map((m) => unquote(m[1]).replace(/^~/, homedir()))];
  const roots = new Set(dirs.filter((d) => d && existsSync(d)).map((d) => git('rev-parse --show-toplevel', d)).filter((r) => r && !r.startsWith(mmmData)));
  const state = loadState(data.session_id);
  const asked = (state.asked ||= []);
  const fresh = [];
  for (const root of roots) {
    for (const rel of git('ls-files --others --exclude-standard', root).split('\n')) {
      const file = join(root, rel);
      if (!rel || !isSource(rel) || asked.includes(file) || Date.now() - born(file) > 10 * 60_000) continue;
      asked.push(file);
      fresh.push(rel);
    }
  }
  if (!fresh.length) return done();
  saveState(state);
  done(reuse(fresh.slice(0, 3).join(', ')));
}

function born(file) {
  try { return statSync(file).birthtimeMs; } catch { return 0; }
}

function run(data) {
  if (data.tool_name === 'Bash') return runShell(data);
  const file = data.tool_input?.file_path;
  if (!file || file.startsWith(mmmData)) return done();

  const root = git('rev-parse --show-toplevel', dirname(file));
  if (!root) return done();
  const rel = relative(root, file);
  const notes = [];
  if (data.tool_response?.type === 'create' && isSource(rel)) notes.push(reuse(rel));
  if (!existsSync(mmmData)) return done(notes.join('\n'));
  const remote = git('remote get-url origin', root);
  const key = projectKey(remote);

  const tiers = [join(mmmData, 'global')];
  for (const d of projectDomains(remote)) tiers.push(join(mmmData, 'domains', d));
  if (key) tiers.push(join(mmmData, 'projects', key));

  const state = loadState(data.session_id);
  const hits = [];
  for (const tier of tiers) {
    for (const page of mdFiles(tier)) {
      const shown = relative(mmmData, page);
      if (state.shown.includes(shown)) continue;
      const fm = frontmatter(readFileSync(page, 'utf8'));
      const patterns = [...list(fm.applies_to), ...list(fm.sources).map((s) => s.replace(/:\d+(-\d+)?$/, ''))];
      if (patterns.some((p) => globToRegex(p).test(rel))) {
        hits.push(`~/.mmm/${shown}${fm.title ? ` (${fm.title})` : ''}`);
        state.shown.push(shown);
      }
    }
  }
  if (hits.length) {
    saveState(state);
    notes.push(`[mmm] ${rel} is covered by: ${hits.slice(0, 3).join(', ')} -- read it before relying on your own reading of the code.`);
  }
  done(notes.join('\n'));
}

function git(args, cwd) {
  try { return execSync(`git ${args}`, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { return ''; }
}

function projectKey(remote) {
  if (!remote) return null;
  try {
    const registry = JSON.parse(readFileSync(join(mmmData, 'registry.json'), 'utf8'));
    for (const [key, info] of Object.entries(registry.projects || {})) if (remoteId(info.remote) === remoteId(remote)) return key;
  } catch { /* no registry yet */ }
  return null;
}

function projectDomains(remote) {
  if (!remote) return [];
  try {
    const registry = JSON.parse(readFileSync(join(mmmData, 'registry.json'), 'utf8'));
    for (const info of Object.values(registry.projects || {})) {
      if (remoteId(info.remote) === remoteId(remote)) return info.domains || [];
    }
  } catch { /* no registry yet */ }
  return [];
}

// memory/ is Claude Code's auto memory, which has no applies_to/sources of its own
function mdFiles(dir) {
  let out = [];
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === '.git' || e.name === 'memory') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out = out.concat(mdFiles(p));
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

// same subset of YAML mmm-doctor.py reads: `k: v`, `k: [a, b]`, `k:` + `  - item` lines
function frontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  const fields = {};
  if (!m) return fields;
  let key = null;
  for (const line of m[1].split('\n')) {
    const item = line.match(/^\s+-\s*(.*)$/);
    if (item && key) {
      if (!Array.isArray(fields[key])) fields[key] = [];
      fields[key].push(unquote(item[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!kv) continue;
    key = kv[1];
    const val = kv[2].trim();
    fields[key] = val.startsWith('[') && val.endsWith(']')
      ? val.slice(1, -1).split(/,(?![^{]*})/).map(unquote).filter(Boolean)
      : unquote(val);
  }
  return fields;
}

function unquote(s) { return s.trim().replace(/^["']|["']$/g, ''); }
function list(v) { return Array.isArray(v) ? v : v ? [v] : []; }

// **, *, ? and {a,b} -- enough for the globs .claude/rules and Cursor rules use
function globToRegex(glob) {
  let re = '';
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += glob[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') { re += '(?:'; depth++; }
    else if (c === '}' && depth) { re += ')'; depth--; }
    else if (c === ',' && depth) re += '|';
    else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`); } catch { return /(?!)/; }  // one bad glob can't mute every page
}

function loadState(session) {
  try {
    const s = JSON.parse(readFileSync(statePath, 'utf8'));
    if (s.session === session) return s;
  } catch { /* first touch this session */ }
  return { session: session || null, shown: [] };
}

function saveState(state) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state));
}
