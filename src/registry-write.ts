import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertRegistryBelongs } from "./belonging-mark.js";
import { git, gitAnswers, gitStatus } from "./git.js";
import { authedPush, GIT_NETWORK_TIMEOUT_MS, type GitHubAuth } from "./github-auth.js";
import { REGISTRY_BRANCH, type RegistrySource, refreshRegistry, registryRef } from "./registry.js";
import { type AsksConfirmation, type Confirmation, REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";
import type { LandingEndingTask } from "./wire-contract.js";

/** ADR 0052 決定4: registry 書き込みの入口の fetch は致命 — fetch できなければ
 *  push もできず、push 成功が「効いた」の定義である以上、その編集は最初から
 *  成立していない。 */
export class RegistryFetchFailedError extends Error {
  constructor(reason: string) {
    super(`registry could not be refreshed before the write: ${reason}`);
    this.name = "RegistryFetchFailedError";
  }
}

/** 3つの admin verb(agent/profile/workspace)がコミットより前に呼ぶ、書き込み
 *  入口の refresh 点(ADR 0052 決定2)。purely-local な盤面には fetch する先が
 *  無いので何もしない。registry の refresh はこの3点だけでタイマーは無い(決定2)
 *  ので、ここで読んだ remote-tracking ref の値は原則動かない —— `loadRegistry`
 *  が検証した内容と `commitToRegistry` が worktree を fork する内容は一致する。
 *  ただし `createWorkspace` の create/clone モードはこの間に外部処理(GitHub
 *  リポジトリ作成・clone)を await で挟むため、その間に別の書き込みが先に着地
 *  すれば ref は動きうる —— その場合は worktree がより新しい内容から fork する
 *  だけで、着地時の fast-forward 検査(`commitToRegistry`)が壊れた状態を防ぐ。 */
export async function refreshRegistryForWrite(
  registry: RegistrySource,
  auth: GitHubAuth | undefined,
): Promise<void> {
  if (registry.mode !== "remote-backed") return;
  const reachability = await refreshRegistry(registry.dir, auth);
  if (!reachability.available) {
    throw new RegistryFetchFailedError(reachability.reason ?? "registry remote is unreachable");
  }
}

/** ADR 0087 の削除の扉が、確認なしの要求に返す拒否。3つの admin モジュール
 *  (agent / profile / workspace)で共有する —— 削除は資源によらず同じ1つの理由
 *  で確認を要求するので、資源ごとにクラスを分ける意味が無い。危険な値の確認
 *  (ADR 0061 決定1)と同じく執行はドメインの verb 内に1箇所、API は 409
 *  `confirm_required` に写す。**理由コードは持たない**: 危険な値の
 *  `DangerousValueReason` は「権限を広げる値」の列挙(GLOSSARY.md 危険な値)で
 *  あって削除はその族ではなく、削除に問う理由は「消すのか」1つきりだから
 *  である —— 資源ごとの説明は WebUI 側の文言が持つ。 */
type DeletionResource = "agent" | "workspace" | "profile";

export class DeletionConfirmationRequiredError extends Error implements AsksConfirmation {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "confirmationRequired";
  /** workspace の削除だけ: 通すと着地が終わる task(ADR 0421 決定1)。 */
  constructor(resource: DeletionResource, resourceName: string, readonly landingEnds?: LandingEndingTask[]) {
    super(`deleting ${resource} "${resourceName}" requires human confirmation`);
    this.name = "DeletionConfirmationRequiredError";
  }

  get confirmation(): Confirmation {
    return { of: "deletion", landingEnds: this.landingEnds };
  }
}

/** 確認では買えない削除の拒否(ADR 0087 決定2/3): 参照中・盤面の既定。理由は
 *  件数や agent 名という**明細つき**で返る必要があるので、危険な値の裸の文字列
 *  ではなく判別可能なオブジェクトの列にする。 */
export type DeletionBlockedReason =
  | { code: "unsettled_tasks"; count: number; intake_question?: string }
  | { code: "tasks_awaiting_landing"; count: number; task_ids: string[] }
  | { code: "teardown_unfinished"; task_ids: string[] }
  | { code: "unpushed_pr_content"; task_ids: string[] }
  | { code: "landing_in_progress"; task_ids: string[] }
  | { code: "merged_pr_landing_unfinished"; task_ids: string[] }
  | { code: "board_default" }
  | { code: "open_quarantine"; question_id: string }
  | { code: "human_content_workbench"; workbench: string; branch: string; unreadable?: { place: string; error: string } }
  | { code: "board_auditor" }
  | { code: "board_interviewer" }
  | { code: "built_in" }
  | { code: "referenced_by_agents"; agents: string[] };

export class DeletionBlockedError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "blocked";
  constructor(
    resource: DeletionResource,
    resourceName: string,
    public readonly reasons: DeletionBlockedReason[],
  ) {
    super(`${resource} "${resourceName}" cannot be deleted: ${reasons.map((reason) => describeReason(reason, resourceName)).join("; ")}`);
    this.name = "DeletionBlockedError";
  }
}

function describeReason(reason: DeletionBlockedReason, resourceName: string): string {
  if (reason.code === "unsettled_tasks") {
    // spec #3273 text A15(ADR 0371 決定6: 開いた `intake` question は未決着に数え、削除の扉を塞ぐ): 閉じ方を言う
    const intake = reason.intake_question === undefined ? "" : `. Answer \`close\` on question ${reason.intake_question} first.`;
    return `${reason.count} unsettled task(s) still reference it${intake}`;
  }
  if (reason.code === "tasks_awaiting_landing") {
    return `${reason.count} completed task(s) still await landing through it: ${reason.task_ids.join(", ")}`;
  }
  // ADR 0421 決定4: 盤面がその名前でまだ運ぶもの —— どれも待てば通るので、何を待つかを言う
  if (reason.code === "teardown_unfinished") {
    return `completed task(s) ${reason.task_ids.join(", ")} have not finished their teardown, which merges their work back — wait for it to finish (a failed teardown finishes once its Quarantine is answered)`;
  }
  if (reason.code === "unpushed_pr_content") {
    return `PR root task(s) ${reason.task_ids.join(", ")} hold content the board has not pushed to their PR yet — wait for the board to push it, or answer its open PR promotion question`;
  }
  if (reason.code === "landing_in_progress") return `the board is landing task(s) ${reason.task_ids.join(", ")} right now — try again in a moment`;
  // ADR 0434 決定2: merge を記録した根は、写しの読み直しと merge された head の取り込みが落ちた間だけ着地が終わっていない —— 収束の次の回が書き直す
  // (ADR 0500 決定5)。workspace の Quarantine があれば収束はその根を飛ばすので、待つだけでは通らない側も言う —— 落ちた読みが続くなら、根の昇格の
  // question の `end landing` が着地を終える(ADR 0500 決定9: 断念は出さない)
  if (reason.code === "merged_pr_landing_unfinished") {
    return (
      `the PRs of root task(s) ${reason.task_ids.join(", ")} were merged, but the board has not yet refreshed its copy of the protected branch and fetched the merged head — ` +
      "wait for its next landing round, answer the workspace's Quarantine, or answer `end landing` on the root's PR promotion question"
    );
  }
  if (reason.code === "board_default") return "it is the board's default";
  // spec #3273 text B10。ADR 0373 決定14: 名前を名指す Quarantine が開いていて基準の行がある間は拒む —— 削除 → 再登録 → `repaired by hand` で
  // 比較を迂回させない
  if (reason.code === "open_quarantine") return `workspace "${resourceName}" has an open Quarantine (question ${reason.question_id}) and a baseline — answer it first.`;
  // ADR 0382 決定5: 人間自身の内容の作業台に取り込まれていない作業があれば拒み、無ければ削除が作業台を消す。名前の場所が読めなければ
  // 判定できないので、作業台を消せとは言わず名前の場所を名指す
  if (reason.code === "human_content_workbench") {
    const { workbench, branch, unreadable } = reason;
    if (unreadable === undefined) {
      return `the workbench at ${workbench} holds work that ${branch} does not have — take it in (\`open_workbench\`, then \`take in\`) or remove the workbench by hand first`;
    }
    if (unreadable.place === workbench) return `the board cannot read the workbench at ${workbench} (${unreadable.error}); repair it by hand first`;
    return `the board cannot read the workspace's checkout at ${unreadable.place} (${unreadable.error}), so it cannot tell whether the workbench at ${workbench} holds work that ${branch} does not have — repair the checkout first`;
  }
  if (reason.code === "board_auditor") return "it is the board's Auditor";
  if (reason.code === "board_interviewer") return "it is the board's Interviewer";
  // ADR 0117 決定2: 組み込みは registry のファイルではないので削除の対象にならない。
  // 「無い」(404)ではなく「消せない」であることが、この文言の要点である。
  if (reason.code === "built_in") return "it is a built-in agent, not a registry entry";
  return `authority of agent(s): ${reason.agents.join(", ")}`;
}

/** ADR 0052 決定1: push(または purely-local での着地)の成功が「効いた」の定義
 *  ——失敗はここで投げる。issue #57 が非致命とした根拠(「盤面はローカル clone を
 *  読むのだから、エントリは既に効いている」)は S1 で読み取りがリモートへ移った
 *  ことで消えたため、その判断は撤回される。フローは冪等なので人間はリトライできる。 */
export class RegistryPushFailedError extends Error {
  constructor(reason: string) {
    super(`registry commit could not be landed: ${reason}`);
    this.name = "RegistryPushFailedError";
  }
}

/** ADR 0052 決定6: `write` を使い捨ての detached worktree — registry の現在の
 *  tip から切ったもの — の中だけで実行し、commit してから着地させる。registry
 *  クローン自身の working tree は書き込みの間ずっと無関係のまま —— ローカル
 *  `main` の位置も HEAD の位置も書き込みの成否に関係しなくなり、
 *  `assertRegistryCloneReady` が守っていたものは何も無くなる(読み取りは元から
 *  working tree を見ない)。purely-local な着地だけは、clone 自身がその
 *  ブランチを指しているとき例外的に working tree/index へ触れる —
 *  `syncCheckoutIfOnBranch` 参照(ベストエフォートの後始末であって、書き込みの
 *  成立条件ではない)。
 *
 *  `write` が何も変更しなければ(no-change 編集)着地せず、コミットも積まない —
 *  既存の admin verb が持つ no-op-resubmit の形をそのまま踏襲する。
 *
 *  着地は remote-backed なら push、purely-local(push 先が無い)ならローカル
 *  ブランチへの fast-forward-only な ref 更新 —— どちらも worktree を切った時点
 *  からの前進を要求する。返り値は着地した commit(no-change なら base のまま)。fork してから着地するまでの間に base が動いていれば
 *  (別の書き込みが先に着地した)双方とも拒否するので、並行書き込みは黙って
 *  上書きされず、致命の再試行可能な失敗になる(issue #57 の冪等性)。 */
export function commitToRegistry(
  registry: RegistrySource,
  auth: GitHubAuth | undefined,
  write: (worktreeDir: string) => void,
  message: string,
): string {
  // プロセス死で残った前回の worktree 管理情報の掃除(issue #210 やること4) —
  // 掃除してから add しないと、同じパスが使用中と誤認されることがある
  git(registry.dir, "worktree", "prune");
  const base = registryRef(registry.mode);
  const baseSha = git(registry.dir, "rev-parse", base);
  // ADR 0436 決定3・4: 別の家の registry(印が無いものも)には着地しない。扉の読みの後に base が動いても(create / clone の await)ここで止まる
  try {
    assertRegistryBelongs(registry.dir, baseSha, registry.homeId);
  } catch (err) {
    throw new RegistryPushFailedError(err instanceof Error ? err.message : String(err));
  }
  const worktreeDir = mkdtempSync(join(tmpdir(), "tidepool-registry-wt-"));
  try {
    git(registry.dir, "worktree", "add", "--detach", worktreeDir, baseSha);
    write(worktreeDir);
    if (gitStatus(worktreeDir) === "") return baseSha;
    git(worktreeDir, "add", "-A");
    git(worktreeDir, "commit", "-m", message);
    land(registry, worktreeDir, baseSha, auth);
    return git(worktreeDir, "rev-parse", "HEAD");
  } finally {
    // ベストエフォート: ここで投げると、push/CAS が投げた本当の失敗を隠してしまう。
    // 消し損ねた分は次回の呼び出しの冒頭の `worktree prune` が拾う。
    try {
      git(registry.dir, "worktree", "remove", "--force", worktreeDir);
    } catch (err) {
      console.warn(`[registry-write] worktree cleanup failed (non-fatal): ${worktreeDir}`, err);
    }
  }
}

function land(registry: RegistrySource, worktreeDir: string, baseSha: string, auth: GitHubAuth | undefined): void {
  try {
    const newSha = git(worktreeDir, "rev-parse", "HEAD");
    if (registry.mode === "remote-backed") {
      // 同期のまま撃てるのは、同じ verb の入口の `refreshRegistryForWrite` が
      // 既にこの repo の installation token を温めているからである(ADR 0066
      // 決定5 が要求する「publish の同期区間に await を入れない」の帰結)。
      // worktree は元の clone の config と ref を共有するので、origin も写しも同じ1つ
      // ADR 0377 決定8: registry clone は基準を持たないので、push も update-ref も予告しない
      authedPush(auth, worktreeDir, GIT_NETWORK_TIMEOUT_MS, [[REGISTRY_BRANCH, newSha]]);
    } else {
      git(registry.dir, "update-ref", `refs/heads/${REGISTRY_BRANCH}`, newSha, baseSha);
      syncCheckoutIfOnBranch(registry.dir, REGISTRY_BRANCH, baseSha, newSha);
    }
  } catch (err) {
    throw new RegistryPushFailedError(String(err));
  }
}

/** update-ref は working tree/index を素通りする — clone 自身がその
 *  ブランチを指しているなら、着地後に `read-tree -m -u <base> <new>`(2-tree
 *  マージ)で working tree/index を揃える(/code-review 指摘: 揃えないと、
 *  その checkout で次に走る commit が今回の着地を静かに削除してしまう)。
 *
 *  事前に clean かどうかを判定して丸ごとスキップする形は採らない —— それだと
 *  「今回の着地と衝突しない dirty」まで一律で古いままにしてしまう
 *  (/code-review 再指摘)。`read-tree -m -u` は base→new の差分に触れていない
 *  ローカルの未コミット変更(index にも working tree にも)を保持したまま
 *  反映し、ローカル編集が着地内容と衝突する場合(または衝突する untracked
 *  ファイルがある場合)だけ working tree を一切変更せずに失敗する —— 実測済み。
 *  失敗はベストエフォート: 着地(ref の更新)自体は既に成立しているので、
 *  揃え損ねても書き込みの成否には影響しない(read-tree の失敗はここで
 *  catch して警告するだけ — 呼び出し元の `land` まで投げない。投げてしまうと
 *  「ref の更新は成功したのに致命エラーとして報告される」という、決定1が
 *  一致させたいはずの「着地成功 = 効いた」を自ら壊す)。clone が detached
 *  HEAD、または人間が切り替えた別ブランチを指している
 *  場合は symbolic-ref か branch 比較で弾かれ、何もしない —— このモジュール
 *  自身が切る使い捨て worktree は clone とは別ディレクトリなので、clone 側の
 *  HEAD をこの関数が detached にすることはない。 */
function syncCheckoutIfOnBranch(registryDir: string, branch: string, baseSha: string, newSha: string): void {
  try {
    let head: string | undefined;
    // ADR 0427 決定1: detached の「no」だけを黙って飛ばす —— 読めない HEAD は下の警告に出る
    gitAnswers(() => (head = git(registryDir, "symbolic-ref", "--quiet", "HEAD")));
    if (head !== `refs/heads/${branch}`) return;
    git(registryDir, "read-tree", "-m", "-u", baseSha, newSha);
  } catch (err) {
    console.warn(`[registry-write] checkout sync skipped (non-fatal): ${registryDir}`, err);
  }
}
