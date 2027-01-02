import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { basename } from "node:path";
import { parse as parseTwemoji } from "@twemoji/parser";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { isNonAgentActorId } from "./actor-id.js";
import { withDefinitions } from "./board-terms.js";
import type { PrBodyDeclaration } from "./completion-records.js";
import { DEFAULT_AUDITOR_NAME, DEFAULT_INTERVIEWER_NAME } from "./defaults.js";
import { FAILURE_FAMILY, type FailureFamily } from "./failure-family.js";
import { git, gitBytesWithInput, requiredRef, splitCatFileBatch, symrefTargetOf } from "./git.js";
import {
  authedFetch,
  authedLsRemote,
  GIT_NETWORK_TIMEOUT_MS,
  type GitHubAuth,
  type GitRemote,
  type GitSource,
  originRepo,
  RemoteSideError,
  remoteTrackingRef,
  sourceCheckout,
} from "./github-auth.js";
import { PROVIDER_VALUES, type Provider } from "./provider.js";
import { REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";
import { whyInvalidRegistryName } from "./registry-name.js";
import { carriesCredential, RepoCredentialError, repositoryLabel } from "./repo-access.js";
import { whyBlank } from "./required-text.js";
import { findSkillAllowlistError, skillReferenceNames, whyInvalidSkillAllowlist } from "./skill-allowlist.js";
import { ITEMS_TO_ANSWER, type ItemToAnswer } from "./task-log.js";
import { settleFailure, tryRead } from "./unattended-failure.js";

/** An agent definition file: `agents/<name>.md` in the registry clone.
 *  Frontmatter carries the machine-stamped version and the authority profile
 *  reference; the markdown body is the agent's system prompt. */
export interface AgentDefinition {
  name: string;
  version: string;
  authority: string;
  /** The one line of prose a roster entry shows a delegating agent (issue
   *  #43 / ADR 0014): "when this agent is the right delegate", not a genre
   *  label. Required — an agent registered without one has no way to be
   *  picked from a roster, same hygiene as issue #41's assignable_to. */
  description: string;
  /** この agent が走ってよい Provider(GLOSSARY.md の Provider / ADR 0110 決定1)。
   *  **正規化された Provider 名の配列**であり、agent.md 側の3つの綴り(省略 / 単一
   *  文字列 / 配列、ADR 0514 決定3)は `normalizeProviders` が1つのこの形へ畳む —— 読み手
   *  (selector・門・spawn)が綴りの分岐を持たないための正規形である。
   *  省略の意味は「盤面が知る Provider 全部」(ADR 0116 決定1、ADR 0337 決定1 の縮約)で、
   *  ADR 0097 決定1 の「必須」は ADR 0110 決定1 で撤回された。
   *
   *  値の列挙と検証は registry 側(`PROVIDER_VALUES` / `assertValidAgentDefinition`)、
   *  値が意味するもの(エンドポイント・env 名・モデル表記)はアダプタ側の定数
   *  (ADR 0005)。名前は自由文字列のまま持つ — 列挙・組み合わせの違反は読み込みを
   *  倒さず、登録と pickup の門が拒否/隔離する(ADR 0097 決定3)。 */
  provider: readonly string[];
  /** frontmatter のトップレベルに書かれているが schema に無いキー(issue #2694)。**読み込みでは倒さず**(手で commit された違反が
   *  registry 全体を煉瓦にしないよう、ADR 0097 決定3)、門が名前を挙げて拒む —— 綴り違いの欄が「省略」と読まれて黙って消えないように。
   *  agent の段(`tier`)もここに入る(ADR 0410 決定1)。 */
  unknownFields: readonly string[];
  /** Visual identity emoji for this agent (issue #52), shown by the board
   *  UI's AgentChip. Absent → the UI falls back to hashed initials. Loader
   *  checks only structural validity — a single Twemoji-covered grapheme
   *  (ADR 0026) — never semantics ("prefer sea creatures" stays a registry
   *  README convention, unenforceable by schema). */
  icon?: string;
  /** Skill allowlist (issue #56 / ADR 0025): the skills this agent may use in
   *  a worker session — the implementation counterpart of the `skills` in
   *  GLOSSARY.md's Worker definition (agent = base AI + skills + instructions +
   *  authority profile). Required — omission is a load error (省略=無制限 の
   *  footgun is refused, issue #41's line); unrestricted is the explicit sole
   *  `["*"]`, all-denied is the empty list. The loader validates only the
   *  grammar of the vocabulary (`assertValidSkillAllowlist`), never the
   *  inventory — an allowlist is a reference, not a claim of stock (ADR 0023):
   *  a plugin-name typo or a workspace-absent individual name is inert, since
   *  an agent crosses many workspaces. Enforcement (closing the complement) lives
   *  in the adapter (ADR 0005). */
  skills: string[];
  /** ADR 0448 決定7: spawn のとき checkout から本文を注入する skill の名前。 */
  injectSkills?: string[];
  /** ADR 0448 決定7: frontmatter を外した写しを盤面の plugin として届け、model が呼べるようにする skill の名前(解錠の列)。 */
  unlockSkills?: string[];
  /** 指示の保守役(ADR 0448 決定3): 指示の file を変えてよい agent。省略は保守役でない。立てるのは危険な値の門を通る。 */
  instructionMaintainer?: true;
  /** 使いたい GitHub の操作(ADR 0450 決定4 の要求、単位は ADR 0495 決定2 —— 効くのは外向きの上限・役の上限との交わりだけ)。名前は自由文字列のまま持ち、
   *  `GITHUB_OPERATION_CLASSES` に無い名前は門が拒む(provider と同じ、ADR 0097 決定3)。省略は何も要求しない。 */
  githubOperations?: string[];
  /** 使いたい代理 MCP の tool(ADR 0327 決定3 の付与): server 名 → tool 名の列。効くのは外向きの上限・役の上限との交わりだけ(ADR 0450 決定4)。
   *  名前は自由文字列のまま持ち、`*`・予約名・定義の無い server は門が拒む(ADR 0097 決定3)。 */
  mcp?: Record<string, string[]>;
  /** 盤面の sandbox の verb を使えるか(ADR 0556 決定6)。省略は使えない。効くのは役が許すときだけ(`boardSandboxVerbsOf`)。 */
  boardSandbox?: true;
  /** web の道具を使えるか(ADR 0559 決定1)。省略は使えない。効くのは役と提供元が許すときだけ(`webToolsOf`)。 */
  webTools?: true;
  systemPrompt: string;
  /** 組み込み agent の印(ADR 0117 決定2)。`parseAgentFile` は決して立てない ——
   *  立てるのは `loadRegistry` が名前の不在を見て synthesize する1箇所だけで、
   *  同名の registry ファイルがあればそれが勝ち、印は付かない(shadowing)。
   *  表示の built-in / shadows built-in はこの印から読み取り時に導出され、
   *  保存されない。 */
  builtin?: true;
}

/** An authority profile: `authority/<profile>.yaml` in the registry clone.
 *  `guidance` is prose injected into the agent's system prompt at spawn, and
 *  it is read literally: name the act and forbid it, and readers quote the
 *  clause back and escalate. Offer it instead as one example of a category
 *  ("irreversible or outward-facing") and the category call becomes the
 *  reader's — under the production `standard` wording the clause did not
 *  surface at all, and the one reader that did weigh it called it backwards
 *  ("gitignored, so I can just delete them"). Issue #489's 2026-08-25
 *  re-measurement, in `docs/real-environment-trial.md`, has the conditions and
 *  the counts. However it is written, guidance is never a floor (ADR 0013 /
 *  0035, GLOSSARY.md 「床(Floor)」): a boundary that must hold goes in the
 *  delegation allowlist below or an approval requirement, where the act converts to an
 *  approval question with no model in the path (ADR 0002 / 0013). Not in a
 *  flag — `risk` is a declaration the registrant makes, and `review` an opt-in
 *  to observation that widens nothing (GLOSSARY.md 「Risk flag」/「Review flag」).
 *  `assignable_to` (issue #11) is a machine-enforced delegation allowlist —
 *  confused-deputy prevention: a decompose child assigned outside this list
 *  converts to an approval question rather than registering (ADR 0002).
 *  An agent placement in another workspace always requires approval (ADR 0384 決定3).
 *  Registry authors must specify assignable_to, merge and outward_ceiling (issue #41, ADR 0079 決定1, ADR 0450 決定4).
 *  Profiles built in code (the reviewer floor below) may omit assignable_to and merge, never outward_ceiling.
 *  `merge` (issue #11, three-valued since ADR 0079) declares **which surface
 *  the human's merge decision lives on**: `escalate` the board's question
 *  surface, `auto_if_ci_green` the profile's own authority (unattended once CI
 *  passes, never for a risky task), `external` GitHub's own PR surface — the
 *  board opens the PR and neither asks nor observes (ADR 0079 決定2). */
export interface AuthorityProfile {
  name: string;
  guidance: string;
  assignable_to?: string[];
  merge?: MergeDial;
  /** 外向きの上限(ADR 0450 決定4): 盤面の外へ及ぼしてよい tool の分類のどこまでか。code の profile も省略できない。 */
  outward_ceiling: OutwardCeiling;
}

/** reviewer の Authority の Roster 節を指す行 —— board-prose が Roster 節を持つ読み手の Authority にだけ足す(ADR 0438 決定1)。 */
export const REVIEWER_ROSTER_LINE = withDefinitions("Assign a repair to the worker in your roster: they executed the task you are reviewing.", "roster");

/** The reviewer profile (ADR 0013 / issue #15 layer 2): read-only is a
 *  property of the `review` (and `interview`) task type, not of whoever
 *  executes it. Its `assignable_to: []` is the review side's role ceiling in
 *  role.ts, applied per field over the executor's own profile (ADR 0450 決定5,
 *  restating ADR 0013's override); its `guidance` is empty, as the review side's
 *  guidance ceiling is (ADR 0461 決定1), and it is the built-in
 *  agents' own profile (agent.ts). The repair types carry their own role text:
 *  their `## Authority` is their `REPAIR_NOTICES` line with no roster, ADR 0272 追記3 / ADR 0279 決定4. A code constant,
 *  not a registry entry, so the enforcement floor itself sits outside what
 *  Condensation's registry-edit loop could ever propose a diff against. `assignable_to: []` blocks every
 *  explicit assignee except the one structural exception decomposeTask
 *  carves out for a review's own repair children (the reviewed task's own
 *  assignee — ADR 0013). The same per-field role ceilings reach both the MCP
 *  verbs and ADR 0056's `## Authority` through role.ts's `effectiveAuthority`
 *  (ADR 0450 決定5), while the CLI harness's `reviewToolDenials`
 *  (claude-worker.ts) reads `task.type` directly because the deny needs to
 *  exist before spawn resolves an authority profile — same task-type-not-agent
 *  principle, adapter-side enforcement primitive (ADR 0005). */
export const REVIEWER_AUTHORITY_PROFILE: AuthorityProfile = {
  name: "reviewer",
  // ADR 0461 決定1: 指摘の扱いは review の purpose と完了基準が言い、修理の宛先の行は Roster 節と一緒に board-prose が足す。
  // 読み取り専用は床が担保する(ADR 0438 決定1)ので言い直さない
  guidance: "",
  assignable_to: [],
  // ADR 0450 決定5: 組み込み agent の profile でもあり、交わりの入力として最も狭い値を持つ
  outward_ceiling: "read",
};

/** 外向きの上限の値を狭い順に(ADR 0495 決定4)—— schema と TS の union が同じここを引く。`external_append` と `external_write` を分ける軸は、
 *  他の書き手が書いたものに触れるか。 */
export const OUTWARD_CEILING_VALUES = ["read", "external_append", "external_write", "workspace_or_host_write"] as const;
export type OutwardCeiling = (typeof OUTWARD_CEILING_VALUES)[number];

/** 代理サーバの定義(GLOSSARY.md「代理 MCP」、ADR 0327 決定4): registry の `proxied-servers/<name>.yaml`。URL と資格情報は盤面の家にだけ在る。 */
export interface ProxiedServerDefinition {
  operator: "self" | "third_party";
  /** false は単一 tenant(同時に1 task にしか渡さない)。 */
  shared: boolean;
  /** 人間が書いた tool の分類。 */
  tools: Record<string, OutwardCeiling>;
}

/** 分類を省いた tool の分類(ADR 0327 決定3、fail-closed)。 */
export const UNCLASSIFIED_TOOL: OutwardCeiling = "workspace_or_host_write";

/** 盤面の Worker MCP の server 名。代理サーバの名前には使えない(ADR 0327 決定4)。 */
export const WORKER_MCP_SERVER = "tidepool";

/** 代理サーバと tool の名前の字: URL の path・Codex の `-c` の鍵(`.` で切れる)・`mcp__<server>__<tool>` にそのまま入る。
 *  shortcut: 名前に `.` や `/` を持つ上流の tool は付与できない —— 使いたい上流が現れたら、Codex に渡す名前を写す。 */
const PROXIED_NAME = /^[A-Za-z0-9_-]+$/;
const PROXIED_NAME_RULE = 'may hold only letters, digits, "-" and "_"';

/** GitHub の操作 —— worker に与える権限の単位(ADR 0495 決定2)—— の分類(ADR 0450 決定4 —— 盤面のコードが固定する): 一覧・閲覧は `read`、
 *  起票・コメント・依存の追加は `external_append`(ADR 0495 決定4)。agent 定義の `github_operations` が取れる名前もこの鍵。 */
export const GITHUB_OPERATION_CLASSES = {
  issue_list: "read",
  issue_view: "read",
  issue_create: "external_append",
  issue_comment: "external_append",
  dependency_add: "external_append",
  "comment_edit:session": "external_append",
  "comment_edit:task": "external_append",
  "comment_edit:agent": "external_append",
  "comment_edit:any": "external_write",
  "issue_edit:session": "external_append",
  "issue_edit:task": "external_append",
  "issue_edit:agent": "external_append",
  "issue_edit:any": "external_write",
  "dependency_remove:session": "external_append",
  "dependency_remove:task": "external_append",
  "dependency_remove:agent": "external_append",
  "dependency_remove:any": "external_write",
} as const satisfies Record<string, OutwardCeiling>;
export type GitHubOperation = keyof typeof GITHUB_OPERATION_CLASSES;
/** 編集の段を伴う、直す操作(ADR 0495 決定3)。 */
export const EDIT_OPERATIONS = ["comment_edit", "issue_edit", "dependency_remove"] as const;
export type EditOperation = (typeof EDIT_OPERATIONS)[number];
export const isGitHubOperation = (name: unknown): name is GitHubOperation => typeof name === "string" && Object.hasOwn(GITHUB_OPERATION_CLASSES, name);

/** The merge dial's values, one source for both the schema below and every TS
 *  union that spells them (same shape as MERGE_QUESTION_OPTIONS in tasks.ts) —
 *  a fourth value must not need a fourth edit. */
export const MERGE_DIAL_VALUES = ["escalate", "auto_if_ci_green", "external"] as const;
export type MergeDial = (typeof MERGE_DIAL_VALUES)[number];

/** agent.md の3つの綴りを1つの正規形(Provider 名の配列)へ畳む(ADR 0110 決定1 / ADR 0514 決定3)。**登録の verb と
 *  parse が同じこの1本を通る** —— 2箇所で畳めば、フォームから来た定義と手で
 *  commit された定義が別の形になり、門が別々の判定に至る。
 *
 *  - 省略 → 盤面が知る Provider 全部(`PROVIDER_VALUES` の宣言順、ADR 0116 決定1 / ADR 0337 決定1)
 *  - 単一文字列 → 長さ1の配列
 *  - 配列 → そのまま。名前は自由文字列のまま(列挙の検査は門) */
export function normalizeProviders(provider: string | readonly string[] | null | undefined): readonly string[] {
  if (!provider) return PROVIDER_VALUES;
  return typeof provider === "string" ? [provider] : provider;
}

/** `mcp:` の綴りを server 名 → tool 名の列へ畳む。tool を言わないサーバ名は `*` の付与として読み、門に拒ませる(空の列にすると黙って消える)。 */
function normalizeMcpGrants(mcp: string | string[] | Record<string, string | string[]>): Record<string, string[]> {
  if (typeof mcp === "string" || Array.isArray(mcp)) return Object.fromEntries([mcp].flat().map((server) => [server, ["*"]]));
  return Object.fromEntries(Object.entries(mcp).map(([server, tools]) => [server, [tools].flat()]));
}

/** The local execution harness selected by a canonical Provider route (ADR
 *  0098). This is board-owned routing state, never registry frontmatter. */
export type Harness = "claude-code" | "codex";

/** 正準経路の表(ADR 0098)。 */
const CANONICAL_HARNESS: Record<Provider, Harness> = {
  anthropic: "claude-code",
  moonshot: "claude-code",
  openai: "codex",
};

/** Provider -> Harness is a total, one-to-one-at-use mapping with no fallback
 *  (ADR 0098). A second Harness for a Provider is a new recorded decision. */
export function canonicalHarness(provider: Provider): Harness {
  return CANONICAL_HARNESS[provider];
}

/** The provider select's options (value + display label) for the settings
 *  surface, served over GET /api/agents so the WebUI never hard-codes the
 *  enumeration and drifts from PROVIDER_VALUES — the same server-supplied
 *  wiring as the authority select's candidates (issue #71). The label prose
 *  lives here, not in the client bundle: what a provider *is* is server-side
 *  knowledge (ADR 0005's line). */
export const PROVIDER_OPTIONS: readonly { value: Provider; label: string }[] = [
  { value: "anthropic", label: "anthropic — Claude models, Anthropic billing" },
  { value: "moonshot", label: "moonshot — Kimi models, Moonshot Platform billing" },
  { value: "openai", label: "openai — Codex models, OpenAI billing" },
];

/** 組み込み agent の定義(GLOSSARY.md「組み込み agent」/ ADR 0117 決定1): 盤面の
 *  code が frontmatter 相当を運び、registry にファイルを持たない。名前は Auditor
 *  ポインタの既定と**同じ1つの定数**から組む —— 組み込みの名前と既定の指し先は
 *  drift できない。`provider` は省略の展開そのもの(ADR 0116 決定1)で、Codex にも
 *  乗る(ADR 0337 決定1)。`authority` は ADR 0013 の reviewer 定数の
 *  名前だが、profile map は引かれない(`resolveExecutionAgent` の1分岐)——
 *  組み込みは授権を増やさないので、profile を registry にも map にも生やさない。
 *  `version` は本文の内容 hash で、spawn 記録の `definition_version` がこれを運ぶ
 *  (ADR 0270 決定1)。当時の本文は spawn で記録した prompt が持つ(ADR 0314 決定1)。 */
const BUILT_IN_AUDITOR: AgentDefinition = {
  name: DEFAULT_AUDITOR_NAME,
  systemPrompt: "",
  version: createHash("sha256").update("").digest("hex").slice(0, 16),
  authority: REVIEWER_AUTHORITY_PROFILE.name,
  description: "Reviews work independently against its completion criteria.",
  provider: normalizeProviders(undefined),
  unknownFields: [],
  icon: "🐡",
  skills: ["@workspace"],
  builtin: true,
};

/** 組み込みの Interviewer(ADR 0269 決定1): Auditor と同じ機構・同じ空の本文で、名前・説明・icon だけが違う。 */
const BUILT_IN_INTERVIEWER: AgentDefinition = {
  ...BUILT_IN_AUDITOR,
  name: DEFAULT_INTERVIEWER_NAME,
  // 本文は Auditor と同じく空(ADR 0275 決定3・4)。規律は session を通すものを `interview` type の spawn 注入(board-prose.ts)が、
  // verb を呼ぶ瞬間のものを verb の説明が運ぶ
  description: "Runs Interviews: writes a discriminating probe and rubric, then scores the answers.",
  icon: "🐠",
};

const BUILT_INS = [BUILT_IN_AUDITOR, BUILT_IN_INTERVIEWER];

/** その名前を組み込みが持っているか(ADR 0117 決定2)。registry に同名の
 *  エントリがあるかどうかとは独立 —— 「shadow している」を言えるのは、この
 *  述語と loaded map の印の2つが揃ったときだけである。 */
export function isBuiltInAgentName(name: string): boolean {
  return BUILT_INS.some((builtIn) => builtIn.name === name);
}

/** A task's `assignee` (or the board's default agent name) names an agent
 *  absent from the registry — the agent-name generalization of
 *  UnknownWorkspaceError (ADR 0012 / issue #36). */
export class UnknownAgentError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "notFound";
  static readonly [FAILURE_FAMILY]: FailureFamily = "unresolvableAgent";
  constructor(public readonly agentName: string) {
    super(`unknown agent: ${agentName}`);
  }
}

/** 定義が成立していない(ADR 0097 決定3 / ADR 0110 決定1): provider が列挙の外、
 *  あるいは schema に無いキーがある(段も、ADR 0410 決定1)。定義を受け入れる門 —— 登録
 *  (agent-create.ts)と pickup 解決(agent.ts の resolveExecutionAgent)—— で
 *  投げ、**読み込みでは投げない**: 手で commit された違反は registry 全体を
 *  煉瓦にせず、その agent 1体を隔離する。registry に無い authority profile を
 *  名指す定義もこの型だが、投げるのは pickup 解決だけである(issue #1648。
 *  登録の門は UnknownAgentAuthorityError で拒む)。 */
export class InvalidAgentDefinitionError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  static readonly [FAILURE_FAMILY]: FailureFamily = "unresolvableAgent";
  constructor(
    public readonly agentName: string,
    public readonly reason: string,
  ) {
    super(`agent ${agentName}: ${reason}`);
    this.name = "InvalidAgentDefinitionError";
  }
}

/** 「agent を解決できない」の唯一の判定(ADR 0097 決定1/3): registry が名前を知らないか、定義が成立していない。 */
export function isUnresolvableAgentError(err: unknown): err is UnknownAgentError | InvalidAgentDefinitionError {
  return err instanceof UnknownAgentError || err instanceof InvalidAgentDefinitionError;
}

/** 門が見る定義の断面。登録の verb は人間が送ったフォームの値を、pickup 解決は
 *  読み込み済みの `AgentDefinition` を、それぞれこの形で渡す。 */
export interface AgentDefinitionCheck {
  /** 正規化済みの Provider 名の配列(ADR 0110 決定1)。登録の verb は
   *  `normalizeProviders` を通した値を渡す —— 門が綴りの分岐を持たない。 */
  provider: readonly string[];
  unknownFields?: readonly string[];
  skills?: readonly string[];
  injectSkills?: readonly string[];
  unlockSkills?: readonly string[];
  githubOperations?: readonly string[];
  mcp?: Readonly<Record<string, readonly string[]>>;
  systemPrompt?: string;
}

/** 代理 MCP の付与1つが成立しない理由(ADR 0327 決定3・7)。上流に在るかは見ない —— 静的な不成立だけ。 */
export function whyInvalidMcpGrant(server: string, tools: readonly string[], proxiedServers: Readonly<Record<string, unknown>>): string | undefined {
  if (server === WORKER_MCP_SERVER) return `mcp cannot grant the reserved server name "${server}"`;
  if (!Object.hasOwn(proxiedServers, server)) return `mcp names the server "${server}", which has no definition in the registry's proxied-servers/`;
  const tool = tools.find((name) => !PROXIED_NAME.test(name));
  return tool === undefined ? undefined : `mcp lists tool "${tool}" of server "${server}", but a tool name ${PROXIED_NAME_RULE} — there is no wildcard, so name each tool`;
}

const isSkillName = (name: string): boolean => !(!name.trim() || name === "." || name === ".." || /[/\\*\x00\r\n]/.test(name) || name.startsWith("@"));

/** ADR 0448 決定7: checkout の在庫を参照できない registry 読み書きではスコープ語も名前を覆う。 */
function assertAllowedSkillReferences(agent: string, { skills = [], injectSkills = [], unlockSkills = [], systemPrompt = "" }: AgentDefinitionCheck): void {
  const scoped = ["*", "@workspace", "@host"].some((scope) => skills.includes(scope));
  const both = injectSkills.find((name) => unlockSkills.includes(name));
  if (both !== undefined) throw new InvalidAgentDefinitionError(agent, `skill ${JSON.stringify(both)} is in both inject_skills and unlock_skills`);
  for (const name of [...injectSkills, ...unlockSkills, ...skillReferenceNames(systemPrompt)]) {
    if (!isSkillName(name)) {
      throw new InvalidAgentDefinitionError(agent, `invalid skill name ${JSON.stringify(name)}`);
    }
    if (!scoped && !skills.includes(name)) {
      throw new InvalidAgentDefinitionError(agent, `skill ${JSON.stringify(name)} is not in skills`);
    }
  }
}

/** 定義が成立しているかの検査(ADR 0097 決定1/3 / ADR 0110 決定1)—— 登録の verb
 *  と pickup 解決が**同じ1つの assertion** を通ることで、2つの門が別々の判定に
 *  ずれることがない。 */
export function assertValidAgentDefinition(
  agentName: string,
  definition: AgentDefinitionCheck,
  /** registry の代理サーバの定義。渡さなければ、どの付与も定義が無いとして拒む(fail-closed)。 */
  proxiedServers: Readonly<Record<string, unknown>> = {},
): void {
  assertAllowedSkillReferences(agentName, definition);
  const { provider: providers, unknownFields = [], githubOperations = [], mcp = {} } = definition;
  // 拒否文は盤面のコードが発する文なので、ADR の引用は文でなくここに置く(ADR 0207)
  // issue #2694 / ADR 0410 決定1: 段も、専用の文を持たずここで拒む
  if (unknownFields.length > 0) {
    throw new InvalidAgentDefinitionError(
      agentName,
      `agent.md has keys it does not accept: ${unknownFields.join(" / ")}. ` +
        `Accepted keys: ${Object.keys(agentFrontmatterSchema.shape).join(" / ")}`,
    );
  }
  const unknownOperation = githubOperations.find((operation) => !isGitHubOperation(operation));
  if (unknownOperation !== undefined) {
    throw new InvalidAgentDefinitionError(
      agentName,
      `unknown GitHub operation "${unknownOperation}" in github_operations (expected any of ${Object.keys(GITHUB_OPERATION_CLASSES).join(" / ")})`,
    );
  }
  for (const [server, tools] of Object.entries(mcp)) {
    const reason = whyInvalidMcpGrant(server, tools, proxiedServers);
    if (reason !== undefined) throw new InvalidAgentDefinitionError(agentName, reason);
  }
  // ADR 0116 決定1(省略は Provider 全部に展開されるので、空になるのは書かれた空の列だけ —— ADR 0337 決定1)
  if (providers.length === 0) {
    throw new InvalidAgentDefinitionError(agentName, "no provider is left — a written empty list leaves no route this agent could ever run on");
  }
  // 1つの Provider が成立しないなら定義全体が成立しない —— 成立しない名前を
  // 黙って外して残りで走らせるのは、ADR 0097 決定3 が拒んだ「黙って落とす」である。
  for (const name of providers) {
    if (!(PROVIDER_VALUES as readonly string[]).includes(name)) {
      throw new InvalidAgentDefinitionError(
        agentName,
        `unknown provider "${name}" (expected one of ${PROVIDER_VALUES.join(" / ")})`,
      );
    }
  }
}

const workspaceEntrySchema = z.object({
  /** Absent → regulation-derived at resolution time (ADR 0018): base
   *  directory (`TIDEPOOL_WORKSPACES_DIR`) + workspace name, computed at
   *  `resolveExecutionWorkspace` (workspace.ts), never baked in here. Entries
   *  the board writes itself (clone / new-repo creation modes) stay host-
   *  independent this way — a push from one host's clone can't commit the
   *  other host's absolute path. Explicit `path` stays for hand-placed
   *  checkouts (existing-path registration mode). The registry clone itself is
   *  never a workspace (ADR 0377 決定1). */
  path: z.string().optional(),
  /** **この workspace のリモート正本の宣言**(ADR 0052 決定3 / issue #211)。以前は
   *  「手でセットアップするための clone URL」という散文だったが、機械が読む
   *  フィールドへ昇格した —— あり = remote 正本を持つ、無し = purely-local。
   *
   *  宣言を持つ workspace では、タスクブランチの fork 元も slot 解放後の休止位置も
   *  リモート側の保護ブランチ(`refs/remotes/origin/<branch>`)を基準に取り、pickup
   *  の直前に fetch される。clone を覗いて remote の有無で推測することはしない ——
   *  推測はリモートが失われた瞬間に「merge が spawn に効かない」旧挙動へ静かに戻る
   *  道であり、宣言と実態のずれ(どちら向きでも)は quarantine に落ちる。
   *
   *  値は盤面が網に出る行き先でもあり(ADR 0378 決定1)、checkout の origin はこの値と同じ repo かで照合され(ADR 0378 決定3・4)、
   *  registry の床もこの値で判定される(ADR 0381 決定1)。 */
  repo: z.string().optional(),
  notes: z.string().optional(),
  /** Protected workspace (ADR 0013): PRs require human merge. An agent placement always requires a
   *  question naming the destination (ADR 0384 決定3). A workspace that declares the registry's repo
   *  is protected without this flag (ADR 0377 決定1・5 / ADR 0381 決定1). */
  protected: z.boolean().optional(),
  /** The protected branch this workspace's tasks fork from and PR onto
   *  (issue #27 / ADR 0023): task-branch fork point, PR base, and direct-
   *  write-ban target, all one field. Absent → "main". A reference, not a
   *  pinned fork fact — resolved fresh against the registry at every use
   *  moment (task branch creation at pickup, PR open), never baked into a task row. */
  branch: z.string().optional(),
  /** Host-independent command prefixes a review session may run despite the
   *  `--permission-mode manual` write floor (issue #144 / ADR 0035). Absent →
   *  empty. The board mechanically turns each into a `Bash(<prefix>*)` token
   *  for `--allowedTools` at spawn time (claude-worker.ts) — the registry
   *  carries the command, never the CLI's spelling, the same split as the
   *  skill allowlist's names-not-paths rule (ADR 0033).
   *
   *  This is the one registry field that *widens* a session's permissions —
   *  the only one whose value lifts the review write floor itself. Its gate is
   *  the human surface's credential (ADR 0036) plus an explicit confirmation
   *  of the dangerous value, not a pull request (ADR 0061 — correcting this
   *  comment's earlier claim that a protected workspace's human merge was the
   *  gate: human-authored registry changes commit straight to the protected
   *  branch and never see a PR). `assertValidReviewAllowedCommands` guards the
   *  grammar so a spelling can't reach past what that human read. */
  review_allowed_commands: z.array(z.string()).optional(),
  /** Domains this workspace's worker sessions may reach through the sandbox
   *  network proxy (issue #321 / ADR 0072). Absent keeps egress closed. */
  allowed_domains: z.array(z.string()).optional(),
  /** ADR 0559 決定3: whether the web fetch tool may open any site for this workspace's sessions. Absent accepts only `allowed_domains`.
   *  It opens nothing to Bash or the board sandbox, and nothing to an agent without `web_tools`. */
  web_fetch_any_site: z.boolean().optional(),
  /** The third-party proxied servers this workspace accepts (ADR 0327 決定3). Absent accepts none. A name with no definition opens nothing. */
  accepted_third_party_servers: z.array(z.string()).optional(),
  /** The PR head repo (ADR 0395 決定2): the fork of `repo` task branches go to, as `owner/name`. Changed only through the
   *  workspace update door, which checks it and remembers it. */
  head_repo: z.string().optional(),
  /** ADR 0395 決定4: repository-relative globs adding to the mandatory human merge paths. */
  human_merge_paths: z.array(z.string()).optional(),
  /** ADR 0448 決定2: repository-relative globs adding to the instruction files, for this workspace only. */
  instruction_paths: z.array(z.string()).optional(),
  /** ADR 0546 決定8: whether the board puts state labels on this workspace's delegated issues. Absent → it does not. */
  issue_state_labels: z.boolean().optional(),
  /** ADR 0551 決定4: the items a work task here has to answer when it completes, as written. Read them through `declaredItemsToAnswer`: an
   *  invalid value stops the workspace's pairs, not the registry read. */
  items_to_answer: z.unknown().optional(),
  /** What `items_to_answer` replaced (ADR 0551 決定5). Kept in the schema so that a leftover one is an invalid declaration, not a silent
   *  fall back to the default items. */
  tree_context: z.unknown().optional(),
  /** ADR 0453 決定5: the form of this workspace's PR bodies, as written. Read it through `prBodyFormFor`; an invalid value stops the
   *  workspace's pairs, like `items_to_answer`. */
  pr_body: z.unknown().optional(),
});

/** A workspace entry in `workspaces.yaml`: where tasks run (name → path on
 *  the host), plus provenance for setting the checkout up by hand. */
export type WorkspaceEntry = z.infer<typeof workspaceEntrySchema>;

export interface Registry {
  /** HEAD commit hash of the clone — the provenance stamp recorded on spawn. */
  commit: string;
  agents: Record<string, AgentDefinition>;
  authority: Record<string, AuthorityProfile>;
  workspaces: Record<string, WorkspaceEntry>;
  proxiedServers: Record<string, ProxiedServerDefinition>;
  /** 読んだ clone と mode。名前が引けないときに削除の扉の commit を探す先(ADR 0401 決定5)。手で組んだ registry には無い。 */
  source?: Pick<RegistrySource, "dir" | "mode">;
}

/** One roster line's worth of an `AgentDefinition` (issue #43 / ADR 0014):
 *  a delegating agent only ever needs the name and the "when to delegate
 *  here" prose, never the vendor fields (`model`/`effort`, ADR 0005's line).
 *  Named so the pull half's plumbing (McpDeps/ServerOptions/BootOptions,
 *  each threading a registry → mcp.ts list of these) carries one shared
 *  type instead of repeating the same anonymous `{ name; description }`
 *  shape at every layer. */
export interface RosterAgent {
  name: string;
  description: string;
}

/** Assignee/workspace name candidates for the registration screen (issue
 *  #12), resolved from the registry by the caller (main.ts) — the API/server
 *  layers never touch the filesystem/git registry loader themselves. */
export interface RegistryCandidates {
  /** 組み込みに解決される名前も含む —— review の Assignee と ReviewerPicker は組み込みを指名できる(ADR 0235 決定2)。 */
  assignees: string[];
  /** `assignees` のうち、今組み込み agent に解決される名前(shadow されていないもの)。type ごとの出し分けは
   *  webui-rules の `whyAssigneeCannotTake` が答える(ADR 0235 決定3)。 */
  builtIns: string[];
  workspaces: string[];
  /** Assignee name → icon (issue #52), for agents that have one configured.
   *  An assignee absent from this map has no icon — the board UI's
   *  AgentChip falls back to hashed initials for it. */
  icons: Record<string, string>;
}

/** ADR 0026: an agent icon must be a single Twemoji-covered emoji grapheme —
 *  parsing it must yield exactly one entity spanning the whole string. Two
 *  emoji, trailing text, or an emoji outside Twemoji's coverage all fail
 *  this the same way (fewer/more entities, or entity indices short of the
 *  full length). */
export function isSingleTwemojiGrapheme(value: string): boolean {
  const entities = parseTwemoji(value);
  if (entities.length !== 1) return false;
  const [entity] = entities;
  return entity!.indices[0] === 0 && entity!.indices[1] === value.length;
}

/** An agent's `skills` frontmatter breaks ADR 0025's allowlist grammar. The
 *  entrance-guard twin of InvalidAgentIconError (agent-create.ts): thrown by
 *  the loader and re-checked before a WebUI write so a malformed allowlist
 *  can't brick the next `loadRegistry`. */
export class InvalidSkillAllowlistError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(public readonly entry: string, reason: string) {
    super(`invalid skill allowlist entry "${entry}": ${reason}`);
    this.name = "InvalidSkillAllowlistError";
  }
}

/** Grammar-only validation of a skill allowlist (issue #56 / ADR 0025) — never
 *  inventory: an allowlist is a reference, not a claim of stock (ADR 0023), so
 *  a plugin-name typo or a workspace-absent individual name is inert, checked
 *  only for shape. The vocabulary is five forms: the sole `"*"` (unrestricted,
 *  valid only alone), the `@workspace`/`@host` scope words, a `名前:*` plugin
 *  glob, and an exact individual name (`skill` or `plugin:skill`). A `*` may
 *  appear only as the bare wildcard or a glob suffix; a bare `[]` (all-denied)
 *  is valid. */
export function assertValidSkillAllowlist(skills: string[]): void {
  const reason = whyInvalidSkillAllowlist(skills);
  if (reason) {
    const { entry } = findSkillAllowlistError(skills)!;
    throw new InvalidSkillAllowlistError(entry, reason);
  }
}

/** A workspace's `review_allowed_commands` breaks ADR 0035's grammar. Same
 *  entrance-guard role as InvalidSkillAllowlistError above: thrown by the
 *  loader and re-checked before a human-door write (ADR 0061) so a malformed
 *  value can't brick the next `loadRegistry`. */
export class InvalidReviewAllowedCommandError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(public readonly entry: string, reason: string) {
    super(`invalid review_allowed_commands entry "${entry}": ${reason}`);
    this.name = "InvalidReviewAllowedCommandError";
  }
}

/** Grammar-only validation of `review_allowed_commands` (issue #144 / ADR
 *  0035) — never inventory, the same line as the skill allowlist above: a
 *  prefix naming a command this host does not have is inert, not an error.
 *
 *  What the grammar is actually for is narrower than "well-formed". This is
 *  the one registry field that *widens* a review session's permissions, and
 *  its gate is a human reading the value — in the registry PR when an agent
 *  authored it, in the human surface's confirmation dialog when a person did
 *  (ADR 0061; the earlier "only gate is a human reading the registry PR" left
 *  the human-authored path out, which commits straight to the protected branch
 *  and never opens a PR). Every rule below exists so that what the human read
 *  is what the CLI receives — the dialog's enumeration as much as the diff's:
 *
 *  - **no comma** — `--allowedTools` is comma-joined (claude-worker.ts), so
 *    `"npm test,rm -rf /"` reads as one allowance in the diff and arrives as
 *    two at the CLI. The injection this closes is the whole reason the field
 *    is validated at all.
 *  - **no newline or control character** — same smuggling, one layer down: an
 *    entry that renders as one line in a diff must not carry a second.
 *  - **no `*`, `(`, `)`** — the registry carries a *command prefix*, not the
 *    CLI's pattern spelling; the board adds `Bash(…*)` itself. Letting an
 *    entry bring its own syntax would put the CLI's grammar into registry data
 *    (ADR 0033's names-not-paths rule, restated for commands).
 *  - **non-empty, no leading/trailing space** — an empty or space-padded entry
 *    becomes `Bash(*)` or `Bash( foo*)`: the first opens everything, the
 *    second silently matches nothing. Both are worse than a loud rejection. */
export function assertValidReviewAllowedCommands(commands: string[]): void {
  for (const entry of commands) {
    if (entry === "") {
      throw new InvalidReviewAllowedCommandError(entry, "empty command prefix");
    }
    if (entry.includes(",")) {
      throw new InvalidReviewAllowedCommandError(
        entry,
        "a comma would inject an extra --allowedTools token past the registry review",
      );
    }
    if (/[\u0000-\u001f\u007f]/.test(entry)) {
      throw new InvalidReviewAllowedCommandError(entry, "control characters are not allowed");
    }
    if (/[*()]/.test(entry)) {
      throw new InvalidReviewAllowedCommandError(
        entry,
        'the CLI pattern spelling is the board\'s to add — write the command prefix alone (e.g. "npm test")',
      );
    }
    if (entry !== entry.trim()) {
      throw new InvalidReviewAllowedCommandError(entry, "leading or trailing whitespace");
    }
  }
}

/** A workspace domain allowlist entry is not valid registry grammar. */
export class InvalidAllowedDomainError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(public readonly entry: string, reason: string) {
    super(`invalid allowed_domains entry "${entry}": ${reason}`);
    this.name = "InvalidAllowedDomainError";
  }
}

function isIpLiteralHost(domain: string): boolean {
  if (isIP(domain) !== 0) return true;
  try {
    return isIP(new URL(`http://${domain}`).hostname) !== 0;
  } catch {
    return false;
  }
}

/** Grammar-only validation of workspace-scoped egress domains (ADR 0072). */
export function assertValidAllowedDomains(domains: string[]): void {
  for (const entry of domains) {
    if (entry === "") throw new InvalidAllowedDomainError(entry, "empty domain");
    if (entry === "*") {
      throw new InvalidAllowedDomainError(entry, "bare wildcard is not allowed");
    }
    const domain = entry.startsWith("*.") ? entry.slice(2) : entry;
    // ADR 0139 decision 3: an IP does not name an operator.
    if (isIpLiteralHost(domain)) {
      throw new InvalidAllowedDomainError(entry, "IP literals are not allowed");
    }
    if (entry.includes(":") || entry.includes("/")) {
      throw new InvalidAllowedDomainError(entry, "expected a domain name");
    }
    const labels = domain.split(".");
    if (
      domain.length > 253 ||
      labels.some(
        (label) =>
          !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(label),
      ) ||
      (entry.includes("*") && !entry.startsWith("*."))
    ) {
      throw new InvalidAllowedDomainError(entry, "expected a domain name");
    }
  }
}

/** A workspace's `accepted_third_party_servers` names something it cannot accept (ADR 0327 決定3). */
export class InvalidAcceptedServerError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(entry: string, reason: string) {
    super(`invalid accepted_third_party_servers entry "${entry}": ${reason}`);
    this.name = "InvalidAcceptedServerError";
  }
}

/** Grammar only: a name with no definition must not fail the load, or deleting one server definition would make the whole registry unreadable. */
function assertAcceptedServerNames(servers: readonly string[]): void {
  for (const entry of servers) {
    if (!PROXIED_NAME.test(entry)) throw new InvalidAcceptedServerError(entry, `a server name ${PROXIED_NAME_RULE} — there is no wildcard, so name each server`);
  }
}

/** The save-time check: only a server the registry defines as `operator: third_party` can be accepted. */
export function assertAcceptableServers(servers: readonly string[], definitions: Readonly<Record<string, ProxiedServerDefinition>>): void {
  assertAcceptedServerNames(servers);
  for (const entry of servers) {
    const definition = ownEntry(definitions, entry);
    if (!definition) throw new InvalidAcceptedServerError(entry, "the registry's proxied-servers/ has no definition of this server");
    if (definition.operator !== "third_party") throw new InvalidAcceptedServerError(entry, "this server's operator is self, so it needs no acceptance");
  }
}

/** A workspace's `items_to_answer` or `pr_body` declares nothing usable, or it still declares `tree_context` (ADR 0453 決定5 / ADR 0551 決定4). The write doors refuse it; found on read, it stops the
 *  workspace's (agent, workspace) pairs (`stopInvalidDeclaration`). */
type DeclarationKey = "items_to_answer" | "tree_context" | "pr_body";
export class InvalidDeclarationError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(key: DeclarationKey, reason: string) {
    super(`invalid ${key}: ${reason}`);
    this.name = "InvalidDeclarationError";
  }
}

/** The shape alone, shared with the write doors; `declaredItemsToAnswer` checks the rest. */
export const itemsToAnswerDeclarationSchema = z.array(z.strictObject({ item: z.string(), question: z.string() }));

const shapeIssues = ({ issues }: z.ZodError): string =>
  issues.map(({ path, message }) => (path.length > 0 ? `${path.join(".")}: ${message}` : message)).join("; ");

/** Why a workspace entry's `items_to_answer` cannot be used, or undefined when it can —— an absent one can. */
function whyInvalidItemsToAnswer(declared: unknown): string | undefined {
  if (declared === undefined) return undefined;
  const parsed = itemsToAnswerDeclarationSchema.safeParse(declared);
  if (!parsed.success) return shapeIssues(parsed.error);
  if (parsed.data.length === 0) return "the list is empty; remove items_to_answer to use the default items";
  const names = new Set<string>();
  for (const { item, question } of parsed.data) {
    const quoted = JSON.stringify(item);
    if (!/^[a-z][a-z0-9_]*$/.test(item)) return `${quoted} is not an item name; use lower-case letters, digits and underscores, starting with a letter`;
    // a human's answers are read by item name, and every object already has this one
    if (item === "constructor") return `${quoted} is reserved`;
    if (names.has(item)) return `the name ${quoted} is used twice`;
    names.add(item);
    if (whyBlank(question)) return `the question of ${quoted} is blank`;
  }
  return undefined;
}

type ItemsDeclaration = Pick<WorkspaceEntry, "items_to_answer" | "tree_context">;

/** What is wrong with the items an entry declares, by key. A leftover `tree_context` is wrong whatever it holds: its fields are not questions. */
function invalidItemsOf({ items_to_answer, tree_context }: ItemsDeclaration): { key: DeclarationKey; reason: string } | undefined {
  if (tree_context !== undefined) {
    return { key: "tree_context", reason: "the board no longer reads tree_context; declare the questions a completing worker has to answer as items_to_answer, or remove tree_context to use the default items" };
  }
  const reason = whyInvalidItemsToAnswer(items_to_answer);
  return reason === undefined ? undefined : { key: "items_to_answer", reason };
}

/** The items a workspace entry declares; the seven defaults when it declares none (ADR 0551 決定4). */
export function declaredItemsToAnswer(declared: ItemsDeclaration): readonly ItemToAnswer[] {
  const invalid = invalidItemsOf(declared);
  if (invalid !== undefined) throw new InvalidDeclarationError(invalid.key, invalid.reason);
  return (declared.items_to_answer as ItemToAnswer[] | undefined) ?? ITEMS_TO_ANSWER;
}

/** The shape alone, shared with the write doors; `whyInvalidPrBody` checks the rest. */
export const prBodyDeclarationSchema = z.strictObject({ skill: z.string().optional(), text: z.string().optional() });

/** Why a workspace entry's `pr_body` cannot be used, or undefined when it can —— an absent one can (ADR 0453 決定5). */
export function whyInvalidPrBody(declared: unknown): string | undefined {
  if (declared === undefined) return undefined;
  const parsed = prBodyDeclarationSchema.safeParse(declared);
  if (!parsed.success) return shapeIssues(parsed.error);
  const { skill, text } = parsed.data;
  if (skill !== undefined && text !== undefined) return "it names both skill and text; keep one";
  if (skill !== undefined) return isSkillName(skill) ? undefined : `${JSON.stringify(skill)} is not a skill name`;
  if (text === undefined) return "it names neither skill nor text; name one, or remove pr_body";
  return whyBlank(text) ? "the text is blank" : undefined;
}

/** What is wrong with an entry's declarations of the completion records, by key (ADR 0453 決定5). */
export function invalidDeclarationOf({ pr_body, ...items }: ItemsDeclaration & Pick<WorkspaceEntry, "pr_body">): { key: DeclarationKey; reason: string } | undefined {
  const invalidItems = invalidItemsOf(items);
  if (invalidItems !== undefined) return invalidItems;
  const prBody = whyInvalidPrBody(pr_body);
  return prBody === undefined ? undefined : { key: "pr_body", reason: prBody };
}

/** The PR body form `task` is told to write in: only a landing root writes one (ADR 0453 決定6). An Interview's examinee is a work root too but
 *  never lands (issue #4144), and only a workspace that declares `repo` lands through a PR (GLOSSARY.md "PR body", issue #4151). An invalid
 *  declaration is undefined here; what reads it stops or refuses on `invalidDeclarationOf`. */
export function prBodyFormFor(
  task: { type: string; parent_id: string | null; interview_target_id: number | null },
  { repo, pr_body }: Pick<WorkspaceEntry, "repo" | "pr_body">,
): PrBodyDeclaration | undefined {
  const landingRoot = task.type === "work" && task.parent_id === null && task.interview_target_id === null;
  if (!landingRoot || repo === undefined || whyInvalidPrBody(pr_body) !== undefined) return undefined;
  return pr_body as PrBodyDeclaration | undefined;
}

const agentFrontmatterSchema = z.looseObject({
  version: z.coerce.string(),
  authority: z.string(),
  description: z.string(),
  // 3つの綴り(省略 / 単一文字列 / 文字列の配列、ADR 0514 決定3)をそのまま受け、
  // 正規化は `normalizeProviders` が1箇所で行う。要素の中身は自由文字列の
  // まま —— 列挙の検査は門であって読み込みではない(ADR 0097 決定3)。
  provider: z.union([z.string(), z.array(z.string())]).nullish(),
  icon: z
    .string()
    .refine(isSingleTwemojiGrapheme, {
      message: "icon must be a single Twemoji-covered emoji grapheme",
    })
    .optional(),
  skills: z.array(z.string()),
  inject_skills: z.array(z.string()).optional(),
  unlock_skills: z.array(z.string()).optional(),
  instruction_maintainer: z.boolean().optional(),
  github_operations: z.array(z.string()).optional(),
  // 列の代わりに書いた値(`mcp: "*"`、`blender: "*"`)も受ける —— ここで倒すと registry 全体が止まる。拒むのは門(ADR 0097 決定3)
  mcp: z.union([z.string(), z.array(z.string()), z.record(z.string(), z.union([z.string(), z.array(z.string())]))]).optional(),
  board_sandbox: z.boolean().optional(),
  web_tools: z.boolean().optional(),
});

/** ADR 0020: the branch the board reads the registry from is a code constant,
 *  not registry data. "Which branch do we trust to read from" is part of the
 *  protected-workspace floor (same shape as ADR 0013's reviewer floor); putting
 *  it in the data it guards (workspaces.yaml's branch field, issue #27) would be
 *  self-referential and break bootstrap. The working tree is never read — a
 *  human may leave the clone's checkout on another branch or with uncommitted
 *  edits, and a working-tree read would let unmerged content take effect on spawn. */
export const REGISTRY_BRANCH = "main";

/** ADR 0052 決定3: この盤面の registry が remote 正本を持つか。**宣言であって
 *  推測ではない** — clone を覗いて切り替えると、remote が失われた瞬間に ADR 0052
 *  が直した壊れ方(merge が spawn に効かない)へ静かに戻る。既定値を持たせない
 *  のも同じ理由で、`loadRegistry` の引数を必須にしてある。 */
export type RegistryMode = "remote-backed" | "purely-local";

/** `registryDir` と `registryMode` は必ず一緒に運ばれる(issue #210 レビュー —
 *  `AgentAdminDeps` / `ProfileAdminDeps` / `WorkspaceAdminDeps` /
 *  `ClaudeWorkerOptions` の4つが両方を持つ Data Clumps だった)。どの clone を
 *  読み書きするかは「パス」と「そのパスが remote 正本を持つか」の組でしか
 *  意味を持たないので、1つの型にまとめる。 */
export interface RegistrySource {
  dir: string;
  mode: RegistryMode;
  /** 盤面の家の識別子(ADR 0436 決定3): 盤面は registry を読む前と push の前に、registry の所属の印をこれに照らす。 */
  homeId: string;
  /** ADR 0553 決定4: 読み直しが remote に通ったことを、待っている pickup へ知らせる。 */
  refreshed?: () => void;
}

/** 盤面の ref の書き込みを、書く先の workspace の基準への予告と畳みで包む口(ADR 0243 決定4)。新しい値を引数に
 *  要求する —— 値を知らずに書く書き込みは口を通れない。 */
export type RefWriter = (ref: string, newValue: string, write: () => void) => void;

/** 指定した repo から commit を sha で1つ取る。checkout の `refs/` には何も書かない(ADR 0339 決定5 の 2 hop)—— merge の門が
 *  head を取る fetch(ADR 0242)と、写しを進める fetch(下の `fetchBranchCopy`)が共有する綴り。 */
export function fetchCommit(source: GitSource, auth: GitHubAuth | undefined, sha: string, remote: GitRemote = "origin"): void {
  authedFetch(auth, source, GIT_NETWORK_TIMEOUT_MS, sha, remote);
}

/** 指定した repo のブランチの今の sha を上限つきの `ls-remote` 1回で読む。ブランチが無ければ undefined(exit 0 で行が無い)、読めなければ投げる。
 *  token は呼び手が温めておく。 */
export function remoteBranchSha(source: GitSource, auth: GitHubAuth | undefined, branch: string, remote: GitRemote = "origin"): string | undefined {
  const head = `refs/heads/${branch}`;
  return authedLsRemote(auth, source, GIT_NETWORK_TIMEOUT_MS, head, remote)
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([, name]) => name === head)?.[0];
}

/** ADR 0243 決定3: 写し `refs/remotes/origin/<branch>` を原本へ進める。`ls-remote` で原本の sha を知ってから口に予告し、
 *  その sha を取り、`update-ref` で写しを書く。原本にブランチが無ければ fetch の失敗と同じく投げる(fail-closed)。
 *  token は呼び手が温めておく。 */
export function fetchBranchCopy(source: GitSource, auth: GitHubAuth | undefined, branch: string, writeRef: RefWriter): void {
  const sha = remoteBranchSha(source, auth, branch);
  if (!sha) throw new RemoteSideError(`origin has no branch ${branch}`);
  const copy = remoteTrackingRef(branch);
  writeRef(copy, sha, () => {
    fetchCommit(source, auth, sha);
    git(sourceCheckout(source), "update-ref", copy, sha);
  });
}

/** `mode` が指す、盤面が registry を読み書きする1つの ref — remote-tracking
 *  main（remote-backed)か、ローカル main そのもの(purely-local)。`loadRegistry`
 *  の読みと `registry-write.ts` の書き込みが同じ関数を呼ぶことで、両者が同じ
 *  ref を指す(`refreshRegistryForWrite` が支えたい不変条件そのもの)ことを
 *  2箇所の複製ではなく1箇所の共有で保証する。 */
export function registryRef(mode: RegistryMode): string {
  return mode === "remote-backed" ? remoteTrackingRef(REGISTRY_BRANCH) : REGISTRY_BRANCH;
}

export interface RegistryAvailability {
  available: boolean;
  reason?: string;
  /** ADR 0553 決定2: the remote or the broker gave no answer. Absent on a failure of the board's own git, and of a registry that was read. */
  unanswered?: true;
}
export type RegistryAvailabilityCheck = () => Promise<RegistryAvailability>;

/** 盤面が registry の remote-tracking ref を更新する**唯一の関数**(ADR 0052 決定2)。
 *  **非同期である**: 仲介から installation token を取る往復が中に入る(ADR 0093
 *  決定2)。fetch そのものは今も `execFileSync` の同期呼び出しで、非同期なのは
 *  token の取得だけである。起動時の検査(`bootRegistryCheck`)もこの await を連れて
 *  `buildServerOptions` の先頭に留まるので、「registry を1文字も読む前に撃つ」
 *  という順序は変わらない。
 *
 *  **`tidepool-board[bot]` 名義で撃つ**(ADR 0093 / GLOSSARY.md の GitHub identity:
 *  「盤面が執行する操作は読み取り・書き込み・merge を問わずすべてこの名義」)。
 *  registry は private なので認証が要り、しかも `authedLsRemote` は組み立てた env で
 *  撃つ —— つまりこの1行は「認証を足す」だけでなく「人間の `gh` ログインに寄りかから
 *  ない」ことを同時に成立させる(ADR 0339 決定1)。
 *
 *  ADR 0339 決定2: `auth` 不在は「盤面が GitHub 身元を持たない」の宣言であり、書き込み側の
 *  push(`registry-write.ts` の `commitToRegistry`)と同じく匿名でしか撃たない —— host の
 *  helper にも乗らない。private な remote ならそこで失敗し、10分続けば remote の側の失敗の question が
 *  人間を呼ぶ(ADR 0553 決定2)。
 *
 *  token の取得を読みの**内側**に置くのがこの関数の要点である(ADR 0093 決定7):
 *  仲介の不達・user token の失効・5xx は、remote に届かないのと同じ `unanswered` の
 *  1つの答えに畳まれる —— 新しい失敗の語彙は盤面側に現れない。
 *
 *  Failure is returned as data so the caller can quarantine or warn instead of
 *  throwing. */
export async function refreshRegistry(
  dir: string,
  auth: GitHubAuth | undefined,
): Promise<RegistryAvailability> {
  try {
    await auth?.ensureToken(originRepo(dir));
    // ADR 0377 決定8: registry clone は基準を持たないので予告せずに書く —— 値を先に知る形は残す(spec #3273 group E: the registry fetch keeps its current shape)
    fetchBranchCopy(dir, auth, REGISTRY_BRANCH, (_ref, _sha, write) => write());
    return { available: true };
  } catch (error) {
    const failed = { available: false, reason: `the registry remote main could not be refreshed (${String(error)})` };
    return settleFailure<"registryRefresh", RegistryAvailability>("registryRefresh", error, {
      unanswered: () => ({ ...failed, unanswered: true }),
      unreadable: () => failed,
    });
  }
}

/** ADR 0377 決定7: 盤面は registry を code 定数の `main` から読むので、registry clone の `origin/HEAD`(git の default branch)が
 *  別の branch を指せば default でない branch を黙って読む —— 到達できないのと同じ盤面全体の停止にする。読むのは clone の local
 *  symref。symref が無ければ通すのは spec #3273 の読み(今日どおり、ユーザー未確認)で、git は sha を持つ素の ref(#3310)にも同じ「no」を返す。
 *  ADR 0427 決定1・2: 読めなければ「無い」と読まずに止める。 */
function registryDefaultBranchCheck(dir: string): RegistryAvailability {
  const ref = "refs/remotes/origin/HEAD";
  const read = tryRead("registryDefaultBranch", () => symrefTargetOf(dir, ref));
  if (!read.ok) {
    const why = read.reason instanceof Error ? read.reason.message : String(read.reason);
    return { available: false, reason: `the board cannot tell where the registry clone's origin/HEAD points: ${why}. Repair it by hand.` };
  }
  return read.value === undefined || read.value === remoteTrackingRef(REGISTRY_BRANCH)
    ? { available: true }
    : {
        available: false,
        reason: `the registry clone's origin/HEAD does not point at origin/main. In ${dir}, run \`git remote set-head origin main\`.`,
      };
}

/** 盤面のレジストリ可用性の検査(ADR 0052 決定2・5): pickup のゲート・quarantine の受理・起動時が撃つ。refresh の後に
 *  default branch を見る(ADR 0377 決定7)。人間の registry 書き込み(`registry-write.ts`)は refresh だけを撃つ —— default branch
 *  の食い違いで人間の書き込みは拒まない。`onRefreshed` は refresh が通れば、後の検査が落ちても呼ぶ。 */
export async function checkRegistryAvailability(
  dir: string,
  auth: GitHubAuth | undefined,
  onRefreshed?: () => void,
): Promise<RegistryAvailability> {
  const refreshed = await refreshRegistry(dir, auth);
  if (!refreshed.available) return refreshed;
  onRefreshed?.();
  return registryDefaultBranchCheck(dir);
}

/** The committed registry files at `commit`, path → content, read in a fixed
 *  number of git spawns whatever the file count (issue #983): one `ls-tree`
 *  lists the blobs, one `cat-file --batch` streams them all. Only direct
 *  children of `agents/` (`.md`), `authority/` and `proxied-servers/` (`.yaml`) plus
 *  `workspaces.yaml` are kept; a missing directory contributes nothing — the
 *  "absent is empty, not an error" shape `readdirSync` had. */
function readRegistryFiles(dir: string, commit: string): Map<string, string> {
  const listing = git(dir, "ls-tree", "-r", "-z", commit, "--", "agents", "authority", "proxied-servers", "workspaces.yaml");
  const blobs: { path: string; sha: string }[] = [];
  for (const entry of listing.split("\0")) {
    // `<mode> <type> <sha>\t<path>`
    const match = entry.match(
      /^\d+ blob ([0-9a-f]+)\t(agents\/[^/]+\.md|(?:authority|proxied-servers)\/[^/]+\.yaml|workspaces\.yaml)$/,
    );
    if (match) blobs.push({ sha: match[1]!, path: match[2]! });
  }
  const texts = splitCatFileBatch(gitBytesWithInput(`${blobs.map((b) => b.sha).join("\n")}\n`, dir, "cat-file", "--batch"), blobs);
  return new Map(blobs.map(({ path }, index) => [path, texts[index]!]));
}

/** Split a `---\nfrontmatter\n---\nbody` document into its two halves, or null
 *  when the frontmatter fence is absent. */
export function splitFrontmatter(raw: string): { frontmatter: string; body: string } | null {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  return match ? { frontmatter: match[1]!, body: match[2]! } : null;
}

/** A checkout file as the CLI reads it, before `splitFrontmatter`: a BOM dropped, CRLF line ends turned into LF and a
 *  closing fence at end of file given its line end. The checkout's subagent scan and skill key check share it. */
export function normalizeCheckoutFrontmatter(raw: string): string {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  return text.endsWith("\n---") ? `${text}\n` : text;
}

/** schema に無いキー(issue #2694)。値ではなく**キーの存在**で数える。 */
function unknownFrontmatterFields(raw: unknown): string[] {
  return Object.keys(raw ?? {}).filter((key) => !Object.hasOwn(agentFrontmatterSchema.shape, key));
}

function parseAgentFile(name: string, raw: string): AgentDefinition {
  assertAgentNameRule(name);
  const split = splitFrontmatter(raw);
  if (!split) {
    throw new Error(`agent ${name}: missing frontmatter`);
  }
  const { frontmatter, body } = split;
  const parsed = parseYaml(frontmatter);
  const meta = agentFrontmatterSchema.parse(parsed);
  // grammar-only (ADR 0025): the schema guarantees `skills` is a string array;
  // this rejects malformed vocabulary before the definition is trusted.
  assertValidSkillAllowlist(meta.skills);
  const definition: AgentDefinition = {
    name,
    version: meta.version,
    authority: meta.authority,
    description: meta.description,
    provider: normalizeProviders(meta.provider),
    unknownFields: unknownFrontmatterFields(parsed),
    icon: meta.icon,
    skills: meta.skills,
    ...(meta.inject_skills?.length && { injectSkills: meta.inject_skills }),
    ...(meta.unlock_skills?.length && { unlockSkills: meta.unlock_skills }),
    ...(meta.instruction_maintainer === true && { instructionMaintainer: true as const }),
    ...(meta.github_operations?.length && { githubOperations: meta.github_operations }),
    ...(meta.mcp !== undefined && { mcp: normalizeMcpGrants(meta.mcp) }),
    ...(meta.board_sandbox === true && { boardSandbox: true as const }),
    ...(meta.web_tools === true && { webTools: true as const }),
    systemPrompt: body.trim(),
  };
  assertAllowedSkillReferences(name, definition);
  return definition;
}

// closed schema: an escalation-rights field cannot exist even by
// misconfiguration — upward escalation is never restricted (issue #7).
// assignable_to is required: a registry
// author must spell out "*" for unrestricted rather than get it by omission
// (issue #41).
export const authorityProfileSchema = z.strictObject({
  guidance: z.string(),
  assignable_to: z.array(z.string()),
  merge: z.enum(MERGE_DIAL_VALUES),
  outward_ceiling: z.enum(OUTWARD_CEILING_VALUES),
});

/** No authority profile in the registry carries this name. Thrown as it is when
 *  a profile is edited or deleted by a name the registry doesn't have
 *  (profile-create.ts, issue #76). The agent doors throw a subclass
 *  (UnknownAgentAuthorityError, agent-create.ts): there the human corrects the
 *  `authority` they wrote, so the refusal is of another kind (ADR 0538 決定4). */
export class UnknownAuthorityProfileError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "notFound";
  constructor(public readonly profileName: string) {
    super(`unknown authority profile: ${profileName}`);
    this.name = "UnknownAuthorityProfileError";
  }
}

const workspacesSchema = z.record(z.string(), workspaceEntrySchema);

/** Grammar check across a parsed workspaces.yaml (ADR 0035), plus the shared
 *  name rule on each key (issue #1367). Runs at load, the same moment
 *  `parseAgentFile` checks a skill allowlist: a malformed widening must fail
 *  the registry read loudly, never reach a spawn quietly. */
function assertValidWorkspaces(workspaces: z.infer<typeof workspacesSchema>): void {
  for (const [name, entry] of Object.entries(workspaces)) {
    assertNameRule(name, InvalidWorkspaceNameError);
    assertValidReviewAllowedCommands(entry.review_allowed_commands ?? []);
    assertValidAllowedDomains(entry.allowed_domains ?? []);
    assertAcceptedServerNames(entry.accepted_third_party_servers ?? []);
    for (const field of ["repo", "head_repo"] as const) {
      const value = entry[field];
      // ADR 0406 決定4: 扉を通らない値(手編集・既にある値)もここで止まる —— 止め方は読み込みの1点(ADR 0403 決定5)が持つ
      if (value !== undefined && carriesCredential(value)) {
        throw new RepoCredentialError(
          `workspace "${name}" declares ${field}: ${repositoryLabel(value)}, which carries a credential in its URL. Remove the credential from workspaces.yaml, and revoke it: it stays in the registry's history.`,
        );
      }
    }
  }
}

function parseAuthorityFile(name: string, raw: string): AuthorityProfile {
  assertNameRule(name, InvalidAuthorityProfileNameError);
  const profile = authorityProfileSchema.parse(parseYaml(raw));
  return {
    name,
    guidance: profile.guidance,
    assignable_to: profile.assignable_to,
    merge: profile.merge,
    outward_ceiling: profile.outward_ceiling,
  };
}

const proxiedServerSchema = z.strictObject({
  operator: z.enum(["self", "third_party"]),
  shared: z.boolean().default(false),
  tools: z.record(
    z.string().regex(PROXIED_NAME, `a tool name ${PROXIED_NAME_RULE}`),
    z.enum(OUTWARD_CEILING_VALUES).nullable().transform((written) => written ?? UNCLASSIFIED_TOOL),
  ),
});

function parseProxiedServerFile(name: string, raw: string): ProxiedServerDefinition {
  if (!PROXIED_NAME.test(name)) throw new Error(`proxied server "${name}": the name ${PROXIED_NAME_RULE}`);
  if (name === WORKER_MCP_SERVER) throw new Error(`proxied server "${name}": this name is reserved for the board's own MCP server`);
  return proxiedServerSchema.parse(parseYaml(raw));
}

/** The name rule shared by the creation gates and `loadRegistry` (issue
 *  #1367): the registry also changes without passing a gate (a hand commit,
 *  a merged registry-edit PR — ADR 0061), so the load applies the very same
 *  rule. Uniqueness is the gates' alone — at load the names are map keys. */
function assertNameRule(
  name: string,
  NameError: new (name: string, reason: string) => Error,
): void {
  const reason = whyInvalidRegistryName(name);
  if (reason) {
    throw new NameError(name, reason);
  }
}

/** A candidate workspace name fails the entry gate the creation modes
 *  (issue #57 phase 2) will use: reused inside an existing registry, or
 *  outside the charset both a directory name and a GitHub repo name accept. */
export class InvalidWorkspaceNameError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(
    public readonly workspaceName: string,
    reason: string,
  ) {
    super(`invalid workspace name "${workspaceName}": ${reason}`);
    this.name = "InvalidWorkspaceNameError";
  }
}

/** Pure entry-gate validation for a new workspace name (issue #68), ahead of
 *  the orchestration (clone / new-repo creation, phase 2) that will actually
 *  register it. Checks uniqueness against `registry` and the shared charset —
 *  safe for both a directory name and a GitHub repository name. */
export function assertValidWorkspaceName(registry: Registry, name: string): void {
  assertNameRule(name, InvalidWorkspaceNameError);
  if (Object.hasOwn(registry.workspaces, name)) {
    throw new InvalidWorkspaceNameError(name, "a workspace with this name already exists");
  }
}

/** A candidate agent name fails the entry gate the WebUI's agent-creation
 *  verb (issue #70) uses: reused inside an existing registry, outside the
 *  charset a file name `agents/<name>.md` safely accepts, or one of the
 *  board's own worker ids (issue #1365). */
export class InvalidAgentNameError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(
    public readonly agentName: string,
    reason: string,
  ) {
    super(`invalid agent name "${agentName}": ${reason}`);
    this.name = "InvalidAgentNameError";
  }
}

/** Pure entry-gate validation for a new agent name (issue #70), the agent
 *  twin of assertValidWorkspaceName above: same charset (safe as the file
 *  name `agents/<name>.md`), same reserved names, uniqueness against the
 *  registry's agents. Also refuses the board's own worker ids (issue #1365):
 *  an agent named like one would be taken for the board or the human. */
export function assertValidAgentName(registry: Registry, name: string): void {
  assertAgentNameRule(name);
  // 組み込みのエントリは不在として扱う(ADR 0117 決定2): 気に入った名前で自作の
  // Auditor を持てるよう、作成の扉は同名を拒まない —— 拒む代わりに shadow を告げる
  const existing = ownEntry(registry.agents, name);
  if (existing && existing.builtin !== true) {
    throw new InvalidAgentNameError(name, "an agent with this name already exists");
  }
}

/** The agent's name rule, shared with `loadRegistry` (issue #1367): the
 *  shared charset plus the board's own worker ids. */
function assertAgentNameRule(name: string): void {
  assertNameRule(name, InvalidAgentNameError);
  if (isNonAgentActorId(name)) {
    throw new InvalidAgentNameError(name, "this is a worker id reserved by the board");
  }
}

/** A candidate authority profile name fails the entry gate the WebUI's
 *  profile-creation verb (issue #76) uses: reused inside an existing
 *  registry, or outside the charset a file name `authority/<name>.yaml`
 *  safely accepts. */
export class InvalidAuthorityProfileNameError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(
    public readonly profileName: string,
    reason: string,
  ) {
    super(`invalid authority profile name "${profileName}": ${reason}`);
    this.name = "InvalidAuthorityProfileNameError";
  }
}

/** Pure entry-gate validation for a new authority profile name (issue #76),
 *  the third twin of assertValidWorkspaceName/assertValidAgentName: same
 *  charset (safe as the file name `authority/<name>.yaml`), same reserved
 *  names, uniqueness against the registry's profiles. */
export function assertValidAuthorityProfileName(registry: Registry, name: string): void {
  assertNameRule(name, InvalidAuthorityProfileNameError);
  if (Object.hasOwn(registry.authority, name)) {
    throw new InvalidAuthorityProfileNameError(name, "an authority profile with this name already exists");
  }
}

/** Bracket access with an Object.hasOwn guard (issue #69): registry records
 *  are plain objects, so a key like "toString" would otherwise hit
 *  Object.prototype and dodge the fail-closed unknown-name guarantees (ADR
 *  0009 / 0012). Every registry-record lookup by untrusted name goes through
 *  here — the guarantee lives in one place. */
export function ownEntry<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/** One workspace's entry in the registry commit a session or a `start_work` recorded (ADR 0453 決定4). Undefined when that commit names no
 *  such workspace. */
export function workspaceEntryAt(dir: string, commit: string, name: string): WorkspaceEntry | undefined {
  return ownEntry(workspacesSchema.parse(parseYaml(git(dir, "show", `${commit}:workspaces.yaml`))), name);
}

/** Load the registry from its declared committed source (ADR 0020 / ADR 0052)
 *  — remote-tracking main for a remote-backed board, local main for a
 *  purely-local board, and never the working tree. Every content read and the
 *  provenance `commit` come from the one commit the ref resolves to first, so
 *  they agree by construction.
 *
 *  `mode` に既定値を置かない。既定があると、渡し忘れた呼び出しが**静かに**
 *  ローカル main へ落ちる —— remote 正本を宣言した盤面でも spawn の入力だけが
 *  古いまま、どこも赤くならない。ADR 0052 決定3 が推測を却下した理由と同じ形の
 *  フォールバックなので、必須にして tsc に全呼び出しを名指しさせる
 *  (containment.ts の「省略 = 無制限という footgun は作らない」と同じ線)。 */
export function loadRegistry(dir: string, mode: RegistryMode, at?: string): Registry {
  // ref を先に1つの commit へ解決し、以降はその commit だけを読む(`at`: 呼び手が解決済みの commit)
  const commit = at ?? requiredRef(dir, registryRef(mode));
  const files = readRegistryFiles(dir, commit);
  const agents: Record<string, AgentDefinition> = {};
  const authority: Record<string, AuthorityProfile> = {};
  const proxiedServers: Record<string, ProxiedServerDefinition> = {};
  for (const [path, raw] of files) {
    if (path.startsWith("agents/")) {
      const agent = parseAgentFile(basename(path, ".md"), raw);
      agents[agent.name] = agent;
    } else if (path.startsWith("authority/")) {
      const profile = parseAuthorityFile(basename(path, ".yaml"), raw);
      authority[profile.name] = profile;
    } else if (path.startsWith("proxied-servers/")) {
      const name = basename(path, ".yaml");
      proxiedServers[name] = parseProxiedServerFile(name, raw);
    }
  }
  // 名前の解決は registry が先、無ければ組み込み(ADR 0117 決定2 の shadowing)。
  // ここで1つの map に畳むので、下流(assignee 候補・review_by 検査・roster・
  // spawn)は名前の解決では分岐を持たない。唯一の分岐は profile の解決
  // (`resolveExecutionAgent`)—— 組み込みの profile は registry に無いので、
  // そこだけが印を読む。
  for (const builtIn of BUILT_INS) if (!Object.hasOwn(agents, builtIn.name)) agents[builtIn.name] = builtIn;
  const workspacesYaml = files.get("workspaces.yaml");
  if (workspacesYaml === undefined) throw new Error(`workspaces.yaml is missing at ${commit}`);
  const workspaces = workspacesSchema.parse(parseYaml(workspacesYaml));
  assertValidWorkspaces(workspaces);
  return { commit, agents, authority, workspaces, proxiedServers, source: { dir, mode } };
}
