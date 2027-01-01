import { HUMAN_ACTOR_ID } from "./actor-id.js";
import type { PrBodyDeclaration } from "./completion-records.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { latestEventOfTask } from "./events.js";
import { exactProtectedBranchRef } from "./pickup-predicates.js";
import { declaredItemsToAnswer, invalidDeclarationOf, prBodyFormFor, type WorkspaceEntry } from "./registry.js";
import { skillBodyAt } from "./skill-injection.js";
import type { ItemToAnswer } from "./task-log.js";
import { derivedWorkspace, givenItems, type Task } from "./tasks.js";
import { buildWorkspaceResolver, resolveUnlessDrifted, type WorkspaceConfig } from "./workspace.js";

export interface CompletionDeclarationDeps {
  db: Db;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** A workspace's entry in a recorded registry commit. Absent → a board without a registry. */
  workspaceEntryAt?: (commit: string, workspace: string) => WorkspaceEntry | undefined;
}

type DeclaredRecords = Pick<WorkspaceEntry, "items_to_answer" | "tree_context" | "pr_body" | "repo">;

/** What a completion is checked against: the items to answer (ADR 0551 決定4) —— the declared ones, then on a repair each finding and objection it was given ——, and the PR body form of a root that lands through a PR in a workspace
 *  that declares one. */
export interface CompletionDeclaration {
  items: readonly ItemToAnswer[];
  prBody?: PrBodyDeclaration;
}

/** The declarations a completion of `task` is checked against, as written (ADR 0453 決定4): the registry commit its writer received its
 *  instructions from —— an agent's spawn, a human's `start_work`. A human who never started the work receives them now, from the current
 *  declaration. Undefined → nothing is declared. */
function declaredRecordsOf(deps: CompletionDeclarationDeps, task: Task): DeclaredRecords | undefined {
  const human = task.assignee === HUMAN_ACTOR_ID;
  const commit = latestEventOfTask(deps.db, task.id, human ? "task_work_started" : "worker_spawned")?.payload.registry_commit;
  const name = derivedWorkspace(deps.db, task);
  if (commit !== undefined) {
    const workspace = name ?? deps.workspace?.name;
    return workspace === undefined ? undefined : deps.workspaceEntryAt?.(commit, workspace);
  }
  const resolve = human ? buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace) : undefined;
  return resolve && resolveUnlessDrifted(resolve, name);
}

/** Refuses a human's completion or `start_work` against an invalid declaration, naming what is wrong. */
export function assertUsableDeclaration(declared: DeclaredRecords, verb: string): void {
  const invalid = invalidDeclarationOf(declared);
  if (invalid !== undefined) throw new DomainError(`cannot ${verb}: this task's workspace has an invalid ${invalid.key} in the registry (${invalid.reason}) — fix it in the registry, then ${verb} again.`);
}

/** The declaration a completion of `task` is checked against. A spawn and a `start_work` refuse an invalid one, so only a human who never started
 *  the work can meet one here. */
export function completionDeclarationOf(deps: CompletionDeclarationDeps, task: Task): CompletionDeclaration {
  const declared = declaredRecordsOf(deps, task) ?? {};
  assertUsableDeclaration(declared, "complete");
  return { items: [...declaredItemsToAnswer(declared), ...givenItems(deps.db, task)], prBody: prBodyFormFor(task, declared) };
}

/** The instructions of a declared form, for the drafting assist: the text, or the skill's text on the workspace's protected branch. A skill that
 *  is not there throws —— the assist does not quietly draft without the form. */
export function prBodyInstructions(deps: CompletionDeclarationDeps, task: Task, form: PrBodyDeclaration): string {
  if ("text" in form) return form.text;
  const workspace = buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace)!(derivedWorkspace(deps.db, task));
  const body = skillBodyAt(workspace.path, exactProtectedBranchRef(workspace), form.skill);
  if (body === undefined) throw new Error(`the skill ${JSON.stringify(form.skill)} that pr_body of workspace ${workspace.name} names is not on its protected branch`);
  return body;
}
