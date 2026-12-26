/** ADR 0528: what a task waits for because of its issue's dependencies, and which of those waits can never end. The pickup gate, its watch, the lists
 *  the human surface shows and the registration door all judge here; they differ only in how they read GitHub (`DependencyReads.answerOf`). */
import type { Db } from "./db.js";
import type { WaitingOn } from "./github.js";
import { isSettled } from "./task-status.js";
import { type DependencyOwner, delegationAncestorIds, dependencyOwners, getTask, isHumanAssigned, newestTaskOfIssue, type Task, unsettledPlanWork } from "./tasks.js";

export interface DependencyReads {
  /** The open targets of the owner's issue; nothing when that issue is closed, gone or not read. */
  answerOf: (owner: DependencyOwner) => Promise<WaitingOn[]>;
  /** Whether the finished `holder`'s work is where `owner` starts from (`arrivedAtForkSource`). */
  arrived: (owner: DependencyOwner, holder: Task) => boolean;
}

/** One target a task waits for. `owner` is the task whose issue has the dependency: the task itself, or the ancestor it came down from. `holder`
 *  is the newest task the board has for the target issue. */
export interface DependencyWait {
  on: WaitingOn;
  owner: DependencyOwner;
  holder?: Task;
}

/** ADR 0528 決定2・4: what is still left to wait for of `owner`'s open targets, as `task` sees it. */
export function waitsThrough(db: Db, task: Pick<Task, "id">, owner: DependencyOwner, targets: WaitingOn[], arrived: DependencyReads["arrived"]): DependencyWait[] {
  return targets.flatMap((on) => {
    const holder = on.kind === "issue" ? newestTaskOfIssue(db, on.repo, on.number) : undefined;
    if (!holder) return [{ on, owner }];
    // The owner's own plan: its dependency on it does not come down, and a cancelled piece is the owner's to plan again
    const planned = delegationAncestorIds(db, holder.id).includes(owner.id);
    if (planned && (owner.id !== task.id || holder.status === "cancelled")) return [];
    return arrived(owner, holder) ? [] : [{ on, owner, holder }];
  });
}

/** Everything `task` waits for, its own dependencies first. The owners are read one after another, so a failed read is the last. */
export async function dependencyWaits(db: Db, task: Pick<Task, "id">, { answerOf, arrived }: DependencyReads): Promise<DependencyWait[]> {
  const waits: DependencyWait[] = [];
  for (const owner of dependencyOwners(db, task.id)) waits.push(...waitsThrough(db, task, owner, await answerOf(owner), arrived));
  return waits;
}

/** One step of a loop: an issue that waits for an issue whose task is `to`, or a task that finishes only after `to`, which is below it. */
type LoopStep = { kind: "dependency"; owner: DependencyOwner; on: Extract<WaitingOn, { kind: "issue" }>; to: Task } | { kind: "plan"; from: Task; to: Task };

/** ADR 0528 決定5: the shortest way from `task`'s `waits` back to `task` —— through the dependencies of tasks on the board, and through parents, which
 *  finish only after the work below them. undefined when there is none. A human may start a waiting task, so its dependencies close no loop. */
export async function dependencyLoop(db: Db, task: Task, waits: DependencyWait[], reads: DependencyReads): Promise<LoopStep[] | undefined> {
  const above = delegationAncestorIds(db, task.id);
  const dependencySteps = (found: DependencyWait[]) =>
    found.flatMap(({ on, owner, holder }): LoopStep[] => (on.kind === "issue" && holder ? [{ kind: "dependency", owner, on, to: holder }] : []));
  const seen = new Set<string>();
  const paths = dependencySteps(waits).map((step) => [step]);
  // `paths` grows while it is read: breadth first
  for (const path of paths) {
    const { to: at } = path.at(-1)!;
    if (at.id === task.id) return path;
    if (above.includes(at.id)) return [...path, { kind: "plan", from: at, to: task }];
    if (seen.has(at.id) || isSettled(at.status)) continue;
    seen.add(at.id);
    const steps: LoopStep[] = unsettledPlanWork(db, at.id).map((to) => ({ kind: "plan", from: at, to }));
    if (at.status === "todo" && !isHumanAssigned(at)) steps.push(...dependencySteps(await dependencyWaits(db, at, reads)));
    paths.push(...steps.map((step) => [...path, step]));
  }
  return undefined;
}

const issueName = ({ issue_repo, github_issue_number }: DependencyOwner) => `issue ${issue_repo}#${github_issue_number}`;

/** The tasks whose issues' dependencies make the loop, in its order. */
export const loopOwners = (loop: LoopStep[]): DependencyOwner[] => loop.flatMap((step) => (step.kind === "dependency" ? [step.owner] : []));

/** What the question about `loop` says: each wait in order, and how to break it. */
export function loopExplanation(loop: LoopStep[]): string {
  const steps = loop.map((step) =>
    step.kind === "dependency"
      ? `- ${issueName(step.owner)} waits for issue ${step.on.repo}#${step.on.number}, which task ${step.to.id} works on.`
      : `- task ${step.from.id} (${step.from.title}) finishes only after task ${step.to.id} (${step.to.title}), which is below it.`,
  );
  return `These waits can never end, because they come back to where they start:\n${steps.join("\n")}`;
}

/** ADR 0528 決定5: why the newly registered `task` is refused —— the issue it was registered for, whose open targets are `targets`, waits for the
 *  issue of an ancestor on the delegation side. undefined when it waits for none. */
export function ancestorWaitRefusal(db: Db, task: Pick<Task, "id">, issue: { issueRepo: string; number: number }, targets: WaitingOn[]): string | undefined {
  const above = delegationAncestorIds(db, task.id);
  for (const on of targets) {
    const holder = on.kind === "issue" ? newestTaskOfIssue(db, on.repo, on.number) : undefined;
    if (on.kind !== "issue" || !holder || !above.includes(holder.id)) continue;
    return (
      `issue ${issue.issueRepo}#${issue.number} waits for issue ${on.repo}#${on.number}, which task ${holder.id} (${getTask(db, holder.id)!.title}) above it works on. ` +
      `That task finishes only after the work below it, so this wait could never end: remove the blocked-by dependency on GitHub and register the issue again, ` +
      `or register the issue on its own, outside that task.`
    );
  }
  return undefined;
}
