import { afterEach, expect, it } from "vitest";
import { BelongingMarkMismatchError } from "../src/belonging-mark.js";
import { InvalidWorkspaceNameError } from "../src/registry.js";
import { RegistryPushFailedError } from "../src/registry-write.js";
import { RepoAccessMissingError, RepoCredentialError } from "../src/repo-access.js";
import {
  BoardStateOverlapError,
  type CreateWorkspaceInput,
  LeftoverWorkspaceStateError,
  LiveCheckoutSignalsError,
  OrphanCheckoutMismatchError,
} from "../src/workspace-create.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("POST /api/workspaces は検証済み入力を createWorkspace オーケストレーションへ渡し、201 を返す(issue #57)", async () => {
  const calls: CreateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        calls.push(input);
        return "/mnt/workspaces/lagoon";
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "clone",
    name: "lagoon",
    repo: "https://github.com/example/lagoon.git",
    protected: true,
  });

  expect(res.status).toBe(201);
  expect(res.json).toEqual({});
  expect(calls).toEqual([
    {
      mode: "clone",
      name: "lagoon",
      repo: "https://github.com/example/lagoon.git",
      protected: true,
    },
  ]);
});

it("createWorkspace が未設定(registry なしの盤面)なら 503 を返す", async () => {
  t = await bootTidepool();

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "register",
    name: "sandbox",
    path: "/tmp/sandbox",
  });

  expect(res.status).toBe(503);
});

it("スキーマ違反(clone モードに repo なし)は 400 で、オーケストレーションを呼ばない", async () => {
  const calls: CreateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        calls.push(input);
        return "/mnt/workspaces/lagoon";
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", { mode: "clone", name: "lagoon" });

  expect(res.status).toBe(400);
  expect(calls).toEqual([]);
});

it("名前検証違反(InvalidWorkspaceNameError)は 400 でメッセージを返す", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new InvalidWorkspaceNameError("lagoon", "a workspace with this name already exists");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "create",
    name: "lagoon",
  });

  expect(res.status).toBe(400);
  expect(res.json.error).toContain("lagoon");
});

it("盤面の状態パスと重なる登録(BoardStateOverlapError)は 400 で理由を返す(ADR 0040 / issue #149)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new BoardStateOverlapError(
          "workspace path /srv/tidepool overlaps the board's board home (TIDEPOOL_HOME)",
        );
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "register",
    name: "self",
    path: "/srv/tidepool",
  });

  // 400: 出し直せば通り得る呼び出し側の入力の問題(パスを変える)であって、
  // 盤面が壊れている(502)のでも未設定(503)のでもない
  expect(res.status).toBe(400);
  expect(res.json.error).toContain("board home (TIDEPOOL_HOME)");
});

// ADR 0436 決定3: 別の家の印は、人間が付け替えてから出し直せば通る —— 呼び出し側の場所の状態の問題
it("別の家の印を持つ名前の場所の登録(BelongingMarkMismatchError)は 400 で理由を返す", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new BelongingMarkMismatchError("/srv/lagoon", "another-board-home", "this-board-home");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", { mode: "register", name: "lagoon", path: "/srv/lagoon" });

  expect(res.status).toBe(400);
  expect(res.json.error).toContain("another-board-home");
});

it("削除の途中で残った行の上の登録(LeftoverWorkspaceStateError)は 400 で出口の文を返す(ADR 0401 決定5)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        throw new LeftoverWorkspaceStateError(input.name, "Put the entry back");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", { mode: "create", name: "reef" });

  expect(res.status).toBe(400);
  expect(res.json.error).toContain('workspace "reef" cannot be registered');
});

it("repo アクセスが足りない登録(RepoAccessMissingError)は 400 で案内をそのまま返す(ADR 0067)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new RepoAccessMissingError(
          "sinano1107/tidepool either does not exist or is not visible to tidepool-bot. " +
            "Grant write access with:\n\n  gh api -X PUT repos/sinano1107/tidepool/collaborators/tidepool-bot -f permission=push",
        );
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "clone",
    name: "lagoon",
    repo: "https://github.com/sinano1107/tidepool",
  });

  // 400: 案内の一行を実行して出し直せば通る — 盤面が壊れている(502)のではない
  expect(res.status).toBe(400);
  expect(res.json.error).toContain("-f permission=push");
});

// ADR 0406: 資格情報を持つ入力は呼び出し側の入力の誤り —— 外部の一手の失敗(502)に畳まない
it("資格情報を持つ repo の登録(RepoCredentialError)は 400 を返す", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new RepoCredentialError("the repository https://github.com/sinano1107/tidepool carries a credential in its URL.");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", { mode: "clone", name: "lagoon", repo: "https://github.com/sinano1107/tidepool" });

  expect(res.status).toBe(400);
});

it("registry の push 失敗(RegistryPushFailedError)は致命 — 502(ADR 0052 決定1)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new RegistryPushFailedError("non-fast-forward");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "create",
    name: "lagoon",
  });

  expect(res.status).toBe(502);
});

it("その他の外部失敗(clone 失敗など)は 502", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new Error("git clone exited 128");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "create",
    name: "lagoon",
  });

  expect(res.status).toBe(502);
});

it("整合しない孤児 checkout(OrphanCheckoutMismatchError)は 400 で場所を名指しして返す(ADR 0087 決定5)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new OrphanCheckoutMismatchError("/mnt/workspaces/lagoon", "its 'origin' is absent, expected none");
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "clone",
    name: "lagoon",
    repo: "https://github.com/sinano1107/lagoon",
  });

  // 400: 帯域外で片付けるか register モードで拾えば通る呼び出し側の状態の問題
  expect(res.status).toBe(400);
  expect(res.json.error).toContain("/mnt/workspaces/lagoon");
});

it("生きた dev checkout の信号は 409 に信号コードと clone 着地先を載せ、confirm 付きの再送が 201 になる(issue #383)", async () => {
  const calls: CreateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        calls.push(input);
        if (input.mode === "register" && input.confirm !== true) {
          throw new LiveCheckoutSignalsError(
            input.path,
            ["uncommitted_changes", "claude_settings_local", "claude_subagents"],
            "/mnt/workspaces/tidepool",
          );
        }
        return "/home/masaki/tidepool";
      },
    },
  });
  const body = { mode: "register", name: "tidepool", path: "/home/masaki/tidepool" };

  const refused = await api(t.baseUrl, "POST", "/api/workspaces", body);

  expect(refused.status).toBe(409);
  expect(refused.json).toMatchObject({
    confirm_required: true,
    live_checkout_signals: ["uncommitted_changes", "claude_settings_local", "claude_subagents"],
    clone_landing: "/mnt/workspaces/tidepool",
  });
  // 危険な値(ADR 0061 / GLOSSARY.md)とは別の族なので、同じ欄には載せない ——
  // 相乗りすると ADR 0088 の「確認は WebUI 専用」がこの族まで及ぶと読める
  expect(refused.json.dangerous_values).toBeUndefined();

  const confirmed = await api(t.baseUrl, "POST", "/api/workspaces", { ...body, confirm: true });

  expect(confirmed.status).toBe(201);
  expect(calls.at(-1)).toEqual({ ...body, confirm: true });
});

it("origin を持たない checkout の 409 は clone_landing を null で返す(提案できる入口が無い)", async () => {
  t = await bootTidepool({
    workspaceAdmin: {
      create: async () => {
        throw new LiveCheckoutSignalsError("/home/masaki/scratch", ["uncommitted_changes"], null);
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/workspaces", {
    mode: "register",
    name: "scratch",
    path: "/home/masaki/scratch",
  });

  expect(res.status).toBe(409);
  expect(res.json.clone_landing).toBeNull();
});
