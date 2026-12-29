import { BOARD_ACTOR_ID } from "./actor-id.js";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import { appendEvent, latestEventOfTask, type TaskScopedPayload } from "./events.js";
import { type GitHubClient, IssueGoneError, type IssueReadRef, IssueRepoMismatchError, issueRepoRefusal, type NewLabel, UnknownLabelError } from "./github.js";
import { awaitedCarrier, landingState, mergeLeftToHuman } from "./landing.js";
import { taskIdOfBranch } from "./pickup-predicates.js";
import { type QuestionKind, questionKindOf } from "./question-kind.js";
import type { RegistryCandidates } from "./registry.js";
import { isSettled, unsettledSql } from "./task-status.js";
import { delegationScope, derivedWorkspace, derivedWorkspaceSql, getTask, hasUnfinishedChildren, heldTasks, isHumanAssigned, isRepairType, issueRepoOf, landingEndedSql, localLandingExecutedSql, type Task, type TierRef, taskIdsOfIssue, taskIssueRef } from "./tasks.js";
import { loggedAs, settleFailure, tryRead } from "./unattended-failure.js";
import type { WorkspaceConfig, WorkspaceResolver } from "./workspace.js";

/** GitHub's limit on a label's name, counted in code points (measured, spec #5487). */
const NAME_MAX = 50;

/** ADR 0546 決定9: the colour goes by the state. */
const WORKING = "1d6a66";
const HUMAN = "cd5f43";
const WAITING = "b9dedb";

const describe = (state: string) => `${state}; set and removed by the tidepool board.`;

type AgentVerb = "building" | "reviewing" | "repairing";
const AGENT_STATES: Record<AgentVerb, string> = {
  building: "An agent is working on this issue",
  reviewing: "An agent is reviewing the work on this issue",
  repairing: "An agent is repairing the work on this issue",
};

type HumanVerb = "merge" | "answer" | "building" | "reviewing";
const HUMAN_STATES: Record<HumanVerb, string> = {
  merge: "The work waits for a human to merge it",
  answer: "The work waits for a human's answer",
  building: "A human is to do the work on this issue",
  reviewing: "A human is to review the work on this issue",
};

const WAITING_FOR_CI: NewLabel = { name: "⏳ waiting for CI", color: WAITING, description: describe("The pull request merges once CI passes") };
const IN_THE_POOL: NewLabel = { name: "🌊 in the pool", color: WAITING, description: describe("The work waits for its turn") };

const humanLabel = (verb: HumanVerb): NewLabel => ({ name: `🐚 human · ${verb}`, color: HUMAN, description: describe(HUMAN_STATES[verb]) });

function agentLabel(agent: string, icon: string | undefined, verb: AgentVerb): NewLabel {
  const head = icon === undefined ? "" : `${icon} `;
  const tail = ` · ${verb}`;
  const room = NAME_MAX - [...head, ...tail].length;
  const letters = [...agent];
  const name = letters.length > room ? `${letters.slice(0, room - 1).join("")}…` : agent;
  return { name: `${head}${name}${tail}`, color: WORKING, description: describe(AGENT_STATES[verb]) };
}

/** A repair is a child of work that nobody decomposed it from (an objection's repair, a CI repair, a conflict resolver), or one a review split off. */
function verbOf(db: Db, task: Task): AgentVerb {
  if (isRepairType(task.type)) return "repairing";
  if (task.type !== "work") return "reviewing";
  if (task.parent_id === null) return "building";
  return task.based_on_decision === null || getTask(db, task.parent_id)!.type === "review" ? "repairing" : "building";
}

/** What an open question asks of the human on an issue, and the task it names when it stands outside that task's tree. Null for one that is about
 *  a resource or the whole board (ADR 0546 決定4). */
function askOf(kind: QuestionKind<TierRef>): { verb: HumanVerb; about?: string } | null {
  switch (kind.kind) {
    case "pr_merge":
    case "local_merge":
      return { verb: "merge", about: kind.task_id };
    case "pr_promotion_retry":
    case "stop_reason":
      return { verb: "answer", about: kind.task_id };
    case "escalation":
    case "failure":
    case "premise_breach":
    case "broken_probe":
    case "approval":
    case "recipient":
    case "proposal":
    case "instruction_approval":
    case "issue_version_approval":
    case "kept_work":
    case "merge_back_workbench":
      return { verb: "answer" };
    case "merge_back_failure":
      return { verb: "answer", about: taskIdOfBranch(kind.target) };
    case "quarantine":
    case "cli_auth_expiry_warning":
    case "intake":
      return null;
  }
}

/** The labels of an issue from the work under `roots`: the unfinished tasks that hold it, and the roots that carry the finished ones. */
function labelsUnder(db: Db, roots: string[], held: Map<string, boolean>, iconOf: (agent: string) => string | undefined): NewLabel[] {
  const scopes = new Map(roots.map((id) => [id, delegationScope(db, [id])]));
  const scope = new Set([...scopes.values()].flatMap((own) => [...own]));
  const unsettled = [...scope].map((id) => getTask(db, id)!).filter((task) => task.type !== "question" && !isSettled(task.status));
  const labels = new Map<string, NewLabel>();
  const add = (label: NewLabel) => labels.set(label.name, label);
  for (const task of unsettled) {
    if (task.status === "in_progress") {
      const agent = latestEventOfTask(db, task.id, "task_picked_up")!.actor_id;
      add(agentLabel(agent, iconOf(agent), verbOf(db, task)));
    } else if (held.get(task.id)) add(humanLabel("answer"));
    else if (isHumanAssigned(task) && !held.has(task.id) && !hasUnfinishedChildren(db, task.id)) add(humanLabel(task.type === "review" ? "reviewing" : "building"));
  }
  const open = db.prepare(`SELECT id FROM tasks WHERE type = 'question' AND ${unsettledSql("status")}`).pluck().all() as string[];
  for (const id of open) {
    const ask = askOf(questionKindOf(getTask(db, id)!));
    if (ask && scope.has(ask.about ?? id)) add(humanLabel(ask.verb));
  }
  // another holder's unfinished work does not take the merge of this root from the human
  const idle = (root: string) => !unsettled.some(({ id }) => scopes.get(root)!.has(id));
  if (roots.some((id) => mergeLeftToHuman(db, getTask(db, id)!, idle(id)))) add(humanLabel("merge"));
  // ADR 0546 決定2: a waiting label only when neither an agent nor the human acts
  if (labels.size === 0) add(unsettled.length === 0 && roots.some((id) => landingState(db, getTask(db, id)!) === "auto_merge_queue") ? WAITING_FOR_CI : IN_THE_POOL);
  return [...labels.values()];
}

/** The state labels one issue should have. `labels` is null when a workspace that holds the issue could not be read: nothing is known of what it
 *  shows. `workspace` is one that shows the issue, absent when none does. */
export interface IssueStateLabels {
  issueRepo: string;
  number: number;
  labels: NewLabel[] | null;
  workspace?: WorkspaceConfig;
}

/** ADR 0546 決定1・5: the labels of every delegated issue that has not landed, from the board's records alone. `placeOf` gives a workspace's
 *  declaration, or undefined when it cannot be read. */
export function issueStateLabels(
  db: Db,
  { placeOf, iconOf }: { placeOf: (workspace: string | null) => WorkspaceConfig | undefined; iconOf: (agent: string) => string | undefined },
): IssueStateLabels[] {
  const holders = db
    .prepare(
      `SELECT t.id, ${derivedWorkspaceSql("t")} AS workspace, t.issue_repo, t.github_issue_number AS number FROM tasks t
        WHERE t.github_issue_number IS NOT NULL AND t.issue_repo IS NOT NULL
          AND t.status <> 'cancelled'
          AND (${unsettledSql("t.status")} OR NOT (${landingEndedSql("t.id")} OR ${localLandingExecutedSql("t.id")})) ORDER BY t.rowid`,
    )
    .all() as Array<{ id: string; workspace: string | null; issue_repo: string; number: number }>;
  const held = heldTasks(db);
  const issues = new Map<string, IssueStateLabels & { roots: string[] }>();
  for (const { id, workspace, issue_repo, number } of holders) {
    const task = getTask(db, id)!;
    // ADR 0546 決定7: finished work shows what the root that carries it shows
    const root = isSettled(task.status) ? awaitedCarrier(db, task) : task;
    if (!root) continue;
    const key = `${issue_repo}#${number}`;
    const issue = issues.get(key) ?? { issueRepo: issue_repo, number, labels: [], roots: [] };
    issues.set(key, issue);
    const place = placeOf(workspace);
    if (!place) issue.labels = null;
    // ADR 0430 決定2: a number recorded under another repo is another issue
    else if (place.issue_state_labels && !(taskIssueRef(db, id, number, place) instanceof IssueRepoMismatchError)) {
      issue.roots.push(root.id);
      issue.workspace = place;
    }
  }
  // finished children share the root that carries them, so its tree is walked once
  const known = new Map<string, NewLabel[]>();
  const labelsOf = (roots: string[]) => {
    const distinct = [...new Set(roots)].sort();
    const key = distinct.join();
    const labels = known.get(key) ?? labelsUnder(db, distinct, held, iconOf);
    known.set(key, labels);
    return labels;
  };
  return [...issues.values()].map(({ roots, ...issue }) => (issue.labels && roots.length > 0 ? { ...issue, labels: labelsOf(roots) } : issue));
}

/** A label the board put on an issue, or was about to: `applied` is 0 until GitHub accepted it. */
type LabelRow = { issue_repo: string; issue_number: number; label: string; workspace: string; applied: number };

/** Spec #5487: the deletion door forgets the labels it leaves on GitHub. Returns the issues they are, or may be (`applied` 0), on, in order. */
export function forgetStateLabelsOf(db: Db, workspace: string): Array<{ issue_repo: string; number: number }> {
  const issues = db
    .prepare("SELECT DISTINCT issue_repo, issue_number AS number FROM issue_state_labels WHERE workspace = ? ORDER BY issue_repo, issue_number")
    .all(workspace) as Array<{ issue_repo: string; number: number }>;
  db.prepare("DELETE FROM issue_state_labels WHERE workspace = ?").run(workspace);
  return issues;
}

interface IssueStateLabelSync {
  /** Brings GitHub in line with the records once. Does nothing while the last run goes on. Never rejects. */
  tick(): Promise<void>;
  /** Lets the run end after the issue it is writing. */
  stop(): Promise<void>;
}

/** ADR 0546: puts the state labels on GitHub. It compares what the issues should have with the rows it wrote, and calls GitHub only where they
 *  differ. A failure never reaches the landing: it leaves the issue to the next run. */
export function createIssueStateLabelSync({ db, clock, github, resolveWorkspace, registryCandidates }: {
  db: Db;
  clock: Clock;
  github: GitHubClient;
  resolveWorkspace: WorkspaceResolver;
  registryCandidates?: () => RegistryCandidates | undefined;
}): IssueStateLabelSync {
  const record = (taskId: string, payload: TaskScopedPayload) => appendEvent(db, { taskId, actorId: BOARD_ACTOR_ID, origin: "board", payload, at: clock.now() });

  /** The tasks of an issue whose last word on its labels is a failure. */
  const failing = ({ issueRepo, number }: IssueReadRef) =>
    taskIdsOfIssue(db, issueRepo, number).filter(
      (id) => (latestEventOfTask(db, id, "issue_labels_failed")?.id ?? 0) > (latestEventOfTask(db, id, "issue_labels_recovered")?.id ?? 0),
    );

  const add = async (ref: IssueReadRef, labels: NewLabel[]) => {
    const created = new Set<string>();
    for (;;) {
      try {
        return await github.changeIssueLabels(ref, "add", labels.map(({ name }) => name));
      } catch (error) {
        const unknown = error instanceof UnknownLabelError ? labels.find(({ name }) => name === error.label && !created.has(name)) : undefined;
        if (!unknown) throw error;
        await github.createLabel(ref, unknown);
        created.add(unknown.name);
      }
    }
  };

  const remove = async (ref: IssueReadRef, label: string) => {
    try {
      await github.changeIssueLabels(ref, "remove", [label]);
    } catch (error) {
      // the repo no longer has the label or the issue, so the label is off
      if (!(error instanceof UnknownLabelError || error instanceof IssueGoneError)) throw error;
    }
  };

  /** The row is written before the label goes on and deleted after it is off, so a board that falls in between still knows the label. The new
   *  labels go on before the old ones come off, so the issue never looks untouched. */
  const write = async (ref: IssueReadRef, labels: NewLabel[], rows: LabelRow[], defaultWorkspace: () => string | undefined) => {
    const key = [ref.issueRepo, ref.number] as const;
    const missing = labels.filter(({ name }) => !rows.some((row) => row.label === name && row.applied));
    const stale = rows.filter(({ label }) => !labels.some(({ name }) => name === label));
    const recordRecovered = () => failing(ref).forEach((id) => void record(id, { kind: "issue_labels_recovered", issue_number: ref.number }));
    const elsewhere = rows.some(({ workspace }) => workspace !== ref.workspace.name);
    // The run read the declaration once. A deletion since then has already named the issues whose labels it leaves, so no label joins them
    if ((missing.length > 0 || elsewhere) && !tryRead("stateLabelWorkspace", () => resolveWorkspace(ref.workspace.name)).ok) return;
    // Spec #5487: deleting a workspace names the issues of its rows, so they follow the workspace that shows the issue now
    if (elsewhere) db.prepare("UPDATE issue_state_labels SET workspace = ? WHERE issue_repo = ? AND issue_number = ?").run(ref.workspace.name, ...key);
    if (missing.length + stale.length === 0) return db.transaction(recordRecovered)();
    try {
      if (missing.length > 0) {
        const insert = db.prepare("INSERT INTO issue_state_labels (issue_repo, issue_number, label, workspace) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
        db.transaction(() => missing.forEach(({ name }) => void insert.run(...key, name, ref.workspace.name)))();
        await add(ref, missing);
        const applied = db.prepare("UPDATE issue_state_labels SET applied = 1 WHERE issue_repo = ? AND issue_number = ? AND label = ?");
        db.transaction(() => {
          missing.forEach(({ name }) => void applied.run(...key, name));
          if (stale.length === 0) recordRecovered();
        })();
      }
      for (const [i, { label }] of stale.entries()) {
        await remove(ref, label);
        // ADR 0405: with its last row gone the issue may never be looked at again, so the recovery commits with the row change
        db.transaction(() => {
          db.prepare("DELETE FROM issue_state_labels WHERE issue_repo = ? AND issue_number = ? AND label = ?").run(...key, label);
          if (i === stale.length - 1) recordRecovered();
        })();
      }
    } catch (error) {
      settleFailure("issueStateLabels", error, {
        failureRecorded: () => {
          const holder = taskIdsOfIssue(db, ref.issueRepo, ref.number).find((id) => (derivedWorkspace(db, getTask(db, id)!) ?? defaultWorkspace()) === ref.workspace.name);
          if (holder === undefined || failing(ref).length > 0) return;
          record(holder, { kind: "issue_labels_failed", issue_number: ref.number, reason: error instanceof Error ? error.message : String(error) });
        },
      });
    }
  };

  const run = async () => {
    const places = new Map<string | null, WorkspaceConfig | undefined>();
    const placeOf = (name: string | null) => {
      if (!places.has(name)) {
        const read = tryRead("stateLabelWorkspace", () => resolveWorkspace(name));
        places.set(name, read.ok ? read.value : undefined);
      }
      return places.get(name);
    };
    let icons: Record<string, string> | undefined;
    const iconOf = (agent: string) => {
      icons ??= registryCandidates?.()?.icons ?? {};
      return Object.hasOwn(icons, agent) ? icons[agent] : undefined;
    };
    const issues = new Map(issueStateLabels(db, { placeOf, iconOf }).map((issue) => [`${issue.issueRepo}#${issue.number}`, { ...issue, rows: [] as LabelRow[] }]));
    for (const row of db.prepare("SELECT * FROM issue_state_labels ORDER BY rowid").all() as LabelRow[]) {
      const key = `${row.issue_repo}#${row.issue_number}`;
      const issue = issues.get(key) ?? { issueRepo: row.issue_repo, number: row.issue_number, labels: [], rows: [] };
      issues.set(key, issue);
      issue.rows.push(row);
    }
    for (const { issueRepo, number, labels, workspace, rows } of issues.values()) {
      if (stopped) return;
      const writers = rows.map((row) => placeOf(row.workspace));
      // An unread declaration does not say "off", and one that names another repo cannot reach the issue
      if (labels === null || writers.some((place) => !place || issueRepoRefusal(number, issueRepo, issueRepoOf(place) ?? null, place.name))) continue;
      const place = workspace ?? writers[0];
      if (place) await write({ workspace: place, number, issueRepo }, labels, rows, () => placeOf(null)?.name);
    }
  };

  let stopped = false;
  let running: Promise<void> | undefined;
  const attempt = async () => {
    try {
      await run();
    } catch (error) {
      settleFailure("loggedHand", error, loggedAs("[state labels] could not bring the issues' state labels up to date; the next run tries again"));
    } finally {
      running = undefined;
    }
  };
  return {
    tick: () => (running ??= attempt()),
    async stop() {
      stopped = true;
      await running;
    },
  };
}
