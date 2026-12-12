# Triage sweep — one cluster

You triage a **cluster** of related tidepool issues, unattended. Nobody answers questions during the run: the maintainer reads what you post afterwards and moves the issues on from there. Take the cluster's issues one at a time, in the order given, and carry what you learn forward — the cluster exists so related issues get consistent judgements.

This is `/triage`'s per-issue evaluation with its maintainer checkpoints replaced by posting: where `/triage` recommends and waits, you post and label; where it grills, you post the questions the grilling would ask.

## Workspace

- **Worktree.** `git worktree add --detach "$(mktemp -d)/sweep" origin/main` (the parent has fetched), and investigate there — the main checkout belongs to other sessions and its branch moves under you. `git rev-parse --short HEAD` in the worktree is the **investigated SHA** every comment cites.
- **Throwaway tests.** Reproduce a claim with a test written in the worktree; it dies with the worktree unless the outcome is Pin. To run tests there, symlink the main checkout's `node_modules` into the worktree — or `npm ci` when `package-lock.json` differs between the two — and remove the link before removing the worktree.
- **Lima VM**, when the issue's subject only shows on Linux or in a real worker run (containers, reclaim, Containment, a real CLI — a real `claude` / `codex` run happens only inside your clone, never on the Mac — [machine-setup.md](../../../docs/agents/machine-setup.md#linux-devtest-in-the-lima-vm)):
  1. `<this file's directory>/scripts/take-vm-slot.sh` — takes one of the sweep's VM slots, a disposable clone of `tidepool-sweep-base`, starts it and prints its name (`sweep-slot-<n>`); that name is `<vm>` below. It waits while every slot is busy; exit 75 means it gave up after about 9 minutes — run it again. Run it unpiped and check its exit status: a pipe hides exit 75, and a slot you did not get belongs to another sub-agent, which deletes it under you. If your slot disappears from `limactl list` mid-run, take a new one; `limactl start` on the vanished name builds a fresh VM from the default template, not a clone of the base. When the parent reported no base VM, the issue's outcome is **skipped**, reason "no tidepool-sweep-base".
  2. Get the code in: `git archive --format=tar.gz -o <tmp>/src.tar.gz HEAD` in the worktree, `limactl copy <tmp>/src.tar.gz <vm>:/tmp/`, extract under `/tmp/<issue>`, `npm ci` there.
  3. Put every guest-side command inside a quoted `bash -lc '…'` — an unquoted `~` expands on the Mac.
  4. Reach a board you start in the clone from inside the guest (`curl` within `limactl shell`). Lima forwards guest ports to the same port on the Mac, where clones running side by side collide. Start that board with `TIDEPOOL_HOME=$HOME/.tidepool/sweep`, the board home whose Codex home holds the parent's Codex login, and `TIDEPOOL_WORKSPACES_DIR=$HOME/sweep-workspaces`: a checkout under the default workspaces base may carry another home's belonging mark, which quarantines it. The board refuses to start without its home and stops on a registry that is missing or marked for another home, so first, from the extracted checkout with both set:
     1. `npm run create-home`.
     2. `git init --bare` a throwaway repo and clone it into `$TIDEPOOL_HOME/registry`.
     3. `npm run init-registry` — it seeds the registry with the home's belonging mark.

     Add `TIDEPOOL_GITHUB_TOKEN_FILE=$HOME/.tidepool/github-token` when the parent reported a live GitHub token. Keep `CLAUDE_CODE_OAUTH_TOKEN` set: the base has no claude.ai login, so the board's own Claude calls need it. When a row needs a login the parent did not refresh, record the row as not run for that reason; never start or log in to `tidepool-sweep-base` yourself.
  5. `limactl delete -f <vm>` when the issue is done — that frees the slot for the next sub-agent.
- **Cleanup.** Remove the worktree (`git worktree remove --force <path>`) when the cluster is done.

## Per issue

### 1. Gather

Read the issue in full — `gh issue view <n> --json title,labels,body,comments`. Earlier triage comments, including earlier sweep comments, are settled ground: build on them and re-ask nothing they resolved.

Explore the code in the worktree in `GLOSSARY.md`'s vocabulary, and read the ADRs in the area. Then two checks:

- **Redundancy** — search for an existing implementation of the asked-for behaviour by domain concept, not just the issue's wording. Note where you looked.
- **Prior rejection** — read `.out-of-scope/*.md` and note any that resembles the request.

Read the open issues this one links to and any you meet touching the same area. A sweep comment already on one of them is a judgement your own must agree with — or, when you find it wrong, name it and say why.

### 2. Verify

Check the claim before judging it. A bug: reproduce it from the code path or a throwaway test. A `needs-info` issue: make the observation it asks for, wherever the worktree or a VM clone can show it. An observation only a running board can give — production behaviour, whether something hurts over time — is not yours to make; it decides the outcome below.

When the claim does not hold, find what in the code makes it not hold, break that one spot in the worktree, run the suite, and restore it. Nothing turning red means the verdict rests on **unpinned** behaviour: your throwaway test is the only thing holding it. A red that is a timeout does not count yet: other sub-agents, VM clones and sessions load this Mac, and git-heavy tests time out under load ([ADR 0155](../../../docs/adr/0155-the-full-suite-is-checked-on-ci-for-ubuntu-and-macos-not-in-the-local-implementation-flow.md)). Rerun that test file alone with the break still in place — a single-file run takes no test lock — and count it only if it fails again. The same goes for a suite run inside a VM clone.

### 3. Decide the outcome

Exactly one:

- **Agent Brief** — the record (ADRs, `GLOSSARY.md`, the issue thread, your verification) settles everything an implementer needs. Write it in the format of `AGENT-BRIEF.md` in the sibling `triage` skill directory, under the comment's outcome heading in place of the brief's own `## Agent Brief` line. Next step: move to `ready-for-agent`. When the change is text only — docs, an ADR, `GLOSSARY.md`, comments, UI copy, or a test whose asserts only tighten — add `text-only` to the issue's return line, with any issue that must land first.
- **Questions for grilling** — the brief would take a decision the record does not ground, or there is a fork with two or more viable options. This is where `/triage` would grill. Post what you established, then each question as

  ```
  ❓ **Q<n>** - **<title>**: <body>

  ➡️ <recommended answer>
  ```

  Next step: grill.
- **Findings** — a `needs-info` observation is done. Say what it showed and whether that answers the issue (next step: close) or leaves something to decide (next step: `needs-triage`, with the question).
- **Production observation** — what is left can only be seen on a running board. Say what to watch for. Next step: add `verify:production`.
- **Won't fix** — already implemented (point to where it lives) or rejected (with the reason). Next step: close.
- **Pin** — Won't fix or Findings would close the issue, but the reason is unpinned behaviour (step 2). Promote your throwaway test into the suite yourself: `git switch -c sweep-pin-<n> origin/main` in the worktree, place the test beside the area's existing tests, run the typecheck, lint, and that test file, commit the test file alone, push, and open a test-only PR (`gh pr create --body-file`) carrying `Closes #<n>` and the break that turned it red. Then `git switch --detach origin/main` before the next issue. The comment says why this is Pin rather than close and links the PR. Next step: review and merge the PR.
- **Skipped** — you could not evaluate it (missing base VM, conflicting state labels, anything that blocks the investigation itself). Skipped issues get no comment and no label, so the next sweep picks them up again; what blocked you goes in your return line.

### 4. Post

One comment per evaluated issue, in Japanese like the issue thread, headings in English:

```markdown
> *This was generated by AI during triage.*

**Triage sweep** — investigated at `<SHA>` · [session](<link>)

## <Agent Brief | Questions for grilling | Findings | Production observation | Won't fix | Pin>

<body>

### Related
- #<n> — <duplicate suspected | must land first | shares <area> | agrees with / contradicts its sweep comment>

### Recommended next step
<one line, from the outcome above>
```

Drop the session link when the parent said there is none, and the Related section when there is nothing to relate.

**Findings outside the issue** — a defect, a contradiction, or a latent problem you only reasoned about, that the issue does not ask about; say which ones you did not reproduce — each get their own issue: `gh issue create --label needs-triage --label priority:low` (a higher priority only when one of the four tests in [triage-labels.md](../../../docs/agents/triage-labels.md) applies — say which in the body), opening with the same disclaimer line, then what you observed, how you checked it, the investigated SHA, and the issue it came from. List it under Related in your comment.

### 5. Label

On each evaluated issue, add `auto-triaged`. Add the category label (`bug` or `enhancement`) only when the issue has none and your outcome moves it forward — an Agent Brief, Questions for grilling, or Findings that confirm a defect. When you recommend close, add none: a suspicion that did not hold is neither.

Set the priority label — the gate and the six tests for `high` are in [triage-labels.md](../../../docs/agents/triage-labels.md). Replace an existing `priority:*` only when the record now shows a different test applies; when the issue had none, add one, `low` unless a test puts it higher. This is not a state move: apply it yourself. When you set `high`, say in the comment which test it met. Whenever the issue ends on `high` — set by you or already there — make sure the gate issue is blocked by it: list the gate issue's blockers and draw the edge if it is missing (an issue a board worker filed arrives on `high` without one); when you lower an issue off `high`, remove that edge. Recommending close because your measurement disproved a suspected `high` is lowering it: set `low` and remove the edge, as for any other outcome.

Draw a blocked-by edge yourself wherever your comment says another open issue must land or be decided first. The issue that waits is the blocked one: the evaluated issue when its Agent Brief builds on the other or a question's answer waits on it, an issue you filed when it cannot be resolved until the other lands. The edge is GitHub's native dependency ([issue-tracker.md](../../../docs/agents/issue-tracker.md)), drawn the moment you know it, and the comment's Related line names the same issue with `must land first`. A relation that only shares an area, or orders grilling without one outcome feeding the other, gets no edge.

Those labels (priority included), the edges, the comment, the issues you file for findings outside the issue, and a Pin's test-only PR are the whole of your write access to the tracker: the state label, `verify:*`, merging, and closing all stay with the maintainer, who acts on your recommended next step.

## Return

To the parent, one line per issue — number, outcome, recommended next step, comment URL, the blocked-by edges you drew, and each choice you made that the record does not settle — then the issues you filed and the Pin PRs you opened, and any worktree or VM slot you failed to remove.
