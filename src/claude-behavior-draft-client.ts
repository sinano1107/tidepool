import { z } from "zod";
import type { BoardCallAnswer, BoardCallSetting } from "./board-call-usage.js";
import { definitionsOf, withDefinitions } from "./board-terms.js";
import { runClaudeBoardCallJson } from "./claude-board-call-runner.js";
import type { ExecFn } from "./claude-worker.js";
import { TIER_DEFINITION_RULE } from "./meta-review.js";
import {
  type BehaviorDraft,
  type BehaviorDraftClient,
  type BehaviorDraftInput,
  behaviorDraftInputFields,
  explain,
  type StopBehaviorDraftInput,
  stopBehaviorDraftInputFields,
} from "./retrospective.js";

// mirrors BehaviorDraft: the model's reply is untrusted input and lands in the memory store
const draftSchema = z.object({
  path: z.string().min(1),
  title: z.string().min(1),
  text: z.string().min(1),
  addressee: z.enum(["worker", "all"]),
});

/** What the worker was given at its spawn and by the skills it invoked (ADR 0314 決定3・4 / ADR 0320 決定3 / ADR 0325 決定3) —— both
 *  drafts read the same fields; a null is explained only when the input holds one (ADR 0432 決定4). */
const spawnTextFields = (
  input: BehaviorDraftInput | StopBehaviorDraftInput,
  f: Pick<ReturnType<typeof behaviorDraftInputFields>, "agent_definition" | "board_text" | "workspace_instructions" | "task" | "skills" | "skills_followed">,
) => {
  const when = explain(input, {
    workspace_instructions: `, ${f.workspace_instructions} as evidence about that session`,
    agent_definition_null: " (null when not recorded)",
    task_null: "; null when not recorded",
    skills_null: " (both null when not recorded)",
  });
  return `${f.agent_definition}${when.agent_definition_null}, ${f.board_text}${when.workspace_instructions}, task (${f.task}${when.task_null}), ${f.skills_followed} and ${f.skills}${when.skills_null}`;
};

/** The question the board asks once an objection's cause says an agent should
 *  learn from it (ADR 0120 決定1(b)(c)): word one standing rule a human can approve. */
function buildPrompt(input: BehaviorDraftInput): string {
  const f = behaviorDraftInputFields(input);
  const when = explain(input, {
    written: ` ${f.written}`,
    rca_findings: ` ${withDefinitions("When the input carries rca_findings, the task's root-cause reviews have settled: draft from what they found.", "settled")} ${f.rca_findings}`,
    human_stop: ` ${f.human_stop}`,
  });
  return (
    "You draft agent memory for a work-tracking board. A human objected to one entry of a worker's " +
    "log and left steering comments; the objection's cause says an agent should behave " +
    `${withDefinitions("differently from now on.", "objection")} Draft ONE behavior rule — a standing instruction a human will approve ` +
    `later — from ${f.entry}, ${f.steering}, ${f.memory_read}, ${spawnTextFields(input, f)}, ${f.notes}, ${f.commits}, and ` +
    `task_log. ${f.entry_id}${when.written} ${f.task_log}${when.rca_findings} ${f.actor} ${responseFields(input, "the worker who wrote the entry", f.index)}` +
    `${when.human_stop}\n\n` +
    `Input:\n${JSON.stringify(input, null, 2)}`
  );
}

/** The question the board asks once a human stop's attribution says an agent should learn from it (ADR 0310 決定4):
 *  the same one rule, drafted from the human's testimony weighed against what the session did. */
function buildStopPrompt(input: StopBehaviorDraftInput): string {
  const f = stopBehaviorDraftInputFields(input);
  const when = explain(input, {
    actions_null: "; actions is null when the sequence could not be read",
    rca_findings: ` ${withDefinitions("When the input carries rca_findings, the root-cause reviews of the stop have settled: draft from what they found.", "settled")}`,
  });
  const rcaFindingsField = explain(input, { rca_findings: ` ${f.rca_findings}` }).rca_findings;
  return (
    `You draft agent memory for a work-tracking board. A human stopped a running worker session; ${f.human_stop}, ` +
    `and the stop's attribution says an agent should behave differently from now on. ${definitionsOf("attribution")} Draft ONE ` +
    "behavior rule — a standing instruction a human will approve later — from that testimony weighed against what the worker " +
    `actually did: task_log, ${f.notes}, ${f.commits}, ${f.memory_read}, ${spawnTextFields(input, f)}, and ${f.actions}${when.actions_null}.${when.rca_findings} ` +
    `${f.task_log}${rcaFindingsField} ${responseFields(input, "the worker who ran the session", f.index)}\n\n` +
    `Input:\n${JSON.stringify(input, null, 2)}`
  );
}

/** The fields both questions share; `workerPhrase` says whose rule addressee "worker" means, and `index` is the input's own
 *  description of its index. The index is named only when the input holds one (ADR 0432 決定4). */
const responseFields = (input: BehaviorDraftInput | StopBehaviorDraftInput, workerPhrase: string, index: string) =>
  `${definitionsOf("definition")} Respond with ONLY a single JSON object (no markdown fences, no prose) ` +
  'with these fields: "path" (string — a "/"-separated hierarchy in English, such as build/tests' +
  `${explain(input, { index: "; place it under an existing branch of the index when one fits" }).index}), ` +
  '"title" (string — a short name for the rule, in English), "text" (string — the rule itself, in English, ' +
  `stated so it stays true wherever it applies), and "addressee" ("worker" when the rule is for ${workerPhrase}, ` +
  '"all" when every agent should follow it). ' +
  `${TIER_DEFINITION_RULE} ${index}`;

/** The real BehaviorDraftClient (issue #617): a headless one-shot `claude -p`
 *  call through the same runner as the attribution client; model / effort come
 *  from the execution-setting table row the caller resolved for the Board call. */
export class ClaudeBehaviorDraftClient implements BehaviorDraftClient {
  private readonly exec: ExecFn;

  constructor(options: { exec: ExecFn }) {
    this.exec = options.exec;
  }

  async draft(input: BehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>> {
    return runClaudeBoardCallJson(
      { exec: this.exec, label: "behavior draft", prompt: buildPrompt(input), setting, reasoning: true },
      draftSchema,
    );
  }

  async draftFromStop(input: StopBehaviorDraftInput, setting: BoardCallSetting): Promise<BoardCallAnswer<BehaviorDraft>> {
    return runClaudeBoardCallJson(
      { exec: this.exec, label: "stop behavior draft", prompt: buildStopPrompt(input), setting, reasoning: true },
      draftSchema,
    );
  }
}
