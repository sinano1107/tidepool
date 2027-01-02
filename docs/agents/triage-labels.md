# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker.

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Edit the "Label in our tracker" column to match whatever vocabulary you actually use.

Before filing, search existing issues, closed ones included (`gh issue list --state all --search "<words>"`). An open match gets a comment instead of a new issue. A match closed as a duplicate points at the issue that holds it: apply these rules to that one. A match closed as not planned means the finding was judged not worth an issue: do not file it again without a new reason, and cite it where you record that. A match closed as completed means the fix missed this case: file a new issue that cites it. Otherwise, file a new one, labelled as below.

An issue filed for something found along the way (during an implementation, a review, a triage) takes its state from what backs it, and a priority label as below: `needs-triage` when it was observed (cite where — file, test, commit), `needs-info` when it is only suspected (say what observation would settle it; an issue is not an observation, ADR 0102). A confirmation that a symptom observed in the real environment is gone is a `needs-info` issue naming its venue, with `verify:production` when only a running board can show it (ADR 0126).

A `needs-info` issue waits on an observation, so where it goes when the observation lands depends on
what the observation showed: it **closes** when the observation is the answer, and takes
`needs-triage` only when the observation leaves something to decide. This is the general rule, not a
property of `verify:production` below — a confirmation issue whose venue is CI or the Lima VM closes
the same way.

An issue that has been evaluated and only waits for another issue to land records the wait as
GitHub's native blocked-by relation, and takes the state its content warrants: `ready-for-agent` when
it is decided enough to build — the maintainer approves that, as with the blocked tickets
`/to-tickets` publishes — and `needs-triage` only when something is left to decide. Not `needs-info`:
that waits on an observation, not another issue. No label is no answer — an unlabeled issue reads as
untriaged, and #1416 sat outside every queue after its blocker #1419 closed.
The exception is an originating issue a grilling wrote up through `/to-spec`: its spec or tickets hold
the queue place.

## Priority labels

Orthogonal to the five roles above: every open issue carries exactly one `priority:*` label, whatever
its state role. The meaning is relative to a **named gate** (ADR 0244) — the label ranks what stands
between the repo and that gate, not urgency in the abstract. This is the tracker's "issue priority";
the board's 「優先順位」 (a task's `quality` / `cost` key, ADR 0114) is a different thing.
The exception is a `/wayfinder` map and its tickets: they carry only `wayfinder:` labels, because they
hold decisions, not work queued against the gate.

**Current gate: #5566** (ADR 0548) — the decision log rebuilt so that a human can read it, and what two objections taught shown to
work on a later worker, on an isolated board, with the memory and without it. The last gate, #5098, was passed on 2026-12-29.
The candidate for the next is #5097. When the gate changes, write it on this line first, then relabel the open issues whose
label the new meaning changes (ADR 0523).

| Label             | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `priority:high`   | Blocks the gate. The label alone is the gate's blocker list — no edge on the gate issue (ADR 0496).        |
| `priority:medium` | Does not block the gate, but friction the maintainer will hit in the coming weeks of delegation.           |
| `priority:low`    | Looked at after the gate. Not in any human queue until then.                                              |
| (none)            | Forgotten. The sweep picks these first and labels them.                                                   |

An issue goes on `high` in either of two ways (ADR 0523, ADR 0548). The first is by name: it is one of the issues
#5566 lists, or a spec or ticket written for one of them, within the scope #5566 gives it. The second is one of the five
remaining tests of ADR 0474. Each asks what is lost, or what stops, while implementation is delegated to the board:

1. **Fixing it needs a backfill or a reinterpretation of rows or registrations the board has already accumulated.**
   Those records are what the optimisation processes will read later, so they are not lost. Reshaping an existing table or column counts (renaming,
   removing or moving a column, tightening its type, NOT NULL or CHECK), and so does an additive change whose
   readers treat an old row's missing value as a mismatch or a stop. A new table, a nullable column old rows can
   leave empty, an index, or a loosened constraint does not count. A question counts before it is answered when
   any of its conclusions would.
2. **A writer of records drops or misrecords a fact that cannot be reconstructed later** (decision log, events,
   episodes, usage, PR outcome, fields derived from the transcript).
3. **It damages the repo or the wallet while delegation is in routine use.**
4. Retired with #4463 (it guarded the count of delegations). The numbers stay because issues cite them.
5. **Text that reaches an agent running a delegation can change its judgment** through a missing
   definition or a wrong fact.
6. **A delegation cannot reach merge without the human changing code or repairing state outside the board.**

A suspicion goes on `high` when it would meet a test if true. Its first step is the measurement, and it
comes down (or closes) when the measurement says otherwise. A defect that only fires through an operation the
human running the gate has chosen not to perform does not go on `high`. The list of those operations is the
human's and is not kept here. A ticket split from a spec that is `high` by a test does not inherit its priority: test each
ticket. That spec stays on `high` only while one of its tickets does. Tickets of an issue #5566 lists are all `high`, because
the gate needs every one of them. No sub-ranking inside `high`: take the
oldest `high` with no open blocker.

What remains before the gate is `gh issue list --label priority:high --state open`, less the gate issue itself.

**Default is `low`** when it is unclear whether a test applies. Whoever files an issue labels it; raising it needs one line saying what it blocks.
Readers: `/triage-sweep` orders its queue unlabeled → `high` → `medium` and leaves `low` out unless invoked
as `/triage-sweep <N> low`, which sweeps only the `low` set; the sweep
applies the label itself (it is not a state move, so no approval is involved); filing steps in `/triage`,
grilling, and `/to-tickets` label at creation; the maintainer picks from `high`.

Same colon-namespaced shape as `model:*` (e.g. `model:opus`, which pins the model an issue's worker should run on).

## Environment labels

| Label       | Meaning                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------- |
| `env:cloud` | The task completes end-to-end — implementation **and** verification — inside a cloud Claude Code session (isolated container, repo clone, `claude` CLI available). |
| `env:browser` | An acceptance criterion needs a browser in the implementing session: a check that CI's committed e2e specs do not give (a throwaway check, or how the screen looks), or behaviour that has to be tuned by running it, such as dragging, scrolling or animation. A committed e2e spec alone does not count. The board's workers have no browser (#4860), and they end before CI runs, so it is implemented in a local session with `/implement`. |
| `env:vm` | An acceptance criterion has the implementing session check something in the Lima VM ([machine-setup.md](./machine-setup.md)): a real worker run, the real sandbox, the contract suite. The board's workers cannot drive a VM, so it is done in a local session. An issue whose VM check is split into its own confirmation issue does not count. |

`env:cloud` absent means completion needs something outside the cloud container: hardware the container cannot reach (ssh to the Pi over Tailscale, #83), human-performed acceptance (browser E2E per ADR 0027, e.g. #55/#78), real external accounts or ops (machine-user setup, #50), or verification that can only be observed in a browser UI (#47). An issue whose agent portion is cloud-workable but whose acceptance is human-performed does **not** qualify — the label promises the whole loop closes in the cloud.

Put `env:browser` and `env:vm` on when the issue takes `ready-for-agent`; when a spec has tickets, on the tickets that carry the criterion.
An issue can carry both. Split a VM check into its own issue only when CI's tests already show most of what makes the change correct.
When only the VM can show it, as with containment, keep the check in the issue and label it.
The board does not read these labels, so whoever delegates picks from
`gh issue list --label ready-for-agent --search '-label:env:browser -label:env:vm' --limit 200` (`gh` stops at 30 without `--limit`).

## Verification labels

| Label                | Meaning                                                                                              |
| -------------------- | ---------------------------------------------------------------------------------------------------- |
| `verify:production`  | What is still missing is an observation only a running board can give — the confirmation of a merged change, or whether something hurts in real use. |

Absent is the point: an open issue with no `verify:*` label is work not yet done, so the open set
reads as a queue. The label comes off when the observation lands, and the issue moves on by the
`needs-info` rule above — closed when the observation is the answer, `needs-triage` when it leaves a
decision.

**It rides the issue that holds the confirmation, not the implementation one.** Implementation issues
close at merge (ADR 0126), so the issue still waiting on production is the derived one — the row whose
whole content is "watch for X". Putting the label on a merged implementation issue would reopen a
question its own close already answered.

**A label, not a comment.** The queue is read as a list — `gh issue list`, the web list — and a
comment only speaks once the issue is already open. Filter the queue with
`gh issue list --search '-label:verify:production'`. The filter names the venue, so a second
`verify:*` label means fixing the filter here too — otherwise its issues quietly read as work again.

Most implementation issues never carry it. The venue a change's subject demands is usually CI or the
Lima VM (`docs/agents/machine-setup.md`), and the Pi is production-only — "don't make checkouts there
to test a change". This label is for the residue: behaviour that only the deployed board can show.

## The board's state labels

Labels of the form `<who> · building`, `· reviewing`, `· repairing`, `· merge` or `· answer`, plus `⏳ waiting for CI` and
`🌊 in the pool`, are put on and taken off by the tidepool board (ADR 0546). They say the issue is delegated and who acts
next. Never add or remove one by hand, except to remove those on the issues the board names when a workspace is deleted: it
no longer takes these off. Do not read one as a state role.

## Sweep label

| Label          | Meaning                                                                         |
| -------------- | ------------------------------------------------------------------------------- |
| `auto-triaged` | `/triage-sweep` has posted its evaluation; the maintainer's move is next. |

Orthogonal to the state roles: the sweep leaves the state label where it was, and its comment's
"Recommended next step" names the move — `ready-for-agent`, close, grill, `verify:production`. The
sweep stops here because a brief is the specification ([workflow.md](./workflow.md)) and
`ready-for-agent` is the build queue, so moving the label approves a spec; that stays the
maintainer's step.

The sweep's queue is `needs-triage` / `needs-info` without `auto-triaged` or `verify:production`, and without an open blocker — the wait is the blocked-by relation, so the issue rejoins the queue when its last blocker closes.
Take the label off to put an issue back in it — after answering the sweep's questions in a comment,
say.
