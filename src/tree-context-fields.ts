import { HUMAN_ACTOR_ID } from "./actor-id.js";
import type { TreeContextDeclaration } from "./completion-records.js";
import type { Db } from "./db.js";
import { DomainError } from "./domain-error.js";
import { latestEventOfTask } from "./events.js";
import { declaredTreeContext, type WorkspaceEntry, whyInvalidTreeContext } from "./registry.js";
import { derivedWorkspace, type Task } from "./tasks.js";
import { buildWorkspaceResolver, resolveUnlessDrifted, type WorkspaceConfig } from "./workspace.js";

export interface TreeContextFieldsDeps {
  db: Db;
  workspace?: WorkspaceConfig;
  resolveWorkspace?: (taskWorkspace: string | null) => WorkspaceConfig;
  /** A workspace's entry in a recorded registry commit. Absent → a board without a registry. */
  workspaceEntryAt?: (commit: string, workspace: string) => WorkspaceEntry | undefined;
}

/** `tree_context` as written in the declaration a completion of `task` is checked against (ADR 0453 決定4): the registry commit its writer
 *  received its instructions from —— an agent's spawn, a human's `start_work`. A human who never started the work receives them now, from the
 *  current declaration. Undefined → the defaults. */
export function treeContextDeclarationOf(deps: TreeContextFieldsDeps, task: Task): unknown {
  const human = task.assignee === HUMAN_ACTOR_ID;
  const commit = latestEventOfTask(deps.db, task.id, human ? "task_work_started" : "worker_spawned")?.payload.registry_commit;
  const name = derivedWorkspace(deps.db, task);
  if (commit !== undefined) {
    const workspace = name ?? deps.workspace?.name;
    return workspace === undefined ? undefined : deps.workspaceEntryAt?.(commit, workspace)?.tree_context;
  }
  const resolve = human ? buildWorkspaceResolver(deps.resolveWorkspace, deps.workspace) : undefined;
  return resolve && resolveUnlessDrifted(resolve, name)?.tree_context;
}

/** Refuses a human's completion or `start_work` against an invalid declaration, naming what is wrong. */
export function assertUsableTreeContext(declared: unknown, verb: string): void {
  const invalid = whyInvalidTreeContext(declared);
  if (invalid !== undefined) throw new DomainError(`cannot ${verb}: this task's workspace has an invalid tree_context in the registry (${invalid}) — fix it in the registry, then ${verb} again.`);
}

/** The fields a completion of `task` is checked against. A spawn and a `start_work` refuse an invalid declaration, so only a human who never
 *  started the work can meet one here. */
export function treeContextFieldsOf(deps: TreeContextFieldsDeps, task: Task): readonly TreeContextDeclaration[] {
  const declared = treeContextDeclarationOf(deps, task);
  assertUsableTreeContext(declared, "complete");
  return declaredTreeContext(declared);
}
