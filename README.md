# tidepool

**Stop babysitting your AI agents. Give them a task, a scope of what they may decide alone, and a way to ask you later.**

Delegating to an AI agent today means staying in the room: it asks a question, and nothing moves until you answer. tidepool treats an agent the way you would treat a new colleague. Each delegation says up front what the agent may decide on its own. Decisions inside that scope are logged in one line each; anything outside it becomes a *question* parked on a board — the agent moves on to other work, and you answer when you have time. Every decision stays on record, so you can object to one afterwards and the agent fixes forward.

## One night, one morning

**Evening.** You register three tasks — typed in, or pointed at GitHub issues. Each goes to an agent whose *authority profile* says what it may decide alone.

**Overnight.** The board runs each task in a sandboxed worker session. A choice inside the agent's authority is made on the spot and logged in one line. A choice outside it becomes a question on the board: the worker gives up its slot, and the board starts the next task. Finished work is read by a reviewer that cannot write; what it finds becomes a repair task.

**Morning.** One notification: "3 questions, 4 conversations with new messages." You answer the questions, skim the *decision log*, and *object* to the decisions you disagree with, saying which way to go. Then you decide the merges. Each objection becomes a repair task — nothing is rolled back.

**Over weeks.** Where an objection shows something an agent should learn, it becomes a memory candidate. A periodic *meta-review* reads the candidates and proposes concrete changes — a behaviour to keep, a change to which model runs which kind of work — and each proposal reaches you as a question to approve or reject.

Not every step here has the same mileage yet: see [Status](#status).

## The rules underneath

- **Everything is a task.** Work, questions and reviews share one model, so an escalation is just a small task assigned to you that blocks its parent.
- **Authority is declared first.** An authority profile says what the agent may decide alone, whom it may delegate to, how far it may reach outside the repository, and whether its merges need you. Escalating upward is never restricted — it is the safety valve.
- **Questions are asynchronous.** A worker that reaches the edge of its authority registers a question and releases its slot. You answer later, from a phone if you like.
- **Decisions are on record.** Every in-scope decision is recorded in the decision log. Silence is approval; an objection becomes a repair task for the same agent. No rollback — fix forward.
- **Review is read-only.** Reviewers never fix. Findings become repair tasks; proposed improvements arrive as concrete changes you approve.
- **Workers are contained.** Each session runs in a sandbox, with only the tools its authority profile allows. What a worker may not do is refused by the machinery, not left to the model's good sense.
- **Two MCP doors, never confused.** A worker session gets the bounded surface above. Your own interactive agent (Claude Code, say) can work the board through a separate management MCP — as your hand, so every action it takes is attributed to you, not to an agent.

The vocabulary is defined in [`GLOSSARY.md`](./GLOSSARY.md); the reasoning behind each decision is in [`docs/adr/`](./docs/adr/README.md).

## How it differs

Boards for agents now share most of their features: parked questions, review gates, memory, a choice of models. A feature list no longer tells them apart. What does is where each one draws the line between **bone and flesh**.

*Bone* is everything that can be settled without judgment: the state of each task, who decided what, what an agent is allowed to touch, when work may land. *Flesh* is judgment: how to solve the task, whether a finding matters, which way to go when the task is unclear.

In tidepool the bone is the board — ordinary code and a database. No model decides who runs next, what a worker may touch, or whether a merge needs you. The board keeps the facts, hands each worker the context its task needs from the record, and refuses what the authority profile rules out. Agents and humans are asked only for what the record cannot answer, and each of those judgments goes back on the record, where it can be objected to and repaired.

Drawing the line elsewhere fails in one of two ways, and tidepool is built against both:

- **Flesh doing the work of bone.** A manager agent that re-reads the state, relays context and picks who goes next spends judgment on what could have been looked up — and can get it wrong.
- **Bone doing the work of flesh.** A fixed workflow that every task must pass through has no place for the exception. In tidepool the shape of the work is itself a judgment: an agent splits its task, delegates within its authority, and escalates when the structure does not fit.

Authority shows the line most plainly. The part that can be checked — which tools, how far outside the repository, whom to delegate to, whether a merge needs you — the board enforces. The part that cannot — *is this decision mine to make?* — stays the agent's judgment, which is why each one is logged and open to objection.

Against particular projects, each line dated and none of them a benchmark (the 2026-08 table is in [`docs/landscape-2026-08.md`](./docs/landscape-2026-08.md)):

- **Paperclip** (read 2026-12-25 at [`e21eb105`](https://github.com/paperclipai/paperclip/tree/e21eb1050f61a123a1b18dff84ddb6c47d130214)) is the closest neighbour and covers more ground: an org chart of humans and agents, budgets, routines, evals, a dozen agent runtimes. It parks questions, enforces review and approval stages in its runtime, and keeps a record of decisions. The line falls in a different place. A Paperclip agent follows a written procedure each time it wakes: when the wake does not name a task it fetches its inbox and picks one by status, and after saving a question it moves the task to a waiting status itself. By default that question may be answered by a user or by any agent in the company. A tidepool worker has no such procedure: the board picks the task, registering a question is what blocks the parent, and only a human can answer it. tidepool's record also holds the judgments an agent made on its own, one line each, so an objection lands on a single decision.
- **Claude Code's auto mode** ([docs](https://code.claude.com/docs/en/permission-modes) read 2026-12-25) puts a model on the permission line: a classifier reviews each action before it runs and blocks the ones it judges risky, which means fewer prompts in the session you are in. tidepool keeps that line bone — a worker runs without the classifier, and what its rules and sandbox do not allow is refused. Auto mode is a permission mode for one session's actions; the board's subject is what lies between sessions: questions, handoffs, the record.
- **Vibe Kanban and the kanban-for-agents tools** (read 2026-08) put a card in a "waiting for you" column when an agent needed an answer, and that agent sat idle until you got to it. In tidepool the question is its own task, and the agent that asked is released to other work.
- **Ruflo** and swarm orchestrators (read 2026-08) accelerate a session you are sitting in. tidepool is for work you hand over and walk away from.

## Status

Pre-release, **0.x** — interfaces change without notice.

Everything below is implemented and covered by automated tests. What differs is how much real use stands behind it. The only sustained use so far is tidepool's own development, which has run on a single board since 2026-12-09.

| | |
|---|---|
| **In daily use** | Tasks registered from GitHub issues · authority profiles, questions and the decision log · sandboxed workers on Claude Code and Codex · completion review and the repair tasks it raises · landing through pull requests that a human merges · model selection by tier · pacing against subscription usage limits · the management MCP |
| **Built and tested, not yet used in earnest** | Objections and the repair tasks they raise · long-term memory · periodic meta-review · Interviews, which try a new model without putting real work at stake · the routing learner · unattended merge on green CI · push notifications and the morning digest · tasks assigned to a human · purely local workspaces · several repositories on one board · work that is not code |

Tasks run inside a git repository, on CLI agents. The goal is any organisation's work, not only software: today's constraint is "the work lives in a git repository", not "the work is code".

## Getting started

A purely local board on an Apple Silicon Mac, first task completed in about 30 minutes with one command: [`docs/mac-first-boot.md`](./docs/mac-first-boot.md). You need an Apple Silicon Mac with at least 16 GB of memory, Homebrew, a GitHub account and a Claude subscription; Codex is optional. The board runs in a Linux VM the installer creates, so Node, the `claude` CLI and `gh` go inside the VM — nothing but Lima is installed on the Mac.

## Roadmap

Directions, each an open issue — not commitments, and not in order.

- **Beyond code.** Outcome-shaped tasks: the board drafts completion criteria, reviews deliverables that are not diffs, and watches the outcome ([#360]). Office work, where authority over outward actions has to be granted in steps ([#359]). Tasks that wake on a schedule ([#361]).
- **Longer unattended runs.** Dependencies between tasks, so a batch of related issues is loaded once and worked through in order ([#4735]). A benchmark that runs a set of exercises on throwaway boards, to read how the self-tuning behaves ([#1880]).
- **Reaching outside the sandbox.** External MCP servers and the tools on your own machine, reached only through the board and granted tool by tool ([#2710]). Plane and Linear as the place tasks come from ([#440]). A policy for pull requests other people open ([#2709]).
- **More people, more engines.** More than one human on a board, where whoever registers is not whoever approves ([#362]). Cloud sessions as workers ([#4112], [#457]). Other model providers ([#139]). A board that runs on Codex alone ([#1010]).
- **Talking back.** A suggestion lighter than an objection, answered in a thread ([#4636]). Reopening a finished worker session to discuss what it did ([#2431]).

[#139]: https://github.com/sinano1107/tidepool/issues/139
[#359]: https://github.com/sinano1107/tidepool/issues/359
[#360]: https://github.com/sinano1107/tidepool/issues/360
[#361]: https://github.com/sinano1107/tidepool/issues/361
[#362]: https://github.com/sinano1107/tidepool/issues/362
[#440]: https://github.com/sinano1107/tidepool/issues/440
[#457]: https://github.com/sinano1107/tidepool/issues/457
[#1010]: https://github.com/sinano1107/tidepool/issues/1010
[#1880]: https://github.com/sinano1107/tidepool/issues/1880
[#2431]: https://github.com/sinano1107/tidepool/issues/2431
[#2709]: https://github.com/sinano1107/tidepool/issues/2709
[#2710]: https://github.com/sinano1107/tidepool/issues/2710
[#4112]: https://github.com/sinano1107/tidepool/issues/4112
[#4636]: https://github.com/sinano1107/tidepool/issues/4636
[#4735]: https://github.com/sinano1107/tidepool/issues/4735

## Contributing

Issues and pull requests are welcome. Code, agent-facing text, and the public docs are English; ADRs, `GLOSSARY.md`, and commit messages are often Japanese. Contributors will be asked to sign a lightweight CLA (being set up, see [#438](https://github.com/sinano1107/tidepool/issues/438)).

## License

Apache-2.0 — see [`LICENSE`](./LICENSE). Copyright 2026 Masaki Cho.

## Why "tidepool"

Tasks swell in like the tide and drain out as they settle. What stays behind condenses: objections evaporate up into review and come back down as concrete changes to an agent's authority and instructions — a pool that tunes itself.

A tidepool is also its own small ecosystem. Each agent lives in it the way a creature does — different species, different niches, none of them in charge — and it is the environment, not a supervisor, that shapes how each one works: authority widens where decisions hold up and narrows where objections pile in. The agents do the work; the pool does the tuning.
