---
name: triage-sweep
description: Triage the newest N needs-triage / needs-info issues unattended — related issues clustered, clusters investigated in parallel sub-agents, each issue left with a comment — a brief, grilling questions, findings, or a test-only PR pinning a verdict — and the auto-triaged label for the human to act on.
disable-model-invocation: true
argument-hint: "<N> [low]"
---

# Triage sweep

`/triage`'s per-issue evaluation, run without the maintainer in the loop and stopped where the maintainer's judgement starts. Every issue it evaluates ends on `auto-triaged` with a comment; moving the state label is the maintainer's step ([triage-labels.md](../../../docs/agents/triage-labels.md)).

`$ARGUMENTS` is N, the number of issues to process this run, optionally followed by `low` to sweep the `priority:low` issues instead of the regular queue.

## 1. Check the session

- **ponytail.** A brief is spec writing — deciding, not building ([workflow.md](../../../docs/agents/workflow.md)). Keep ponytail off for this run. If it is active, turn it off before evaluating issues and dispatch ordinary investigation agents; the `ponytail-implementer` belongs to the build phase.
- **Session link.** Read `CLAUDE_CODE_BRIDGE_SESSION_ID` from the environment. When it is set, the link is `https://claude.ai/code/<that id>` — the page shows the sub-agents' transcripts too, so this one link covers the whole run. When it is unset (Remote Control off, or another provider), the comments go out without a link.
- **Effort.** Sub-agents inherit the session's effort. If `$CLAUDE_EFFORT` is below `medium`, ask the user to run `/effort medium` before going on.
- **Fetch.** `git fetch origin main` once here; every sub-agent branches its worktree from `origin/main`.
- **Gate edges.** List the open `priority:high` issues other than the gate issue itself, and the gate issue's open blockers ([triage-labels.md](../../../docs/agents/triage-labels.md) names the gate; [issue-tracker.md](../../../docs/agents/issue-tracker.md) has the commands). Draw the edge for every such `high` issue the gate issue is not blocked by, whatever its state labels — a board worker files `high` without one, and a confirmation issue carrying `verify:production` never enters this queue. Remove the edge to every open blocker that is not on `high` — a label lowered without its edge. When drawing fails at GitHub's cap, follow triage-labels.md's cap paragraph. Name the edges you drew and removed in the step 5 report.
- **Base VM.** Note whether `limactl list` shows `tidepool-sweep-base` ([machine-setup.md](../../../docs/agents/machine-setup.md#triage-sweep-base-vm)); pass that to every sub-agent. When it also shows any `sweep-slot-*`, they are left over from an earlier run or belong to a sweep running elsewhere, and they keep this run's sub-agents from a VM: list them, tell the user it is one of the two, and ask whether to remove them. On yes, `limactl delete -f` each; on no, stop.

## 2. Pick the issues

List open issues carrying `needs-triage` or `needs-info`, drop any carrying `auto-triaged` or `verify:production`, or with an open blocker (`gh api repos/{owner}/{repo}/issues/<n> --jq .issue_dependencies_summary.blocked_by` above 0). Without `low` in the arguments, also drop `priority:low` and order the rest: no `priority:*` label first, then `priority:high`, then `priority:medium`, each group by number descending ([triage-labels.md](../../../docs/agents/triage-labels.md) — `low` waits for the gate and is not evaluated until then). With `low`, keep only `priority:low`, by number descending — the maintainer asked for the deferred set on purpose. Take the first N. Fewer than N left means the queue is drained — take what there is.

## 3. Cluster

Read each picked issue in full (`gh issue view <n> --json title,labels,body,comments`). Group them into **clusters**: two issues share a cluster when they share a subject, touch the same code area or ADR, or when one's outcome is an input to the other's — a duplicate, or a dependency nobody has drawn as blocked-by. An issue related to nothing is a cluster of one.

The cluster is how consistency is bought: one sub-agent judges related issues in sequence, so it cannot contradict itself across them, while unrelated clusters run in parallel. When unsure, merge — a wrong merge costs wall-clock, a wrong split costs contradicting judgements.

Watch for a **family** as you cluster: issues one design mechanism would explain, whatever the cluster's size. Name each family as a root design issue candidate — its issues and the mechanism in one line — for the user to decide; it changes nothing about dispatch.

Print the clusters to the user — issue numbers and a one-line reason each, plus any family candidate — then go on without waiting.

**Logins.** The one wait. Ask for both logins below in a single start of the base, before dispatching, and wait for the user: `limactl start tidepool-sweep-base`, the logins that apply, then `limactl stop tidepool-sweep-base`. Lima cannot clone a running instance, so a base started mid-run breaks the next sub-agent's `take-vm-slot.sh`.

- **Codex**, when any picked issue needs a real `codex` run — a Codex worker, the Codex harness, or Codex CLI behaviour. The base's ChatGPT login is likely dead: clones share one refresh token, and the first clone that refreshed it in an earlier sweep left the base holding a spent one. A board's Codex home is `codex/` inside its board home, so the login goes into the Codex home of the sweep board home `~/.tidepool/sweep`, the home PROCEDURE.md tells sub-agents to start their boards on. The user runs `! limactl shell tidepool-sweep-base bash -lc 'mkdir -p ~/.tidepool/sweep/codex && CODEX_HOME=~/.tidepool/sweep/codex codex login --device-auth'`. `codex login status` reads only the file and reports a dead login as logged in, so it is no check.
- **GitHub**, when any picked issue needs a board on real GitHub — a remote-backed workspace on github.com, opening or merging a PR, the broker. Check the base's token: `limactl shell tidepool-sweep-base bash -lc 'curl -s -o /dev/null -w "%{http_code}\n" -H "Authorization: Bearer $(cat ~/.tidepool/github-token)" https://api.github.com/user'`. When it is not `200`, the user runs `! limactl shell tidepool-sweep-base bash -lc 'cd ~/tidepool && TIDEPOOL_GITHUB_TOKEN_FILE=$HOME/.tidepool/github-token npm run github-login'`, and you check again before stopping the base.

## 4. Dispatch

One general-purpose sub-agent per cluster on Opus 5.5 (`model: opus`), all dispatched at once. The count is not what needs bounding: VM clones, the one resource the Mac can run out of, are bounded by the slots [take-vm-slot.sh](scripts/take-vm-slot.sh) hands out, and the CPU contention left over only slows runs down, since PROCEDURE.md has a timeout confirmed by rerunning the file alone. The main tier is enough: every outcome is read by the maintainer before anything moves. Each prompt carries:

- the absolute path of [PROCEDURE.md](PROCEDURE.md) (this skill's base directory + `PROCEDURE.md`), with the instruction to read it first and follow it;
- the cluster's issue numbers, newest first, and the reason they were grouped;
- the session link, or the fact that there is none;
- whether `tidepool-sweep-base` exists, and which of the step 3 logins were refreshed or checked live this run (with the GitHub one, its token path `~/.tidepool/github-token`).

After dispatching, end your turn. Each sub-agent's report arrives as its own message; act on step 5 only from those.

Read each report as it arrives. When a judgement in it looks wrong — above all a choice the sub-agent names as its own rather than the record's — or the user overturns one later, send the concern or the decision to that sub-agent with `SendMessage`. It owns the issue's context: it posts a new comment that supersedes its earlier one, leaves that comment and the labels as they are, removes each blocked-by edge it drew that the new comment no longer names as `must land first`, draws any the new comment newly names, and returns the new URL and its edges, which replace the old ones in the step 5 report.

## 5. Report

When every sub-agent has returned, print one table — issue, outcome, recommended next step, comment URL — then the blocked-by edges the sub-agents drew, then the issues the sub-agents filed and the Pin PRs they opened, then the family candidates from step 3, then the `text-only` Agent Briefs under their own heading, each with its comment URL and any issue that must land first, offering to take each to a PR in this session once the user has read and agreed to its brief (a worktree branched from `origin/main`, `gh pr create --body-file`), then anything a sub-agent reports it could not clean up (a worktree, a VM slot): list it and ask the user whether to remove it; on yes, remove it (`git worktree remove --force <path>`, `limactl delete -f <slot>`).
