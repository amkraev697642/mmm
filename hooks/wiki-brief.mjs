#!/usr/bin/env node
// SessionStart: the read tax is the thing to avoid, so the agent gets <=10 lines and never a page body.
// Open tasks also go to systemMessage, which the user sees, so the session starts by picking one.
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { execSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { remoteId } from './remote-id.mjs';

const MMM_CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'mmm');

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

  const project = resolveProject(cwd, mmmData);
  const brief = project ? projectBrief(mmmData, project, resumed) : { lines: ['See ~/.mmm/global/index.md'], shown: '' };
  const lines = [`[mmm: ${countMdFiles(mmmData)} pages at ~/.mmm]`, ...brief.lines];
  const shown = cwd === homedir() ? overview(mmmData) : brief.shown;
  process.stdout.write(JSON.stringify({
    ...(shown && !resumed && { systemMessage: shown }),
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.slice(0, 10).join('\n') },
  }));
});

// lines are for the agent, shown is for the user
function projectBrief(mmmData, project, resumed) {
  const { key, domains } = project;
  const items = openTasks(mmmData, key);
  const notes = logEntryCount(join(mmmData, 'projects', key, 'log.md'));
  const review = !resumed && plannable(mmmData, key);
  const lines = [
    review && `Web review of ${review.date} is ready (~/.mmm/${review.page}): offer to plan this week from it.`,
    projectState(project),
    ...taskList(key, items, 5, '-'),
    items.length && !resumed && 'The user sees this list. If their first message names no task, ask which one before doing anything.',
    notes && `${key}: ${notes} session note(s) in log.md — 'mmm tidy'`,
    domains.length && `domains: ${domains.map((d) => `${d} -> ~/.mmm/domains/${d}/index.md`).join(', ')}`,
    `See ~/.mmm/projects/${key}/index.md`,
  ];
  const shown = [
    review && `Web review of ${review.date} is ready -- want to plan the week?`,
    ...taskList(key, items, 10),
    items.length && 'What do you want to do?',
  ];
  return { lines: lines.filter(Boolean), shown: shown.filter(Boolean).join('\n') };
}

function projectState({ key, status, supersededBy, verify }) {
  if (status === 'deprecated') return `${key}: DEPRECATED, see ${supersededBy || 'the registry'} -- no new work here`;
  if (!verify) return `${key}: no verify command -- ask the user for one (mmm verify --set)`;
  return verify === 'none' ? '' : `${key}: check your work with 'mmm verify'`;
}

// numbered unless given a bullet
function taskList(key, items, max, bullet) {
  if (!items.length) return [];
  return [`${key}: ${items.length} open task(s)`, ...items.slice(0, max).map((t, i) => `  ${bullet || `${i + 1}.`} ${truncate(t, 90)}`)];
}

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

// a restore point before this session's agent touches anything, so a clobbered page is one `mmm git checkout` away
function snapshot(mmmData) {
  if (!existsSync(join(mmmData, '.git'))) return;
  try {
    execFileSync(MMM_CLI, ['snapshot'], { stdio: 'ignore', env: { ...process.env, MMM_HOME: mmmData } });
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
