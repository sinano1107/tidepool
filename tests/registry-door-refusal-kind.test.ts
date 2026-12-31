import { expect, it } from "vitest";
import {
  type AgentAdminDeps,
  AgentConfirmationRequiredError,
  BuiltInAgentNotEditableError,
  createAgent,
  InvalidAgentIconError,
  UnknownAgentAuthorityError,
  updateAgent,
} from "../src/agent-create.js";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { openDb } from "../src/db.js";
import { UnreadableRefError } from "../src/git.js";
import { RemoteSideError } from "../src/github-auth.js";
import { GitDirNotADirectoryError, NoOwnGitDirError, ShallowRepositoryError } from "../src/pickup-predicates.js";
import { deleteProfile, ProfileConfirmationRequiredError, updateProfile } from "../src/profile-create.js";
import {
  InvalidAcceptedServerError,
  InvalidAgentDefinitionError,
  InvalidAgentNameError,
  InvalidAllowedDomainError,
  InvalidAuthorityProfileNameError,
  InvalidReviewAllowedCommandError,
  InvalidSkillAllowlistError,
  InvalidWorkspaceNameError,
  UnknownAgentError,
  UnknownAuthorityProfileError,
} from "../src/registry.js";
import { type Confirmation, type RegistryDoorRefusalKind, registryDoorRefusalOf } from "../src/registry-door-refusal.js";
import { RegistryUnreadableError } from "../src/registry-unreadable.js";
import {
  DeletionBlockedError,
  type DeletionBlockedReason,
  DeletionConfirmationRequiredError,
  RegistryFetchFailedError,
  RegistryPushFailedError,
} from "../src/registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "../src/repo-access.js";
import { NamedPlaceFetchError, UnknownWorkspaceError, WorkspaceRepoMismatchError } from "../src/workspace.js";
import {
  BoardNamedProtectedBranchError,
  BoardStateOverlapError,
  CheckoutHasOriginError,
  CloneDefaultBranchError,
  GitHubIdentityMissingError,
  HeadRepoRejectedError,
  HeadRepoSendUnconfirmedError,
  HeadRepoTaskBranchesNotSentError,
  LeftoverWorkspaceStateError,
  LiveCheckoutSignalsError,
  NotAGitRepositoryError,
  OrphanCheckoutMismatchError,
  ProtectedBranchMissingError,
  PublishUnreadableRefError,
  RelativeClonePathError,
  WorkspaceAlreadyPublishedError,
  WorkspaceConfirmationRequiredError,
  WorkspaceMergePathsChangedError,
  WorkspaceRegistryUnprotectError,
} from "../src/workspace-create.js";
import { FakeClock } from "./fakes.js";
import { makeRegistry, TEST_BOARD_HOME } from "./registry-fixture.js";

const landingEnds = [{ id: "t1", title: "ship", pr_number: 1, pr_head_lacks_unpushed_content: true }];
const blockedBy: DeletionBlockedReason[] = [{ code: "unsettled_tasks", count: 3 }];

type Row = [kind: RegistryDoorRefusalKind, err: Error, carried?: { message?: string; confirmation?: Confirmation; reasons?: DeletionBlockedReason[] }];
const rows: Row[] = [
  ["correctable", new InvalidWorkspaceNameError("reef", "taken")],
  ["correctable", new BoardStateOverlapError("reef overlaps the board home")],
  ["correctable", new BelongingMarkMismatchError("/srv/reef", "home-b", "home-a")],
  ["correctable", new RepoAccessMissingError("grant write access")],
  ["correctable", new RepoCredentialError("the repository carries a credential in its URL.")],
  ["correctable", new NotAGitRepositoryError("/srv/reef")],
  ["correctable", new GitDirNotADirectoryError("/srv/reef")],
  ["correctable", new NoOwnGitDirError("/srv/reef", "/srv")],
  ["correctable", new ShallowRepositoryError("/srv/reef")],
  [
    "correctable", new OrphanCheckoutMismatchError("/srv/reef", "its 'origin' is absent"),
    { message: "/srv/reef cannot be reused for this creation (its 'origin' is absent) — move it aside by hand, then try again" },
  ],
  ["correctable", new CloneDefaultBranchError("/srv/upstream", "has no commit on any branch")],
  ["correctable", new RelativeClonePathError("../reef")],
  ["correctable", new BoardNamedProtectedBranchError("reef", "board/main")],
  ["correctable", new LeftoverWorkspaceStateError("reef", "Put the entry back")],
  ["correctable", new InvalidReviewAllowedCommandError("a,b", "a comma would inject")],
  ["correctable", new InvalidAllowedDomainError("100.100.100.100", "IP literals are not allowed")],
  ["correctable", new InvalidAcceptedServerError("ghost", "no definition")],
  ["correctable", new HeadRepoRejectedError("head repo nope must be a GitHub repository")],
  ["correctable", new WorkspaceRepoMismatchError("workspace reef remembers another repo.")],
  [
    "correctable", new WorkspaceAlreadyPublishedError("reef", "https://example/x.git"),
    { message: 'workspace "reef" already declares a remote source of truth (repo: https://example/x.git)' },
  ],
  ["correctable", new CheckoutHasOriginError("reef", "https://example/y.git", "/srv/reef")],
  ["correctable", new ProtectedBranchMissingError("reef", "trunk", "/srv/reef")],
  ["correctable", new PublishUnreadableRefError(new UnreadableRefError("git could not read a ref in /srv/reef"))],
  ["correctable", new InvalidAgentNameError("tako", "taken")],
  [
    "correctable", new InvalidAgentIconError("ab"),
    { message: 'invalid agent icon "ab": must be a single Twemoji-covered emoji grapheme' },
  ],
  ["correctable", new InvalidSkillAllowlistError("a*b", "bad glob")],
  ["correctable", new InvalidAgentDefinitionError("tako", "unknown provider")],
  ["correctable", new UnknownAgentAuthorityError("ghost")],
  ["correctable", new InvalidAuthorityProfileNameError("risky", "taken")],
  ["notFound", new UnknownWorkspaceError("ghost")],
  ["notFound", new UnknownAgentError("ghost")],
  ["notFound", new UnknownAuthorityProfileError("ghost")],
  ["confirmationRequired", new WorkspaceConfirmationRequiredError("reef", ["unprotect"]), { confirmation: { of: "dangerousValues", reasons: ["unprotect"] } }],
  [
    "confirmationRequired", new AgentConfirmationRequiredError("tako", ["instruction_maintainer_set"]),
    { confirmation: { of: "dangerousValues", reasons: ["instruction_maintainer_set"] } },
  ],
  [
    "confirmationRequired", new ProfileConfirmationRequiredError("risky", ["assignable_to_wildcard"]),
    { confirmation: { of: "dangerousValues", reasons: ["assignable_to_wildcard"] } },
  ],
  [
    "confirmationRequired", new LiveCheckoutSignalsError("/srv/reef", ["uncommitted_changes"], "/mnt/workspaces/reef", "a symlink"),
    { confirmation: { of: "checkoutInUse", reasons: ["uncommitted_changes"], cloneLanding: "/mnt/workspaces/reef", settingsWarning: "a symlink" } },
  ],
  ["confirmationRequired", new DeletionConfirmationRequiredError("workspace", "reef", landingEnds), { confirmation: { of: "deletion", landingEnds } }],
  ["blocked", new DeletionBlockedError("agent", "tako", blockedBy), { reasons: blockedBy }],
  [
    "blocked", new BuiltInAgentNotEditableError("fugu"),
    { message: 'agent "fugu" is built-in and cannot be edited — create a same-named registry entry to shadow it' },
  ],
  [
    "blocked", new DeletionBlockedError("profile", "standard", [{ code: "referenced_by_agents", agents: ["tako"] }]),
    { message: 'profile "standard" cannot be deleted: authority of agent(s): tako' },
  ],
  ["blocked", new DeletionBlockedError("agent", "tako", [{ code: "board_default" }]), { message: `agent "tako" cannot be deleted: it is the board's default` }],
  ["declarationChanged", new WorkspaceMergePathsChangedError("reef")],
  ["notConfirmable", new WorkspaceRegistryUnprotectError("reef", { reason: "unreadable_registry_origin" })],
  ["boardNotConfigured", new GitHubIdentityMissingError()],
  ["registryUnreadable", new RegistryUnreadableError({ quarantine: "registryUnreadable", value: null, reason: "workspaces.yaml does not parse" })],
  ["savedWithStepLeft", new HeadRepoTaskBranchesNotSentError("reef", "acme/fork", "no task branch was sent to it.")],
  ["savedWithStepLeft", new HeadRepoSendUnconfirmedError("reef", "acme/fork", "a broken ref")],
];

// ADR 0538 決定1・3: 型ごとの種類と、種類が運ぶ値。種類がどう返るかは tests/registry-door-refusals.test.ts が面ごとに言う
it.each(rows.map(([kind, err, carried]) => ({ type: err.constructor.name, kind, err, carried })))("$type の種類は $kind", ({ kind, err, carried }) => {
  expect(registryDoorRefusalOf(err)).toMatchObject({ kind, message: err.message, ...carried });
});

it.each([
  // ADR 0538 決定5: 外の手順の失敗は種類にしない
  new RegistryFetchFailedError("unreachable"),
  new RegistryPushFailedError("non-fast-forward"),
  new RemoteSideError("unreachable"),
  new Error("git clone exited 128"),
  // ADR 0538 決定4: git の型にも、名前の場所の側の失敗の親にも付けない —— 扉と関係のない子まで名乗ってしまう
  new UnreadableRefError("git could not read a ref in /srv/reef"),
  new NamedPlaceFetchError("the fetch failed"),
].map((err) => ({ type: err.constructor.name, err })))("$type は種類を名乗らない", ({ err }) => {
  expect(registryDoorRefusalOf(err)).toBeUndefined();
});

const agent = { authority: "ghost", provider: "anthropic", description: "d", skills: ["*"], systemPrompt: "p" };

// ADR 0538 決定4: 同じ「知らない authority profile」でも、agent の扉では入力の誤り、profile の扉では名指した対象が無い
it.each<[string, (deps: AgentAdminDeps) => Promise<void>, string]>([
  ["agent の作成", (deps) => createAgent({ ...agent, name: "tako" }, deps), "correctable"],
  ["agent の編集", (deps) => updateAgent({ ...agent, name: "deckhand" }, deps), "correctable"],
  ["profile の編集", (deps) => updateProfile({ name: "ghost" }, deps), "notFound"],
  ["profile の削除", (deps) => deleteProfile({ name: "ghost" }, deps), "notFound"],
])("%s が知らない authority profile を拒む種類", async (_door, call, kind) => {
  const deps = { db: openDb(":memory:"), clock: new FakeClock(), registry: { dir: await makeRegistry(), mode: "purely-local" as const, homeId: TEST_BOARD_HOME } };

  const err = await call(deps).catch((e: unknown) => e);

  expect(registryDoorRefusalOf(err)).toMatchObject({ kind, message: "unknown authority profile: ghost" });
});
