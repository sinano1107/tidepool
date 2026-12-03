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
  /** Author heading shared by the issue purpose and the full-thread views (ADR 0450 決定6). */
  heading: string;
  /** The writer's login —— the last editor, the title's last renamer, the author of an unedited text; null for a gone account. */
  by: string | null;
  trusted: boolean;
  writer: IssueWriter;
  /** Whether the text reaches the worker. The title and the body do whoever wrote them —— an untrusted edit stops the spawn instead
   *  (ADR 0451 決定6: left out, the work would run empty). */
  delivered: boolean;
  /** The title or body is an untrusted writer's version the human has not approved, so the spawn stops on a question (ADR 0451 決定6). */
  awaiting_approval: boolean;
}
