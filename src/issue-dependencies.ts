/** ADR 0528: what a task waits for because of its issue's dependencies, and which of those waits can never end. The pickup gate, its watch, the lists
 *  the human surface shows and the registration door all judge here; they differ only in how they read GitHub (`DependencyReads.answerOf`). */
import type { Db } from "./db.js";
import type { WaitingOn } from "./github.js";
import { isSettled } from "./task-status.js";
import { ancestorsSql, type DependencyOwner, delegationAncestorIds, dependencyOwners, getTask, isHumanAssigned, type Task, taskIdsOfIssue, unsettledPlanWork } from "./tasks.js";

/** A dependency whose issue no longer holds the task back. The issue may have closed while `holder`'s finished work is still on its way. */
export interface MetDependency {
  on: Extract<WaitingOn, { kind: "issue" }>;
  holder?: Task;
}

export interface DependencyReads {
  /** The targets of the owner's issue; nothing when that issue is closed, gone or not read. */
  answerOf: (owner: DependencyOwner) => Promise<WaitingOn[]>;
  /** Only pickup records what must reach an existing task branch. */
  met?: (target: MetDependency) => void;
  /** Whether the finished holder's work is on the owner's branch or at its fork source. */
  arrived: (owner: DependencyOwner, holder: Task) => boolean;
}

/** One target a task waits for. `owner` is the task whose issue has the dependency: the task itself, or the ancestor it came down from. `holder`
 *  is the newest task the board has for the target issue. */
export interface DependencyWait {
  on: WaitingOn;
  owner: DependencyOwner;
  holder?: Task;
  ancestor?: Task;
}

function ancestorOfIssue(db: Db, above: string[], ids: string[]): Task | undefined {
  const id = ids.find((id) => above.includes(id));
  return id === undefined ? undefined : getTask(db, id);
}

/** ADR 0528 決定2・4: what is still left to wait for of `owner`'s targets, as `task` sees it. */
export function waitsThrough(db: Db, task: Pick<Task, "id">, owner: DependencyOwner, targets: WaitingOn[], arrived: DependencyReads["arrived"], met?: DependencyReads["met"]): DependencyWait[] {
  return targets.flatMap<DependencyWait>((on) => {
    if (on.kind === "unreadable") return [{ on, owner }];
    const ids = taskIdsOfIssue(db, on.repo, on.number);
    const [newest] = ids;
    const holder = newest === undefined ? undefined : getTask(db, newest);
    if (holder) {
      // The owner's own plan: its dependency on it does not come down, and a cancelled piece is the owner's to plan again
      const planned = ids.some((id) => delegationAncestorIds(db, id).includes(owner.id));
      if (planned && (owner.id !== task.id || holder.status === "cancelled")) return [];
      if (arrived(owner, holder)) {
        met?.({ on, holder });
        return [];
      }
    }
    if (on.closedAt) {
      met?.({ on, holder });
      return [];
    }
    const ancestor = ids.length > 1 ? ancestorOfIssue(db, delegationAncestorIds(db, task.id), ids) : undefined;
    return [{ on, owner, holder, ancestor }];
  });
}

/** Everything `task` waits for, its own dependencies first. The owners are read one after another, so a failed read is the last. */
export async function dependencyWaits(db: Db, task: Pick<Task, "id">, { answerOf, arrived, met }: DependencyReads): Promise<DependencyWait[]> {
  const waits: DependencyWait[] = [];
  for (const owner of dependencyOwners(db, task.id)) waits.push(...waitsThrough(db, task, owner, await answerOf(owner), arrived, met));
  return waits;
}

/** One step of a loop: an issue that waits for an issue whose task is `to`, a parent waiting for work below it, or finished work waiting to reach the fork source. */
export type LoopStep = { kind: "dependency"; owner: DependencyOwner; on: Extract<WaitingOn, { kind: "issue" }>; to: Task } | { kind: "plan" | "delivery"; from: Task; to: Task };

/** ADR 0528 決定2: finished work travels up to the first shared parent. That parent need not finish for the work to arrive. */
function deliverySteps(db: Db, owner: Task, holder: Task): LoopStep[] {
  const line = (task: Task) => db.prepare(`${ancestorsSql("?")} SELECT id FROM ancestors WHERE id IS NOT NULL ORDER BY depth`).pluck().all(task.id) as string[];
  const destination = new Set([owner.id, ...line(owner)]);
  const route = line(holder);
  const shared = route.findIndex((id) => destination.has(id));
  if (shared < 0 || destination.has(holder.id)) return [];
  return route.slice(0, shared).flatMap((id): LoopStep[] => {
    const to = getTask(db, id)!;
    return isSettled(to.status) ? [] : [{ kind: "delivery", from: holder, to }];
  });
}

/** ADR 0528 決定5: the shortest way from `task`'s `waits` back to `task` —— through the dependencies of tasks on the board, and through parents, which
 *  finish only after the work below them. undefined when there is none. ADR 0528 決定8: a human may start a waiting task, so its dependencies close no loop. */
export async function dependencyLoop(db: Db, task: Task, waits: DependencyWait[], reads: DependencyReads): Promise<LoopStep[] | undefined> {
  const above = delegationAncestorIds(db, task.id);
  const dependencySteps = (found: DependencyWait[]) =>
    found.flatMap(({ on, owner, holder, ancestor }): LoopStep[] => {
      if (on.kind !== "issue" || !holder || isHumanAssigned(owner)) return [];
      return [{ kind: "dependency", owner, on, to: ancestor ?? holder }];
    });
  const seen = new Set<string>();
  const paths = dependencySteps(waits).map((step) => [step]);
  // `paths` grows while it is read: breadth first
  for (const path of paths) {
    const last = path.at(-1)!;
    const at = last.to;
    if (last.kind === "dependency" && at.status === "done") {
      for (const step of deliverySteps(db, last.owner, at)) paths.push([...path, step]);
      continue;
    }
    if (seen.has(at.id) || isSettled(at.status)) continue;
    if (at.id === task.id) return path;
    if (above.includes(at.id)) return [...path, { kind: "plan", from: at, to: task }];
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
      : step.kind === "delivery"
        ? `- Work from task ${step.from.id} (${step.from.title}) must pass through task ${step.to.id} (${step.to.title}) before it reaches the fork source.`
        : `- task ${step.from.id} (${step.from.title}) finishes only after task ${step.to.id} (${step.to.title}), which is below it.`,
  );
  return `These waits can never end, because they come back to where they start:\n${steps.join("\n")}`;
}

/** ADR 0528 決定5: why the newly registered `task` is refused —— the issue it was registered for, whose targets, open and closed, are `targets`, waits for
 *  the open issue of an ancestor on the delegation side. undefined when it waits for none. */
export function ancestorWaitRefusal(db: Db, task: Pick<Task, "id">, issue: { issueRepo: string; number: number }, targets: WaitingOn[]): string | undefined {
  const above = delegationAncestorIds(db, task.id);
  for (const on of targets) {
    if (on.kind !== "issue" || on.closedAt) continue;
    const holder = ancestorOfIssue(db, above, taskIdsOfIssue(db, on.repo, on.number));
    if (!holder) continue;
    return (
      `issue ${issue.issueRepo}#${issue.number} waits for issue ${on.repo}#${on.number}, which task ${holder.id} (${holder.title}) above it works on. ` +
      `That task finishes only after the work below it, so this wait could never end: remove the blocked-by dependency on GitHub and register the issue again, ` +
      `or register the issue on its own, outside that task.`
    );
  }
  return undefined;
}
