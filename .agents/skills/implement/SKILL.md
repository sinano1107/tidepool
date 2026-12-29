---
name: implement
description: Build a ready-for-agent tidepool issue end to end — branch, delegated TDD at the decided model, review on three axes from a fresh context, one commit per stage, a PR that records how every review finding was handled, and the filing of what the run found along the way.
disable-model-invocation: true
argument-hint: "<issue> [decision already taken]"
---

# Implement

`$ARGUMENTS` is the issue number, optionally followed by a delegation decision already taken — written however `/implementation-delegation` phrased it, e.g. `378 Opus 5.6 / medium, review at Opus 5.6 / high`.

## Model and effort

`/implementation-delegation` is what picks the implementation model, the effort, and the review strength.

**Anything after the issue number is a decision already taken — do not run the delegation skill again.** Read it as prose rather than by position: model names carry spaces (`Opus 5.6 / high`, `GPT-6.2 Sol / xhigh`), so there is nothing to split on. When it names one model, that is the implementation's, and the review strength follows §2 of [the delegation skill](../implementation-delegation/SKILL.md). With nothing after the issue number, run `/implementation-delegation <issue> <codex|claude>` with the current provider and state what it decided. If the decision is on hold, resolve the missing specification before creating a branch or dispatching an agent.

Either way, before touching the branch, say which models the run will use. They land like this:

- **Implementation** — the TDD loop goes to a sub-agent at the implementation model.
- **Review** — the `/code-review` sub-agents and the ponytail-review sub-agent take the review strength.

**Effort is passed at spawn on both providers.** Codex takes it alongside the model; a model on its own does not fix the compute budget. Claude Code takes it as the Agent tool's `effort` parameter, which overrides the session's level. The one thing that parameter cannot override is `CLAUDE_CODE_EFFORT_LEVEL` in the environment: when that is set below the decided effort, stop before dispatching and ask the user to relaunch without it.

## Before writing code

Stay in this thread for all three:

1. Check the issue's labels. One that ends in ` · building`, ` · reviewing`, ` · repairing`, ` · merge` or ` · answer`, or is `⏳ waiting for CI` or `🌊 in the pool`, is the board's (ADR 0546): the issue is already delegated, so stop and tell the user. Otherwise read the issue, its resolving comments, and every ADR it references. `GLOSSARY.md` supplies the vocabulary for test names and interfaces.
2. Create the branch: `issue-<n>-<slug>` — never commit wherever `HEAD` happens to be.
3. Decide the seams the work will be tested at. Pick from the three seams ADR 0107 names, and state each behaviour at the lowest seam it shows at. The choice is yours: do not ask the user to confirm it. The seams travel in the dispatch prompt — `/tdd` writes tests only at the seams it is handed — and go in the pull request.

## The implementation sub-agent

Dispatch one `ponytail-implementer` sub-agent at the decided implementation model and effort. Give it the issue number and resolving comments, the test seams, governing ADRs, and the current branch. Instruct it to read `GLOSSARY.md`, implement with `/tdd` one red-green slice at a time, run the touched test files and typecheck. The full suite runs in CI after the PR opens (ADR 0155).

- **Claude Code:** select `.claude/agents/ponytail-implementer.md`, passing the decided model and effort.
- **Codex:** select `.codex/agents/ponytail-implementer.toml`, passing the decided model and effort.

When `ponytail-implementer` cannot be selected, stop before dispatching and report that it could not be. Do not hand its instructions to an ordinary sub-agent, and do not implement in this thread: the implementation is always written under ponytail.

The agent definition owns its standing behavior and completion steps. Pass the implementation task rather than restating those instructions.

Ask for the commit, changed behavior, checks and outcomes, what it skipped or did not check, and problems outside the issue's scope: where, observed or suspected, and any matching existing issue. Wait for the completed report before proceeding, and keep the agent reachable — it applies the review fixes below. A stage with no diff produces no commit; never amend. Filing happens in this thread, below.

## Code review

Back in this thread, run `/code-review` on both axes (Standards + Spec) against this branch's merge-base with `main`, and alongside it one fresh sub-agent that runs the `ponytail-review` skill on the same diff. All three take the review strength. Do not pass the implementation agent's report to any of them, its skipped and not-checked lines included: the review runs outside the writer's context so the writer's view stays out of it (ADR 0332 決定4). Present the ponytail-review report beside the two axes, without merging or reranking across them.

Add one line to each review sub-agent's brief: "Separately, list anything wrong you noticed that the diff did not cause — where, and whether you observed it or only suspect it." Those notes feed the filing step below.

Judge each finding rather than applying the set wholesale. One finding is never yours to apply: one that contradicts a decision recorded in an ADR. The ADR is the decision of record, and overturning it is a fresh decision, not a fix. A finding that a behaviour is stated above its lowest seam is yours, like the seams were: move the test down when the behaviour shows at the lower seam, and when it does not, say why in the pull request. Every other call is yours too, and it is accountable because it goes in the pull request.

Send the findings you decided to apply to the same implementation agent, continued rather than re-dispatched, so the fixes are written under ponytail and its one commit is the next stage. When that agent can no longer be reached, dispatch a new `ponytail-implementer` with the findings and the branch, and record it with the delegation decision in the PR (below). When the findings mean the implementation has to be redone rather than patched, take the next setting from 「失敗したときの切り替え」 in [the delegation skill](../implementation-delegation/SKILL.md), dispatch a new `ponytail-implementer` at it, and record the switch and the kind of failure the same way.

## Filing what the run found

Before opening the PR, gather everything the run surfaced, wherever it came from: the implementation agent's report (what it skipped or did not check included — check it yourself or file it as suspected), the review sub-agents' notes on what the diff did not cause, every review finding you left unapplied because it lies outside the issue, and what you noticed yourself — reading the issue and ADRs, deciding the seams, applying findings. Search the tracker for each and settle matches as `docs/agents/triage-labels.md` says. Settle what is new:

- **New** — file it with the state label `docs/agents/triage-labels.md` gives (observed or only suspected), the body citing the originating issue.
- **Not worth an issue** — say so in the PR, with a reason held to the same bar as a review finding.

One more, and it comes from the originating issue rather than from the run: **its subject is a symptom observed in the real environment** ("the Codex route's worker cannot start", not "add a preflight row"). The change removes a suspected cause and merging will close the issue (ADR 0126), so file a confirmation issue labelled as `docs/agents/triage-labels.md` says, naming the venue and the observation that would settle it. Merging is not that observation, and neither is a green suite — the symptom was observed outside both. When the run already filed an issue that blocks the venue check, say there that it carries the confirmation too, rather than opening a second row.

## The pull request

Push the branch and open a PR. Write a Japanese body in the `/pr` skill's shape (Summary, Evidence, Merge Danger), with the checks this run passed as the Evidence and CI named as what still runs. Below it, one `Closes #<issue>` line for each issue this PR itself resolves, one an acceptance criterion names included; a ticket's spec and originating issue are left to the daily run ([What closes an issue](../../../docs/agents/workflow.md#what-closes-an-issue)).

Record the delegation decision the run actually used — model and effort for the implementation, strength for the review, and whether the review fixes were applied by the continued implementation agent or a new one — so a run dispatched at the wrong tier, or fixed without the implementation's context, is visible afterwards.

Then add the section this flow depends on:

```markdown
## レビュー指摘の対応
```

List **every** finding returned by the three reviews (Standards, Spec, ponytail-review) — the applied ones included, none omitted. A finding two reviews raised on the same spot is one line naming both. For each, say what was raised and either which commit addresses it or why it was not applied. A reason has to point at something checkable: an ADR number, a term defined in `GLOSSARY.md`, an existing test. "Out of scope" on its own is not a reason.

A review finding that was filed or commented on says so on its own line above (`→ #n に起票`). Then a second section, `## 発見した問題`, for the rest of what the filing step settled — the implementation agent's report, the reviewers' notes on what the diff did not cause, your own observations: each one filed as `#<n>`, commented on `#<n>`, or not filed and why. Each problem appears in exactly one of the two sections.

## Waiting for CI

Once the PR is open, watch with `gh pr checks --watch` until `gh pr checks` lists every check — `check`, `test`, `worker-env`, and `e2e` — as pass; a watch started right after the push can return while they are still pending. When the last push changed only documents after a green run, `check` and `documents` pass and the other three show `skipping`: that is green too (ADR 0516). When one fails, fix it on the branch, commit, push, and watch again. The PR goes to the human only once all pass.

## Where this stops

At the open pull request with CI green. Do not merge it, do not close the issue, do not tick its acceptance criteria. The human merges, and the PR's `Closes #<issue>` closes the issue with it (ADR 0126) — no confirmation of yours gates that. When you learn that the PR has merged and an issue it resolved was left out of its `Closes` lines, close that issue with a comment naming the PR. What survives a symptom issue's close is the confirmation issue the filing step filed.
