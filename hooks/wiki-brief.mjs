#!/usr/bin/env node
// SessionStart: the read tax is the thing to avoid, so the agent gets <=10 lines and never a page body.
// Open tasks also go to systemMessage, which the user sees, so the session starts by picking one.
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { remoteId } from './remote-id.mjs';

let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let data = {};
  try { data = JSON.parse(input); } catch { /* fall back to process.cwd() below */ }
  const cwd = data.cwd || process.cwd();
  const mmmData = join(homedir(), '.mmm');

  // a harvest's nested claude -p is not a working session: no brief, and no commit per harvest
  if (process.env.MMM_HARVESTING === '1' || !existsSync(mmmData)) { process.stdout.write(''); return; }

  snapshot(mmmData);
  // mid-task restarts keep the context lines but must not reprint the list or ask what to do
  const resumed = data.source === 'compact' || data.source === 'resume';

  const totalPages = countMdFiles(mmmData);
  const lines = [`[mmm: ${totalPages} pages at ~/.mmm]`];

  const project = resolveProject(cwd, mmmData);
  const projectKey = project?.key ?? null;
  let shown = '';
  if (projectKey) {
    if (project.status === 'deprecated') lines.push(`${projectKey}: DEPRECATED, see ${project.supersededBy || 'the registry'} -- no new work here`);
    else if (!project.verify) lines.push(`${projectKey}: no verify command -- ask the user for one (mmm verify --set)`);
    else if (project.verify !== 'none') lines.push(`${projectKey}: check your work with 'mmm verify'`);
    const items = openTasks(mmmData, projectKey);
    if (items.length) {
      lines.push(`${projectKey}: ${items.length} open task(s)`);
      shown = [`${projectKey}: ${items.length} open task(s)`, ...items.slice(0, 10).map((t, i) => `  ${i + 1}. ${truncate(t, 90)}`), 'What do you want to do?'].join('\n');
      for (const t of items.slice(0, 5)) lines.push(`  - ${truncate(t, 90)}`);
      if (!resumed) lines.push('The user sees this list. If their first message names no task, ask which one before doing anything.');
    }
    const noteCount = logEntryCount(join(mmmData, 'projects', projectKey, 'log.md'));
    if (noteCount) lines.push(`${projectKey}: ${noteCount} session note(s) in log.md — 'mmm tidy'`);
    if (project.domains.length) {
      lines.push(`domains: ${project.domains.map((d) => `${d} -> ~/.mmm/domains/${d}/index.md`).join(', ')}`);
    }
    const ready = !resumed && plannable(mmmData, projectKey);
    if (ready) {
      lines.splice(1, 0, `Web review of ${ready.date} is ready (~/.mmm/${ready.page}): offer to plan this week from it.`);
      shown = [`Web review of ${ready.date} is ready -- want to plan the week?`, shown].filter(Boolean).join('\n');
    }
    lines.push(`See ~/.mmm/projects/${projectKey}/index.md`);
  } else {
    lines.push('See ~/.mmm/global/index.md');
  }

  if (cwd === homedir()) shown = overview(mmmData);
  process.stdout.write(JSON.stringify({
    ...(shown && !resumed && { systemMessage: shown }),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.slice(0, 10).join('\n') },
  }));
});

// a new upstream review is offered once per project, in the projects it feeds
function plannable(mmmData, key) {
  try {
    const { weekly } = JSON.parse(readFileSync(join(mmmData, 'registry.json'), 'utf8'));
    if (!weekly?.reviewedAt || !(weekly.web || []).some((s) => s.feeds.includes(key))) return null;
    const marker = join(homedir(), '.cache', 'mmm', `planned-${key}`);
    if (existsSync(marker) && readFileSync(marker, 'utf8') === weekly.reviewedAt) return null;
    mkdirSync(join(homedir(), '.cache', 'mmm'), { recursive: true });
    writeFileSync(marker, weekly.reviewedAt);
    return { date: weekly.reviewedAt, page: weekly.reviewPage };
  } catch { return null; }
}

function openTasks(mmmData, key) {
  try { return [...readFileSync(join(mmmData, 'projects', key, 'tasks.md'), 'utf8').matchAll(/^- \[ \] (.+)$/gm)].map((m) => m[1]); }
  catch { return []; }
}

// started in the home folder: every project with something open
function overview(mmmData) {
  let registry = {};
  try { registry = JSON.parse(readFileSync(join(mmmData, 'registry.json'), 'utf8')); } catch { return ''; }
  const open = Object.entries(registry.projects || {})
    .filter(([, info]) => info.status !== 'deprecated')
    .map(([key]) => [key, openTasks(mmmData, key).length])
    .filter(([, n]) => n)
    .sort((a, b) => b[1] - a[1]);
  return open.length ? ['mmm projects with open tasks:', ...open.map(([key, n]) => `  ${key}: ${n}`)].join('\n') : '';
}

// a restore point before this session's agent touches anything -- the same commit `mmm git log`
// shows, so a page clobbered mid-session is one `mmm git checkout` away
function snapshot(mmmData) {
  if (!existsSync(join(mmmData, '.git'))) return;
  const git = (args) => execSync(`git -C "${mmmData}" -c user.name=mmm -c user.email=mmm@localhost ${args}`,
    { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    git('add -A');
    try { git('diff --cached --quiet'); } catch { git('commit -q -m "mmm: before session"'); }
  } catch { /* a locked index or broken repo must never block a session start */ }
}

function countMdFiles(dir) {
  let n = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) n += countMdFiles(p);
    else if (e.name.endsWith('.md')) n += 1;
  }
  return n;
}

// returns { key, domains } so the brief can point at both this project's wiki and any domain
// tiers woven into it (many-to-many: a project can carry more than one)
function resolveProject(cwd, mmmData) {
  try {
    const remote = execSync('git remote get-url origin', { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    const registry = JSON.parse(readFileSync(join(mmmData, 'registry.json'), 'utf8'));
    for (const [key, info] of Object.entries(registry.projects || {})) {
      if (remoteId(info.remote) === remoteId(remote)) return { key, domains: info.domains || [], verify: info.verify, status: info.status, supersededBy: info.superseded_by };
    }
  } catch { /* not a git repo, or no matching registry entry */ }
  return null;
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function logEntryCount(logPath) {
  try { return (readFileSync(logPath, 'utf8').match(/^## \[/gm) || []).length; }
  catch { return 0; }
}
