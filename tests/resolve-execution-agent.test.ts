import { describe, expect, it } from "vitest";
import { resolveExecutionAgent } from "../src/agent.js";
import {
  InvalidAgentDefinitionError,
  type Registry,
  UnknownAgentError,
} from "../src/registry.js";

function makeRegistry(
  agents: Record<string, {
    authority: string;
    provider?: string;
    unknownFields?: string[];
  }>,
): Registry {
  return {
    commit: "0".repeat(40),
    agents: Object.fromEntries(
      Object.entries(agents).map(([name, a]) => [
        name,
        {
          name,
          version: "0.0.1",
          authority: a.authority,
          description: `${name} agent`,
          provider: [a.provider ?? "anthropic"],
          unknownFields: a.unknownFields ?? [],
          skills: ["*"],
          systemPrompt: `You are ${name}.`,
        },
      ]),
    ),
    authority: {
      standard: { name: "standard", guidance: "Prefer reversible actions.", outward_ceiling: "read" },
    },
    workspaces: {},
    proxiedServers: {},
  };
}

describe("resolveExecutionAgent(ADR 0012 / issue #36: spawn 時の assignee 解決)", () => {
  it("taskAssignee が null のとき、盤面既定の agent 名で解決する", () => {
    const registry = makeRegistry({ deckhand: { authority: "standard" } });
    const resolved = resolveExecutionAgent(registry, "deckhand", null, "work");
    expect(resolved.name).toBe("deckhand");
    expect(resolved.definition.name).toBe("deckhand");
    expect(resolved.profile.name).toBe("standard");
  });

  it("taskAssignee が指定されていれば、盤面既定と異なっていてもその agent 名で解決する", () => {
    const registry = makeRegistry({
      deckhand: { authority: "standard" },
      navigator: { authority: "standard" },
    });
    const resolved = resolveExecutionAgent(registry, "deckhand", "navigator", "work");
    expect(resolved.name).toBe("navigator");
  });

  it("Object.prototype 由来のキー(toString 等)は未登録 agent 名として UnknownAgentError を投げる(issue #69)", () => {
    const registry = makeRegistry({ deckhand: { authority: "standard" } });
    expect(() => resolveExecutionAgent(registry, "deckhand", "toString", "work")).toThrow(
      UnknownAgentError,
    );
  });

  it("本当に toString という名前で登録された agent は従来どおり解決される(issue #69: false positive を起こさない)", () => {
    const registry = makeRegistry({ toString: { authority: "standard" } });
    const resolved = resolveExecutionAgent(registry, "toString", null, "work");
    expect(resolved.name).toBe("toString");
    expect(resolved.definition.name).toBe("toString");
    expect(resolved.profile.name).toBe("standard");
  });

  it("authority が Object.prototype 由来のキー(toString 等)を指す定義は unknown authority profile として拒否される(issue #69)", () => {
    const registry = makeRegistry({ deckhand: { authority: "toString" } });
    expect(() => resolveExecutionAgent(registry, "deckhand", null, "work")).toThrow(
      new InvalidAgentDefinitionError("deckhand", 'unknown authority profile "toString"'),
    );
  });

  it("registry に無い authority profile を名指す定義は InvalidAgentDefinitionError を投げ、quarantine すべき agent 名と profile 名を運ぶ(issue #1648)", () => {
    const registry = makeRegistry({ deckhand: { authority: "ghost" } });
    try {
      resolveExecutionAgent(registry, "deckhand", null, "work");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidAgentDefinitionError);
      expect((err as InvalidAgentDefinitionError).agentName).toBe("deckhand");
      expect((err as InvalidAgentDefinitionError).message).toContain("ghost");
    }
  });

  it("registry に存在しない agent 名は UnknownAgentError を投げる", () => {
    const registry = makeRegistry({ deckhand: { authority: "standard" } });
    expect(() => resolveExecutionAgent(registry, "deckhand", "ghost", "work")).toThrow(UnknownAgentError);
    try {
      resolveExecutionAgent(registry, "deckhand", "ghost", "work");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(UnknownAgentError);
      expect((err as UnknownAgentError).agentName).toBe("ghost");
    }
  });

  it("provider が列挙にない定義は InvalidAgentDefinitionError を投げ、quarantine すべき agent 名を運ぶ(ADR 0097 決定1)", () => {
    const registry = makeRegistry({ deckhand: { authority: "standard", provider: "moonshto" } });
    try {
      resolveExecutionAgent(registry, "deckhand", null, "work");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(InvalidAgentDefinitionError);
      expect((err as InvalidAgentDefinitionError).agentName).toBe("deckhand");
    }
  });

  it("schema に無いキーが残る定義も pickup 解決で拒否され、その agent 名の quarantine に落ちる(issue #2694)", () => {
    const registry = makeRegistry({
      deckhand: { authority: "standard", unknownFields: ["providers"] },
    });
    const resolve = () => resolveExecutionAgent(registry, "deckhand", null, "work");
    expect(resolve).toThrow(InvalidAgentDefinitionError);
    expect(resolve).toThrow("agent deckhand: agent.md has keys it does not accept: providers.");
  });

  // ADR 0410 の配備: agent.md に段の行が残る agent は pickup で quarantine に入り、文面が `tier` キーを名指す
  it("段の行が残る定義は pickup 解決で tier キーを名指して拒否される(ADR 0410 決定1)", () => {
    const registry = makeRegistry({ deckhand: { authority: "standard", unknownFields: ["tier"] } });
    expect(() => resolveExecutionAgent(registry, "deckhand", null, "work")).toThrow("agent deckhand: agent.md has keys it does not accept: tier.");
  });
});
