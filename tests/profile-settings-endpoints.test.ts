import { afterEach, expect, it } from "vitest";
import type { CreateProfileInput, UpdateProfileInput } from "../src/profile-create.js";
import { api, bootTidepool, type Tidepool } from "./harness.js";

let t: Tidepool;
afterEach(() => t?.stop());

it("POST /api/profiles は profile を createProfile へ渡し、201 を返す", async () => {
  const calls: CreateProfileInput[] = [];
  t = await bootTidepool({
    profileAdmin: {
      create: async (input) => {
        calls.push(input);
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/profiles", {
    name: "restricted",
    outward_ceiling: "external_append",
    guidance: "Stay in your lane.",
    assignable_to: [],

    merge: "escalate",
  });

  expect(res.status).toBe(201);
  expect(res.json).toEqual({});
  expect(calls).toEqual([
    {
      name: "restricted",
      outward_ceiling: "external_append",
      guidance: "Stay in your lane.",
      assignable_to: [],

      merge: "escalate",
    },
  ]);
});

it("GET /api/profiles は編集フォーム用に全フィールドを返す", async () => {
  t = await bootTidepool({
    profileAdmin: {
      list: () => [
        {
          name: "restricted",
          outward_ceiling: "read",
          guidance: "Stay in your lane.",
          assignable_to: ["tako"],

          merge: "escalate",
        },
      ],
    },
  });

  const res = await api(t.baseUrl, "GET", "/api/profiles");

  expect(res.status).toBe(200);
  expect(res.json).toEqual({
    profiles: [
      {
        name: "restricted",
        outward_ceiling: "read",
        guidance: "Stay in your lane.",
        assignable_to: ["tako"],

        merge: "escalate",
      },
    ],
  });
});

it("GET /api/profiles は registry 未設定なら 503", async () => {
  t = await bootTidepool();
  expect((await api(t.baseUrl, "GET", "/api/profiles")).status).toBe(503);
});

// 危険な値の判定と拒否はドメイン側に1つだけ置く(ADR 0061 決定1): 扉は確認フラグをそのまま運び、判定は create-profile / update-profile の
// テストが見る。
it("POST は confirmDangerous をそのまま createProfile へ運ぶ", async () => {
  const calls: CreateProfileInput[] = [];
  t = await bootTidepool({
    profileAdmin: {
      create: async (input) => {
        calls.push(input);
      },
    },
  });

  const res = await api(t.baseUrl, "POST", "/api/profiles", {
    name: "powerful",
    outward_ceiling: "read",
    guidance: "Merges on green.",
    assignable_to: [],

    merge: "auto_if_ci_green",
    confirmDangerous: true,
  });

  expect(res.status).toBe(201);
  expect(calls).toEqual([
    {
      name: "powerful",
      outward_ceiling: "read",
      guidance: "Merges on green.",
      assignable_to: [],

      merge: "auto_if_ci_green",
      confirmDangerous: true,
    },
  ]);
});

it("PATCH /api/profiles/:name は URL の名前と body を updateProfile へ渡し、200 を返す", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootTidepool({
    profileAdmin: {
      update: async (input) => {
        calls.push(input);
      },
    },
  });

  const res = await api(t.baseUrl, "PATCH", "/api/profiles/restricted", {
    guidance: "Updated guidance.",
    assignable_to: ["tako"],

    merge: "escalate",
    outward_ceiling: "external_append",
  });

  expect(res.status).toBe(200);
  expect(res.json).toEqual({});
  expect(calls).toEqual([
    {
      name: "restricted",
      outward_ceiling: "external_append",
      guidance: "Updated guidance.",
      assignable_to: ["tako"],

      merge: "escalate",
    },
  ]);
});

it("PATCH も confirmDangerous をそのまま updateProfile へ運ぶ", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootTidepool({
    profileAdmin: {
      update: async (input) => {
        calls.push(input);
      },
    },
  });

  const res = await api(t.baseUrl, "PATCH", "/api/profiles/roaming", {
    assignable_to: ["*"],
    confirmDangerous: true,
  });

  expect(res.status).toBe(200);
  expect(calls).toEqual([{ name: "roaming", assignable_to: ["*"], confirmDangerous: true }]);
});

it("不正入力は 400(POST/PATCH とも zod で拒否)", async () => {
  t = await bootTidepool({
    profileAdmin: {
      create: async () => {},
      update: async () => {},
    },
  });

  // name 欠落
  expect(
    (await api(t.baseUrl, "POST", "/api/profiles", { guidance: "g", assignable_to: [], merge: "escalate" })).status,
  ).toBe(400);
  // 未知キー(strictObject を extend しても strict が残る)
  expect(
    (
      await api(t.baseUrl, "PATCH", "/api/profiles/x", {
        guidance: "g",
        assignable_to: [],

        merge: "escalate",
        bogus: 1,
      })
    ).status,
  ).toBe(400);
});

it("POST/PATCH は profileAdmin 未設定なら 503", async () => {
  t = await bootTidepool();
  expect(
    (await api(t.baseUrl, "POST", "/api/profiles", { name: "x", guidance: "g", assignable_to: [], merge: "escalate", outward_ceiling: "read" })).status,
  ).toBe(503);
  expect(
    (await api(t.baseUrl, "PATCH", "/api/profiles/x", { guidance: "g", assignable_to: [], merge: "escalate" })).status,
  ).toBe(503);
});

// --- 部分パッチ(issue #266 / ADR 0086) ---

/** 部分パッチ系のテストが共有する形: update だけ配線し、届いた入力を集める。 */
async function bootUpdateOnly(calls: UpdateProfileInput[]): Promise<Tidepool> {
  return bootTidepool({
    profileAdmin: {
      update: async (input) => {
        calls.push(input);
      },
    },
  });
}

it("PATCH は触っていないフィールドを載せない — guidance だけのパッチは 409 にならず、そのまま届く", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootUpdateOnly(calls);

  const res = await api(t.baseUrl, "PATCH", "/api/profiles/roamer", { guidance: "Reworded." });

  expect(res.status).toBe(200);
  expect(calls).toEqual([{ name: "roamer", guidance: "Reworded." }]);
});

it("PATCH の空配列は安全側 — 確認なしで通る", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootUpdateOnly(calls);

  const res = await api(t.baseUrl, "PATCH", "/api/profiles/roamer", {
    assignable_to: [],

  });

  expect(res.status).toBe(200);
  expect(calls).toEqual([{ name: "roamer", assignable_to: [] }]);
});

it("空パッチ {} は 200 — no-change の扱いは domain 側(コミットなしの成功)", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootUpdateOnly(calls);

  const res = await api(t.baseUrl, "PATCH", "/api/profiles/roamer", {});

  expect(res.status).toBe(200);
  expect(calls).toEqual([{ name: "roamer" }]);
});

it("部分パッチでも未知キーは 400 — strict は緩めない", async () => {
  const calls: UpdateProfileInput[] = [];
  t = await bootUpdateOnly(calls);

  expect((await api(t.baseUrl, "PATCH", "/api/profiles/roamer", { bogus: 1 })).status).toBe(400);
  expect(calls).toEqual([]);
});
