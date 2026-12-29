import { hostname } from "node:os";
import { join } from "node:path";
import { type BeyondBranchItem, beyondBranch, bringOntoIt, type CheckoutOrigins, describeBeyondBranch } from "./beyond-branch.js";
import { boardViewStatus, CheckoutUnreadableError, everyRef, gitAnswers, gitListing, isAncestor, stashEntries, taskBranchesHolding, UnreadableRefError, workerRepoGit, workerRepoGitUntil } from "./git.js";
import { asUntrustedFailure, readCheckoutOrigins, type UntrustedRead, untrustedEntry, untrustedRead } from "./untrusted-checkout.js";

// 作業台(Workbench)の鍵・持ち主・寿命の判定を1か所に置く(ADR 0382、#3352 の追記 1〜3)。入口は判定を自分で書かず、これを呼ぶ。

/** 作業台の番地の段(`CHECKOUT_LAYOUT.workbench`)。 */
const WORKBENCH_SEGMENT = "@workbench";

/** 作業台で盤面が名前の場所の branch を引き直す名前空間 `refs/heads/board/*`(ADR 0371 決定7)—— 保護ブランチはここと重ならない。 */
export const BOARD_BRANCHES = "board";

/** 盤面が作業台を開いたときに書く先へ置いた、解き手が託した merge(途中のことも、解き終えたこともある)の commit の印。 */
export const HANDOFF_SEED_REF = "refs/board/handoff-seed";

/** 引き直しが名前の場所から受け取る、盤面だけが使う名前空間 —— `board/*` へ移し、どの出口でも消す。 */
export const INCOMING_REFS = "refs/tidepool-incoming/";

/** spec #3273 の入口の表 "Refused once"(ADR 0382 の上書き): `pr_merge` の拒否が、人間に伝えた GitHub の head を (`task/<root>`, GitHub の head)
 *  の作業台に残す印。`refs/heads/` の外に置くので、引き直しの `--prune` で消えず、人間が merge する `board/origin/task/<root>` とも、取り込みが
 *  人間の作業として数える branch とも分かれる。書くのはその拒否だけ。 */
export const REFUSED_ONCE = "refs/board/refused-once";

/** 運ばれる側の名前の中で番地に置けない文字の綴り —— `/` は段を、`@` は区切りを、`%` は URL の形の remote で git が解く綴りを作る。
 *  `+` は逃がしの頭なので自分も逃がす(1対1)。 */
const LEAF_ESCAPES: Record<string, string> = { "+": "++", "/": "+s", "@": "+a", "%": "+p" };

/** 作業台の書く先: task のブランチ `task/<id>`(id で)か、workspace の保護ブランチ(workspace の名前で)。 */
export type WorkbenchTarget = { task: string } | { workspace: string };

/** ADR 0382 決定1: (書く先, 運ばれる側) の作業台の番地 —— 基点 / `@workbench` / 葉。書く先 `task/<id>` の葉は `<id>@<運ばれる側>`
 *  (task id は盤面全体で一意なので workspace は要らない)、workspace の保護ブランチを書く先にする葉は `@<workspace>@<運ばれる側>`
 *  (ADR 0382 決定4 の local 着地)。運ばれる側の無い鍵(`carried` が undefined)は `@<workspace>` だけの葉 —— 人間自身の内容の作業台。
 *  ADR 0382 決定4 はこれを `take in` と purely-local の封じ込めの回答に共有させる。運ばれる側の名前
 *  (`task/<id>`・`origin/<protected>` など)は `LEAF_ESCAPES` で `/` も `@` も `%` も持たない1対1の綴りにし、workspace の名前も task id
 *  (UUID)も `@` を持たないので、どの葉も1つの段で互いに入れ子にならず、人間の clone が `ssh://` の形で remote にしても同じ在り処を指す
 *  (ADR 0371 決定9)。`@` は名前の規則にも task id にも無いので、workspace の名前・面接室(root id)・task の checkout
 *  (`<id>`・`<id>.checkout`・`<id>.reads`)のどれの番地にもならない。worker の sandbox が開くのは自分の task の checkout・task temp・
 *  読み専用の checkout だけで、基点もこの段も root にならない。 */
export const workbenchPath = (base: string, target: WorkbenchTarget, carried?: string): string =>
  join(
    base,
    WORKBENCH_SEGMENT,
    `${"task" in target ? target.task : `@${target.workspace}`}${carried === undefined ? "" : `@${carried.replace(/[+/@%]/g, (c) => LEAF_ESCAPES[c]!)}`}`,
  );

/** ADR 0374 決定2 / spec #3273 group C(Surfaces): 開いている作業台の表示が出すコマンド —— そこへ移る `cd` と、自前の clone の remote に足す
 *  `git remote add`。盤面は host の ssh の名前を知らないので `<name>` と `<ssh-host>` は人間が埋め、設定は足さない。Lima の guest
 *  (host 名 `lima-<instance>`)で動く盤面だけ、作業台が VM の中にあるので VM に入るコマンドを先に足す。 */
export function workbenchCommands(path: string, host = hostname()): string[] {
  const instance = /^lima-(.+)$/.exec(host)?.[1];
  return [...(instance ? [`limactl shell ${instance}`] : []), `cd ${path}`, `git remote add <name> <ssh-host>:${path}`];
}

/** 盤面が読んだ作業台: 在り処、書く先の branch とその名前の場所での今の値、作業台の書く先の branch の tip(無ければ undefined —— 作りかけ)、
 *  tip の閉包と名前の場所の objects を引ける repo(盤面所有の検証済みの写し。tip が無ければ名前の場所)。`own` は名前の場所の
 *  objects を借りない作業台の object だけの写しで、作業台の ref の object が在るかを答える(無ければ `verified` が答える)。 */
export type WorkbenchRead = { at: string; target: string; targetSha: string; tip: string | undefined; verified: string; own?: string };

/** 入口の運ばれる側の今の値と、それが作業台の鍵に入っているか(ADR 0382 決定1・3)。 */
export type WorkbenchCarried = { sha: string; inKey: boolean };

/** 持ち主の判定: 取り込むものが無い / この入口のもの(tip が入口の運ばれる側を欠くか)/ この入口のものでない(盤面の手へ)/ 拒む。 */
export type WorkbenchOwner = { kind: "nothing" } | { kind: "mine"; lacksCarried: boolean } | { kind: "board" } | { kind: "refuse"; reason: string };

/** ADR 0382 決定2・3: 作業台の tip の持ち主。tip が書く先に含まれれば取り込むものは無い —— ただし人間の作業が残っていれば拒む。
 *  含まれなければ、鍵に運ばれる側が入っているか運ばれる側の無い入口ならその入口のもの、鍵に運ばれる側の無い作業台では tip が入口の
 *  運ばれる側を含むときだけその入口のもの。`carried` が undefined なのは運ばれる側の無い入口。`boardMove` は入口が盤面の手を持つか ——
 *  ADR 0382 決定6: 書く先の branch の無い作業台(作りかけ)は、盤面の手のある入口では取り込むものが無く、無い入口では拒む(人間が入れたと
 *  思う commit を「無い」として落とさない)。 */
export function workbenchOwner(
  read: WorkbenchRead,
  carried: WorkbenchCarried | undefined,
  { boardMove, again = "answer again" }: { boardMove: boolean; again?: string },
): WorkbenchOwner {
  const { tip, verified } = read;
  if (tip === undefined && !boardMove) {
    return { kind: "refuse", reason: `the workbench at ${read.at} has no ${read.target} branch, so the board cannot tell what to take in. Open it again, then ${again}.` };
  }
  if (tip === undefined || inTarget(read, tip)) {
    const left = humanWorkLeft(read);
    return left.length === 0 ? { kind: "nothing" } : { kind: "refuse", reason: `the workbench at ${read.at} has nothing new on ${read.target}, but ${left.join("; ")}. Then ${again}.` };
  }
  if (!carried) return { kind: "mine", lacksCarried: false };
  const lacksCarried = !isAncestor({ path: verified }, carried.sha, tip, workerRepoGit);
  return carried.inKey || !lacksCarried ? { kind: "mine", lacksCarried } : { kind: "board" };
}

/** ADR 0382 決定2・5 / ADR 0481 決定1〜3: 「人間の作業が残っていない」の述語 —— 作業台の作業を書く先の今の値で表せて、作業ツリーが tip と
 *  同じ。残っているものを直し方を添えて並べる(空なら残っていない)。ブランチ外の作業があればそれだけを並べ、未 commit は無いときにだけ見る。
 *  tip が書く先に含まれることは呼び手が先に確かめる。branch・stash・merge と HEAD の書き出しは作業台の言い方で、ほかは完了の門と同じ言い方で
 *  名指す(linked worktree だけは例外 —— 門は確かめた path を渡し、ここは渡さないので言い方が違う)。書く先の branch が無い作りかけは一般則で判じない(ADR 0382 決定6)。 */
export function humanWorkLeft(read: WorkbenchRead): string[] {
  const { at, target, tip } = read;
  if (tip === undefined) return unfinishedWorkLeft(read);
  // 読み手は config を読まない —— git が開けない作業台も、残っている作業を言わずに拒む
  assertWorkbenchRefsRead(at);
  const operations: string[] = [];
  const strays: string[] = [];
  const others: string[] = [];
  let headLeft: string[] = [];
  const { items, reached } = workBeyondTarget(read, tip);
  if (items.length === 0) return boardViewStatus(at, { worktrees: [{ path: "", head: tip }], objectsFrom: read.verified, exclude: [] }).length > 0 ? [`it has uncommitted changes — commit them on ${target} or discard them`] : [];
  for (const item of items) {
    if (item.kind === "head") {
      const bring = item.sha === undefined || reached(item.sha) ? "" : ` and ${bringOntoIt(item.sha)}`;
      headLeft = [`its HEAD is not on ${target} — check out ${target} there${bring}`];
    } else if (item.kind === "operation") operations.push(item.operation === "merge" ? mergeLeft(target) : describeBeyondBranch(item, target));
    else if (item.kind === "ref" && item.ref.startsWith("refs/heads/")) strays.push(item.ref.slice("refs/heads/".length));
    else if (item.kind === "stash" || (item.kind === "ref" && item.ref === "refs/stash")) strays.push("the stash");
    else others.push(describeBeyondBranch(item, target));
  }
  // stash の段は1つに言う —— 直し方が同じ
  return [...operations, ...headLeft, ...straysLeft([...new Set(strays)], target), ...others];
}

const mergeLeft = (target: string) => `a merge is in progress — commit it on ${target} or run \`git merge --abort\``;

const straysLeft = (strays: string[], target: string) =>
  strays.length === 0 ? [] : [`${strays.join(", ")} ${strays.length > 1 ? "hold" : "holds"} commits that ${target} does not have — merge them into ${target}, or delete them`];

/** 作業台のブランチ外の作業(ADR 0481 決定1・2)—— task の checkout と同じ読み手と判定の核に、作業台の引数を渡す: 到達は書く先の今の値から数え、
 *  HEAD は書く先を指す symref。`reached` は、起点の sha が書く先の今の値から辿れるか。 */
function workBeyondTarget({ at, target, targetSha, verified, own = verified }: WorkbenchRead, tip: string): { items: BeyondBranchItem[]; reached: (sha: string) => boolean } {
  const read = untrustedRead({ path: at, noun: "the workbench" });
  const origins = originsOf(read);
  const refs = [...origins.refs];
  const held = objectTypes(own, [...origins.refs.values()], read.deadline);
  // #3826: object の無い sha を指す ref は、どの名前でも読めない作業台
  const broken = refs.find(([, sha]) => !held.has(sha));
  if (broken) throw new WorkbenchGitError(at, `${broken[0]} points at ${broken[1]}, which its object store does not have`, {});
  const types = objectTypes(verified, [...origins.refs.values(), ...origins.stash, ...(origins.head.sha ? [origins.head.sha] : [])], read.deadline);
  // ADR 0481 決定6: 盤面が書いた ref は名前と値で外す —— 盤面が書く値はどれも名前の場所の object なので、人間が commit を置いた ref は数える。
  // 書く先の branch は、呼び手が判じた tip のままなら外す
  const boardRefs = refs.filter(([ref, sha]) => (ref === `refs/heads/${target}` ? sha === tip : copiesNamedPlace(ref) && types.has(sha))).map(([ref, value]) => ({ ref, value }));
  let inTarget: Set<string> | undefined;
  const reached = (sha: string): boolean => {
    const type = types.get(sha);
    if (type === "commit") return isAncestor({ path: verified }, sha, targetSha, workerRepoGit);
    // tag の object は commit から辿れない —— `merge-base` は tag を剥いて答えるので問わない
    if (type === undefined || type === "tag") return false;
    inTarget ??= new Set(workerRepoGitUntil(read.deadline, verified, ["rev-list", "--objects", "--no-object-names", targetSha]).split("\n"));
    return inTarget.has(sha);
  };
  const items = beyondBranch(origins, reached, { boardRefs, headOn: (head) => head.symref === `refs/heads/${target}` });
  return { items, reached };
}

/** 名前の場所にある値を写す ref の名前 —— 値が名前の場所にある間は、失う作業ではない。`refs/remotes/` は人間の clone か fetch が、ほかは盤面が書く。 */
const copiesNamedPlace = (ref: string) =>
  ref === REFUSED_ONCE || ref === HANDOFF_SEED_REF || [`refs/heads/${BOARD_BRANCHES}/`, INCOMING_REFS, "refs/remotes/"].some((under) => ref.startsWith(under));

/** 作業台の起点。reflog だけ残って `refs/stash` の無い stash は「無い」のでなく壊れた ref(#3826)。 */
function originsOf(read: UntrustedRead): CheckoutOrigins {
  try {
    const origins = readCheckoutOrigins(read);
    if (!origins.refs.has("refs/stash") && untrustedEntry(read, ".git/logs/refs/stash", "regular file")) throw new WorkbenchGitError(read.checkout, "refs/stash is absent but its reflog remains", {});
    return origins;
  } catch (cause) {
    const failure = asUntrustedFailure(read, cause);
    if (!(failure instanceof CheckoutUnreadableError) || failure instanceof WorkbenchGitError) throw failure;
    throw new WorkbenchGitError(read.checkout, failure.message.replace(`${read.noun} at ${read.checkout} cannot be read: `, ""), { cause });
  }
}

/** `repo` にある object の sha → 型。無い object は入らない。 */
function objectTypes(repo: string, shas: string[], deadline: number): Map<string, string> {
  const lines = workerRepoGitUntil(deadline, repo, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], shas.map((sha) => `${sha}\n`).join("")).split("\n");
  return new Map(lines.map((line) => line.split(" ") as [string, string]).filter(([, type]) => type !== "missing"));
}

/** ADR 0382 決定6: 書く先の branch が無い作りかけに残っているもの —— 比べる tip も居るべき branch も無いので作業ツリーと HEAD を見ず、
 *  `board/*` 以外の branch と stash のどの段かにある人間の commit を数える。 */
function unfinishedWorkLeft(read: WorkbenchRead): string[] {
  const { at, target } = read;
  const left = workbenchAnswer(at, "rev-parse", "--quiet", "--verify", "MERGE_HEAD") === undefined ? [] : [mergeLeft(target)];
  // #3826: for-each-ref は壊れた packed-refs の行を、探す範囲の頭にあると何も言わずに飛ばす(2.47.0 で測った)。show-ref はどの位置でも
  // 落ちる —— パターンは名前の末尾で照合するので付けずに全部を並べる。壊れた tag や remote の ref、object の無い sha を指す ref でも
  // exit 128 で落ち、読めない作業台として拒む(ADR 0382 決定2)。show-ref の exit 1 は「ref が1つも無い」(作りかけ)なので `gitAnswers` で受ける
  let refs = "";
  onWorkbench(at, () => gitAnswers(() => (refs = gitListing(at, ["show-ref"], true))));
  const strays = refs
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ") as [string, string])
    .filter(([, ref]) => ref.startsWith("refs/heads/") && !ref.startsWith(`refs/heads/${BOARD_BRANCHES}/`))
    .filter(([sha]) => !inTarget(read, sha))
    .map(([, ref]) => ref.slice("refs/heads/".length));
  // stash は reflog の段ごとに1つ —— `refs/stash` は一番上の段しか指さず、壊れていれば show-ref に出ない
  if (onWorkbench(at, () => stashEntries(at, true)).some((commit) => !inTarget(read, commit))) strays.push("the stash");
  return [...left, ...straysLeft(strays, target)];
}

/** ADR 0382 決定4 と追記(#3769): 作業台の tip が持つ、`excluded`(入口の入力の tip と、入口が足す帰り先・保護ブランチの今の値)のどれにも無い commit を含む task のブランチ ——
 *  数えるブランチ(名前 → sha)は呼び手が渡す。tip の commit は盤面所有の検証済みの写し `verified` の中で数え(ADR 0371 決定4 —— 人間の
 *  commit は名前の場所にまだ無い)、task のブランチに載るものだけを名前の場所 `named` に1度問う(そこにはある)。worker の tip(ADR 0417)は
 *  名前の場所へ運び終えてから数えるので、`verified` も名前の場所(検証済みの写しに objects を借りさせない、ADR 0412 決定2)。
 *  shortcut: 数えるブランチの sha を argv で渡す —— 1つの workspace の task が数千を超えて argv の上限に近づけば `--stdin` で渡す。 */
export function foreignTaskBranches(verified: string, named: string, tip: string, excluded: string[], branches: Map<string, string>): string[] {
  if (branches.size === 0) return [];
  const beyond = (...more: string[]) => workerRepoGit(verified, "rev-list", tip, ...[...excluded, ...more].map((sha) => `^${sha}`)).split("\n").filter(Boolean);
  const onNoTaskBranch = new Set(beyond(...branches.values()));
  const foreign = beyond().filter((commit) => !onNoTaskBranch.has(commit));
  if (foreign.length === 0) return [];
  return taskBranchesHolding(named, foreign).filter((branch) => branches.has(branch));
}

/** `sha` が書く先の今の値に含まれる —— 写しに無い object は名前の場所にも無いので含まれない。 */
const inTarget = ({ verified, targetSha }: WorkbenchRead, sha: string): boolean =>
  gitAnswers(() => workerRepoGit(verified, "cat-file", "-e", sha)) && isAncestor({ path: verified }, sha, targetSha, workerRepoGit);

/** 作業台に撃つ述語の git の答え: 出力、「no」(終了コード 1)なら undefined。壊れた ref にも git は「no」と言うので、作業台の全 ref が読めるときだけ
 *  「no」と答える(ADR 0526 決定2)。 */
export function workbenchAnswer(at: string, ...args: string[]): string | undefined {
  let out: string | undefined;
  if (!onWorkbench(at, () => gitAnswers(() => (out = gitListing(at, args, true))))) assertWorkbenchRefsRead(at);
  return out;
}

/** 作業台の全 ref が読めることを確かめる —— 読めない ref があれば、それを名指す読めない作業台(ADR 0427 決定2)。 */
export function assertWorkbenchRefsRead(at: string): void {
  onWorkbench(at, () => everyRef(at, undefined, true));
}

/** ADR 0382 決定2: 読めない作業台はどの入口でも拒む —— 判定が作業台そのものに撃つ git の失敗を作業台の読みの失敗(`WorkbenchGitError`)にし、
 *  開く扉と削除の扉が同じ手で作業台を名指す。git が終了コードを返さない失敗(上限超過、起こせない git)は型のまま。述語の「no」は内側の
 *  `gitAnswers` が答えにする。git が件を落とした並び(`UnreadableRefError`、#3826)も作業台の読みの失敗にする。 */
function onWorkbench<T>(at: string, read: () => T): T {
  try {
    return read();
  } catch (cause) {
    if (typeof (cause as { status?: unknown } | null)?.status !== "number" && !(cause instanceof UnreadableRefError)) throw cause;
    throw new WorkbenchGitError(at, cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** 作業台に撃った git の失敗。文は作業台を名指して修理を勧め(素のまま届く入口のため、ADR 0427 決定4)、`gitMessage` は git の文だけ(作業台を
 *  名指す扉が括弧に入れる)。 */
export class WorkbenchGitError extends CheckoutUnreadableError {
  constructor(at: string, readonly gitMessage: string, options: ErrorOptions) {
    super(`the workbench at ${at} cannot be read: ${gitMessage}; repair it by hand`, options);
  }
}
