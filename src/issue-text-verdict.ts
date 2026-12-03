/** The trust classifier's verdict on one text of an issue (issue-trust.ts, ADR 0451). A dependency-free leaf module so the WebUI's
 *  type-check program can read it through the wire contract (ADR 0133 決定3); `issue-trust.ts` re-exports it for server importers. */

/** The writer kind of a text (ADR 0451 / ADR 0450 決定6): a human through a board door, a worker through a GitHub verb (and a worker
 *  text a human edited), App text not in the board's record, a deleted account, or a GitHub login. */
export type IssueWriter = "human_door" | "worker_verb" | "worker_drafted_human_edited" | "app_unrecorded" | "deleted_account" | "github_login";

export interface IssueTextVerdict {
  part: "title" | "body" | "comment";
  /** The comment's URL; null for the title and the body. */
  url: string | null;
  text: string;
  trusted: boolean;
  writer: IssueWriter;
  /** Whether the text reaches the worker. The title and the body still do whoever wrote them (the stop on an untrusted edit is #4087). */
  delivered: boolean;
}
