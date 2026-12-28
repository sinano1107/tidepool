// #4256: 配下の issue が全部終わった親(spec、続いてその元の issue)を閉じる。.github/workflows/close-finished-parents.yml が1日1回走らせる。
//   node scripts/close-finished-parents.ts [--write]
// --write が無ければ、することを表示するだけ。npm ci 無しで node が直に走らせるので、型は消すだけで済む構文に限り、package を import しない。
import { spawnSync } from "node:child_process";

export interface Issue {
  id: string;
  number: number;
  ref: string;
  closed: boolean;
  stateReason: string | null;
  /** 開き直して閉じ直した issue でも、最初に閉じた時刻。 */
  firstClosedAt: string | null;
  labels: string[];
  subIssues: Issue[];
}
export interface Parent extends Issue {
  comments: { url: string; createdAt: string }[];
}
export interface Decision {
  action: "nothing" | "hand over" | "close";
  why: string;
}
const descendants = (issue: Issue): Issue[] => issue.subIssues.flatMap((sub) => [sub, ...descendants(sub)]);
const SKIP_LABELS = ["needs-triage", "needs-info", "ready-for-human", "wayfinder:map"];

export function decide(parent: Parent, closing: ReadonlySet<string> = new Set()): Decision {
  const label = parent.labels.find((name) => SKIP_LABELS.includes(name));
  if (label) return { action: "nothing", why: `${label} が付いている` };
  const open = descendants(parent).filter((issue) => !issue.closed && !closing.has(issue.id));
  if (open.length > 0) return { action: "nothing", why: `配下に開いている issue がある: ${open.map((issue) => issue.ref).join(", ")}` };
  const notCompleted = parent.subIssues.filter((issue) => issue.closed && issue.stateReason !== "COMPLETED");
  const firstClose = descendants(parent).flatMap((issue) => issue.firstClosedAt ?? []).sort()[0];
  const newer = parent.comments.filter((comment) => firstClose !== undefined && comment.createdAt > firstClose);
  const reasons = [
    ...(notCompleted.length > 0 ? [`完了以外で閉じた sub-issue がある: ${notCompleted.map((issue) => issue.ref).join(", ")}`] : []),
    ...(newer.length > 0 ? [`配下の issue が最初に閉じた時刻(${firstClose})より新しいコメントがある: ${newer.map((comment) => comment.url).join(", ")}`] : []),
  ];
  if (reasons.length > 0) return { action: "hand over", why: reasons.join("。") };
  return { action: "close", why: `sub-issue が全部、完了で閉じた: ${parent.subIssues.map((issue) => issue.ref).join(", ")}` };
}

/** 深いものから順に判断する。この run で閉じる issue は、祖先の判断では閉じたものと数える。 */
export function planRun(parents: Parent[]): (Decision & { parent: Parent })[] {
  const closing = new Set<string>();
  // 子孫の数は、祖先のほうが必ず多い
  return [...parents].sort((a, b) => descendants(a).length - descendants(b).length).map((parent) => {
    const decision = decide(parent, closing);
    if (decision.action === "close") closing.add(parent.id);
    return { parent, ...decision };
  });
}

/** この run が書いたコメントの印。 */
export const MARKER = "<!-- close-finished-parents -->";

export type Graphql = <T>(query: string, variables: Record<string, string>) => T;

interface Connection<T> {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string };
  nodes: T[];
}
interface IssueNode {
  id: string;
  number: number;
  repository: { nameWithOwner: string };
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  closedAt: string | null;
  labels: { nodes: { name: string }[] };
  subIssuesSummary: { total: number };
  timelineItems: { nodes: { createdAt: string }[] };
}
interface CommentNode {
  url: string;
  createdAt: string;
  body: string;
  author: { __typename: string; login: string } | null;
}

// stateReason は、頼まないと重複を別の理由で返す
const ISSUE_FIELDS = `id number repository { nameWithOwner } state stateReason(enableDuplicate: true) closedAt labels(first: 100) { nodes { name } }
  subIssuesSummary { total } timelineItems(first: 1, itemTypes: CLOSED_EVENT) { nodes { ... on ClosedEvent { createdAt } } }`;
const connection = (field: string, args: string, fields: string) =>
  `${field}(first: 100, after: $after${args}) { totalCount pageInfo { hasNextPage endCursor } nodes { ${fields} } }`;

function readPages<T>(page: (after: Record<string, string>) => Connection<T>): { nodes: T[]; totalCount: number } {
  const nodes: T[] = [];
  let after = {};
  for (;;) {
    const read = page(after);
    nodes.push(...read.nodes);
    if (!read.pageInfo.hasNextPage) return { nodes, totalCount: read.totalCount };
    after = { after: read.pageInfo.endCursor };
  }
}

const refOf = (node: IssueNode) => `${node.repository.nameWithOwner}#${node.number}`;
// 印は人間も引用でき、同じ bot はほかの workflow(macos.yml)のコメントも書くので、両方で見分ける
const isOwn = ({ author, body }: CommentNode) => author?.__typename === "Bot" && author.login === "github-actions" && body.includes(MARKER);

/** 開いていて sub-issue を持つ issue を、子孫とコメントごと読む。 */
export function readParents(graphql: Graphql): { parents: Parent[]; unreadable: string[] } {
  const readCompletely = <T>(id: string, field: string, fields: string, expected?: number): T[] => {
    const query = `query($id: ID!, $after: String) { node(id: $id) { ... on Issue { ${connection(field, "", fields)} } } }`;
    const { nodes, totalCount } = readPages<T>((after) => graphql<{ node: Record<string, Connection<T>> }>(query, { id, ...after }).node[field]!);
    // totalCount は一覧と一緒に、見えない issue を数え落としうる。sub-issue は、親が持つ数(expected)とも比べる
    if (nodes.length !== totalCount || nodes.length !== (expected ?? totalCount)) throw new Error(`${field} を読み切れない(読めた数 ${nodes.length}、一覧の数 ${totalCount}、親が持つ数 ${expected ?? "なし"})`);
    return nodes;
  };
  const toIssue = (node: IssueNode): Issue => ({
    id: node.id,
    number: node.number,
    ref: refOf(node),
    closed: node.state === "CLOSED",
    stateReason: node.stateReason,
    firstClosedAt: node.timelineItems.nodes[0]?.createdAt ?? node.closedAt,
    labels: node.labels.nodes.map((label) => label.name),
    subIssues: node.subIssuesSummary.total === 0 ? [] : readCompletely<IssueNode>(node.id, "subIssues", ISSUE_FIELDS, node.subIssuesSummary.total).map(toIssue),
  });
  const open = readPages<IssueNode>(
    (after) =>
      graphql<{ repository: { issues: Connection<IssueNode> } }>(
        `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) { ${connection("issues", ", states: OPEN", ISSUE_FIELDS)} } }`,
        { owner: "{owner}", name: "{repo}", ...after },
      ).repository.issues,
  ).nodes;
  const parents: Parent[] = [];
  const unreadable: string[] = [];
  for (const node of open.filter((node) => node.subIssuesSummary.total > 0)) {
    try {
      const comments = readCompletely<CommentNode>(node.id, "comments", "url createdAt body author { __typename login }");
      parents.push({ ...toIssue(node), comments: comments.filter((comment) => !isOwn(comment)) });
    } catch (error) {
      unreadable.push(`${refOf(node)}: ${(error as Error).message.replace(/\s+/g, " ")}`);
    }
  }
  return { parents, unreadable };
}

type Gh = (args: string[], input?: string) => string;

/**
 * 計画を GitHub に書く。書き込みが1つでも失敗したら、例外で止まる —— 残した issue の祖先に手を付けない。
 * コメントを先に書く: 途中で止まっても、次の実行は自分のコメントを数えず同じ判断をやり直す。
 */
export function applyPlan(plan: ReturnType<typeof planRun>, gh: Gh): void {
  for (const { parent, action, why } of plan) {
    const number = String(parent.number);
    const comment = (text: string) => gh(["issue", "comment", number, "--body-file", "-"], `${text}\n\n${MARKER}\n`);
    if (action === "close") {
      comment(`配下の issue が全部終わったので閉じる。${why}。\n\n開き直すだけだと、次の日の実行がまた閉じる。残っていることは sub-issue にするか、コメントに書く。`);
      gh(["issue", "close", number, "--reason", "completed"]);
    } else if (action === "hand over") {
      comment(`配下の issue は全部閉じたが、自動では閉じず \`needs-triage\` を付ける。${why}。\n\n残っていることが無ければ人間が閉じる。\`needs-triage\` を外すだけだと、次の日の実行がまた付ける。`);
      const remove = parent.labels.filter((name) => name === "ready-for-agent" || name === "auto-triaged");
      gh(["issue", "edit", number, "--add-label", "needs-triage", ...remove.flatMap((name) => ["--remove-label", name])]);
    }
  }
}

if (process.argv[1] === import.meta.filename) {
  const gh: Gh = (args, input) => {
    const run = spawnSync("gh", args, { input, encoding: "utf8", maxBuffer: Infinity });
    if (run.error) throw run.error;
    if (run.status !== 0) throw new Error(`gh ${args.slice(0, 3).join(" ")}: ${run.stderr.trim()}`);
    return run.stdout;
  };
  // {owner} と {repo} は gh が、GH_REPO か checkout の repo に置き換える
  const graphql: Graphql = (query, variables) =>
    JSON.parse(gh(["api", "graphql", "-f", `query=${query}`, ...Object.entries(variables).flatMap(([name, value]) => ["-F", `${name}=${value}`])])).data;

  const { parents, unreadable } = readParents(graphql);
  const plan = planRun(parents);
  const NAMES = { nothing: "何もしない", "hand over": "人間に渡す", close: "閉じる" };
  for (const { parent, action, why } of plan) console.log(`${NAMES[action]} ${parent.ref}: ${why}`);
  for (const line of unreadable) console.log(`読み切れないので触らない ${line}`);
  if (unreadable.length > 0) process.exitCode = 1;
  if (process.argv.includes("--write")) applyPlan(plan, gh);
}
