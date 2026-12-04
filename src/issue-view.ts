import type { Db } from "./db.js";
import { type GitHubClient, type Issue, type IssueReadRef, IssueRepoMismatchError } from "./github.js";
import type { IssueExpansion, IssueTextVerdict } from "./issue-trust.js";
import { type BoardTask, expandIssue, taskIssueRef } from "./tasks.js";
import type { WorkspaceConfig } from "./workspace.js";

/** How fresh an issue-backed task's displayed content is (issue #49 §6):
 *  `live` — fetched within the cache TTL. `stale` — a refresh failed, the
 *  last successful fetch is shown. `unavailable` — no fetch has ever
 *  succeeded, the "#N" placeholder is all there is. Ordinary tasks never
 *  carry this field. `unreadable` — the board does not read it: the repo recorded at registration is not the one the workspace now
 *  declares, or there is no record (ADR 0430 決定2・4); `issue_reference` names the recorded repo and number. */
export type IssueLiveState = "live" | "stale" | "unavailable" | "unreadable";

/** A row of any board read口, live-expanded. Generic in the row so a read口
 *  with fields of its own (`listYourTasks`'s `blocking`) keeps them — `present`
 *  spreads the task it was handed, so this is what it actually returns. */
export type Live<T extends BoardTask> = T & { issue_live_state?: IssueLiveState; issue_reference?: string };

/** A task detail's row: also the whole thread with each text's verdict (ADR 0451 決定8) —— only the detail carries it, not the polled lists. */
export type LiveDetail<T extends BoardTask> = Live<T> & { issue_texts?: IssueTextVerdict[] };

export type LiveBoardTask = Live<BoardTask>;

/** The UI-display use-moment of ADR 0016's live 参照, as a process-wide
 *  short-TTL cache: the board's GET endpoints poll every 15s, and every
 *  issue-backed row would otherwise hit GitHub on each poll. The UI is a
 *  convenience view, so content up to a TTL old is fine between reads that
 *  record an issue version. The fetch itself still goes
 *  through taskIssueRef — this class only decides *when* to fetch, never
 *  *what* a task's content source is. */
const TTL_MS = 30_000;

type IssueIdentity = Pick<IssueReadRef, "issueRepo" | "number">;
const issueKey = ({ issueRepo, number }: IssueIdentity) => JSON.stringify([issueRepo, number]);

interface WorkspaceIssueRead {
  cached?: { issue: Issue; fetchedAt: number };
  pending?: Promise<Issue>;
}

interface IssueReads {
  workspaces: Map<string, WorkspaceIssueRead>;
  invalidated: boolean;
}

export class IssueContentCache {
  // Each workspace fetches from its declared repo (ADR 0378 決定1). Cache the read; each task's approval is distinct (ADR 0451 決定6).
  private readonly entries = new Map<string, IssueReads>();

  constructor(private readonly db: Db) {}

  /** A recorded approval read makes older display reads in every workspace for this issue obsolete (#4200). */
  readonly invalidate = (ref: IssueIdentity): void => {
    const key = issueKey(ref);
    const reads = this.entries.get(key);
    if (!reads) return;
    reads.invalidated = true;
    this.entries.delete(key);
  };

  async present<T extends BoardTask>(
    task: T,
    github: GitHubClient | undefined,
    resolveWorkspace: () => WorkspaceConfig | undefined,
    now: () => Date,
    withThread = false,
  ): Promise<LiveDetail<T>> {
    if (task.github_issue_number == null) return task;
    const workspace = resolveWorkspace();
    if (workspace === undefined || !github) return { ...task, issue_live_state: "unavailable" };
    // ADR 0430 決定2: compared before the cache —— a task whose record does not match must not be served another task's entry
    const ref = taskIssueRef(this.db, task.id, task.github_issue_number, workspace);
    if (ref instanceof IssueRepoMismatchError) return unreadable(task, ref);
    const key = issueKey(ref);
    const reads = this.entries.get(key) ?? { workspaces: new Map<string, WorkspaceIssueRead>(), invalidated: false };
    this.entries.set(key, reads);
    const workspaceKey = JSON.stringify([workspace.path, workspace.repo]);
    const entry = reads.workspaces.get(workspaceKey) ?? {};
    reads.workspaces.set(workspaceKey, entry);
    const { cached } = entry;
    if (cached && now().getTime() - cached.fetchedAt < TTL_MS) {
      return liveRowOf(task, expandIssue(this.db, cached.issue, ref, task.id), "live", withThread);
    }
    let fetch: Promise<Issue> | undefined;
    try {
      fetch = entry.pending ??= github.getIssue(ref);
      const issue = await fetch;
      if (reads.invalidated) return this.present(task, github, resolveWorkspace, now, withThread);
      entry.cached = { issue, fetchedAt: now().getTime() };
      return liveRowOf(task, expandIssue(this.db, issue, ref, task.id), "live", withThread);
    } catch (err) {
      // a re-registration in the read's await (ADR 0430 決定2) is not staleness
      if (err instanceof IssueRepoMismatchError) return unreadable(task, err);
      if (reads.invalidated) return this.present(task, github, resolveWorkspace, now, withThread);
      // a failed refresh keeps the entry's fetchedAt, so every later poll
      // retries GitHub until one succeeds and flips the row back to live
      if (cached) return liveRowOf(task, expandIssue(this.db, cached.issue, ref, task.id), "stale", withThread);
      // never fetched: the row already carries the "#N" placeholder
      // (fillContentPlaceholder) — surface that it's all there is
      return { ...task, issue_live_state: "unavailable" };
    } finally {
      if (entry.pending === fetch) {
        entry.pending = undefined;
        if (!entry.cached) {
          reads.workspaces.delete(workspaceKey);
          if (reads.workspaces.size === 0 && !reads.invalidated) this.entries.delete(key);
        }
      }
    }
  }
}

/** The task's row with the content a worker receives, and with the thread's verdicts when `withThread` (ADR 0451 決定8). */
function liveRowOf<T extends BoardTask>(task: T, { content, texts }: IssueExpansion, state: "live" | "stale", withThread: boolean): LiveDetail<T> {
  return { ...task, ...content, issue_live_state: state, ...(withThread && { issue_texts: texts }) };
}

function unreadable<T extends BoardTask>(task: T, err: IssueRepoMismatchError): Live<T> {
  return { ...task, issue_live_state: "unreadable", issue_reference: err.reference };
}
