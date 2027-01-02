import { unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { Clock } from "./clock.js";
import type { Db } from "./db.js";
import type { GitHubAuth } from "./github-auth.js";
import {
  type AgentDefinition,
  assertValidAgentDefinition,
  assertValidAgentName,
  assertValidSkillAllowlist,
  isBuiltInAgentName,
  isGitHubOperation,
  isSingleTwemojiGrapheme,
  normalizeProviders,
  ownEntry,
  type Registry,
  type RegistrySource,
  UnknownAgentError,
  UnknownAuthorityProfileError,
  whyInvalidMcpGrant,
} from "./registry.js";
import { type AsksConfirmation, type Confirmation, REGISTRY_DOOR_REFUSAL, type RegistryDoorRefusalKind } from "./registry-door-refusal.js";
import { loadRegistryOrStop } from "./registry-unreadable.js";
import {
  commitToRegistry,
  DeletionBlockedError,
  type DeletionBlockedReason,
  DeletionConfirmationRequiredError,
  refreshRegistryForWrite,
} from "./registry-write.js";

/** The WebUI's agent-creation verb (issue #70, #54 phase 1): every field an
 *  agent definition carries except `version` — that one is machine-stamped
 *  (create → "1"), never caller-supplied, so the input type simply doesn't
 *  have it. */
export interface CreateAgentInput {
  name: string;
  authority: string;
  description: string;
  /** The provider declaration (ADR 0097 決定1) — required like the registry
   *  field it lands in; the enum is checked against
   *  `assertValidAgentDefinition` before anything is written.
   *  The agent's default tier is not here: the board holds it (ADR 0410 決定3). */
  provider: string;
  icon?: string;
  /** The skill allowlist (issue #56 / ADR 0025), threaded through wholesale
   *  like every other field: `skills` is a required frontmatter field, so a
   *  file the verb writes without it would fail the next `loadRegistry`. The
   *  WebUI's skill picker that fills this in is issue #54; the verb only has
   *  to carry the value through. */
  skills: string[];
  injectSkills?: string[];
  unlockSkills?: string[];
  systemPrompt: string;
  /** 指示の保守役の宣言(ADR 0448 決定3)。省略・false は保守役でない。 */
  instructionMaintainer?: boolean;
  /** 危険な値への人間の明示同意(ADR 0061 決定1)—— profile の扉と同じ欄で、ファイルには書かれない。 */
  confirmDangerous?: boolean;
}

/** 危険な値を載せた agent の保存が `confirmDangerous` なしで届いた(profile の扉と同じ形 —— API は 409 `confirm_required`、管理MCP は
 *  WebUI への案内)。 */
export class AgentConfirmationRequiredError extends Error implements AsksConfirmation {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "confirmationRequired";
  constructor(
    name: string,
    public readonly reasons: "instruction_maintainer_set"[],
  ) {
    super(`agent "${name}" contains dangerous values (${reasons.join(", ")}); human confirmation is required`);
    this.name = "AgentConfirmationRequiredError";
  }

  get confirmation(): Confirmation {
    return { of: "dangerousValues", reasons: this.reasons };
  }
}

/** ADR 0448 決定3: 指示の保守役の宣言を立てる値は危険な値の門を通る。編集フォームは定義を丸ごと出し直すので、立ったままの再送は数えない。 */
function assertMaintainerConfirmed(input: CreateAgentInput, existing?: AgentDefinition): void {
  if (input.instructionMaintainer === true && existing?.instructionMaintainer !== true && input.confirmDangerous !== true) {
    throw new AgentConfirmationRequiredError(input.name, ["instruction_maintainer_set"]);
  }
}

/** 組み込み agent に編集の扉は無い(ADR 0117 決定2): 定義は盤面の code にあり、
 *  registry のファイルではない。ここを通すと、編集フォームの保存が**静かに**
 *  同名の shadow エントリを書くことになる —— shadow は作成の扉が告げた上でだけ
 *  生まれる。削除側の `built_in` 理由と同じ拒否で、どちらも「無い」ではない。 */
export class BuiltInAgentNotEditableError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "blocked";
  constructor(public readonly agentName: string) {
    super(`agent "${agentName}" is built-in and cannot be edited — create a same-named registry entry to shadow it`);
    this.name = "BuiltInAgentNotEditableError";
  }
}

/** The input's icon fails ADR 0026's structural check (a single
 *  Twemoji-covered emoji grapheme). Caught at the entrance, not left to the
 *  loader: a file written with an invalid icon would make every subsequent
 *  `loadRegistry` throw — one bad create must not brick the whole board. */
export class InvalidAgentIconError extends Error {
  static readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(public readonly icon: string) {
    super(`invalid agent icon "${icon}": must be a single Twemoji-covered emoji grapheme`);
    this.name = "InvalidAgentIconError";
  }
}

function assertValidIcon(icon: string | undefined): void {
  if (icon !== undefined && !isSingleTwemojiGrapheme(icon)) {
    throw new InvalidAgentIconError(icon);
  }
}

/** What every agent-admin verb needs: which registry clone to write
 *  `agents/<name>.md` into and commit — threaded in by the composition root,
 *  never read from env here (same shape as WorkspaceAdminDeps). */
export interface AgentAdminDeps {
  /** どの registry clone を検証・一覧・書き込みに使うか、そのクローンが remote
   *  正本を持つか(ADR 0052 決定1)の組 — 必ず一緒に運ばれるので1つの型にした
   *  (issue #210 レビュー — WorkspaceAdminDeps / ProfileAdminDeps /
   *  ClaudeWorkerOptions と共有する Data Clumps だった)。検証がこの `mode` に
   *  対して行われ、その直後に切る worktree も同じ ref から fork するので、
   *  両者が食い違うことはない。 */
  registry: RegistrySource;
  /** 読み込みの1点が読めない registry の止まりを立てる盤面の db と時計(ADR 0403 決定5)。 */
  db: Db;
  clock: Clock;
  /** The board's GitHub identity (ADR 0024) for the registry push (ADR 0052
   *  決定1: 失敗は致命 — #210), absent when no secrets file is configured —
   *  same shape as WorkspaceAdminDeps. */
  githubAuth?: GitHubAuth;
}

/** ADR 0020's agent half: write `agents/<name>.md` to the registry — a
 *  WebUI-initiated registry change is the human's explicit act. */
export async function createAgent(input: CreateAgentInput, deps: AgentAdminDeps): Promise<void> {
  // 入口で fetch してから読む(ADR 0052 決定2/4): fetch できなければ push もでき
  // ず、その編集は最初から成立していない — workspace-create と同じ二段検査
  await refreshRegistryForWrite(deps.registry, deps.githubAuth);
  const registry = loadRegistryOrStop(deps.db, deps.registry, deps.clock);
  assertValidAgentName(registry, input.name);
  assertKnownAuthority(registry, input.authority);
  assertValidIcon(input.icon);
  assertValidSkillAllowlist(input.skills);
  const definition = normalizedDefinition(input);
  assertValidAgentDefinition(input.name, definition);
  assertMaintainerConfirmed(input);
  commitAgentFile(
    deps,
    { ...definition, unknownFields: [], version: "1" },
    `create agent ${input.name} via WebUI`,
  );
}

/** The edit half (issue #70): the same fields as creation — the form
 *  resubmits the whole definition and the file is rewritten wholesale
 *  (hand-written frontmatter comments are the accepted cost of an agent
 *  entering UI management; the systemPrompt body is kept verbatim). `name`
 *  picks the existing agent, and `version` stays machine-stamped: the last
 *  numeric segment of the stored version + 1. */
export type UpdateAgentInput = CreateAgentInput;

export async function updateAgent(input: UpdateAgentInput, deps: AgentAdminDeps): Promise<void> {
  await refreshRegistryForWrite(deps.registry, deps.githubAuth);
  const registry = loadRegistryOrStop(deps.db, deps.registry, deps.clock);
  const existing = ownEntry(registry.agents, input.name);
  if (!existing) throw new UnknownAgentError(input.name);
  if (existing.builtin) throw new BuiltInAgentNotEditableError(input.name);
  assertKnownAuthority(registry, input.authority);
  assertValidIcon(input.icon);
  assertValidSkillAllowlist(input.skills);
  // no-change 編集はコミットなしの成功(workspace-create.ts の porcelain
  // チェックと同じ狙い)— version はここで見ない: 刻印だけが動く「編集」は
  // 存在せず、実効フィールドが同じ再送で刻印だけ進めない。ただし保存側に
  // schema に無いキーが残るなら、同じ再送も書き直しである(issue #2694)
  // 検査するのは**提出された定義**だけで、保存されている側の
  // schema に無いキーは通行止めにしない(ADR 0110 決定1 が拒むのは「登録される値」であって、既に
  // git にある行ではない)。手で commit された旧い agent.md(残った `tier:` 行も、ADR 0410)はこの門を通した
  // 編集で `unknownFields: []` として書き直され、盤面から直せる —— 塞ぐと、
  // pickup で quarantine される定義の唯一の修復経路が registry repo の手編集
  // だけになる。人間面の credential(ADR 0036)を通った編集であり、フォームは
  // 定義を丸ごと提出するので、黙って直したことにはならない。
  // shortcut: フォームも管理 MCP も github_operations を運ばないので保存側の値を持ち越す —— 盤面の扉から変えたくなったら入力に欄を足す。
  // 知らない操作の名前は schema に無いキーと同じく書き直しで落とす(塞ぐとこの編集が修復経路でなくなる)
  const githubOperations = existing.githubOperations?.filter(isGitHubOperation);
  // shortcut: mcp も同じ —— 扉の欄は #2714。board_sandbox と web_tools も同じ —— 扉から変えたくなったら入力に欄を足す
  const grants = Object.entries(existing.mcp ?? {}).filter(([server, tools]) => whyInvalidMcpGrant(server, tools, registry.proxiedServers) === undefined);
  const definition = {
    ...normalizedDefinition(input),
    ...(githubOperations?.length && { githubOperations }),
    ...(grants.length > 0 && { mcp: Object.fromEntries(grants) }),
    ...(existing.boardSandbox && { boardSandbox: existing.boardSandbox }),
    ...(existing.webTools && { webTools: existing.webTools }),
  };
  assertValidAgentDefinition(input.name, definition, registry.proxiedServers);
  assertMaintainerConfirmed(input, existing);
  if (!sameEffectiveFields(existing, definition)) {
    commitAgentFile(
      deps,
      { ...definition, unknownFields: [], version: bumpVersion(existing.version) },
      `update agent ${input.name} via WebUI`,
    );
  }
}

/** フォームの入力を registry の正規形へ(ADR 0110 決定1)。フォームは単一
 *  provider で、綴りを畳むのは parse と共有する1本(`normalizeProviders`)である。 */
function normalizedDefinition(
  { instructionMaintainer, confirmDangerous: _, ...input }: CreateAgentInput,
): Omit<AgentDefinition, "version" | "unknownFields"> {
  return {
    ...input,
    provider: normalizeProviders(input.provider),
    ...(instructionMaintainer === true && { instructionMaintainer: true as const }),
  };
}

/** version 以外の全フィールド(編集フォームが送るもの)の一致。systemPrompt
 *  は保存される正規形(trim 済み — serializeAgentFile 参照)で比較する。保存側に
 *  書き直しで消える行(schema に無いキー)があれば一致としない。 */
function sameEffectiveFields(
  existing: AgentDefinition,
  input: Omit<AgentDefinition, "version" | "unknownFields">,
): boolean {
  return (
    existing.unknownFields.length === 0 &&
    existing.authority === input.authority &&
    existing.description === input.description &&
    sameNames(existing.provider, input.provider) &&
    existing.icon === input.icon &&
    sameNames(existing.skills, input.skills) &&
    sameNames(existing.injectSkills ?? [], input.injectSkills ?? []) &&
    sameNames(existing.unlockSkills ?? [], input.unlockSkills ?? []) &&
    sameNames(existing.githubOperations ?? [], input.githubOperations ?? []) &&
    // 入力の付与は保存側から成立しないものを落としただけなので、違いは server の数に出る
    Object.keys(existing.mcp ?? {}).length === Object.keys(input.mcp ?? {}).length &&
    existing.instructionMaintainer === input.instructionMaintainer &&
    existing.boardSandbox === input.boardSandbox &&
    existing.webTools === input.webTools &&
    existing.systemPrompt === input.systemPrompt.trim()
  );
}

/** Order-sensitive list equality for the provider list and the skill allowlist: the file is
 *  rewritten wholesale, so a reordering is a real edit worth a version bump
 *  (nothing downstream treats these lists as unordered sets). */
function sameNames(existing: readonly string[], input: readonly string[]): boolean {
  return existing.length === input.length && existing.every((s, i) => s === input[i]);
}

/** One agent as the settings surface's edit form needs it (issue #70):
 *  the full definition, systemPrompt included — the form resubmits every
 *  field, so the view must carry every field.
 *
 *  **フォームの形であって定義の形ではない**(ADR 0110 決定1): `provider` は
 *  単一の select のままで、複数 Provider の表示・編集は
 *  spec #541 の Out of Scope。複数 Provider の agent(手書きの agent.md だけが持てる)
 *  は名前を並べて見せ、そのまま保存しようとすれば門が列挙違反として拒む ——
 *  黙って先頭だけを残して書き戻すことはしない。 */
export interface AgentView extends Omit<AgentDefinition, "provider"> {
  provider: string;
  /** 同名の組み込みを shadow している registry エントリか(ADR 0117 決定2)。
   *  `builtin`(定義の側の印)との2つで、表示は機械の解決をそのまま映す ——
   *  **読み取り時に導出**され、保存されない。 */
  shadowsBuiltIn?: true;
}

/** `AgentView.provider` の表示の綴りから Provider 名へ戻す(区切りは `listAgentViews` の join と対)。 */
export function agentViewProviders(view: Pick<AgentView, "provider">): string[] {
  return view.provider.split(", ");
}

export function listAgentViews(deps: AgentAdminDeps): AgentView[] {
  return agentViews(loadRegistryOrStop(deps.db, deps.registry, deps.clock));
}

export function agentViews(registry: Registry): AgentView[] {
  return Object.values(registry.agents).map(
    (definition) => ({
      ...definition,
      provider: definition.provider.join(", "),
      ...(definition.builtin !== true && isBuiltInAgentName(definition.name) && { shadowsBuiltIn: true as const }),
    }),
  );
}

/** ADR 0087 決定1 の agent 半分: `agents/<name>.md` を committed main から除去する。
 *  過去タスクの当時版は spawn で記録した prompt から読む(ADR 0314 決定1)ので、
 *  HEAD から消えても履歴参照は壊れない。 */
export interface DeleteAgentInput {
  name: string;
  /** 人間の明示同意(ADR 0087)。無いと門が拒む。 */
  confirm?: boolean;
}

/** 参照検査に要る**盤面側**の事実(ADR 0087 決定2/3)。registry からは読めない
 *  ので deps に同乗させる —— 束ねるのは API 層(db・既定 agent 名・Auditor 名を
 *  既に持つ唯一の場所)で、判定と執行はこの verb の中に1箇所だけ置く。 */
export interface AgentDeletionReferences {
  /** この agent を assignee に持つ未決着タスクの件数。 */
  unsettledTaskCount: number;
  /** そのうち work だけの件数 —— 組み込みを shadow するエントリの扉が数える(ADR 0228 決定3 / ADR 0275 決定1)。 */
  unsettledWorkTaskCount: number;
  /** この agent の profile を読んで着地を待つ完了タスクの id —— agent 名の quarantine の
   *  解除が数えるのと同じ集合(ADR 0217 決定4)。 */
  awaitingLandingTaskIds: string[];
  /** 盤面の既定 agent 名(ADR 0012)。一致すれば消せない —— 既定はポインタなので、
   *  指し先を消せば assignee 未指定のタスクが全部止まる。 */
  defaultAgentName?: string;
  /** 盤面の Auditor 名(GLOSSARY.md「Auditor」、既定 `fugu` — ADR 0089)。一致すれば
   *  消せない —— 「消せない資源」は列挙ではなく盤面のポインタが指す先という規則で、
   *  Auditor は既定 agent / 既定 workspace と同型の第3のポインタである
   *  (ADR 0087 決定3 訂正 / issue #376)。既定 agent と違い optional ではない ——
   *  Auditor ポインタは常に値を持ち「未設定」が無い(GLOSSARY.md)ので、解決側と
   *  同じく必ず名前が入る。 */
  auditorName: string;
  /** 盤面の Interviewer 名(既定 `suzumedai` — ADR 0269 決定2)。Auditor と同じ第4のポインタで、
   *  同じ規則で消せない。 */
  interviewerName: string;
}

export async function deleteAgent(
  input: DeleteAgentInput,
  deps: AgentAdminDeps & AgentDeletionReferences,
): Promise<void> {
  await refreshRegistryForWrite(deps.registry, deps.githubAuth);
  const registry = loadRegistryOrStop(deps.db, deps.registry, deps.clock);
  const existing = ownEntry(registry.agents, input.name);
  if (!existing) throw new UnknownAgentError(input.name);
  // 組み込みは registry のエントリではないので、参照の検査に進まない(ADR 0117
  // 決定2): 「消せない」が答えのすべてであり、Auditor ポインタを他所へ向けても
  // 未決着タスクが decay しても、この理由は変わらない
  if (existing.builtin) {
    throw new DeletionBlockedError("agent", input.name, [{ code: "built_in" }]);
  }
  // 確認では買えない拒否が先(ADR 0061 根拠5 と同じ順序)。profile の
  // `assignable_to` に名前が並んでいるだけは参照ではない(ADR 0087 決定2)
  const reasons: DeletionBlockedReason[] = [];
  // 組み込みを shadow しているエントリだけは、Auditor ポインタの指す先でも review に
  // 参照されていても消せる —— GLOSSARY.md「削除」が「消せない」と数え上げた全体に対する
  // 唯一の例外である(ADR 0117 決定2): 消えれば名前は組み込みへ落ち、review / interview / 修理子の type は
  // 組み込みが走らせ続ける。work は組み込みへ落ちられない(ADR 0275 決定1)ので、その未決着タスクと
  // 着地を待つ完了タスクは普通の agent と同じく数える(ADR 0228 決定3)。
  // `board_default` は緩めない —— 既定 agent は registry に残る(ADR 0117 決定3)。
  const shadowsBuiltIn = isBuiltInAgentName(input.name);
  const unsettled = shadowsBuiltIn ? deps.unsettledWorkTaskCount : deps.unsettledTaskCount;
  if (unsettled > 0) reasons.push({ code: "unsettled_tasks", count: unsettled });
  const awaiting = deps.awaitingLandingTaskIds;
  if (awaiting.length > 0) reasons.push({ code: "tasks_awaiting_landing", count: awaiting.length, task_ids: awaiting });
  if (deps.defaultAgentName === input.name) reasons.push({ code: "board_default" });
  if (deps.auditorName === input.name && !shadowsBuiltIn) reasons.push({ code: "board_auditor" });
  if (deps.interviewerName === input.name && !shadowsBuiltIn) reasons.push({ code: "board_interviewer" });
  if (reasons.length > 0) throw new DeletionBlockedError("agent", input.name, reasons);
  if (input.confirm !== true) throw new DeletionConfirmationRequiredError("agent", input.name);
  commitToRegistry(
    deps.registry,
    deps.githubAuth,
    (worktreeDir) => {
      unlinkSync(join(worktreeDir, "agents", `${input.name}.md`));
    },
    `delete agent ${input.name} via WebUI`,
  );
}

export type CreateAgentFn = (input: CreateAgentInput) => Promise<void>;
/** 削除だけが2引数なのは、参照検査の事実が registry ではなく**盤面**の側にある
 *  ためである(ADR 0087 決定2/3)。合成 root は registry 由来の deps を束ね、
 *  API 層が db・既定 agent 名・Auditor 名から `refs` を足す —— 判定はどちらでも
 *  なく verb の中で1回だけ起きる。 */
export type DeleteAgentFn = (
  input: DeleteAgentInput,
  refs: AgentDeletionReferences,
) => Promise<void>;
export type UpdateAgentFn = (input: UpdateAgentInput) => Promise<void>;

/** The settings surface's agent verbs as one bundle, WorkspaceAdmin's twin
 *  (issue #70): they exist together or not at all (a registry is configured,
 *  or none is), so the composition root binds them once. */
export interface AgentAdmin {
  create: CreateAgentFn;
  list: () => AgentView[];
  update: UpdateAgentFn;
  /** ADR 0087 / issue #205 の削除の扉(WebUI 専用 — ADR 0088)。 */
  delete: DeleteAgentFn;
  /** The authority select's candidates — the registry's existing profile
   *  names (issue #71) — a sibling of `list`, not a reshape of it: GET
   *  /api/agents bundles the two into one round trip at the route layer, but
   *  `list` itself keeps phase 1's shape (issue #70) since nothing about
   *  exposing it over HTTP requires changing what it returns. */
  authorityProfiles: () => string[];
}

/** The authority profile an agent's `authority` names is not in the registry. ADR 0538 決定4: at the agent doors it is a wrong input, not a
 *  missing target, so it names its own kind. */
export class UnknownAgentAuthorityError extends UnknownAuthorityProfileError {
  static override readonly [REGISTRY_DOOR_REFUSAL]: RegistryDoorRefusalKind = "correctable";
  constructor(profileName: string) {
    super(profileName);
    this.name = "UnknownAgentAuthorityError";
  }
}

function assertKnownAuthority(registry: Registry, profileName: string): void {
  if (!Object.hasOwn(registry.authority, profileName)) {
    throw new UnknownAgentAuthorityError(profileName);
  }
}

/** The machine stamp's edit half (issue #70): "0.3.1" → "0.3.2", "3" → "4" —
 *  the last run of digits + 1, whatever surrounds it. A version with no
 *  digits at all (hand-authored drift) restarts at "1": the stamp must
 *  always advance, never return the same string. */
function bumpVersion(version: string): string {
  if (!/\d/.test(version)) return "1";
  return version.replace(/(\d+)(?=\D*$)/, (n) => String(Number(n) + 1));
}

/** `AgentDefinition` → the `agents/<name>.md` file format `parseAgentFile`
 *  (registry.ts) reads back: frontmatter carries every field but the name
 *  (that's the filename) and the body is the system prompt verbatim. Optional
 *  fields are omitted, not serialized as null — round-trip keeps them
 *  undefined. */
function serializeAgentFile(definition: AgentDefinition): string {
  const meta: Record<string, string | boolean | readonly string[] | Record<string, readonly string[]>> = {
    version: definition.version,
    authority: definition.authority,
    description: definition.description,
    // 長さ1は単一文字列の綴りで書き戻す(ADR 0110 決定1)
    provider: definition.provider.length === 1 ? definition.provider[0]! : definition.provider,
    // required (ADR 0025): always written, even the empty list — a file
    // without it fails the next loadRegistry
    skills: definition.skills,
  };
  if (definition.icon !== undefined) meta.icon = definition.icon;
  if (definition.injectSkills?.length) meta.inject_skills = definition.injectSkills;
  if (definition.unlockSkills?.length) meta.unlock_skills = definition.unlockSkills;
  if (definition.instructionMaintainer) meta.instruction_maintainer = true;
  if (definition.githubOperations?.length) meta.github_operations = definition.githubOperations;
  if (definition.mcp) meta.mcp = definition.mcp;
  if (definition.boardSandbox) meta.board_sandbox = true;
  if (definition.webTools) meta.web_tools = true;
  // 外側の空白は trim して書く: parseAgentFile が body.trim() で読む以上、
  // 保存できるのは trim 済みの正規形だけ — 書き込み側も同じ正規形に揃える
  // ことでラウンドトリップと no-change 判定(sameEffectiveFields)が一致する
  return `---\n${stringifyYaml(meta)}---\n${definition.systemPrompt.trim()}\n`;
}

/** Writes `agents/<name>.md` inside a disposable worktree and lands it under
 *  the board's own identity (ADR 0020 / ADR 0052 決定6) — the workspace
 *  admin's commitWorkspaceEntry, for agents. Checkout-independent: the write
 *  itself never depends on the registry clone's own checkout — landing may
 *  additionally sync it back in line as a courtesy (registry-write.ts's
 *  `syncCheckoutIfOnBranch`), never as a requirement. */
function commitAgentFile(deps: AgentAdminDeps, definition: AgentDefinition, message: string): void {
  commitToRegistry(
    deps.registry,
    deps.githubAuth,
    (worktreeDir) => {
      const file = join("agents", `${definition.name}.md`);
      writeFileSync(join(worktreeDir, file), serializeAgentFile(definition));
    },
    message,
  );
}
