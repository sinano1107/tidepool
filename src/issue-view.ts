import type { Db } from "./db.js";
import { type GitHubClient, type Issue, IssueRepoMismatchError } from "./github.js";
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
 *  convenience view (the canonical reads are spawn and the registration
 *  gate), so content up to a TTL old is fine. The fetch itself still goes
 *  through taskIssueRef — this class only decides *when* to fetch, never
 *  *what* a task's content source is. */
const TTL_MS = 30_000;

export class IssueContentCache {
  // keyed by checkout path, declared repo and issue number: the fetch reaches the declared repo (ADR 0378 決定1). The read is kept, not
  // its expansion —— each task is classified against its own approved version at every present (ADR 0451 決定6)
  private readonly entries = new Map<string, { issue: Issue; fetchedAt: number }>();
  // one fetch per key at a time: overlapping polls (/tasks and /queue fire
  // together, or several tasks reference the same issue) share the in-flight
  // promise instead of each hitting GitHub
  private readonly inFlight = new Map<string, Promise<Issue>>();

  constructor(private readonly db: Db) {}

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
    const key = JSON.stringify([workspace.path, workspace.repo, task.github_issue_number]);
    const cached = this.entries.get(key);
    if (cached && now().getTime() - cached.fetchedAt < TTL_MS) {
      return liveRowOf(task, expandIssue(this.db, cached.issue, ref, task.id), "live", withThread);
    }
    try {
      let fetch = this.inFlight.get(key);
      if (!fetch) {
        fetch = github.getIssue(ref);
        this.inFlight.set(key, fetch);
      }
      const issue = await fetch;
      this.entries.set(key, { issue, fetchedAt: now().getTime() });
      return liveRowOf(task, expandIssue(this.db, issue, ref, task.id), "live", withThread);
    } catch (err) {
      // a re-registration in the read's await (ADR 0430 決定2) is not staleness
      if (err instanceof IssueRepoMismatchError) return unreadable(task, err);
      // a failed refresh keeps the entry's fetchedAt, so every later poll
      // retries GitHub until one succeeds and flips the row back to live
      if (cached) return liveRowOf(task, expandIssue(this.db, cached.issue, ref, task.id), "stale", withThread);
      // never fetched: the row already carries the "#N" placeholder
      // (fillContentPlaceholder) — surface that it's all there is
      return { ...task, issue_live_state: "unavailable" };
    } finally {
      this.inFlight.delete(key);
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
