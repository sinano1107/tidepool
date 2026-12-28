import { afterEach, expect, it } from "vitest";
import {
  type CreateWorkspaceInput,
  LiveCheckoutSignalsError,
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

it("生きた dev checkout の信号で断られた登録は、confirm 付きの再送が 201 になる(issue #383)", async () => {
  const calls: CreateWorkspaceInput[] = [];
  t = await bootTidepool({
    workspaceAdmin: {
      create: async (input) => {
        calls.push(input);
        if (input.mode === "register" && input.confirm !== true) {
          throw new LiveCheckoutSignalsError(input.path, ["uncommitted_changes"], "/mnt/workspaces/tidepool");
        }
        return "/home/masaki/tidepool";
      },
    },
  });
  const body = { mode: "register", name: "tidepool", path: "/home/masaki/tidepool" };

  const refused = await api(t.baseUrl, "POST", "/api/workspaces", body);

  expect(refused.status).toBe(409);

  const confirmed = await api(t.baseUrl, "POST", "/api/workspaces", { ...body, confirm: true });

  expect(confirmed.status).toBe(201);
  expect(calls.at(-1)).toEqual({ ...body, confirm: true });
});
