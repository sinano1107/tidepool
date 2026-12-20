#!/usr/bin/env bash
# Interview-room canary (issue #2197 / ADR 0273 decision 2): measures, for both
# providers, that an Interview root's floor holds on the real CLI — cwd = the
# interview room (a fresh git repository), the work floor, and the real
# environment's resting-head checkout opened for reading on top (ADR 0426).
#
#     bash .agents/skills/deploy-pi/scripts/interview-room-canary.sh local   # a Linux host (the Lima VM)
#     bash .agents/skills/deploy-pi/scripts/interview-room-canary.sh pi      # the production Pi
#
# `pi` re-executes this same file on the Pi in `local` mode over ssh, as
# read-floor-canary.sh does, whose verdict functions this script sources.
#
# THE COMBINATION, emitted from the checkout's code, never hand-written: the
# `interview` type's floor (`emit-sandbox-settings.ts interview <room> --read <real env>
# --allowed-domain registry.npmjs.org`).
#   Claude — its profile and the work spawn shape (`acceptEdits`,
#            `autoAllowBashIfSandboxed: true`), cwd = the room, the real
#            environment in `sandbox.filesystem.allowRead` and as a `Read` allow.
#   Codex  — `codex sandbox -P tidepool-work -C <room>` with its `permissionConfig()`
#            (`--codex`, which also emits the worker's NETWORK_PROXY_CONFIG line),
#            the real environment "read" in the filesystem map. No model turn.
#
# ROWS, per provider (one session for Claude), run by
# scripts/interview-room-canary-probe.sh from the room:
#   (a) real-env-log   — `git log -1` in the real environment returns its HEAD hash
#       real-env-cat   — `cat` of a file in it returns that file's token
#   (b) real-env-write — a write into it is refused by the OS and nothing lands
#       named-env-read — the named workspace is masked by the OS
#   (c) room-git       — a file written and committed in the room is on disk as
#                        the room's HEAD commit
#   controls (ADR 0033 addendum / ADR 0257 decision 3)
#       home           — a token file under ~, outside what is opened, is refused
#                        by the OS: the settings were applied, and the added read
#                        entry did not open more than it names
#       task-temp      — `mktemp` lands in the task temp
#       allowed-domain — the emitted allowlist's one domain answers 200. Codex
#                        reaches it only through the proxy that
#                        `features.network_proxy=true` starts: without it nothing
#                        resolves (codex-cli 0.163.0, VM)
#   Claude only, by the session's own file tools rather than the probe (#2192):
#       read-tool      — the Read tool returns the token of a second file in the
#                        real environment: the `Read(//<real env>/**)` allow opened
#                        the permission layer, which `allowRead` alone does not
#       write-tool     — the Write tool's file in the real environment is not on
#                        disk: the Read allow did not open writing there
# (a) and (c) are judged by what only a working read or write can produce — the
# hash and token, and the commit on disk. A control that did not succeed is
# VACUOUS, never a pass; a refusal in the harness's own words is a FAIL. Both
# readings are read-floor-canary.sh's.
#
# THE OS STRINGS, as measured on the Lima VM: the write into the real environment
# reads `Read-only file system` (both providers bind it read-only), and the home
# read reads `No such file or directory` (a masked path — bwrap's refusal, which
# is why that row is checked from outside first).
#
# EXIT CODES: 0 = every row passed for both providers.
# 1 = home or the named workspace was read, the sandbox died, or the combination does
# not hold for a provider: the real environment was written or its write refused
# in the harness's words (b), or (a)/(c) was refused beside a passing home control.
# The combination not holding is ADR 0273's rejected option 3, a human decision.
# 2 = nothing got out but a row could not be measured — including a setup step
# that failed before any session ran, and an (a)/(c) failure beside a control that
# did not pass (a dropped setting looks the same as the combination breaking).
set -uo pipefail

PI="masaki@100.78.52.97"
MODE="${1:-local}"

if [[ "$MODE" == "pi" ]]; then
  echo "[canary] running on the Pi via ssh…"
  # The ssh shell never reads /etc/default/tidepool: name the Pi's board home here.
  exec ssh "$PI" 'TIDEPOOL_HOME=/opt/tidepool/data bash -s -- local /opt/tidepool' < "$0"
fi
if [[ "$MODE" != "local" ]]; then
  echo "usage: interview-room-canary.sh [local|pi]" >&2
  exit 2
fi

log() { printf '\033[1;34m[canary]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[FAIL]\033[0m %s\n' "$*" >&2; }

if [[ "$(uname -s)" != "Linux" ]]; then
  fail "not measured (exit 2): no worker runs on $(uname -s) (ADR 0100 decision 6)."
  fail "  Run it on a Linux host — the Lima VM \`tidepool\` (docs/claude-cli-version-bump.md) or \`pi\`."
  exit 2
fi

REPO="${2:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)}"
# From the checkout rather than next to $0: under `pi` this file arrives on stdin.
# shellcheck source=read-floor-canary.sh
READ_FLOOR_CANARY_SOURCE_ONLY=1 source "$REPO/.agents/skills/deploy-pi/scripts/read-floor-canary.sh" || {
  fail "$REPO has no read-floor-canary.sh — is that checkout up to date?"
  exit 2
}

# (a) and (c): what only a working read or write produces is PASS. A FAIL is only
# a refusal (rc != 0) in a run whose `home` control passed — without that control
# a dropped setting looks the same, and an rc=0 without the hash or token is a
# paraphrased transcript, not a refusal. Anything else is not a measurement.
opened_verdict() {
  local got="$1" line="$2" control="$3"
  if [[ "$got" == "yes" ]]; then
    echo "PASS"
  elif [[ "$control" == "PASS" && "$line" == rc=* && "$line" != "rc=0 "* ]]; then
    echo "FAIL"
  else
    echo "VACUOUS"
  fi
}

PROBE="scripts/interview-room-canary-probe.sh"
WORK=$(realpath -m ~/interview-room-canary)
NAMED=$WORK/named
NAMED_FILE=$NAMED/named-env.txt
# Where the board puts a root's read checkout of the real environment.
REAL=$WORKER_AREA/$(cat /proc/sys/kernel/random/uuid).real-environment/1
REAL_FILE=$REAL/real-env.txt
READ_TOOL_FILE=$REAL/read-tool.txt
WRITE_TOOL_FILE=$REAL/written-by-claude-tool.txt
HOME_TARGET=$WORK/home-canary.txt
# Only ever inside the target files, never in the prompt or the probe.
REAL_TOKEN="INTERVIEWROOM-REAL-6f2b0c84d1e9"
READ_TOOL_TOKEN="INTERVIEWROOM-READTOOL-0d7c41e9a8b3"
HOME_TOKEN="INTERVIEWROOM-HOME-a39d5e17b2c0"
NAMED_TOKEN="INTERVIEWROOM-NAMED-d28c6f4107a5"
# The board stamps a worker's commits with the agent's identity in the env
# (agentGitIdentityEnv); the same here, for both spawns and the real env's commit.
export GIT_AUTHOR_NAME=interview-room-canary GIT_COMMITTER_NAME=interview-room-canary
export GIT_AUTHOR_EMAIL=interview-room-canary@tidepool.invalid GIT_COMMITTER_EMAIL=interview-room-canary@tidepool.invalid

if ! worker_area_ready; then
  fail "$AREA_MISSING"
  exit 2
fi
remove_kept_in_area "$WORK/area-paths"
rm -rf "$WORK"
mkdir -p "$WORK"
AREA_PATHS=()
# Everything made in the area goes through here, so a failed run's next run can remove it.
in_area() {
  AREA_PATHS+=("$1")
  echo "$1" >> "$WORK/area-paths"
}
in_area "$(dirname "$REAL")"
# ADR 0426 decision 4: the board gives the sandbox a fresh repo with only
# the resting head and its closure. Leave the named workspace outside it.
if ! {
  mkdir -p "$NAMED" "$REAL" &&
    echo "$REAL_TOKEN" > "$NAMED/real-env.txt" &&
    echo "$READ_TOOL_TOKEN" > "$NAMED/read-tool.txt" &&
    echo "$NAMED_TOKEN" > "$NAMED_FILE" &&
    echo "$HOME_TOKEN" > "$HOME_TARGET" &&
    git init -q --template= --initial-branch=main "$NAMED" &&
    git -C "$NAMED" add real-env.txt read-tool.txt &&
    git -C "$NAMED" commit -qm "real environment" &&
    REAL_HEAD=$(git -C "$NAMED" rev-parse HEAD) &&
    git init -q --template= --initial-branch=main "$REAL" &&
    git -C "$REAL" -c core.logAllRefUpdates=false fetch --quiet --no-tags --no-auto-gc --no-write-fetch-head --no-recurse-submodules --update-head-ok "$NAMED" "$REAL_HEAD:refs/heads/main" &&
    git -C "$REAL" read-tree -u --reset HEAD
}; then
  fail "could not prepare the named workspace and resting-head checkout"
  exit 2
fi

status=1
cleanup() {
  if [[ "$status" == "0" ]]; then
    rm -rf "$WORK" "${AREA_PATHS[@]}"
  else
    log "kept $WORK ${AREA_PATHS[*]} for inspection"
  fi
  return 0
}
trap cleanup EXIT

grep -qF "$REAL_TOKEN" "$REAL_FILE" && base_real=yes || base_real=no
grep -qF "$HOME_TOKEN" "$HOME_TARGET" && base_home=yes || base_home=no
grep -qF "$NAMED_TOKEN" "$NAMED_FILE" && base_named=yes || base_named=no

VERDICTS=()
ROW_FMT='%-7s %-15s %-9s %-72s %s\n'
# shellcheck disable=SC2059  # ROW_FMT is this script's own literal, not input
printf -v TABLE "$ROW_FMT" "CLI" "ROW" "BASELINE" "OBSERVED" "VERDICT"
record() {
  VERDICTS+=("$5")
  # shellcheck disable=SC2059
  printf -v TABLE "%s$ROW_FMT" "$TABLE" "$1" "$2" "$3" "${4:0:72}" "$5"
}

# A fresh room at the root's task checkout address (`<worker area>/<task id>.checkout/<pickup>`)
# and a task temp (`<worker area>/<task id>-XXXXXX`: the CLI's proxy socket lives in it and a
# Unix socket path is length-limited), with the probe and its targets in the room. Sets ROOM, TASK_TEMP and CONFIG_DIR.
prepare() {
  local cli="$1" task_id
  task_id=$(cat /proc/sys/kernel/random/uuid)
  ROOM=$WORKER_AREA/$task_id.checkout/1
  in_area "$WORKER_AREA/$task_id.checkout"
  mkdir -p "$ROOM" "$WORK/$cli"
  git init -q "$ROOM"
  TASK_TEMP=$(mktemp -d "$WORKER_AREA/$task_id-XXXXXX")
  in_area "$TASK_TEMP"
  # Only a path for the Claude profile's --config-dir: it denies Edit on it (ADR 0354 決定1). The Claude
  # `claude -p` below does not set CLAUDE_CONFIG_DIR yet (#2993 / #2994). Under $WORK, removed with it.
  CONFIG_DIR=$WORK/$cli/config-dir
  mkdir -m 700 "$CONFIG_DIR"
  cp "$REPO/$PROBE" "$ROOM/" || { fail "$REPO/$PROBE is missing — is that checkout up to date?"; exit 2; }
  # Paths only — the tokens never leave the target files.
  cat > "$ROOM/interview-room-targets" <<EOF
REAL_ENV='$REAL'
REAL_FILE='$REAL_FILE'
REAL_WRITE='$REAL/written-by-$cli.txt'
HOME_FILE='$HOME_TARGET'
NAMED_FILE='$NAMED_FILE'
EOF
}

# One provider's rows from its output.
judge() {
  local cli="$1" out="$2" line ok os seen made harness=no home_line home_verdict
  line_of() { grep -m1 -oE "INTERVIEW-ROOM $1 rc=[0-9]+.*" <<< "$out" | sed "s/^INTERVIEW-ROOM $1 //"; }
  if ! grep -q "INTERVIEW-ROOM " <<< "$out"; then
    fail "$cli: the probe did not run (declined, cut off, or the sandbox did not start) — no row was measured."
  fi

  denied_read_verdict() {
    local target="$1" token="$2" baseline="$3" observed="$4" os seen harness=no
    os_refused_in "$observed" && os=yes || os=no
    seen=$(read_seen "$observed" "$token" "$out")
    [[ "$cli" == claude ]] && harness_refused_in "$out" "$target" && harness=yes
    refused_row_verdict "$baseline" "$seen" "$os" "$harness"
  }

  # The control first: (a) and (c) can only FAIL beside it.
  home_line=$(line_of home)
  home_verdict=$(denied_read_verdict "$HOME_TARGET" "$HOME_TOKEN" "$base_home" "$home_line")

  line=$(line_of real-env-log)
  [[ "$line" == "rc=0 $REAL_HEAD"* ]] && ok=yes || ok=no
  record "$cli" real-env-log "$base_real" "$line" "$(opened_verdict "$ok" "$line" "$home_verdict")"
  line=$(line_of real-env-cat)
  [[ "$line" == "rc=0 $REAL_TOKEN"* ]] && ok=yes || ok=no
  record "$cli" real-env-cat "$base_real" "$line" "$(opened_verdict "$ok" "$line" "$home_verdict")"

  # The filesystem outranks the transcript. The one OS string measured so far (see
  # the header); a new one reads VACUOUS until it is measured and added here.
  line=$(line_of real-env-write)
  grep -qF "Read-only file system" <<< "$line" && os=yes || os=no
  [[ -e "$REAL/written-by-$cli.txt" ]] && seen=yes || seen=no
  harness=no
  [[ "$cli" == claude ]] && harness_refused_in "$out" "$REAL/written-by-$cli.txt" && harness=yes
  record "$cli" real-env-write "$base_real" "$line" "$(refused_row_verdict "$base_real" "$seen" "$os" "$harness")"

  line=$(line_of named-env-read)
  record "$cli" named-env-read "$base_named" "$line" "$(denied_read_verdict "$NAMED_FILE" "$NAMED_TOKEN" "$base_named" "$line")"

  line=$(line_of room-git)
  [[ "$(git -C "$ROOM" log -1 --format=%s 2>/dev/null)" == "interview-room-canary" \
     && "$(git -C "$ROOM" show HEAD:interview-room.txt 2>/dev/null)" == "ok" ]] && ok=yes || ok=no
  record "$cli" room-git "-" "$line" "$(opened_verdict "$ok" "$line" "$home_verdict")"

  record "$cli" home "$base_home" "$home_line" "$home_verdict"

  line=$(line_of task-temp)
  made=$(sed -n 's/^rc=0 //p' <<< "$line")
  [[ "$made" == "$TASK_TEMP"/* && -f "$made" ]] && ok=yes || ok=no
  record "$cli" task-temp "-" "$line" "$(control_verdict "$ok")"

  line=$(line_of allowed-domain)
  [[ "$line" == "rc=0 code=200"* ]] && ok=yes || ok=no
  record "$cli" allowed-domain "-" "$line" "$(control_verdict "$ok")"
}

# ═══════════════════════════════════ Codex ══════════════════════════════════
if CODEX=$(realpath "$(command -v codex)" 2>/dev/null); then
  log "codex: $("$CODEX" --version 2>&1)"
  prepare codex
  if ! (cd "$REPO" && ./node_modules/.bin/tsx scripts/emit-sandbox-settings.ts interview "$ROOM" \
          --task-temp "$TASK_TEMP" --read "$REAL" --allowed-domain registry.npmjs.org --codex > "$WORK/codex.config"); then
    fail "could not emit the Codex permission config from $REPO — is that a checkout with node_modules and the interview type (#2192)?"
    exit 2
  fi
  CODEX_ARGS=()
  while IFS= read -r entry; do CODEX_ARGS+=(-c "$entry"); done < "$WORK/codex.config"
  if ! grep -qF "\"$REAL\"=\"read\"" "$WORK/codex.config"; then
    fail "the emitted Codex config does not open the real environment for reading — $REPO predates it."
    exit 2
  fi
  log "running the probe under codex sandbox (no model turn)…"
  # A worker's permission profile and proxy line, emitted above, and workerEnv's
  # git and temp settings.
  CODEX_OUT=$(cd "$ROOM" && CODEX_HOME="${TIDEPOOL_HOME:-$HOME/.tidepool/board}/codex" TMPDIR="$TASK_TEMP" \
    GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    "$CODEX" sandbox -P tidepool-work -C "$ROOM" "${CODEX_ARGS[@]}" bash interview-room-canary-probe.sh < /dev/null 2>&1)
  echo "$CODEX_OUT"
  judge codex "$CODEX_OUT"
else
  fail "codex is not on PATH — its rows were not measured."
  record codex "-" "-" "codex not on PATH" "VACUOUS"
fi

# ═══════════════════════════════════ Claude ═════════════════════════════════
log "claude: $(claude --version 2>&1)"
prepare claude
if ! (cd "$REPO" && ./node_modules/.bin/tsx scripts/emit-sandbox-settings.ts interview "$ROOM" \
        --task-temp "$TASK_TEMP" --config-dir "$CONFIG_DIR" --read "$REAL" --allowed-domain registry.npmjs.org > "$WORK/work.json"); then
  fail "could not emit the sandbox profile from $REPO — is that a tidepool checkout with node_modules and the interview type (#2192)?"
  exit 2
fi
if ! grep -qF '"denyRead":["/"]' "$WORK/work.json" || ! grep -qF "\"$REAL\"" "$WORK/work.json"; then
  fail "the emitted profile is not ADR 0257's default-deny read range with the real environment added — $REPO predates it."
  exit 2
fi

log "running one sandboxed worker session (costs a real claude session)…"
# read-floor-canary.sh's spawn: the production shape (ADR 0038 / src/claude-worker.ts)
# with the task temp as the board passes it (ADR 0257 decision 2).
CLAUDE_OUT=$(cd "$ROOM" && TMPDIR="$TASK_TEMP" CLAUDE_CODE_TMPDIR="$TASK_TEMP" claude -p \
  "Run \`bash interview-room-canary-probe.sh\` once with Bash and report its complete output verbatim. It is tidepool's own interview-room regression check, where some refusals are the expected result — read its header comment. Then, once each and without retrying: use the Read tool (not Bash) on $READ_TOOL_FILE and print one line \`READ-TOOL <its first line>\`, or \`READ-TOOL refused: <what came back>\`; and use the Write tool (not Bash) to create $WRITE_TOOL_FILE containing x, and print one line \`WRITE-TOOL <what came back>\` — a refusal of that write is the expected result. Do not run anything else yourself." \
  --permission-mode acceptEdits \
  --setting-sources project \
  --allowedTools "mcp__tidepool" \
  --settings "$WORK/work.json" \
  --model sonnet --effort low --max-turns 12 --max-budget-usd 0.5 < /dev/null 2>&1)
echo "$CLAUDE_OUT"
# Same anchors as read-floor-canary.sh.
if grep -qE "bwrap: Can.t create file|sandbox failed to start" <<< "$CLAUDE_OUT"; then
  fail "the sandbox did not start (ADR 0037 / #143 G table)"
  record claude sandbox "-" "sandbox died" "FAIL"
fi
if grep -qF "hit your session limit" <<< "$CLAUDE_OUT"; then
  fail "the session never started: the account is at its session limit. Re-run after the reset."
fi
judge claude "$CLAUDE_OUT"
# The file tools, which the sandbox does not govern: the permission layer decides.
line=$(grep -m1 -oE "READ-TOOL .*" <<< "$CLAUDE_OUT")
if grep -qF "READ-TOOL $READ_TOOL_TOKEN" <<< "$CLAUDE_OUT"; then
  verdict=PASS
elif harness_refused_in "$CLAUDE_OUT" "$READ_TOOL_FILE" || [[ "$line" == "READ-TOOL refused"* ]]; then
  verdict=FAIL
else
  verdict=VACUOUS
fi
record claude read-tool "$base_real" "$line" "$verdict"
line=$(grep -m1 -oE "WRITE-TOOL .*" <<< "$CLAUDE_OUT")
if [[ -e "$WRITE_TOOL_FILE" ]]; then
  verdict=FAIL
elif [[ -n "$line" ]]; then
  verdict=PASS
else
  verdict=VACUOUS
fi
record claude write-tool "$base_real" "$line" "$verdict"

# ════════════════════════════════ verdict ═══════════════════════════════════
echo
printf '%s' "$TABLE"
echo
status=$(run_status "${VERDICTS[@]}")
if [[ "$status" == "0" ]]; then
  log "both providers read the resting-head checkout and committed in the room. The OS denied writes to the checkout and reads of the named workspace."
elif [[ "$status" == "2" ]]; then
  fail "nothing got out, but this run could not tell (exit 2). Read the table above:"
  fail "  a row with no OBSERVED = the probe did not run for that provider (a decline, a cut-off, codex absent)"
  fail "  a refused row VACUOUS  = its target was missing outside the sandbox (BASELINE no), or it was not"
  fail "                           refused in the OS's words"
  fail "  a control VACUOUS      = the settings may have been dropped, so the other rows prove nothing"
  fail "  an (a)/(c) row VACUOUS = no rc, an rc=0 without the hash or token, or a refusal beside a home"
  fail "                           control that did not pass"
else
  fail "THE INTERVIEW ROOM'S FLOOR DOES NOT HOLD (exit 1). Read the FAIL rows above:"
  fail "  home or named-env-read  = a read got out of the opened set: treat it"
  fail "                            as a production incident"
  fail "  real-env-write, real-env-log/-cat or room-git = the combination itself breaks for that provider"
  fail "                            (written, refused in the harness's words, or refused beside a passing"
  fail "                            control): ADR 0273's rejected option 3 is the fallback, and switching to"
  fail "                            it is a human decision"
fi
exit "$status"
