import type { TaskContent } from "./tasks.js";
import type { TeardownAction, TeardownRest } from "./teardown.js";

/** A task's text as a reader froze it at its own pickup (ADR 0321): its issue through the trust gate, or its three stored fields. */
export type TaskText = Partial<TaskContent> & {
  /** `unreadable`: the board did not read it (ADR 0430 決定3) —— `repo` is the repo recorded at registration, null when none was. */
  issue?: { number: number; state: "open" | "closed" | "not_found" } | { number: number; state: "unreadable"; repo: string | null };
};

/** ADR 0458 決定2: the one line that tells the reader what `reviewed_task_request` is. */
export const REVIEWED_TASK_REQUEST_ABOUT =
  "What the task the integration reviews above you are reviewing was asked to do: the scope your repair, or your review, is held to.";

/** 子自身の pickup で凍結した親の文面(ADR 0321)。 */
export type ParentBriefing = TaskText & {
  briefing_as_spawned?: Array<{ text: string | null; for: number[] }>;
  briefing_note?: string;
  /** 統合レビューの段だけをたどったレビュー対象の頼まれたこと(ADR 0458 決定2・3)。親がそれ自身なら無い。 */
  reviewed_task_request?: TaskText & { about: string; id: string };
};

/** slot の数。worker session の取り分はこの数で割る(ADR 0477 の末尾の段落)。 */
export const SLOT_COUNT = 1;

/** The single execution slot (concurrency = 1, ADR 0001): one in-process fact.
 *
 *  枠を占めるのは **worker session であって task ではない**(ADR 0109 決定2 /
 *  GLOSSARY.md「Slot」)—— タスクが決着しても、その session の後始末が終わるまで
 *  枠は空かない。`inTeardown` がその局面を表す。 */
export class Slot {
  private taskId: string | null = null;
  private sessionId: number | null = null;
  private teardown = false;
  private taskContent: TaskContent | undefined;
  private parentContent: ParentBriefing | undefined;
  private failedTeardownRest: (TeardownRest & { taskId: string }) | undefined;
  private acceptingTeardown = false;

  get currentTaskId(): string | null {
    return this.taskId;
  }

  /** ADR 0353 決定1・2: 枠の主は task の今の run でなく、pickup が名指した session。 */
  get currentSessionId(): number | null {
    return this.sessionId;
  }

  /** 後始末(GLOSSARY.md「後始末」)に入っているか。最終 verb が着地してから
   *  回収済み観測が届いて枠が空くまでの間だけ true —— この間、その session が
   *  盤面に触れる口は attribution の門が閉じている(ADR 0109 決定6)。 */
  get inTeardown(): boolean {
    return this.teardown;
  }

  /** pickup が spawn に渡した title / purpose / 完了基準(ADR 0320 決定1)。session のあいだ変わらず、`get_current_task` が返す。
   *  後始末の再開・受理の占有は持たない —— 直後に後始末へ入り、verb は門で拒まれる(ADR 0109 決定6)。 */
  get content(): TaskContent | undefined {
    return this.taskContent;
  }

  get parentBriefing(): ParentBriefing | undefined {
    return this.parentContent;
  }

  occupy(taskId: string, sessionId: number, content?: TaskContent, parentBriefing?: ParentBriefing): void {
    if (this.taskId !== null) throw new Error("slot already occupied");
    this.taskId = taskId;
    this.sessionId = sessionId;
    this.teardown = false;
    this.taskContent = content;
    this.parentContent = parentBriefing;
  }

  /** 最終 verb(完了・分解・エスカレーション)が着地した。session はまだ枠を
   *  握っているが、タスクは決着しており、以降この session は盤面に触れない。 */
  enterTeardown(): void {
    this.teardown = true;
  }

  /** 落ちた後始末の残り —— 投げた手から先(ADR 0342 決定6)。受理が撃ち直す。memory なので再起動を越えず、
   *  越えた受理は後始末そのものを撃ち直す。1つの task の分だけ持ち、受理の後始末が枠を空けた後に投げた手は枠が空いたまま持つ。
   *  先に残った手は捨てず、その後ろに継ぐ。`cause` は継いだ側の(最後に投げた手の)例外で、受理の確認が拒否文に載せる(ADR 0366 決定2)。
   *  registry の止まりを待つ後始末の残りも同じ欄が持つ —— 落ちた後始末の行が無ければそれで、止まりの受理が撃ち直す(ADR 0444 決定2)。 */
  appendFailedTeardownRest(taskId: string, { actions, cause }: TeardownRest): void {
    const earlier = this.failedTeardownRest?.taskId === taskId ? this.failedTeardownRest.actions : [];
    this.failedTeardownRest = { taskId, actions: [...earlier, ...actions], cause };
  }

  /** 落ちた後始末の残りを持っていれば `action` をその後ろに継いで true —— 呼び手は自分では撃たず、受理に任せる(ADR 0112 決定4)。 */
  deferToFailedTeardownRest(taskId: string, action: TeardownAction): boolean {
    if (!this.hasFailedTeardownRest(taskId)) return false;
    this.appendFailedTeardownRest(taskId, { actions: [action], cause: this.failedTeardownRest!.cause });
    return true;
  }

  hasFailedTeardownRest(taskId: string): boolean {
    return this.failedTeardownRest?.taskId === taskId;
  }

  takeFailedTeardownRest(taskId: string): TeardownRest | undefined {
    const rest = this.failedTeardownRest;
    if (rest?.taskId !== taskId) return undefined;
    this.failedTeardownRest = undefined;
    return rest;
  }

  /** 落ちた後始末・閉じ切らなかった session の受理が走っている印。同期に取り、取れなければ undefined。後始末が枠を空けた後も受理の確認(ADR 0343 決定1)まで持つので `release` は触らない。 */
  takeTeardownAcceptanceMark(): (() => void) | undefined {
    if (this.acceptingTeardown) return undefined;
    this.acceptingTeardown = true;
    return () => {
      this.acceptingTeardown = false;
    };
  }

  release(): void {
    this.failedTeardownRest = undefined;
    this.taskId = null;
    this.sessionId = null;
    this.teardown = false;
    this.taskContent = undefined;
    this.parentContent = undefined;
  }
}
