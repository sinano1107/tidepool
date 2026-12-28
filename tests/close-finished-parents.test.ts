import { describe, expect, it } from "vitest";
import { applyPlan, decide, type Graphql, type Issue, MARKER, type Parent, planRun, readParents } from "../scripts/close-finished-parents.js";

const issue = (number: number, fields: Partial<Issue> = {}): Issue => ({
  id: `I_${number}`,
  number,
  ref: `#${number}`,
  closed: false,
  stateReason: null,
  firstClosedAt: null,
  labels: [],
  subIssues: [],
  ...fields,
});
const closed = (number: number, at: string, fields: Partial<Issue> = {}): Issue =>
  issue(number, { closed: true, stateReason: "COMPLETED", firstClosedAt: at, ...fields });
const parent = (number: number, subIssues: Issue[], fields: Partial<Parent> = {}): Parent => ({ ...issue(number, { subIssues }), comments: [], ...fields });
const comment = (createdAt: string) => ({ url: `https://example.test/comment-${createdAt}`, createdAt });

describe("the decision for one parent", () => {
  it("does nothing while a sub-issue is open", () => {
    expect(decide(parent(1, [closed(2, "2026-12-01T00:00:00Z"), issue(3)]))).toMatchObject({ action: "nothing", why: expect.stringContaining("#3") });
  });

  it("does nothing while an issue below a closed sub-issue is open", () => {
    expect(decide(parent(1, [closed(2, "2026-12-01T00:00:00Z", { subIssues: [issue(3)] })]))).toMatchObject({ action: "nothing", why: expect.stringContaining("#3") });
  });

  it.each(["needs-triage", "needs-info", "ready-for-human", "wayfinder:map"])("does nothing to a finished parent labelled %s", (label) => {
    expect(decide(parent(1, [closed(2, "2026-12-01T00:00:00Z")], { labels: ["bug", label] }))).toMatchObject({ action: "nothing", why: expect.stringContaining(label) });
  });

  it.each(["NOT_PLANNED", "DUPLICATE", null])("hands over a parent with a sub-issue closed as %s, naming that sub-issue", (stateReason) => {
    const decision = decide(parent(1, [closed(2, "2026-12-01T00:00:00Z"), closed(3, "2026-12-02T00:00:00Z", { stateReason })]));
    expect(decision).toMatchObject({ action: "hand over", why: expect.stringContaining("#3") });
    expect(decision.why).not.toContain("#2");
  });

  it("hands over a parent with a comment newer than the first close, naming that comment", () => {
    const [before, after] = [comment("2026-12-01T00:00:00Z"), comment("2026-12-03T00:00:00Z")];
    const decision = decide(parent(1, [closed(2, "2026-12-04T00:00:00Z"), closed(3, "2026-12-02T00:00:00Z")], { comments: [before, after] }));
    expect(decision).toMatchObject({ action: "hand over", why: expect.stringContaining(after.url) });
    expect(decision.why).not.toContain(before.url);
  });

  it("names both reasons when a parent has both", () => {
    const newer = comment("2026-12-03T00:00:00Z");
    const { why } = decide(parent(1, [closed(2, "2026-12-02T00:00:00Z", { stateReason: "NOT_PLANNED" })], { comments: [newer] }));
    expect(why).toContain("#2");
    expect(why).toContain(newer.url);
  });

  it("closes a parent whose sub-issues are all closed as completed, with only older comments", () => {
    const finished = parent(1, [closed(2, "2026-12-02T00:00:00Z"), closed(3, "2026-12-03T00:00:00Z")], { labels: ["ready-for-agent"], comments: [comment("2026-12-01T00:00:00Z")] });
    expect(decide(finished)).toMatchObject({ action: "close", why: expect.stringMatching(/#2, #3/) });
  });
});

describe("the plan for a whole run", () => {
  const tickets = [closed(3, "2026-12-01T00:00:00Z"), closed(4, "2026-12-05T00:00:00Z")];
  const actions = (parents: Parent[]) => planRun(parents).map(({ parent, action }) => [parent.number, action]);

  it("closes a grandparent in the same run as its child, the child first", () => {
    const spec = parent(2, tickets);
    expect(actions([parent(1, [spec]), spec])).toEqual([
      [2, "close"],
      [1, "close"],
    ]);
  });

  it("hands over a grandparent whose comment is newer than the first ticket's close, though the spec closes only now", () => {
    const spec = parent(2, tickets);
    expect(actions([parent(1, [spec], { comments: [comment("2026-12-03T00:00:00Z")] }), spec])).toEqual([
      [2, "close"],
      [1, "hand over"],
    ]);
  });

  it("hands over a grandparent whose comment is older than the spec's own close but newer than the first ticket's", () => {
    const spec = closed(2, "2026-12-06T00:00:00Z", { subIssues: tickets });
    expect(actions([parent(1, [spec], { comments: [comment("2026-12-03T00:00:00Z")] })])).toEqual([[1, "hand over"]]);
  });

  it("leaves the grandparent of a spec it hands over alone", () => {
    const spec = parent(2, tickets, { comments: [comment("2026-12-03T00:00:00Z")] });
    expect(actions([parent(1, [spec]), spec])).toEqual([
      [2, "hand over"],
      [1, "nothing"],
    ]);
  });
});

describe("reading the issues", () => {
  interface Stored {
    number: number;
    under?: number;
    closed?: string;
    comments?: object[];
  }
  const said = (at: string, body = "text", author: object = { __typename: "User", login: "someone" }) => ({ url: `https://example.test/${at}`, createdAt: at, body, author });
  const BOT = { __typename: "Bot", login: "github-actions" };

  /** GitHub holding `stored`, two entries a page. `answer` rewrites one answered page. */
  const github = (stored: Stored[], answer = (_field: string, _number: number, page: { totalCount: number; nodes: unknown[] }): object => page): Graphql => {
    const under = (number: number) => stored.filter((issue) => issue.under === number);
    const node = ({ number, closed }: Stored) => ({
      id: String(number),
      number,
      repository: { nameWithOwner: "o/r" },
      state: closed ? "CLOSED" : "OPEN",
      stateReason: closed ? "COMPLETED" : null,
      closedAt: closed ?? null,
      labels: { nodes: [{ name: "ready-for-agent" }] },
      subIssuesSummary: { total: under(number).length },
      timelineItems: { nodes: closed ? [{ createdAt: closed }] : [] },
    });
    return <T>(query: string, { id, after = "0" }: Record<string, string>) => {
      const field = /(issues|subIssues|comments)\(first/.exec(query)?.[1] ?? "";
      const all =
        field === "issues" ? stored.filter((issue) => !issue.closed).map(node) : field === "subIssues" ? under(Number(id)).map(node) : (stored.find((issue) => issue.number === Number(id))?.comments ?? []);
      const end = Number(after) + 2;
      const page = answer(field, Number(id), { totalCount: all.length, nodes: all.slice(Number(after), end) });
      const connection = { pageInfo: { hasNextPage: end < all.length, endCursor: String(end) }, ...page };
      return (field === "issues" ? { repository: { issues: connection } } : { node: { [field]: connection } }) as T;
    };
  };
  const planned = (graphql: Graphql) => {
    const { parents, unreadable } = readParents(graphql);
    return { plan: planRun(parents).map(({ parent, action }) => [parent.ref, action]), unreadable };
  };
  const FAMILY: Stored[] = [
    { number: 9 },
    { number: 8 },
    { number: 1, comments: [said("2026-11-01T00:00:00Z")] },
    { number: 2, under: 1 },
    ...[3, 4, 5].map((number) => ({ number, under: 2, closed: `2026-12-0${number}T00:00:00Z` })),
  ];

  it("reads every open issue that has sub-issues, over all the pages", () => {
    const tickets = [3, 4, 5].map((number) => ({ ref: `o/r#${number}`, closed: true, stateReason: "COMPLETED", firstClosedAt: `2026-12-0${number}T00:00:00Z`, subIssues: [] }));
    const spec = { ref: "o/r#2", closed: false, labels: ["ready-for-agent"], subIssues: tickets };
    const { parents, unreadable } = readParents(github(FAMILY));
    expect(parents).toHaveLength(2);
    expect(parents).toMatchObject([
      { ref: "o/r#1", subIssues: [spec], comments: [{ createdAt: "2026-11-01T00:00:00Z" }] },
      { ...spec, comments: [] },
    ]);
    expect(unreadable).toEqual([]);
  });

  it.each<[string, (field: string, number: number, page: { totalCount: number; nodes: unknown[] }) => object, string[]]>([
    ["comments that never fill the count", (field, number, page) => (field === "comments" && number === 2 ? { ...page, totalCount: 1 } : page), ["o/r#2"]],
    ["sub-issues that never fill the count", (field, number, page) => (field === "subIssues" && number === 2 ? { ...page, nodes: page.nodes.slice(1) } : page), ["o/r#1", "o/r#2"]],
    ["sub-issues hidden from both the list and its count", (field, number) => (field === "subIssues" && number === 2 ? { totalCount: 0, nodes: [] } : {}), ["o/r#1", "o/r#2"]],
    [
      "a page that fails",
      (field, number, page) => {
        if (field === "comments" && number === 2) throw new Error("gh api graphql:\nHTTP 502");
        return page;
      },
      ["o/r#2"],
    ],
  ])("never closes an issue with %s, nor its ancestor, and still judges the others", (_case, answer, refs) => {
    const others: Stored[] = [{ number: 6 }, { number: 7, under: 6, closed: "2026-12-01T00:00:00Z" }];
    const { plan, unreadable } = planned(github([...FAMILY, ...others], (field, number, page) => ({ ...page, ...answer(field, number, page) })));
    expect(plan.filter(([, action]) => action !== "nothing")).toEqual([["o/r#6", "close"]]);
    expect(unreadable.map((line) => line.split(":")[0]).sort()).toEqual(refs);
  });

  it("gives the whole reason on the unreadable issue's own line", () => {
    const failing = github(FAMILY, (field, number, page) => {
      if (field === "comments" && number === 2) throw new Error("gh api graphql:\nHTTP 502");
      return page;
    });
    expect(planned(failing).unreadable).toEqual(["o/r#2: gh api graphql: HTTP 502"]);
  });

  it("does not count the run's own comments as newer ones, and counts every other", () => {
    const late = (body?: string, author?: object) => planned(github([...FAMILY.slice(3), { number: 1, comments: [said("2026-12-09T00:00:00Z", body, author)] }])).plan[1];
    expect(late(`closing\n${MARKER}`, BOT)).toEqual(["o/r#1", "close"]);
    expect(late("the macOS suite failed", BOT)).toEqual(["o/r#1", "hand over"]);
    expect(late(`> ${MARKER}`)).toEqual(["o/r#1", "hand over"]);
  });

  it("takes a closed issue's current close when it has no close event", () => {
    const family: Stored[] = [{ number: 1, comments: [said("2026-12-02T00:00:00Z")] }, { number: 2, under: 1, closed: "2026-12-01T00:00:00Z" }];
    const withoutEvents = github(family, (_field, _number, page) => ({ ...page, nodes: page.nodes.map((node) => ({ ...(node as object), timelineItems: { nodes: [] } })) }));
    expect(planned(withoutEvents).plan).toEqual([["o/r#1", "hand over"]]);
  });
});

describe("carrying out the plan", () => {
  const spec = parent(2, [closed(3, "2026-12-01T00:00:00Z")]);
  const origin = parent(1, [spec]);
  /** The `gh` commands run for `parents`, a comment as its command and body. */
  const calls = (parents: Parent[], fails = "") => {
    const made: string[] = [];
    const run = () =>
      applyPlan(planRun(parents), (args, input) => {
        made.push(args.join(" ") + (input ? `\n${input}` : ""));
        if (fails && args.join(" ").startsWith(fails)) throw new Error("HTTP 502");
        return "";
      });
    return { made, run };
  };

  it("comments with the reason and the marker, then closes as completed", () => {
    const { made, run } = calls([spec]);
    run();
    expect(made).toEqual([expect.stringMatching(/^issue comment 2 --body-file -\n.*#3/s), "issue close 2 --reason completed"]);
    expect(made[0]).toContain(MARKER);
  });

  it("comments, then moves the labels it hands over with, removing only those present", () => {
    const labelled = (number: number, labels: string[]) => parent(number, [closed(9, "2026-12-01T00:00:00Z", { stateReason: "NOT_PLANNED" })], { labels });
    const { made, run } = calls([labelled(5, ["bug", "ready-for-agent"]), labelled(6, ["auto-triaged", "ready-for-agent"]), labelled(7, ["bug"])]);
    run();
    expect(made).toEqual([
      expect.stringMatching(/^issue comment 5 --body-file -\n.*#9/s),
      "issue edit 5 --add-label needs-triage --remove-label ready-for-agent",
      expect.stringMatching(/^issue comment 6 /),
      "issue edit 6 --add-label needs-triage --remove-label auto-triaged --remove-label ready-for-agent",
      expect.stringMatching(/^issue comment 7 /),
      "issue edit 7 --add-label needs-triage",
    ]);
    expect(made[0]).toContain(MARKER);
  });

  it("makes no call for a parent it does nothing to", () => {
    const { made, run } = calls([parent(1, [issue(2)])]);
    run();
    expect(made).toEqual([]);
  });

  it.each(["issue comment 2", "issue close 2"])("stops before the ancestor when `gh %s` fails", (command) => {
    const { made, run } = calls([origin, spec], command);
    expect(run).toThrow("HTTP 502");
    expect(made.filter((call) => call.includes(" 1 "))).toEqual([]);
    expect(made.at(-1)).toMatch(new RegExp(`^${command}`));
  });
});
