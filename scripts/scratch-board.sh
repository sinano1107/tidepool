#!/usr/bin/env bash
# scripts/scratch-board.sh — stand up a throwaway board on the dev machine,
# with every piece of state in a scratch directory. For work that needs a real
# `claude` worker session against real board verbs (capturing a transcript
# fixture, reproducing a spawn-path bug) without touching the production Pi.
#
#   bash scripts/scratch-board.sh [base-dir]
#
# It prints the board URL, its token, and the two calls that get a task
# running. Stop it with the printed kill line; the base dir is yours to keep
# or delete.
#
# THE SOURCE IS THIS CHECKOUT, AS IT STANDS. The board runs `tsx src/main.ts`
# from here, so check out the commit you mean first. The board records which
# code answered as its board revision (ADR 0476): a `board_started` event with
# the commit, a snapshot of uncommitted tracked changes, and the untracked
# paths. Nothing is written into the checkout: the board home (DB,
# worker-logs, token, registry clone, and the keep repo holding revisions
# origin/main cannot supply) and the workspaces resolve to absolute paths
# under the base dir.
#
# IT SHARES NOTHING WITH THE REAL BOARD (ADR 0436 決定1): its own board home,
# workspaces base and port. TIDEPOOL_HOME is exported before anything runs, so
# neither the token rotation nor the board ever reaches the default home.
#
# Three things this script exists to get right, each of which fails in a way
# that does not name itself:
#
#   1. The board reads the registry from `refs/remotes/origin/main`, never the
#      working tree (loadRegistry / ADR 0052). Editing workspaces.yaml in a
#      clone therefore does nothing. So the scratch registry is a bare mirror
#      plus a working clone that pushes into it — the push is what moves the
#      ref the board actually reads.
#   2. The `/usage` scrape (ADR 0028) spawns the CLI in a PTY at
#      `process.cwd()`. In a directory the CLI has never been trusted in, that
#      spawn returns nothing, `checkUsage` hands back null, and the board goes
#      fail-closed throttled with no pickup and no error naming the cause —
#      which is why the board is launched with this checkout as its cwd rather
#      than from a fresh clone.
#   3. A workspace has to be a git repo with a commit before a task can run in
#      it (ADR 0064: the task branch is the worker's only mutable ref).
#
# A fourth thing it deliberately does NOT do: clear the throttle. The pace
# line (ADR 0030) is read off the real account, so a board that is up can
# still sit at `todo` for hours. `POST /api/settings/provider-pace-offsets` and
# `POST /api/spend-down` are the levers, and spending the human's quota is
# their call, not this script's.

set -euo pipefail

log() { printf '\033[1;34m[scratch-board]\033[0m %s\n' "$*"; }
fail() { printf '\033[1;31m[FAIL]\033[0m %s\n' "$*" >&2; exit 1; }

SRC=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
# Not under /tmp: on Linux the Codex worker's sandbox closes /tmp, and a read row there (the per-spawn HOME under
# the board home) is not visible inside it, so the containment preflight would refuse Codex.
BASE=${1:-$HOME/.tidepool-scratch-board}
# The real board's registry clone, read before TIDEPOOL_HOME is pointed at the scratch home.
REGISTRY_SRC=${REGISTRY_SRC:-${TIDEPOOL_HOME:-$HOME/.tidepool/board}/registry}
PORT=${PORT:-4789}

[ -d "$REGISTRY_SRC/.git" ] || fail "no registry clone at $REGISTRY_SRC (set REGISTRY_SRC)"
[ -e "$BASE" ] && fail "$BASE already exists — delete it or pass another base dir"

log "source:   $SRC @ $(git -C "$SRC" rev-parse --short HEAD) ($(git -C "$SRC" rev-parse --abbrev-ref HEAD))"
log "base dir: $BASE"

export TIDEPOOL_HOME="$BASE/home"
export TIDEPOOL_WORKSPACES_DIR="$BASE/workspaces"
mkdir -p "$TIDEPOOL_WORKSPACES_DIR"
(cd "$SRC" && npx tsx scripts/create-home.ts)

# (1) registry: bare mirror + a clone in the home that pushes into it, so the
# ref the board reads carries the scratch workspaces and this home's belonging
# mark — the source came with the real home's mark, and a board stops on a
# registry marked for another home (ADR 0436 決定3・4).
#
# The mirror's main is the source's origin/main: a remote-backed board only
# ever moves its remote-tracking main (fetch and land), never its local main.
# A source with no origin is purely-local, and its main is the one it reads.
if git -C "$REGISTRY_SRC" remote get-url origin > /dev/null 2>&1; then
  SRC_REF=refs/remotes/origin/main
else
  SRC_REF=refs/heads/main
fi
git -C "$REGISTRY_SRC" rev-parse -q --verify "$SRC_REF" > /dev/null || fail "$REGISTRY_SRC has no $SRC_REF to mirror"
git init -q --bare --initial-branch=main "$BASE/registry.git"
git -C "$BASE/registry.git" fetch -q "$REGISTRY_SRC" "+$SRC_REF:refs/heads/main"
git clone -q "$BASE/registry.git" "$TIDEPOOL_HOME/registry"
# Only the scratch sandbox: every other entry names a real checkout, which the
# scratch board's pickup would stamp with the scratch home's mark. No path —
# the entry lands at <workspaces base>/sandbox, under $BASE.
printf 'sandbox: {}\n' > "$TIDEPOOL_HOME/registry/workspaces.yaml"
# Not ADR 0436 決定3's seed-or-merge path: this is a throwaway local mirror the script owns, with no protected branch (ADR 0052 does not apply).
MARK=$(cd "$SRC" && npx tsx -e 'import { writeRegistryMark } from "./src/belonging-mark.ts"; import { requireBoardHome, resolveBoardPlaces } from "./src/board-home.ts"; const { home, registryDir } = resolveBoardPlaces(process.env); console.log(writeRegistryMark(registryDir, requireBoardHome(home)));')
git -C "$TIDEPOOL_HOME/registry" add "$MARK"
git -C "$TIDEPOOL_HOME/registry" -c user.email=scratch@local -c user.name=scratch \
  commit -qam "chore: list only the scratch sandbox workspace and mark the registry for this scratch home"
git -C "$TIDEPOOL_HOME/registry" push -q origin HEAD:main

# (3) the workspace itself
git init -q -b main "$BASE/workspaces/sandbox"
printf '# sandbox\n\nthrowaway workspace for a scratch board run.\n' > "$BASE/workspaces/sandbox/README.md"
git -C "$BASE/workspaces/sandbox" add -A
git -C "$BASE/workspaces/sandbox" -c user.email=scratch@local -c user.name=scratch \
  commit -qm "chore: seed the scratch sandbox workspace"

export PORT MCP_PORT=$((PORT + 1))
export TIDEPOOL_PUBLIC_ORIGINS="http://127.0.0.1:$PORT"

TOKEN=$(cd "$SRC" && npx tsx scripts/token.ts | grep -o 'token=[A-Za-z0-9_-]*' | head -1 | cut -d= -f2)
[ -n "$TOKEN" ] || fail "could not mint a board token"

# (2) cwd is this checkout, not $BASE — see the header.
cd "$SRC"
nohup npx tsx src/main.ts > "$BASE/board.log" 2>&1 &
BOARD_PID=$!

for _ in $(seq 1 30); do
  curl -sf -o /dev/null -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/queue" && break
  sleep 1
done
curl -sf -o /dev/null -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$PORT/api/queue" \
  || fail "board did not answer — see $BASE/board.log"

cat <<EOF

$(log "up at http://127.0.0.1:$PORT")

  export T=$TOKEN B=http://127.0.0.1:$PORT

  # register a task, then move it to the head — registration alone does not
  # trigger pickup
  curl -s -X POST -H "Authorization: Bearer \$T" -H 'Content-Type: application/json' \\
    -d '{"type":"work","title":"…","purpose":"…","completion_criteria":"…"}' "\$B/api/tasks"
  curl -s -X POST -H "Authorization: Bearer \$T" -H 'Content-Type: application/json' \\
    -d '{"after":null}' "\$B/api/tasks/<id>/move"

  transcripts  $TIDEPOOL_HOME/worker-logs/<task>.<spawn-event>.stream.jsonl
  events       sqlite3 $TIDEPOOL_HOME/board.sqlite 'select * from events'
  board log    $BASE/board.log
  stop         kill $BOARD_PID

EOF
