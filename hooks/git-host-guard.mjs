#!/usr/bin/env node
// PreToolUse(Bash): agents never write to a git host; they print the command for the user to run.
// ponytail: reads the command line only, so a push inside a script file or behind a variable gets past

const SHELLS = /^(ba|z|da)?sh$/;
const WRAPPERS = new Set(['sudo', 'env', 'nohup', 'time', 'command', 'exec', 'xargs', 'timeout', 'nice', 'then', 'do', 'else', 'if', 'while', '!']);
const HOSTS = /github|gitlab|bitbucket|gitea|codeberg/i;
const READ_VERBS = new Set(['view', 'list', 'ls', 'diff', 'status', 'checks', 'watch', 'download', 'clone', 'checkout']);

// split into simple commands, honouring quotes; $( ) and backticks start commands of their own
function commands(src) {
  const all = [];
  let words = [], word = null, quote = '';
  const endWord = () => { if (word !== null) words.push(word); word = null; };
  const endCommand = () => { endWord(); if (words.length) all.push(words); words = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote === "'") { if (c === "'") quote = ''; else word += c; continue; }
    if (c === '\\') { const next = src[++i] ?? ''; if (next !== '\n') word = (word ?? '') + next; continue; }
    if (quote === '"') {
      if (c === '"') quote = '';
      else {
        const sub = src.slice(i).match(/^(?:\$\(([^()]*)\)|`([^`]*)`)/);
        if (sub) all.push(...commands(sub[1] ?? sub[2]));
        word += c;
      }
      continue;
    }
    if (c === '"' || c === "'") { quote = c; word ??= ''; }
    else if (c === '#' && word === null) { while (i + 1 < src.length && src[i + 1] !== '\n') i++; }
    else if (';&|()`\n'.includes(c)) endCommand();
    else if (c === ' ' || c === '\t') endWord();
    else word = (word ?? '') + c;
  }
  endCommand();
  return all;
}

// a heredoc body is data unless a shell reads it
function dropHeredocs(src) {
  return src.replace(/^(.*?)<<-?[ \t]*(['"]?)(\w+)\2(.*)\n[\s\S]*?\n[ \t]*\3$/gm,
    (all, head, q, tag, tail) => (/(^|[|;&]\s*)(ba|z|da)?sh\b/.test(head) ? all : `${head}${tail}`));
}

function gitWrites(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) i += /^(-C|-c|--git-dir|--work-tree|--namespace|--exec-path)$/.test(args[i]) ? 2 : 1;
  const [sub, next] = args.slice(i);
  return sub === 'push' || sub === 'send-pack' || ((sub === 'lfs' || sub === 'subtree') && next === 'push');
}

function apiWrites(args) {
  const at = args.findIndex((a) => /^(-X|--method)/.test(a));
  const method = at < 0 ? '' : (args[at].replace(/^(-X|--method=?)/, '') || args[at + 1] || '').toUpperCase();
  if (args.includes('graphql')) return args.some((a) => /\bmutation\b/.test(a) || a.includes('=@'));
  if (method) return method !== 'GET';
  return args.some((a) => /^(-f|-F|--field|--raw-field|--input)/.test(a));
}

function cliWrites(args) {
  if (args.some((a) => a === '--help' || a === '--version')) return false;
  const words = args.filter((a, i) => !a.startsWith('-') && !/^(-R|--repo|--hostname)$/.test(args[i - 1] ?? ''));
  const [noun, verb] = words;
  if (!noun || ['help', 'version', 'search', 'status'].includes(noun)) return false;
  if (noun === 'api') return apiWrites(args.slice(args.indexOf('api') + 1));
  if (noun === 'auth') return verb !== 'status';
  return !READ_VERBS.has(verb);
}

function curlWrites(args) {
  if (!args.some((a) => HOSTS.test(a))) return false;
  const writes = args.some((a) => /^(-X(POST|PUT|PATCH|DELETE)|--request=(POST|PUT|PATCH|DELETE)|--data|--form|--upload-file|--json|-[a-zA-Z]*[dFT])/i.test(a) && !/^-f/.test(a))
    || args.some((a, i) => /^(-X|--request)$/.test(a) && /^(POST|PUT|PATCH|DELETE)$/i.test(args[i + 1] ?? ''));
  return writes && !args.some((a) => a === '-G' || a === '--get');
}

// an unattended run also may not install anything or commit; restoring a lockfile is fine
function installs(name, args) {
  const [a, b] = args.filter((x) => !x.startsWith('-'));
  if (['npx', 'uvx', 'pipx', 'brew'].includes(name)) return true;
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') return ['install', 'i', 'add', 'update', 'upgrade', 'exec', 'dlx'].includes(a) && !(a === 'install' && !b);
  if (['pip', 'pip3', 'gem', 'cargo', 'go'].includes(name)) return a === 'install';
  if (name === 'uv') return a === 'add' || a === 'tool' || a === 'pip';
  if (name === 'flutter' || name === 'dart') return a === 'pub' && ['add', 'upgrade', 'global'].includes(b);
  if (name === 'claude') return a === 'plugin' || a === 'mcp';
  return false;
}

export function blocked(command, unattended = process.env.MMM_UNATTENDED === '1') {
  if (unattended && /\b(curl|wget)\b[^\n]*\|\s*(ba|z|da)?sh\b/.test(command)) return command;
  for (let words of commands(dropHeredocs(command))) {
    while (words.length && (WRAPPERS.has(words[0]) || /^\w+=/.test(words[0]) || /^(-|\d)/.test(words[0]))) words = words.slice(1);
    const [path = '', ...args] = words;
    const name = path.split('/').pop();
    if (name === 'git' && gitWrites(args)) return words.join(' ');
    if (unattended && (installs(name, args) || (name === 'git' && args.includes('commit')))) return words.join(' ');
    if (name === 'mmm' && (args[0] === 'push' || (args[0] === 'git' && gitWrites(args.slice(1))))) return words.join(' ');
    if ((name === 'gh' || name === 'glab') && cliWrites(args)) return words.join(' ');
    if (name === 'curl' && curlWrites(args)) return words.join(' ');
    if (SHELLS.test(name) || name === 'eval') {
      const at = name === 'eval' ? 0 : args.findIndex((a) => /^-[a-z]*c$/.test(a)) + 1;
      if (name === 'eval' || at > 0) { const inner = blocked(args.slice(at).join(' '), unattended); if (inner) return inner; }
    }
  }
  return '';
}

let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  let command = '';
  try { command = JSON.parse(input).tool_input?.command || ''; } catch { /* not a tool call */ }
  const hit = blocked(command);
  process.stdout.write(JSON.stringify(hit
    ? { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `Not allowed for an agent (writing to a git host; unattended runs also may not install or commit). Do not retry another way: print this command for the user to run themselves: ${hit}` } }
    : { continue: true }));
});
