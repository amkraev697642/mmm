#!/usr/bin/env node
// SessionEnd: commits the store for this session, after one haiku call that pulls durable findings and judgment calls (-> the project's log.md) and reusable
// shell tricks (-> global/terminal-fu/log.md) out of the transcript. Promotion to real pages
// stays with `mmm tidy` -- placement is a judgment call, this is just the inbox.
//
// Runs the actual work in a detached child (`--harvest`) so a slow/hung `claude -p` call never
// blocks session exit. That nested `claude -p` is itself a real session and fires its own
// SessionEnd -- MMM_HARVESTING=1 on its env is how the resulting hook invocation recognizes
// itself and no-ops instead of recursing forever.
import { readFileSync, readdirSync, appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { remoteId } from './remote-id.mjs';

const SELF = fileURLToPath(import.meta.url);
const MMM_DATA = join(homedir(), '.mmm');
const MIN_TURNS = 20;
const TAIL_BYTES = 30 * 1024;
const MAX_TRICKS = 8;
const PROMPT_HEAD = "You're harvesting one Claude Code session";

const [, , mode, ...rest] = process.argv;

if (mode === '--harvest') {
  runHarvest(rest[0], rest[1] || null);
} else if (mode === '--session-end') {
  if (countTurns(rest[0]) >= MIN_TURNS) runHarvest(rest[0], rest[1] || null);
  commitSession(rest[0]);
} else {
  hookMode();
}

function hookMode() {
  let input = '';
  process.stdin.on('data', (d) => { input += d; });
  process.stdin.on('end', () => {
    const done = () => process.stdout.write(JSON.stringify({ continue: true }));
    let data = {};
    try { data = JSON.parse(input); } catch { return done(); }

    if (process.env.MMM_HARVESTING === '1') return done(); // this SessionEnd is the nested claude -p's own
    if (!existsSync(MMM_DATA)) return done();
    if (!data.transcript_path || !existsSync(data.transcript_path)) return done();

    const child = spawn(process.execPath, [SELF, '--session-end', data.transcript_path, data.cwd || ''],
      { detached: true, stdio: 'ignore' });
    child.unref();
    done();
  });
}

function sessionId(transcriptPath) {
  return basename(transcriptPath, '.jsonl').slice(0, 8);
}

// after the harvest, so its notes land in this session's commit
function commitSession(transcriptPath) {
  if (!existsSync(join(MMM_DATA, '.git'))) return;
  try {
    execFileSync(join(dirname(SELF), '..', 'bin', 'mmm'), ['snapshot', '--session', sessionId(transcriptPath)],
      { stdio: 'ignore', env: { ...process.env, MMM_HOME: MMM_DATA } });
  } catch { /* the next session start picks the changes up */ }
}

function countTurns(transcriptPath) {
  let n = 0;
  try {
    for (const line of readFileSync(transcriptPath, 'utf8').split('\n')) {
      if (/"type"\s*:\s*"(user|assistant)"/.test(line)) n++;
    }
  } catch { /* unreadable, treat as empty */ }
  return n;
}

function runHarvest(transcriptPath, cwd) {
  if (!transcriptPath || !existsSync(transcriptPath)) return;
  const id = sessionId(transcriptPath);
  const lines = redact(readFileSync(transcriptPath, 'utf8')).split('\n').filter(Boolean);
  // sessions are resumed for days: each note says how far it read, and the next one starts there
  const from = Math.max(0, ...noted(id));
  const { text, bashCandidates, firstPrompt, sessionCwd } = parseTranscript(lines.slice(from));
  if (!text && bashCandidates.length === 0) return;
  if (firstPrompt.startsWith(PROMPT_HEAD)) return; // a harvest call's own transcript, met during backfill

  const tier = projectTier(cwd || sessionCwd);
  const log = tier && join(tier, 'log.md');
  const prompt = buildPrompt(text, bashCandidates);

  let output;
  try {
    output = execFileSync('claude', ['-p', '--model', 'haiku', prompt],
      { encoding: 'utf8', env: { ...process.env, MMM_HARVESTING: '1' }, maxBuffer: 10 * 1024 * 1024 }).trim();
  } catch {
    return; // a detached background harvest failing must never surface anywhere
  }
  if (!output) return;

  const findings = section(output, 'SESSION FINDINGS');
  const tricks = section(output, 'TERMINAL-FU');

  const judgment = section(output, 'JUDGMENT');
  // no registered project, no findings: global is shared across clients
  if (log && (findings || judgment)) {
    const body = [findings, judgment && `### Judgment\n\n${judgment}`].filter(Boolean).join('\n\n');
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(log, `\n## [${today()}] session ${id} @${lines.length} | ${truncate(firstPrompt || 'session', 90)}\n\n${body}\n`);
  }
  if (tricks) {
    const log = join(MMM_DATA, 'global', 'terminal-fu', 'log.md');
    mkdirSync(dirname(log), { recursive: true });
    appendFileSync(log, `\n${tricks}\n`);
  }
}

// credentials embedded in URLs must reach neither the model nor the store
function redact(s) {
  return s.replace(/:\/\/[^\s/"'`]+@/g, '://');
}

// keep only user prompts + assistant text (drop tool payloads) for the findings prompt; Bash
// tool_use calls and fenced shell blocks in assistant text are pulled separately for terminal-fu
function parseTranscript(lines) {
  const entries = lines.flatMap(parseLine);
  const blocks = entries.flatMap(contentBlocks);
  const texts = blocks.filter((b) => b.type === 'text' && b.text);
  const prompts = texts.filter((b) => b.role === 'user' && !b.isMeta && !b.text.startsWith('<'));
  const text = texts.map((b) => `${b.role.toUpperCase()}: ${b.text}`).join('\n').replace(/<private>[\s\S]*?<\/private>/g, '');
  return {
    text: Buffer.from(text, 'utf8').subarray(-TAIL_BYTES).toString('utf8'),
    bashCandidates: tricksIn(blocks.filter((b) => b.role === 'assistant').flatMap(shellCommands)),
    firstPrompt: prompts.map((b) => b.text.split('\n')[0]).find(Boolean) ?? '',
    sessionCwd: entries.map((e) => e.cwd).find(Boolean) ?? '',
  };
}

function parseLine(line) {
  try { return [JSON.parse(line)]; } catch { return []; }
}

function contentBlocks({ type: role, isMeta, message }) {
  if (role !== 'user' && role !== 'assistant') return [];
  const content = message?.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  return Array.isArray(blocks) ? blocks.map((b) => ({ ...b, role, isMeta })) : [];
}

function shellCommands({ type, text, name, input }) {
  if (type === 'text') return [...(text || '').matchAll(/```(?:bash|sh|zsh)\n([\s\S]*?)```/g)].map((m) => ({ command: m[1] }));
  return type === 'tool_use' && name === 'Bash' && input?.command ? [input] : [];
}

// each command once, by its text with the whitespace evened out
function tricksIn(commands) {
  const byKey = new Map();
  for (const { command, description } of commands) {
    const key = command.trim().replace(/\s+/g, ' ');
    if (key && !isTrivial(key) && !byKey.has(key)) byKey.set(key, { command: command.trim(), description: description || '' });
  }
  return [...byKey.values()];
}

// bare no-arg commands and status-only git reads aren't tricks -- everything else (including
// multi-line scripts and heredocs) passes through untouched
function isTrivial(cmd) {
  if (['ls', 'cat', 'cd', 'pwd'].includes(cmd)) return true;
  if (/^git (status|diff|log)$/.test(cmd)) return true;
  if (!/[\s|]/.test(cmd)) return true; // single word, no pipe or flags
  return false;
}

function buildPrompt(text, bashCandidates) {
  const candidateBlock = bashCandidates.slice(0, 40).map((c, i) =>
    `${i + 1}. ${c.description ? `(${c.description}) ` : ''}\n\`\`\`\n${c.command}\n\`\`\``).join('\n');

  return `${PROMPT_HEAD} for a personal knowledge base. Respond in exactly this shape, omitting a whole heading (including its "##" line) if it has nothing to add. If all are empty, respond with nothing at all.

## SESSION FINDINGS
At most 5 bullets: durable findings, decisions, or bug root causes from this session that are worth remembering later. Skip anything trivial or already obvious from the code.

## JUDGMENT
At most 5 bullets about how the USER decides, only from what USER lines say: corrections they made and choices between options, each as "situation; options; choice; why". Write "why not stated" rather than guess.

## TERMINAL-FU
At most ${MAX_TRICKS} reusable shell tricks (this project + any others), picked from the candidate commands below. A trick is NOT limited to one line -- keep multi-line scripts, pipelines and heredocs exactly as multi-line, never collapse them. For each: a "### <category>: <what it does>" heading, the command as a fenced code block with placeholders instead of any local path/secret/username, and one line on why it works or when to reach for it.

--- session transcript (user + assistant text only) ---
${text}

--- candidate commands ---
${candidateBlock || '(none)'}`;
}

function section(output, heading) {
  const re = new RegExp(`##\\s*${heading}\\s*\\n([\\s\\S]*?)(?=\\n##\\s|$)`, 'i');
  const m = output.match(re);
  return m ? m[1].trim() : '';
}

// line counts already covered by this session's notes, in any project's log
function noted(id) {
  let dirs = [];
  try { dirs = readdirSync(join(MMM_DATA, 'projects')); } catch { return []; }
  return dirs.flatMap((d) => {
    try {
      const log = readFileSync(join(MMM_DATA, 'projects', d, 'log.md'), 'utf8');
      return [...log.matchAll(new RegExp(`session ${id} @(\\d+) \\|`, 'g'))].map((m) => Number(m[1]));
    } catch { return []; }
  });
}

// this checkout's registered project, else null
function projectTier(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  try {
    const remote = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    const registry = JSON.parse(readFileSync(join(MMM_DATA, 'registry.json'), 'utf8'));
    for (const [key, info] of Object.entries(registry.projects || {})) {
      if (info.remote && remoteId(info.remote) === remoteId(remote)) return join(MMM_DATA, 'projects', key);
    }
  } catch { /* not a git repo, or no registry */ }
  return null;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function truncate(s, n) {
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}
