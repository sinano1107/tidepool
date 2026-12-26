import type { Db } from "./db.js";
import { type GitHubClient, type Issue, IssueGoneError, type IssueReadRef, IssueRepoMismatchError, type WaitingOn } from "./github.js";
import type { IssueExpansion, IssueTextVerdict } from "./issue-trust.js";
import { RegistryUnreadableError } from "./registry-unreadable.js";
import { type BoardTask, expandIssue, taskIssueRef } from "./tasks.js";
import { UnknownWorkspaceError, type WorkspaceConfig, type WorkspaceResolver } from "./workspace.js";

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
/** One read of an issue: what is read, and the workspace it is read under. */
const readKey = (kind: keyof IssueValues, { path, repo }: WorkspaceConfig) => JSON.stringify([kind, path, repo]);

/** What the cache reads of an issue: its text, and what it waits for (ADR 0528 決定8). */
interface IssueValues {
  text: Issue;
  dependencies: WaitingOn[];
}

const FETCH: { [K in keyof IssueValues]: (github: GitHubClient, ref: IssueReadRef) => Promise<IssueValues[K]> } = {
  text: (github, ref) => github.getIssue(ref),
  async dependencies(github, ref) {
    try {
      return await github.waitingOn(ref);
    } catch (err) {
      // pickup と同じ答え: 無い issue は何も待たせず、本文の読みが無いことを言う
      if (err instanceof IssueGoneError) return [];
      throw err;
    }
  },
};

interface WorkspaceIssueRead<T> {
  cached?: { value: T; fetchedAt: number };
  pending?: Promise<T>;
}

interface IssueReads {
  /** By `readKey`. */
  byRead: Map<string, WorkspaceIssueRead<unknown>>;
  invalidated: boolean;
}

type IssueTask = { id: string; github_issue_number: number };

/** What a read shows: a value with its freshness, or why there is none. */
type Shown<T> = { state: "live" | "stale"; value: T; ref: IssueReadRef } | { state: "unavailable" } | { state: "unreadable"; err: IssueRepoMismatchError };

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
    const shown = await this.read("text", task.id, task.github_issue_number, github, resolveWorkspace, now);
    if (shown.state === "unreadable") return { ...task, issue_live_state: "unreadable", issue_reference: shown.err.reference };
    // never fetched: the row already carries the "#N" placeholder
    // (fillContentPlaceholder) — surface that it's all there is
    if (shown.state === "unavailable") return { ...task, issue_live_state: "unavailable" };
    return liveRowOf(task, expandIssue(this.db, shown.value, shown.ref, task.id), shown.state, withThread);
  }

  /** What the task's issue waits for, as fresh as the row's text. Nothing when it has never been read: a wait the board has not seen is
   *  not shown, and pickup reads it anyway. */
  async waitingOn(
    task: IssueTask,
    github: GitHubClient | undefined,
    resolveWorkspace: () => WorkspaceConfig | undefined,
    now: () => Date,
  ): Promise<WaitingOn[]> {
    try {
      const shown = await this.read("dependencies", task.id, task.github_issue_number, github, resolveWorkspace, now);
      return "value" in shown ? shown.value : [];
    } catch (err) {
      // ADR 0403 決定5: the load that failed has already raised the board-wide stop, which says why nothing runs
      if (err instanceof RegistryUnreadableError) return [];
      throw err;
    }
  }

  /** The answer `waitingOn` last got, however old, without reading GitHub. Nothing when there is none. */
  lastWaitingOn(task: IssueTask, resolveWorkspace: () => WorkspaceConfig | undefined): WaitingOn[] {
    try {
      const workspace = resolveWorkspace();
      if (workspace === undefined) return [];
      const ref = taskIssueRef(this.db, task.id, task.github_issue_number, workspace);
      if (ref instanceof IssueRepoMismatchError) return [];
      const last = this.entries.get(issueKey(ref))?.byRead.get(readKey("dependencies", workspace)) as WorkspaceIssueRead<WaitingOn[]> | undefined;
      return last?.cached?.value ?? [];
    } catch (err) {
      // ADR 0403 決定5: as in `waitingOn`
      if (err instanceof RegistryUnreadableError) return [];
      throw err;
    }
  }

  private async read<K extends keyof IssueValues>(
    kind: K,
    taskId: string,
    number: number,
    github: GitHubClient | undefined,
    resolveWorkspace: () => WorkspaceConfig | undefined,
    now: () => Date,
  ): Promise<Shown<IssueValues[K]>> {
    const workspace = resolveWorkspace();
    if (workspace === undefined || !github) return { state: "unavailable" };
    // ADR 0430 決定2: compared before the cache —— a task whose record does not match must not be served another task's entry
    const ref = taskIssueRef(this.db, taskId, number, workspace);
    if (ref instanceof IssueRepoMismatchError) return { state: "unreadable", err: ref };
    const key = issueKey(ref);
    const reads = this.entries.get(key) ?? { byRead: new Map<string, WorkspaceIssueRead<unknown>>(), invalidated: false };
    this.entries.set(key, reads);
    const thisRead = readKey(kind, workspace);
    const entry = (reads.byRead.get(thisRead) ?? {}) as WorkspaceIssueRead<IssueValues[K]>;
    reads.byRead.set(thisRead, entry);
    const { cached } = entry;
    if (cached && now().getTime() - cached.fetchedAt < TTL_MS) return { state: "live", value: cached.value, ref };
    const again = () => this.read(kind, taskId, number, github, resolveWorkspace, now);
    let fetch: Promise<IssueValues[K]> | undefined;
    try {
      fetch = entry.pending ??= FETCH[kind](github, ref);
      const value = await fetch;
      if (reads.invalidated) return again();
      entry.cached = { value, fetchedAt: now().getTime() };
      return { state: "live", value, ref };
    } catch (err) {
      // a re-registration in the read's await (ADR 0430 決定2) is not staleness
      if (err instanceof IssueRepoMismatchError) return { state: "unreadable", err };
      if (reads.invalidated) return again();
      // a failed refresh keeps the entry's fetchedAt, so every later poll
      // retries GitHub until one succeeds and flips the row back to live
      return cached ? { state: "stale", value: cached.value, ref } : { state: "unavailable" };
    } finally {
      if (entry.pending === fetch) {
        entry.pending = undefined;
        if (!entry.cached) {
          reads.byRead.delete(thisRead);
          if (reads.byRead.size === 0 && !reads.invalidated) this.entries.delete(key);
        }
      }
    }
  }
}

/** The workspace a display reads an issue under. An unresolvable name leaves the row unexpanded: quarantining it belongs to the
 *  board-driven async work, not to viewing. */
export function displayWorkspace(resolve: WorkspaceResolver | undefined, taskWorkspace: string | null): WorkspaceConfig | undefined {
  try {
    return resolve?.(taskWorkspace);
  } catch (err) {
    if (err instanceof UnknownWorkspaceError) return undefined;
    throw err;
  }
}

/** The task's row with the content a worker receives, and with the thread's verdicts when `withThread` (ADR 0451 決定8). */
function liveRowOf<T extends BoardTask>(task: T, { content, texts }: IssueExpansion, state: "live" | "stale", withThread: boolean): LiveDetail<T> {
  return { ...task, ...content, issue_live_state: state, ...(withThread && { issue_texts: texts }) };
}
