#!/usr/bin/env node
// mmm next [path] [--pick] [--task N]: choose this project's best open task and run it unattended
// in a separate worktree. It leaves an uncommitted diff and a report; it never commits or pushes.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, symlinkSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { remoteId } from '../hooks/remote-id.mjs';
import { eligible, openTasks, rank } from './mmm-tasks.mjs';

const HOME = homedir();
const DATA = process.env.MMM_HOME || join(HOME, '.mmm');
const RUNS = join(HOME, '.mmm-next');
const MMM = fileURLToPath(new URL('mmm', import.meta.url));
const TURNS = 10;

const die = (msg) => { console.error(`mmm next: ${msg}`); process.exit(1); };
const read = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

const args = process.argv.slice(2);
const pickOnly = args.includes('--pick');
const taskAt = args.indexOf('--task');
const wanted = taskAt < 0 ? 0 : Number(args[taskAt + 1]);
const path = args.find((a, i) => !a.startsWith('--') && (taskAt < 0 || i !== taskAt + 1)) || '.';

let root, remote;
try { root = git(path, 'rev-parse', '--show-toplevel'); remote = git(root, 'remote', 'get-url', 'origin'); }
catch { die(`not a git repo with an origin remote: ${path}`); }
const registry = JSON.parse(read(join(DATA, 'registry.json')) || '{}');
const [key, info] = Object.entries(registry.projects || {}).find(([, p]) => remoteId(p.remote || '') === remoteId(remote))
  || die(`not a registered project -- run 'mmm init ${root}' first`);
if (info.status === 'deprecated') die(`${key} is deprecated`);
if (!eligible(registry, key, info)) die(`${key} is off limits for unattended runs (registry.json "weekly")`);

const tasks = openTasks(DATA, key, info);
if (!tasks.length) die(`${key} has no open task to implement`);
const hasVerify = info.verify && info.verify !== 'none';

if (wanted && !tasks[wanted - 1]) die(`no open task ${wanted}; there are ${tasks.length}`);
let pick = { ...tasks[wanted - 1], why: 'chosen by you' };
if (!wanted) {
  try { [pick] = rank(tasks); } catch (e) { die(e.message); }
  if (!pick) die('no open task can run unattended');
}
const task = pick.text;
console.log(`mmm next: ${key} task ${pick.n}${wanted ? '' : ` (score ${pick.score})`}: ${task}\nmmm next: ${pick.why}`);
if (pickOnly) process.exit(0);

const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
const tree = join(RUNS, `${key}-${stamp}`);
const log = `${tree}.report.md`;
mkdirSync(RUNS, { recursive: true });
git(root, 'worktree', 'add', '--detach', tree, 'HEAD');
// git-ignored files the worktree would lack; .env files stay out, they hold credentials
for (const f of ['CLAUDE.md', 'AGENTS.md', 'pubspec_overrides.yaml']) {
  if (!existsSync(join(tree, f)) && existsSync(join(root, f))) copyFileSync(join(root, f), join(tree, f));
}
mkdirSync(join(tree, '.omc'), { recursive: true });
symlinkSync(join(DATA, 'projects', key), join(tree, '.omc', 'wiki'));

// no credentials: no ssh agent or key, no stored https password, signed-out gh and glab
const empty = mkdtempSync(join(tmpdir(), 'mmm-next-'));
const env = { ...process.env, MMM_UNATTENDED: '1', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'false', GH_CONFIG_DIR: empty, GLAB_CONFIG_DIR: empty, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '' };
for (const v of ['SSH_AUTH_SOCK', 'GH_TOKEN', 'GITHUB_TOKEN', 'GITLAB_TOKEN']) delete env[v];

let baseline = 'This project has no verify command.';
if (hasVerify) {
  console.log('mmm next: running verify before starting, to know what already fails');
  const before = spawnSync(MMM, ['verify', tree], { encoding: 'utf8', env });
  baseline = before.status === 0 ? '`mmm verify` passed before you started.' : `\`mmm verify\` ALREADY FAILED before you started:\n${before.stdout.slice(-2000)}`;
  console.log(`mmm next: verify ${before.status === 0 ? 'passes' : 'already fails'}`);
  // staged, so `git diff` and the apply command leave out what verify itself rewrote (lockfiles)
  git(tree, 'add', '-A');
}

const done = `${hasVerify ? '`mmm verify` passes and reports tests run' : 'the change is checked as far as possible without a test suite'}, or the task is investigation only and your final answer settles it, or you reached a decision only the owner can make and stated it; or stop after ${TURNS} turns`;
const prompt = `/goal Work unattended on this task of project ${key}: "${task}". Done when ${done}.
${baseline}
Rules: change only files in this worktree. Do not commit, push or install packages. Do not make a file more complex or repeat existing code: files that got worse are listed next to your report. Nobody can answer questions. Your final answer is the report: what you did, the evidence, what is left, and any command the owner should run.`;

console.log(`mmm next: working in ${tree}\nmmm next: report goes to ${log}`);
const result = spawnSync('claude', ['-p', prompt, '--permission-mode', 'auto'], { cwd: tree, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'inherit'] });
const score = spawnSync(MMM, ['score', '--since', 'HEAD', tree], { encoding: 'utf8', env }).stdout.trim();
const report = `${result.stdout || '(no output)'}\n${score && `\n## Code score\n${score.replace(/^/gm, '- ')}\n`}`;
writeFileSync(log, `# ${key}: ${task}\n\n${report}`);
console.log(report);
git(tree, 'add', '-N', '.'); // intent-to-add, or the review and apply diffs below leave out new files
const changed = git(tree, 'status', '--short').split('\n').filter((l) => !/^[AMD]  /.test(l)).join('\n');
console.log(`mmm next: ${result.status === 0 ? 'finished' : `claude exited ${result.status}`}
mmm next: report ${log}
${changed ? `mmm next: uncommitted changes:\n${changed}\n  review:  git -C ${tree} diff\n  apply:   git -C ${tree} diff | git -C ${root} apply\n` : 'mmm next: no files changed\n'}  discard: git -C ${root} worktree remove --force ${tree}`);
