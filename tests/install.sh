#!/usr/bin/env bash
# Installer test: drives install.sh's setup screen through a pty (script(1)) against a throwaway
# HOME, with a stub brew that only logs. No network, never touches the real ~/.mmm or ~/.zshrc.
# Keystrokes are fed with sleeps between screens -- slow (~40s), but it's the real terminal path.
# Run it from anywhere: `bash tests/install.sh`.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"   # $T, mkbin(), stub_brew()
command -v 7z >/dev/null || { echo "SKIP: needs 7z for the seed case"; exit 0; }

fail=0
check() { if eval "$2"; then echo "PASS: $1"; else echo "FAIL: $1"; fail=1; fi; }

# install.sh clones MMM_REPO -- a snapshot of the working tree, so uncommitted changes are tested
rsync -a --exclude .git "$ROOT"/ "$T/src/"
git -C "$T/src" init -q && git -C "$T/src" add -A
git -C "$T/src" -c user.name=t -c user.email=t@t commit -qm test

mkbin nodeps brew jq node claude copilot; stub_brew nodeps
mkbin withdeps brew claude copilot; stub_brew withdeps
mkdir -p "$T/nobrew"; for f in sh git; do ln -s "$(command -v $f)" "$T/nobrew/$f"; done

# run <home> <bindir> <feeder-fn> [VAR=val ...]: install.sh in a pty, keystrokes from the feeder
run() {
  local name="$1" home="$T/$1" bin="$T/$2" feed="$3"; shift 3
  mkdir -p "$home"
  local cmd=(env -i HOME="$home" PATH="$bin" TERM=xterm SHELL=/bin/zsh MMM_REPO="$T/src" "$@" sh "$T/src/install.sh")
  # probe the flavor by name, not by running it: a trial run needs a tty on stdin and failed intermittently, picking the wrong branch
  if ! script --version 2>&1 | grep -q util-linux; then  # BSD/macOS: script [-q] file cmd...
    "$feed" | script -q "$home/typescript" "${cmd[@]}" >/dev/null 2>"$home/script.err" || true
  else                                          # util-linux: script -qec "cmd" file
    "$feed" | script -qec "$(printf '%q ' "${cmd[@]}")" "$home/typescript" >/dev/null 2>"$home/script.err" || true
  fi
  [ -f "$home/typescript" ] || { echo "run $name: script made no typescript: $(cat "$home/script.err")" >&2; return 1; }
  tr -d '\r' < "$home/typescript" > "$home/out"
}
S() { sleep "$1"; }

echo "-- no brew: refuses before touching anything --"
mkdir -p "$T/h0"
if env -i HOME="$T/h0" PATH="$T/nobrew" sh "$T/src/install.sh" > "$T/h0/out" 2>&1; then rc=0; else rc=$?; fi
check "exits non-zero" '[ "$rc" != 0 ]'
check "says Homebrew is required" 'grep -q "Homebrew required" "$T/h0/out"'
check "nothing cloned" '[ ! -e "$T/h0/mmm" ]'

echo "-- keyboard: Required rows stay ticked; a plugin whose dep is unticked is skipped --"
# rows: 1 git 2 jq 3 node 4 python3 5 rsync 6 rg 7 7z 8 claude 9 copilot 10 km 11 oh-my-claudecode 12 ponytail 13 caveman
feed_keys() { S 1; printf '\n'; S 1; printf 'j '; S .5; printf 'j '; S .5; printf 'jjjjj '; S .5; printf 'jjj '; S .5; printf 'kkk '; S .5; printf '\n'; S 3; printf 'n\n'; S 3; }
run h1 nodeps feed_keys
check "space on jq/node can't untick them" 'grep -qx "brew install jq node" "$T/h1/brew.log"'
check "unticked claude not installed" '! grep -q "cask" "$T/h1/brew.log"'
check "plugin skipped while claude is unticked" '! grep -q "claude plugin install\|failed to install" "$T/h1/out"'
check "plugins drawn dim before deps are chosen" 'grep -aqF "$(printf "\033[2m") [ ] oh-my-claudecode" "$T/h1/out"'
check "cloned" '[ -x "$T/h1/mmm/bin/mmm" ]'

echo "-- mouse: click a dim plugin (no-op), claude, the plugin; keys for another --"
# screen lines: title 1, Required 3, rows 4-9, Optional 11, 7z 12, claude 13, copilot 14, km 15, Plugins 17, omc 18
feed_mouse() { S 1; printf '\n'; S 1; printf '\033[<0;5;18M\033[<0;5;17m'; S .5; printf '\033[<0;5;13M\033[<0;5;13m'; S .5; printf '\033[<0;5;14M\033[<0;5;14m'; S .5; printf '\033[<0;5;18M\033[<0;5;17m'; S .5; printf 'jj '; S .5; printf '\n'; S 3; printf 'n\n'; S 3; }
run h2 nodeps feed_mouse
check "brew gets missing jq + node in one call" 'grep -qx "brew install jq node" "$T/h2/brew.log"'
check "click selected claude and copilot, one cask call" 'grep -qx "brew install --cask claude-code copilot-cli" "$T/h2/brew.log"'
check "click selected oh-my-claudecode" 'grep -q "install oh-my-claudecode@omc" "$T/h2/out"'
check "keys selected caveman" 'grep -q "install caveman@claude-code-skills" "$T/h2/out"'
check "ponytail left alone" '! grep -q "install ponytail@" "$T/h2/out"'

echo "-- non-interactive: warnings only, no brew, no plugins --"
feed_none() { S 1; }
run h3 nodeps feed_none MMM_NONINTERACTIVE=1
check "warns about jq and node" 'grep -q "'"'"'jq'"'"' not found" "$T/h3/out" && grep -q "'"'"'node'"'"' not found" "$T/h3/out"'
check "no brew calls" '[ ! -s "$T/h3/brew.log" ]'
check "still installs" '[ -x "$T/h3/mmm/bin/mmm" ]'

echo "-- CLAUDE.md: a stale mmm block is refreshed in place, user lines kept --"
H7="$T/h7"; mkdir -p "$H7/.claude"
printf 'mine before\n# >>> mmm >>>\nstale line\n# <<< mmm <<<\nmine after\n' > "$H7/.claude/CLAUDE.md"
for _ in 1 2; do  # twice: a re-run must not duplicate or grow anything
  env -i HOME="$H7" PATH="$T/withdeps" SHELL=/bin/zsh MMM_REPO="$T/src" MMM_NONINTERACTIVE=1 sh "$T/src/install.sh" >/dev/null 2>&1 </dev/null || true
done
check "stale block replaced" '! grep -q "stale line" "$H7/.claude/CLAUDE.md"'
check "global preferences imported" 'grep -qx "  @~/.omc/wiki/memory/MEMORY.md" "$H7/.claude/CLAUDE.md"'
check "user lines kept" 'grep -qx "mine before" "$H7/.claude/CLAUDE.md" && grep -qx "mine after" "$H7/.claude/CLAUDE.md"'
check "exactly one block" '[ "$(grep -c "^# >>> mmm >>>$" "$H7/.claude/CLAUDE.md")" = 1 ]'
check "no ~/.copilot, nothing created" '[ ! -e "$H7/.copilot" ]'
mkdir -p "$H7/.copilot" "$H7/.claude/plugins/cache/ponytail/ponytail/4.9.0/skills/ponytail" "$H7/.claude/plugins/cache/ponytail/ponytail/4.10.0/skills/ponytail"
touch -t 202001010000 "$H7/.claude/plugins/cache/ponytail/ponytail/4.9.0/skills/ponytail"
env -i HOME="$H7" PATH="$T/withdeps" SHELL=/bin/zsh MMM_REPO="$T/src" MMM_NONINTERACTIVE=1 sh "$T/src/install.sh" >/dev/null 2>&1 </dev/null || true
check "~/.copilot present: install links global instructions" '[ -L "$H7/.copilot/copilot-instructions.md" ] && grep -q "mmm q" "$H7/.copilot/copilot-instructions.md"'
check "newest ponytail skill version linked for copilot" '[ "$(readlink "$H7/.copilot/skills/ponytail")" = "$H7/.claude/plugins/cache/ponytail/ponytail/4.10.0/skills/ponytail" ]'
LC() { HOME="$H7" PATH="$T/withdeps" "$ROOT/bin/mmm" link-copilot 2>&1; }
ln -sfn /nowhere/mine "$H7/.copilot/skills/ponytail"
check "a user's own skill link is warned about, not re-pointed" 'LC | grep -q "ponytail is not an mmm link" && [ "$(readlink "$H7/.copilot/skills/ponytail")" = /nowhere/mine ]'
rm "$H7/.copilot/skills/ponytail"; LC >/dev/null
rm -rf "$H7/.claude/plugins/cache"; LC >/dev/null
check "uninstalled plugin: its dangling skill link is removed" '[ ! -L "$H7/.copilot/skills/ponytail" ]'
mkbin nopy python3
H8="$T/h8"; mkdir -p "$H8/.copilot"
check "install survives python3 missing: warns, exits 0" 'env -i HOME="$H8" PATH="$T/nopy" SHELL=/bin/zsh MMM_REPO="$T/src" MMM_NONINTERACTIVE=1 sh "$T/src/install.sh" >"$H8/out" 2>&1 </dev/null && grep -q "Copilot linking failed" "$H8/out"'

echo "-- seed archive: unpack + link global, present project, hint for absent one --"
H="$T/h4"; mkdir -p "$H/code/proj" "$T/store/global" "$T/store/projects/proj" "$T/store/projects/gone"
git -C "$H/code/proj" init -q && git -C "$H/code/proj" remote add origin https://example.com/proj.git
echo .omc > "$H/code/proj/.gitignore"
for d in global projects/proj projects/gone; do printf -- '---\ntitle: Index\n---\n# %s\n' "$d" > "$T/store/$d/index.md"; done
printf '{"searchRoots":[],"projects":{"proj":{"remote":"https://example.com/proj.git","pathHint":"%s"},"gone":{"remote":"git@github.com:x/gone.git","pathHint":"/nowhere/gone"}}}\n' \
  "$H/code/proj" > "$T/store/registry.json"
(cd "$T/store" && 7z a -ptest -mhe=on "$H/seed.7z" registry.json global projects >/dev/null)
# typed as ~/..., the way a person would; 7z's password prompt comes after the CLAUDE.md one
feed_seed() { S 1; printf '~/seed.7z\n'; S 1; printf '\n'; S 3; printf 'n\n'; S 4; printf 'test\n'; S 6; }
run h4 withdeps feed_seed
check "no 7z overwrite prompt over the first-run registry" '! grep -q "replace the existing file" "$H/out"'
check "global wiki linked" '[ -L "$H/.omc/wiki" ] && [ -f "$H/.omc/wiki/index.md" ]'
check "present project linked" '[ -L "$H/code/proj/.omc/wiki" ] && [ -f "$H/code/proj/.omc/wiki/index.md" ]'
check "absent project gets a clone hint" 'grep -q "gone: not on this machine — git clone git@github.com:x/gone.git" "$H/out"'
check "registry has both projects" '[ "$(jq -r ".projects | keys | join(\",\")" "$H/.mmm/registry.json")" = "gone,proj" ]'
check "hooks registered in a fresh settings.json" 'jq -e ".hooks.SessionStart" "$H/.claude/settings.json" >/dev/null'
check "doctor clear" 'PATH="$T/withdeps" HOME="$H" "$H/mmm/bin/mmm" doctor 2>&1 | grep -q "ALL CLEAR"'

echo "-- unpack merges into an existing registry instead of replacing it --"
M="$T/h5"; mkdir -p "$M/.mmm"
printf '{"searchRoots":["~/code"],"projects":{"mine":{"remote":"https://example.com/mine.git","pathHint":"/nowhere/mine"}}}\n' > "$M/.mmm/registry.json"
HOME="$M" PATH="$T/withdeps" MMM_PASSWORD=test "$ROOT/bin/mmm" unpack "$H/seed.7z" < /dev/null > "$M/out" 2>&1 || true
check "local project kept" 'jq -e ".projects.mine" "$M/.mmm/registry.json" >/dev/null'
check "archive projects added" 'jq -e ".projects.proj and .projects.gone" "$M/.mmm/registry.json" >/dev/null'
check "searchRoots kept" '[ "$(jq -r ".searchRoots[0]" "$M/.mmm/registry.json")" = "~/code" ]'
check "no ~/.copilot, nothing created" '[ ! -e "$M/.copilot" ]'
jq '.weekly = {reviewPage: "r.md"}' "$M/.mmm/registry.json" > "$M/reg" && cp "$M/reg" "$M/.mmm/registry.json"
HOME="$M" PATH="$T/withdeps" "$ROOT/bin/mmm" forget gone > "$M/out" 2>&1
HOME="$M" PATH="$T/withdeps" MMM_PASSWORD=test "$ROOT/bin/mmm" unpack "$H/seed.7z" < /dev/null > "$M/out" 2>&1 || true
check "a forgotten project stays forgotten after unpack" 'jq -e "(.projects | has(\"gone\") | not) and .forgotten == [\"gone\"] and .projects.proj" "$M/.mmm/registry.json" >/dev/null'
check "unpack keeps the other registry settings" '[ "$(jq -r .weekly.reviewPage "$M/.mmm/registry.json")" = r.md ]'
mkdir -p "$M/.copilot"
HOME="$M" PATH="$T/withdeps" MMM_PASSWORD=test "$ROOT/bin/mmm" unpack "$H/seed.7z" < /dev/null > "$M/out" 2>&1 || true
check "~/.copilot present: global instructions linked" '[ -L "$M/.copilot/copilot-instructions.md" ] && grep -q "mmm q" "$M/.copilot/copilot-instructions.md"'
rm "$M/.copilot/copilot-instructions.md"; echo mine > "$M/.copilot/copilot-instructions.md"
HOME="$M" PATH="$T/withdeps" MMM_PASSWORD=test "$ROOT/bin/mmm" unpack "$H/seed.7z" < /dev/null > "$M/out" 2>&1 || true
check "a hand-written copilot file is left alone" '[ "$(cat "$M/.copilot/copilot-instructions.md")" = mine ] && grep -q "copilot: WARN" "$M/out"'

echo "-- domain delivery: a real 'mmm pack --domain' archive, unpacked through the installer --"
# hand-built store (like the seed archive above), but shaped as a delivery: a rootless domain
# (the common "hand this to a colleague" case -- see oss in the real rollout) with
# one member project and one project deliberately left OUT, to prove --domain really excludes it
S2="$T/store2"; mkdir -p "$S2/global" "$S2/domains/delivery-test" "$S2/projects/member" "$S2/projects/outsider"
printf '# Wiki Index\n\n' > "$S2/global/index.md"
printf '# Wiki Index\n\n- [[note]]\n' > "$S2/domains/delivery-test/index.md"
printf -- '---\ntitle: Note\ncategory: test\ntags: [delivery]\nupdated: 2026-09-28\n---\ndelivery-test only\n' \
  > "$S2/domains/delivery-test/note.md"
printf '# Wiki Index\n\n' > "$S2/projects/member/index.md"
printf '# Wiki Index\n\n' > "$S2/projects/outsider/index.md"
printf '{"searchRoots":[],"domains":{"delivery-test":{"sources":[]}},"projects":{"member":{"remote":"https://example.com/member.git","pathHint":"/nowhere/member","domains":["delivery-test"]},"outsider":{"remote":"https://example.com/outsider.git","pathHint":"/nowhere/outsider"}}}\n' \
  > "$S2/registry.json"

H6="$T/h6"; mkdir -p "$H6"
# a throwaway HOME for the pack step itself: cmd_status's global check compares against the real
# $HOME/.omc/wiki, not MMM_HOME-relative, so packing from the ambient dev HOME would pick up
# whatever's really linked there instead of this hand-built store
HOME="$T/store2home" MMM_HOME="$S2" MMM_PASSWORD=test "$ROOT/bin/mmm" pack --domain delivery-test --out "$H6/domain-seed.7z" < /dev/null \
  > "$S2/pack.out" 2>&1 || { cat "$S2/pack.out"; echo "FAIL: mmm pack --domain (setup)"; fail=1; }
check "pack wrote a real archive" '[ -s "$H6/domain-seed.7z" ]'

# an explicit password: an empty one makes 7z prompt on the controlling tty and hang
feed_domain_seed() { S 1; printf '~/domain-seed.7z\n'; S 1; printf '\n'; S 3; printf 'n\n'; S 4; printf 'test\n'; S 6; }
run h6 withdeps feed_domain_seed
check "domain page landed in the store" '[ -f "$H6/.mmm/domains/delivery-test/note.md" ]'
check "member project registered" 'jq -e ".projects.member" "$H6/.mmm/registry.json" >/dev/null'
check "member project (not checked out here) gets a clone hint" \
  'grep -q "member: not on this machine" "$H6/out"'
check "project outside the domain never shipped" '! jq -e ".projects.outsider" "$H6/.mmm/registry.json" >/dev/null 2>&1'
check "doctor clear on the delivered store" 'PATH="$T/withdeps" HOME="$H6" "$H6/mmm/bin/mmm" doctor 2>&1 | grep -q "ALL CLEAR"'

[ "$fail" = 0 ] && echo "install test: ALL PASS" || { echo "install test: FAILURES"; exit 1; }
