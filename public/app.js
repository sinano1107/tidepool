var TidepoolRules = (() => {
  var __defProp = Object.defineProperty;
  var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
  var __getOwnPropNames = Object.getOwnPropertyNames;
  var __hasOwnProp = Object.prototype.hasOwnProperty;
  var __export = (target, all) => {
    for (var name in all)
      __defProp(target, name, { get: all[name], enumerable: true });
  };
  var __copyProps = (to, from, except, desc) => {
    if (from && typeof from === "object" || typeof from === "function") {
      for (let key of __getOwnPropNames(from))
        if (!__hasOwnProp.call(to, key) && key !== except)
          __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
    }
    return to;
  };
  var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

  // src/webui-rules.ts
  var webui_rules_exports = {};
  __export(webui_rules_exports, {
    EFFORT_LEVELS: () => EFFORT_LEVELS,
    amendments: () => amendments,
    assigneesThatCanTake: () => assigneesThatCanTake,
    conversationBlocks: () => conversationBlocks,
    copiedOriginalLanguage: () => copiedOriginalLanguage,
    displayedToReport: () => displayedToReport,
    hasWorkspaceField: () => hasWorkspaceField,
    humanCompletionReviewFields: () => humanCompletionReviewFields,
    isSettled: () => isSettled,
    leaveCiRedCarriesMeaning: () => leaveCiRedCarriesMeaning,
    messageIds: () => messageIds,
    normalizeText: () => normalizeText,
    raisesCompletionReview: () => raisesCompletionReview,
    reviewDesignationCarriesMeaning: () => reviewDesignationCarriesMeaning,
    reviewFlagCarriesMeaning: () => reviewFlagCarriesMeaning,
    spoken: () => spoken,
    unreadLineAt: () => unreadLineAt,
    whyAssigneeCannotTake: () => whyAssigneeCannotTake,
    whyBlank: () => whyBlank,
    whyExecutionRequestIsInert: () => whyExecutionRequestIsInert,
    whyInvalidClockTime: () => whyInvalidClockTime,
    whyInvalidEffort: () => whyInvalidEffort,
    whyInvalidOffset: () => whyInvalidOffset,
    whyInvalidPrice: () => whyInvalidPrice,
    whyInvalidProviderRank: () => whyInvalidProviderRank,
    whyInvalidRegistryName: () => whyInvalidRegistryName,
    whyInvalidSkillAllowlist: () => whyInvalidSkillAllowlist,
    whyNotPositiveInteger: () => whyNotPositiveInteger,
    whyReviewDesignationIsInert: () => whyReviewDesignationIsInert,
    whyReviewFlagIsInert: () => whyReviewFlagIsInert,
    writtenByHuman: () => writtenByHuman
  });

  // src/clock-time.ts
  function whyInvalidClockTime(value) {
    return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) ? void 0 : "time must be HH:MM between 00:00 and 23:59";
  }

  // src/conversation-messages.ts
  var HANDLINGS = ["repair", "fixed", "tracked", "left", "not_a_problem"];
  var GROUPED = { finding: "findings", finding_answer: "finding_answers" };
  var isKind = (kind) => (entry) => entry.kind === kind;
  var runKey = (entry) => "worker_spawned_event_id" in entry ? `${entry.task_id} ${entry.actor_id} ${entry.worker_spawned_event_id}` : entry.id;
  function sessionHue(rootId, index) {
    const start = [...rootId].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 360, 0);
    return (start + index * 137.508) % 360;
  }
  function amendments(entries) {
    const shown = new Set(entries.map(({ id }) => id));
    const amended = /* @__PURE__ */ new Map();
    for (const entry of entries) {
      if (entry.kind !== "decision" || entry.amends === void 0 || !shown.has(entry.amends)) continue;
      amended.set(entry.amends, [...amended.get(entry.amends) ?? [], entry.id]);
    }
    return amended;
  }
  var hasEvidence = ({ notes, operations }) => notes > 0 || ("count" in operations ? operations.count > 0 || operations.cut : operations.missing === "unreadable");
  function conversationBlocks({ id: rootId, sessions, entries }) {
    const colored = sessions.map((session, i) => ({ ...session, hue: sessionHue(rootId, i) }));
    const writerOf = (entry) => "worker_spawned_event_id" in entry ? colored.find(({ id, agent }) => id === entry.worker_spawned_event_id && agent === entry.actor_id) : void 0;
    const basis = new Set(entries.flatMap((entry) => entry.kind === "decision" ? entry.based_on ?? [] : []));
    const runs = [];
    for (const entry of entries) {
      const run = runs.at(-1);
      if (run && runKey(run[0]) === runKey(entry)) run.push(entry);
      else runs.push([entry]);
    }
    const sessionFold = (run, session) => {
      const ofSession = session ? runs.filter(([first]) => writerOf(first) === session) : [run];
      if (ofSession[0] !== run) return void 0;
      const facts = ofSession.flat().filter(isKind("fact")).filter(({ id }) => !basis.has(id));
      return facts.length > 0 || session && (hasEvidence(session) || "missing" in session.operations) ? { session, facts } : void 0;
    };
    const blocks = runs.map((run) => {
      const session = writerOf(run[0]);
      const fold = sessionFold(run, session);
      return {
        key: fold?.session?.id ?? run[0].id,
        first: run[0],
        session,
        fold,
        messages: run.flatMap((entry) => {
          if (entry.kind === "finding" || entry.kind === "finding_answer") {
            const alike = run.filter(isKind(entry.kind));
            if (entry !== alike[0]) return [];
            const groups = HANDLINGS.map((handling) => ({ handling, entries: alike.filter((one) => one.handling === handling) })).filter(({ entries: entries2 }) => entries2.length > 0);
            return [{ kind: GROUPED[entry.kind], groups }];
          }
          return entry.kind === "fact" && !basis.has(entry.id) ? [] : [entry];
        })
      };
    });
    const silent = colored.filter((session) => hasEvidence(session) && !runs.some(([first]) => writerOf(first) === session)).map((session) => ({ key: session.id, first: { id: session.id, task_id: session.task_id, actor_id: session.agent, created_at: session.started_at }, session, fold: { session, facts: [] }, messages: [] }));
    return [...blocks.filter(({ fold, messages }) => fold || messages.length > 0), ...silent].sort((a, b) => a.first.id - b.first.id);
  }
  var messageEntries = (message) => "groups" in message ? message.groups.flatMap(({ entries }) => entries) : [message];
  var messageIds = (message) => messageEntries(message).map(({ id }) => id);
  function unreadLineAt(blocks, unread) {
    for (const { messages } of blocks) {
      let at = messages.findIndex((message) => messageIds(message).some((id) => unread.has(id)));
      if (at < 0) continue;
      const first = messageIds(messages[at]).find((id) => unread.has(id));
      if (first !== messageIds(messages[at])[0]) return first;
      while (messages[at - 1]?.kind === "fact") at--;
      return messageIds(messages[at])[0];
    }
    return void 0;
  }
  function displayedToReport(messages, seen) {
    const furthest = messages.reduce((last, ids, at) => ids.some((id) => seen.has(id)) ? at : last, -1);
    return messages.flatMap((ids, at) => ids.filter((id) => seen.has(id) && (at < furthest || ids.every((other) => other > id || seen.has(other)))));
  }
  function withProse(entry, say) {
    const has = (field, kind, text) => text === void 0 ? {} : { [field]: say(field, kind, text) };
    switch (entry.kind) {
      case "fact":
        return { ...entry, ...has("fact", "fact", entry.fact) };
      case "decision":
        return {
          ...entry,
          ...has("decision", "decision", entry.decision),
          ...has("why", "why", entry.why),
          ...entry.rejected && { rejected: entry.rejected.map(({ option, why }, i) => ({ option: say(`rejected.${i}.option`, "option", option), why: say(`rejected.${i}.why`, "option_why", why) })) },
          ...has("caution", "caution", entry.caution)
        };
      case "finding":
      case "finding_answer":
        return {
          ...entry,
          // 答えた指摘の文は元の指摘のもので、作り直さない(ADR 0557 決定5)
          ...entry.kind === "finding" && has("finding", "finding", entry.finding),
          ...has("reason", "handled", entry.reason),
          ...has("where", "where", entry.where),
          ...has("repair_instruction", "repair_instruction", entry.repair_instruction)
        };
      case "completion":
        if ("line" in entry) return { ...entry, ...has("line", "line", entry.line) };
        return {
          ...entry,
          ...has("conclusion", "conclusion", entry.conclusion),
          checked: entry.checked.map((checked, i) => ({ ...checked, check: say(`checked.${i}`, "checked", checked.check) })),
          not_done: entry.not_done.map((item, i) => say(`not_done.${i}`, "not_done", item))
        };
      case "line":
        return { ...entry, ...has("line", "line", entry.line) };
      case "premise_breach":
        return { ...entry, ...has("line", "broken_premise", entry.line) };
      case "memory_write":
        return { ...entry, ...has("line", "memory_write", entry.line) };
      default:
        return entry;
    }
  }
  var answeredFindingText = ({ answered_finding: { id, finding } }, texts) => texts[id]?.finding ?? finding;
  var spoken = (entry, texts) => {
    const said = withProse(entry, (field, _, text) => texts[entry.id]?.[field] ?? text);
    return said.kind === "finding_answer" ? { ...said, answered_finding: { ...said.answered_finding, finding: answeredFindingText(said, texts) } } : said;
  };

  // src/claude-model-alias.ts
  function undatedClaudeId(model) {
    const m = /^(claude-[a-z]+-\d+)(?:-(\d{1,2})(?!\d))?/.exec(model);
    return m ? `${m[1]}-${m[2] ?? 0}` : void 0;
  }

  // src/effort.ts
  var EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
  var CLAUDE_EFFORT_RULES = {
    runsAsHigh: { "claude-opus-4-5": ["xhigh", "max"], "claude-opus-4-6": ["xhigh"], "claude-sonnet-4-6": ["xhigh"] },
    dropsEffort: ["claude-opus-4-0", "claude-opus-4-1", "claude-sonnet-4-0", "claude-sonnet-4-5", "claude-haiku-4-5"],
    dropsEffortPrefix: "claude-3-"
  };
  function whyInvalidEffort(provider, model, effort) {
    const outsideVocabulary = `effort must be one of ${EFFORT_LEVELS.join(" / ")}`;
    if (effort !== null && !EFFORT_LEVELS.includes(effort)) return outsideVocabulary;
    if (provider === "openai") return effort === null ? outsideVocabulary : void 0;
    const undated = undatedClaudeId(model);
    if (model.startsWith(CLAUDE_EFFORT_RULES.dropsEffortPrefix) || undated !== void 0 && CLAUDE_EFFORT_RULES.dropsEffort.includes(undated)) {
      return effort === null ? void 0 : `${model} takes no effort under the claude CLI's built-in model rules; write no effort (null)`;
    }
    if (effort === null) return outsideVocabulary;
    return undated && CLAUDE_EFFORT_RULES.runsAsHigh[undated]?.includes(effort) ? `${model} at effort ${effort} runs as high under the claude CLI's built-in model rules; write high` : void 0;
  }

  // src/pace-offset-rule.ts
  function whyInvalidOffset(value) {
    return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100 ? void 0 : "offset must be an integer between 0 and 100";
  }

  // src/positive-integer.ts
  function whyNotPositiveInteger(value) {
    return Number.isSafeInteger(value) && value > 0 ? void 0 : "must be a positive integer";
  }

  // src/price.ts
  function whyInvalidPrice(value) {
    return Number.isFinite(value) && value >= 0 ? void 0 : "price must be a finite non-negative number";
  }

  // src/provider.ts
  var PROVIDER_VALUES = ["anthropic", "openai", "moonshot"];
  function whyInvalidProviderRank(rank) {
    return rank.length === PROVIDER_VALUES.length && PROVIDER_VALUES.every((provider) => rank.includes(provider)) ? void 0 : `provider rank must list every provider exactly once (${PROVIDER_VALUES.join(" / ")})`;
  }

  // src/registry-name.ts
  function whyInvalidRegistryName(name) {
    if (name === "." || name === ".." || !/^[A-Za-z0-9_.-]+$/.test(name)) {
      return "must contain only letters, digits, '-', '_', '.' and not be '.' or '..'";
    }
    return void 0;
  }

  // src/required-text.ts
  var normalizeText = (value) => value.trim();
  var whyBlank = (value) => normalizeText(value) === "" ? "must not be blank" : void 0;

  // src/skill-allowlist.ts
  var SKILL_WILDCARD = "*";
  var SKILL_SCOPES = /* @__PURE__ */ new Set(["@workspace", "@host"]);
  var PLUGIN_GLOB_PATTERN = /^[^*@:]+:\*$/;
  function isPluginGlob(entry) {
    return PLUGIN_GLOB_PATTERN.test(entry);
  }
  function findSkillAllowlistError(skills) {
    for (const entry of skills) {
      if (entry === SKILL_WILDCARD) {
        if (skills.length !== 1) return { entry, reason: 'the "*" wildcard must be the only entry' };
        continue;
      }
      if (entry.startsWith("@")) {
        if (!SKILL_SCOPES.has(entry)) return { entry, reason: "unknown scope (only @workspace / @host)" };
        continue;
      }
      if (entry.includes("*") && !isPluginGlob(entry)) {
        return { entry, reason: 'a "*" may appear only as "*" alone or a "<name>:*" glob' };
      }
      if (entry === "") return { entry, reason: "empty skill name" };
    }
    return void 0;
  }
  function whyInvalidSkillAllowlist(skills) {
    return findSkillAllowlistError(skills)?.reason;
  }

  // src/task-status.ts
  var isSettled = (status) => status === "done" || status === "cancelled";

  // src/actor-id.ts
  var HUMAN_ACTOR_ID = "human";

  // src/webui-rules.ts
  function copiedOriginalLanguage(typed, copied, current) {
    const title = typed.title === void 0 ? void 0 : normalizeText(typed.title);
    const text = normalizeText(typed.text);
    const languages = new Set(copied.filter((c) => c?.text === text && c.title === title).map((c) => c.language));
    return languages.size === 1 ? [...languages][0] : current;
  }
  var writtenByHuman = (actorId) => actorId === HUMAN_ACTOR_ID;
  function whyNotReviewableWork(t) {
    if (t.type !== "work") return "completion review fires for work tasks only";
    if (t.examinee) return "an Interview examinee's answer is evaluated only by its Interview's scoring";
    return void 0;
  }
  function whyNotReviewPoint(t) {
    if (t.parent_id && !t.review_flag && !t.risk_flag) {
      return "a child task's completion raises a review only with review_flag or risk_flag";
    }
    return void 0;
  }
  var HUMAN_REVIEW_FIELDS = "a human-assigned task accepts review fields only at completion with a task branch";
  function whyReviewDesignationIsInert(t) {
    return whyNotReviewableWork(t) ?? (t.assignee === HUMAN_ACTOR_ID ? HUMAN_REVIEW_FIELDS : whyNotReviewPoint(t));
  }
  function whyReviewFlagIsInert(t) {
    const refusal = whyNotReviewableWork(t);
    if (refusal) return refusal;
    if (t.assignee === HUMAN_ACTOR_ID) return HUMAN_REVIEW_FIELDS;
    return t.parent_id ? void 0 : "every root is already reviewed on completion";
  }
  function raisesCompletionReview(t) {
    return (t.assignee !== HUMAN_ACTOR_ID || t.has_task_branch) && whyNotReviewableWork(t) === void 0 && whyNotReviewPoint(t) === void 0;
  }
  function humanCompletionReviewFields(t) {
    const eligible = t.assignee === HUMAN_ACTOR_ID && t.has_task_branch && whyNotReviewableWork(t) === void 0;
    return {
      flag: eligible && !!t.parent_id && !t.risk_flag,
      designation: eligible && whyNotReviewPoint(t) === void 0
    };
  }
  function whyExecutionRequestIsInert(t, field) {
    if (t.type === "interview" && field === "priority") return "an Interview root runs at the board's review priority; its tier is the measured tier";
    return t.type === "review" ? "a review task runs at its review_tier; tier and priority are for work tasks only" : void 0;
  }
  function whyAssigneeCannotTake(name, type, resolvesToBuiltIn) {
    return (type === "work" || type === "question") && resolvesToBuiltIn ? `agent ${name} is the built-in agent, which runs only reviews, Interviews, memory repairs and routing repairs` : void 0;
  }
  function assigneesThatCanTake(candidates, type) {
    return candidates.assignees.filter((name) => whyAssigneeCannotTake(name, type, candidates.builtIns.includes(name)) === void 0);
  }
  var hasWorkspaceField = (t) => !t.parent_id;
  var leaveCiRedCarriesMeaning = (t) => t.type === "work" && !t.parent_id && !t.examinee;
  var reviewDesignationCarriesMeaning = (t) => whyReviewDesignationIsInert(t) === void 0;
  var reviewFlagCarriesMeaning = (t) => whyReviewFlagIsInert(t) === void 0;
  return __toCommonJS(webui_rules_exports);
})();

// webui/queue-screen.tsx
const AUTO_SCROLL_EDGE = 60;
const AUTO_SCROLL_SPEED = 900;
function TpQueueList({ tasks, onReorder, onFront, headId }) {
  const gap = 6;
  const { QueueItem } = window.TidepoolDesignSystem_8a0ead;
  const itemEls = React.useRef(/* @__PURE__ */ new Map());
  const lastTops = React.useRef(/* @__PURE__ */ new Map());
  const skipFlip = React.useRef(false);
  const listEl = React.useRef(null);
  const latestTasks = React.useRef(tasks);
  latestTasks.current = tasks;
  const abortDrag = React.useRef(null);
  const orderKey = tasks.map((t) => t.id).join("|");
  const reduced = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const setRef = (id) => (el) => {
    if (el) itemEls.current.set(id, el);
    else itemEls.current.delete(id);
  };
  const clearStyles = (el) => {
    el.style.transition = "";
    el.style.transform = "";
    el.style.zIndex = "";
    el.style.filter = "";
    el.style.pointerEvents = "";
  };
  React.useLayoutEffect(() => {
    const tops = /* @__PURE__ */ new Map();
    tasks.forEach((t) => {
      const el = itemEls.current.get(t.id);
      if (el) tops.set(t.id, el.offsetTop);
    });
    if (skipFlip.current) {
      itemEls.current.forEach(clearStyles);
      skipFlip.current = false;
    } else if (!reduced()) {
      tasks.forEach((t) => {
        const el = itemEls.current.get(t.id);
        const last = lastTops.current.get(t.id);
        const top = tops.get(t.id);
        if (!el || last === void 0 || top === void 0) return;
        const dy = last - top;
        if (Math.abs(dy) < 1) return;
        el.style.transition = "none";
        el.style.transform = `translateY(${dy}px)`;
        el.getBoundingClientRect();
        el.style.transition = "transform 420ms var(--ease-tidal)";
        el.style.transform = "";
        el.addEventListener("transitionend", () => clearStyles(el), { once: true });
      });
    }
    lastTops.current = tops;
    return () => abortDrag.current?.();
  }, [orderKey]);
  const onHandleDown = (e, index, id) => {
    const list = listEl.current;
    const el = itemEls.current.get(id);
    const scroller = list?.closest(".tp-scroll");
    if (!onReorder || e.button > 0 || abortDrag.current || !list || !el || !scroller) return;
    e.preventDefault();
    const { pointerId, clientY: startY } = e;
    const rows = tasks.map((t) => itemEls.current.get(t.id));
    const layoutTop = () => list.getBoundingClientRect().top + el.offsetTop;
    const grabbedAt = startY - layoutTop();
    const hiddenBelow = Number.parseFloat(getComputedStyle(scroller).paddingBottom);
    let y = startY;
    let projected = index;
    let leftBand = false;
    let frame = 0;
    let lastTick = performance.now();
    let settling;
    el.style.zIndex = "5";
    el.style.transition = "none";
    el.style.filter = "drop-shadow(0 6px 14px rgba(23,33,30,0.22))";
    rows.forEach((row) => {
      if (row !== el) row.style.pointerEvents = "none";
    });
    const place = () => {
      const dy = y - grabbedAt - layoutTop();
      el.style.transform = `translateY(${dy}px) scale(1.02)`;
      const edge = el.offsetTop + dy + (dy >= 0 ? el.offsetHeight : 0);
      const mid = (row) => row.offsetTop + row.offsetHeight / 2;
      projected = dy >= 0 ? index + rows.filter((row, j) => j > index && mid(row) < edge).length : index - rows.filter((row, j) => j < index && mid(row) > edge).length;
      const shift = el.offsetHeight + gap;
      rows.forEach((row, j) => {
        if (j === index) return;
        const off = j > index && j <= projected ? -shift : j < index && j >= projected ? shift : 0;
        row.style.transition = "transform 260ms var(--ease-tidal)";
        row.style.transform = off ? `translateY(${off}px)` : "";
      });
    };
    const tick = (now) => {
      const view = scroller.getBoundingClientRect();
      const visibleBottom = view.bottom - hiddenBelow;
      const topBand = view.top + AUTO_SCROLL_EDGE;
      const bottomBand = visibleBottom - AUTO_SCROLL_EDGE;
      if (y >= topBand && y <= bottomBand) leftBand = true;
      const depthIntoTop = (leftBand ? topBand : Math.min(topBand, startY)) - y;
      const depthIntoBottom = y - (leftBand ? bottomBand : Math.max(bottomBand, startY));
      const queueBox = list.getBoundingClientRect();
      const step = (depth) => Math.ceil(Math.min(depth / AUTO_SCROLL_EDGE, 1) * AUTO_SCROLL_SPEED * (now - lastTick) / 1e3);
      if (depthIntoBottom > 0 && queueBox.bottom > visibleBottom) scroller.scrollTop += Math.min(step(depthIntoBottom), Math.ceil(queueBox.bottom - visibleBottom));
      if (depthIntoTop > 0 && queueBox.top < view.top) scroller.scrollTop -= Math.min(step(depthIntoTop), Math.ceil(view.top - queueBox.top));
      lastTick = now;
      place();
      frame = requestAnimationFrame(tick);
    };
    const stop = () => {
      cancelAnimationFrame(frame);
      clearTimeout(settling);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
    const abort = () => {
      stop();
      abortDrag.current = null;
      rows.forEach(clearStyles);
    };
    const onMove = (ev) => {
      if (ev.pointerId === pointerId) y = ev.clientY;
    };
    const onCancel = (ev) => {
      if (ev.pointerId === pointerId) abort();
    };
    const onUp = (ev) => {
      if (ev.pointerId !== pointerId) return;
      stop();
      y = ev.clientY;
      place();
      const target = rows[projected];
      const settle = target.offsetTop - el.offsetTop + (projected > index ? target.offsetHeight - el.offsetHeight : 0);
      el.style.transition = "transform 300ms var(--ease-tidal), filter 300ms var(--ease-tidal)";
      el.style.transform = settle ? `translateY(${settle}px)` : "";
      el.style.filter = "";
      settling = setTimeout(() => {
        if (projected === index) {
          abort();
          return;
        }
        abortDrag.current = null;
        const next = latestTasks.current.slice();
        const moved = next.splice(index, 1)[0];
        next.splice(projected, 0, moved);
        skipFlip.current = true;
        onReorder(next, id);
      }, reduced() ? 0 : 310);
    };
    abortDrag.current = abort;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    frame = requestAnimationFrame(tick);
  };
  return /* @__PURE__ */ React.createElement("div", { ref: listEl, style: { display: "flex", flexDirection: "column", gap, position: "relative" } }, tasks.map((t, i) => /* @__PURE__ */ React.createElement(
    "div",
    {
      key: t.id,
      ref: setRef(t.id),
      title: t.blocked ? "blocked \u2014 the slot skips this row until its children finish" : void 0,
      style: {
        userSelect: "none",
        position: "relative",
        // derived-blocked rows hold their queue position (the slot skips
        // them until the children finish) — hiding them would let the
        // displayed order lie about where a drop actually lands
        opacity: t.blocked ? 0.55 : void 0
      }
    },
    /* @__PURE__ */ React.createElement(QueueItem, { position: i + 1, task: t, skipped: t.skipped, skipReason: t.skipReason, heldReason: t.heldReason, frontInserted: t.frontInserted, flash: t.flash, isHead: t.id === headId, draggable: !!onReorder, onHandlePointerDown: (e) => onHandleDown(e, i, t.id), onFront: onFront ? () => onFront(t.id) : void 0 })
  )));
}
function FailureRow({ label, line, meta }) {
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--coral-4)", textTransform: "uppercase", letterSpacing: "0.08em" } }, label), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, minWidth: 0, fontSize: "var(--text-sm)", color: "var(--text-body)" } }, line), /* @__PURE__ */ React.createElement("span", { style: { flexBasis: "100%", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, meta));
}
function usageTime(iso) {
  const far = new Date(iso).getTime() - Date.now() > 20 * 60 * 60 * 1e3;
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", ...far && { weekday: "short" } });
}
function usageState(usage, arm) {
  const stop = (text) => ({ text, color: "var(--coral-4)" });
  const free = (text) => ({ text, color: "var(--tide-5)" });
  const mute = (text) => ({ text, color: "var(--text-muted)" });
  if (!usage) return !arm ? mute("idle") : free(arm.resetsAt ? `spend-down until ${usageTime(arm.resetsAt)}` : "spend-down \xB7 next window");
  if (usage.throttled) return stop((usage.usedPercent ?? 0) >= 100 ? `full until ${usageTime(usage.resetsAt)}` : `waits until ${usageTime(usage.resumesAt)}`);
  if (usage.spendDown) return free(`spend-down until ${usageTime(usage.resetsAt)}`);
  if (usage.limitUntil) return free(`free to ${Math.round(usage.limit)}% until ${usageTime(usage.limitUntil)}`);
  return usage.limit === 100 ? free("free to 100%") : mute("on pace");
}
function UsageRow({ provider, name, usage, arm, neverKept, onSpendDown }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const [open, setOpen] = React.useState(false);
  const state = usageState(usage, arm);
  const armLabel = usage ? "spend down" : "spend down next window";
  const says = arm === void 0 ? "follows week: a spend-down on week frees this window too." : neverKept ? "your share of this window is set to never, so the board may already use all of it. a spend-down would change nothing." : arm ? "new work may go past the pace line, up to 100%. the line holds again when that window resets." : `lets new work go past the pace line, up to 100%. ends on its own when ${usage ? "this window" : "the next window"} resets.`;
  return /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(
    "button",
    {
      type: "button",
      "aria-expanded": open,
      onClick: () => setOpen(!open),
      style: { display: "block", width: "100%", padding: "7px 0", border: "none", background: "none", textAlign: "left", cursor: "pointer", fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", color: "var(--text-body)" }
    },
    /* @__PURE__ */ React.createElement("span", { style: { display: "flex", flexWrap: "wrap", justifyContent: "space-between", gap: "0 12px", marginBottom: 5 } }, /* @__PURE__ */ React.createElement("span", null, name, usage?.model && usage.model !== name && ` \xB7 ${usage.model}`, usage && ` ${usage.usedPercent ?? "?"}%`), /* @__PURE__ */ React.createElement("span", { style: { color: state.color } }, state.text)),
    /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true", style: { display: "block", position: "relative", height: 6, borderRadius: 3, background: "var(--rock-2)" } }, usage && /* @__PURE__ */ React.createElement("span", { style: { position: "absolute", top: 0, bottom: 0, left: 0, width: `${Math.min(100, usage.usedPercent ?? 0)}%`, borderRadius: 3, background: usage.throttled ? "var(--coral-4)" : "var(--tide-4)" } }), usage && usage.limit !== usage.paceLine && /* @__PURE__ */ React.createElement("span", { "data-testid": "usage-pace-line", style: { position: "absolute", top: -3, height: 12, width: 2, left: `${Math.max(0, usage.paceLine)}%`, background: "var(--text-body)", opacity: 0.4 } }), usage && usage.limit < 100 && /* @__PURE__ */ React.createElement("span", { "data-testid": "usage-limit", style: { position: "absolute", top: -3, height: 12, width: 2, left: `${Math.max(0, usage.limit)}%`, background: "var(--text-body)" } }))
  ), open && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 12, padding: "2px 0 10px" } }, /* @__PURE__ */ React.createElement("p", { style: { flex: 1, minWidth: 0, margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, says), (arm || arm === null && !neverKept) && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", style: { flexShrink: 0 }, "aria-label": `${arm ? "cancel spend-down" : armLabel} ${provider} ${name}`, onClick: () => onSpendDown(provider, name, !arm) }, arm ? "cancel spend-down" : "spend down")));
}
function ProviderUsageCard({ providerUsage, spendDown, humanShares, onSpendDown }) {
  const { Card } = window.TidepoolDesignSystem_8a0ead;
  const shownProviders = [.../* @__PURE__ */ new Set([
    ...providerUsage.map((usage) => usage.provider),
    ...Object.keys(spendDown).filter((provider) => Object.values(spendDown[provider] ?? {}).some(Boolean))
  ])];
  if (shownProviders.length === 0) return null;
  return /* @__PURE__ */ React.createElement(Card, { style: { padding: "10px 12px", marginBottom: 14 } }, /* @__PURE__ */ React.createElement("div", { "data-testid": "provider-usage" }, /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 8 } }, "provider usage"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 12 } }, shownProviders.map((provider) => {
    const usage = providerUsage.find((candidate) => candidate.provider === provider);
    const arms = spendDown[provider] ?? {};
    const observed = usage?.windows ?? [];
    const unobserved = Object.keys(arms).filter((name) => (usage?.status === "observed" || arms[name]) && !observed.some((w) => w.window === name));
    const rows = [...observed.map((w) => ({ name: w.window, window: w })), ...unobserved.map((name) => ({ name, window: void 0 }))];
    return /* @__PURE__ */ React.createElement("div", { key: provider, "data-testid": `provider-usage-${provider}` }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", color: "var(--text-body)" } }, provider), usage && /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-xs)", color: usage.status === "observed" ? "var(--tide-5)" : "var(--coral-4)" } }, usage.status), usage?.plan && /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, usage.plan), usage?.observedAt && /* @__PURE__ */ React.createElement("span", { style: { marginLeft: "auto", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, "observed ", usageTime(usage.observedAt))), usage?.reason && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 3, fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, usage.reason), rows.map(({ name, window: window2 }) => /* @__PURE__ */ React.createElement(
      UsageRow,
      {
        key: `${name}:${window2?.model ?? ""}`,
        provider,
        name,
        usage: window2,
        arm: arms[name],
        neverKept: humanShares.some((share) => share.provider === provider && share.window === name && share.kept === "never"),
        onSpendDown
      }
    )));
  }))));
}
function QueueScreen({ data, paused, onTogglePause, spendDown, humanShares, onSpendDown, onFront, onDoneHuman, onReorder }) {
  const { Card, Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  const slot = data.slot;
  const headId = data.queue[0]?.id ?? null;
  React.useEffect(() => {
    lucide.createIcons();
  });
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Queue"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, "FIFO \xB7 new roots append \xB7 children follow their parent \xB7 reorder never resets \xB7 concurrency=1"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 10, minHeight: 30 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: slot.color, textTransform: "uppercase", letterSpacing: "0.08em" } }, "slot"), slot.taskId && /* @__PURE__ */ React.createElement(IdChip, { id: slot.taskId }), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, minWidth: 0, fontSize: "var(--text-sm)", color: !paused && !data.running ? "var(--text-muted)" : "var(--text-body)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, slot.line), /* @__PURE__ */ React.createElement(
    "button",
    {
      onClick: onTogglePause,
      "aria-pressed": paused,
      "aria-label": paused ? "resume pickup" : "pause pickup",
      title: paused ? "resume pickup \u2014 fires an immediate poll" : "pause pickup \u2014 running task finishes, nothing new starts",
      style: {
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        width: 28,
        height: 28,
        color: paused ? "#fff" : "var(--tide-4)",
        background: paused ? "var(--tide-4)" : "var(--surface-card)",
        border: "none",
        borderRadius: "var(--radius-full)",
        padding: 0,
        boxShadow: paused ? "var(--shadow-primary)" : "var(--shadow-card)",
        cursor: "pointer",
        transition: "background 120ms var(--ease-tidal), color 120ms var(--ease-tidal)"
      }
    },
    /* @__PURE__ */ React.createElement("span", { key: paused ? "play" : "pause", style: { display: "inline-flex", width: 13, height: 13 } }, /* @__PURE__ */ React.createElement("i", { "data-lucide": paused ? "play" : "pause", style: { width: 13, height: 13 } }))
  ), slot.meta && /* @__PURE__ */ React.createElement("span", { style: { flexBasis: "100%", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, slot.meta)), /* @__PURE__ */ React.createElement("div", { style: {
    height: 2,
    borderRadius: 1,
    marginBottom: 14,
    background: paused ? "repeating-linear-gradient(90deg, var(--rock-3) 0 8px, transparent 8px 14px)" : slot.color
  } }), data.pollFailureMeta && /* @__PURE__ */ React.createElement(FailureRow, { label: "poll", line: "last poll failed \xB7 the next poll retries", meta: data.pollFailureMeta }), /* @__PURE__ */ React.createElement(ProviderUsageCard, { providerUsage: data.providerUsage ?? [], spendDown, humanShares, onSpendDown }), /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 28 } }, /* @__PURE__ */ React.createElement(TpQueueList, { tasks: data.queue, onReorder, onFront, headId })), /* @__PURE__ */ React.createElement("h2", { style: { fontSize: "var(--text-lg)", margin: "0 0 2px" } }, "Your tasks"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 12px" } }, "outside the queue \u2014 you have your own scheduler"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, data.humanTasks.length === 0 && /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-muted)", margin: 0 } }, "none."), data.humanTasks.map((t) => /* @__PURE__ */ React.createElement(Card, { key: t.id, style: { display: "flex", alignItems: "center", gap: 10, padding: "12px 14px" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, t.id), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, fontSize: "var(--text-sm)", fontWeight: 500, color: "var(--text-heading)" } }, t.title, t.waiting && /* @__PURE__ */ React.createElement("span", { style: { display: "block", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", fontWeight: 400, color: "var(--text-muted)", overflowWrap: "anywhere" } }, t.waiting)), t.blocking && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--sun-4)" } }, "blocks ", t.blocking), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => onDoneHuman(t.id), "aria-label": `done ${t.id}` }, "Done")))));
}

// webui/triage-screen.tsx
function TpOptionDescription({ text }) {
  if (!text) return null;
  return /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", padding: "0 4px" } }, text);
}
function optionButtonStyle(picked, locked, off) {
  return {
    display: "flex",
    alignItems: "center",
    gap: 8,
    textAlign: "left",
    fontFamily: "var(--font-ui)",
    fontSize: "var(--text-sm)",
    fontWeight: picked ? 600 : 400,
    color: picked ? "#fff" : "var(--text-body)",
    background: picked ? "var(--tide-4)" : "var(--surface-recessed)",
    border: "none",
    boxShadow: picked ? "var(--shadow-primary)" : "none",
    borderRadius: "var(--radius-full)",
    padding: "11px 18px",
    minHeight: 44,
    cursor: locked || off ? "default" : "pointer",
    opacity: locked && !picked || off ? 0.45 : 1,
    transition: "background var(--duration-quick) var(--ease-tidal)"
  };
}
function TpCancelledTasks({ tasks, roots }) {
  if (tasks.length === 0) return null;
  return /* @__PURE__ */ React.createElement("div", { "data-testid": roots ? "falling-roots" : "discards", style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", padding: "0 4px" } }, roots ? "also cancels these placed roots:" : "discards the done work of:", /* @__PURE__ */ React.createElement("ul", { style: { margin: "2px 0 0", paddingLeft: 18 } }, tasks.map((d) => /* @__PURE__ */ React.createElement("li", { key: d.id }, /* @__PURE__ */ React.createElement("a", { href: `/api/tasks/${d.id}`, target: "_blank", rel: "noreferrer", style: { color: "var(--tide-4)" } }, d.title)))));
}
const ALLOWLIST_FLOOR_LABELS = { command: "\u30B3\u30DE\u30F3\u30C9", domain: "\u901A\u4FE1\u5148", board_sandbox: "\u901A\u4FE1\u5148\uFF08\u76E4\u9762\u306E sandbox\uFF09" };
const tpRefusedSubject = (subject) => {
  const line = subject.split("\n")[0].slice(0, 120);
  return line === subject ? line : `${line}\u2026`;
};
function TpAllowlistRefusals({ summary }) {
  if (!summary) return null;
  const isShown = (floor) => Boolean(summary[floor]?.refused.length || summary[floor]?.unobserved);
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "allowlist-refusals", style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", lineHeight: 1.6 } }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 600 } }, "\u8A31\u53EF\u30EA\u30B9\u30C8\u3067\u62D2\u307E\u308C\u305F\u64CD\u4F5C"), ["command", "domain", "board_sandbox"].map((floor) => {
    const shown = summary[floor];
    if (!shown || !isShown(floor)) return null;
    return /* @__PURE__ */ React.createElement("div", { key: floor }, floor === "domain" && isShown("board_sandbox") ? "\u901A\u4FE1\u5148\uFF08worker \u306E sandbox\uFF09" : ALLOWLIST_FLOOR_LABELS[floor], "\uFF1A", shown.refused.length === 0 ? "\u89B3\u6E2C\u3057\u3066\u3044\u307E\u305B\u3093" : /* @__PURE__ */ React.createElement(React.Fragment, null, shown.refused.map((r, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: r.subject }, i > 0 && "\u3001", /* @__PURE__ */ React.createElement("code", { title: r.subject, style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)" } }, tpRefusedSubject(r.subject)), " \xD7", r.count)), shown.cut && "\uFF08\u6570\u304C\u591A\u304F\u3001\u8A18\u9332\u3057\u306A\u304B\u3063\u305F\u901A\u4FE1\u5148\u3082\u3042\u308A\u307E\u3059\uFF09", shown.unobserved && "\uFF08\u62D2\u5426\u3092\u89B3\u6E2C\u3067\u304D\u306A\u304B\u3063\u305F session \u3082\u3042\u308A\u307E\u3059\uFF09"));
  }));
}
function TpWaterline({ progress }) {
  return /* @__PURE__ */ React.createElement("div", { style: { height: 2, background: "var(--rock-2)", position: "relative", borderRadius: 1 } }, /* @__PURE__ */ React.createElement("div", { style: { position: "absolute", inset: "0 auto 0 0", width: `${progress * 100}%`, background: "var(--tide-4)", borderRadius: 1, transition: "width var(--duration-slow) var(--ease-tidal)" } }));
}
function TpSegmentGauge({ total, filled }) {
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 5 } }, Array.from({ length: total }).map((_, i) => /* @__PURE__ */ React.createElement("div", { key: i, style: { flex: 1, height: 6, borderRadius: 999, background: i < filled ? "var(--tide-4)" : "var(--tide-2)", transition: "background var(--duration-calm) var(--ease-tidal)" } })));
}
function TpQuestionItemPicker({ item, value, locked, freeText, onChange, translated, disabled = [] }) {
  const { Input, Button, Select } = window.TidepoolDesignSystem_8a0ead;
  const [recipientName, setRecipientName] = React.useState(item.recipient?.candidates[0] ?? "");
  const [override, setOverride] = React.useState(false);
  const [overrideText, setOverrideText] = React.useState("");
  const [answerText, setAnswerText] = React.useState("");
  return /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-md)", fontWeight: "var(--weight-semibold)", color: "var(--text-heading)", marginBottom: item.detail ? 3 : 8, whiteSpace: "pre-wrap" } }, item.title), translated && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--tide-5)", marginBottom: item.detail ? 3 : 8, whiteSpace: "pre-wrap" } }, translated.title), item.detail && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 8, whiteSpace: "pre-wrap" } }, item.detail), translated && item.detail && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--tide-5)", marginBottom: 8, whiteSpace: "pre-wrap" } }, translated.detail), item.movedNote && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--sun-4)", marginBottom: 8, whiteSpace: "pre-wrap" } }, item.movedNote), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, item.recipient && !locked && recipientName && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Assignee",
      options: item.recipient.candidates,
      value: recipientName,
      onChange: (e) => {
        if (value === recipientName) onChange(e.target.value);
        setRecipientName(e.target.value);
      }
    }
  ), /* @__PURE__ */ React.createElement("button", { onClick: () => onChange(value === recipientName ? null : recipientName), style: optionButtonStyle(value === recipientName, false, false) }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1 } }, "register with ", recipientName)), /* @__PURE__ */ React.createElement(TpOptionDescription, { text: item.recipient.description })), item.options.map((o) => {
    const picked = value === o.label;
    const off = disabled.includes(o.label);
    return /* @__PURE__ */ React.createElement(React.Fragment, { key: o.label }, /* @__PURE__ */ React.createElement("button", { disabled: off, onClick: () => !locked && onChange(picked ? null : o.label), style: optionButtonStyle(picked, locked, off) }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1 } }, o.label), o.recommended && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: picked ? "var(--tide-2)" : "var(--tide-4)" } }, "recommended")), /* @__PURE__ */ React.createElement(TpOptionDescription, { text: o.description }), o.fallingRoots && /* @__PURE__ */ React.createElement(TpCancelledTasks, { tasks: o.fallingRoots, roots: true }), o.discards && /* @__PURE__ */ React.createElement(TpCancelledTasks, { tasks: o.discards }));
  }), locked && value && !item.options.some((o) => o.label === value) && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "#fff", background: "var(--tide-4)", borderRadius: "var(--radius-full)", padding: "11px 18px", boxShadow: "var(--shadow-primary)" } }, value), locked || !freeText ? null : item.options.length === 0 ? /* @__PURE__ */ React.createElement(
    Input,
    {
      multiline: true,
      rows: 2,
      placeholder: "answer \u2014 free text",
      value: answerText,
      onChange: (e) => {
        setAnswerText(e.target.value);
        onChange(TidepoolRules.whyBlank(e.target.value) ? null : TidepoolRules.normalizeText(e.target.value));
      }
    }
  ) : override ? /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 6, alignItems: "flex-end" } }, /* @__PURE__ */ React.createElement(Input, { multiline: true, rows: 2, placeholder: "override answer \u2014 free text", value: overrideText, onChange: (e) => setOverrideText(e.target.value), style: { flex: 1 } }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: !!TidepoolRules.whyBlank(overrideText), onClick: () => {
    onChange(TidepoolRules.normalizeText(overrideText));
    setOverride(false);
    setOverrideText("");
  } }, "Set")) : /* @__PURE__ */ React.createElement("button", { onClick: () => setOverride(true), style: { background: "none", border: "none", color: "var(--text-muted)", fontSize: "var(--text-xs)", cursor: "pointer", textAlign: "left", padding: "2px 0" } }, "override with free text\u2026")));
}
function TpTranslationNote({ result }) {
  if (result.status === "loading") return /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "\u2026");
  if (result.status === "throttled") {
    return /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-xs)", color: "var(--sun-4)" } }, "\u3044\u307E\u306F usage limit \u3067\u8A33\u3092\u6DFB\u3048\u3089\u308C\u307E\u305B\u3093 \u2014 \u539F\u6587\u306E\u307F");
  }
  return /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, result.message);
}
async function translateMemoryWording(translate, english, originals) {
  const out = { ...english };
  const back = {};
  for (const key of Object.keys(out)) {
    if (originals) {
      const r2 = await translate({ type: "to_english", text: originals[key] });
      if (r2.status !== "translated") throw new Error("translation is throttled right now");
      out[key] = r2.text;
    }
    const r = await translate({ type: "back_translation", text: out[key] });
    if (r.status !== "translated") throw new Error("translation is throttled right now");
    back[key] = r.text;
  }
  return { english: out, back };
}
function TpTierAmendment({ label, below, value, onChange }) {
  const { Select } = window.TidepoolDesignSystem_8a0ead;
  const [tiers, setTiers] = React.useState([]);
  React.useEffect(() => {
    api("GET /api/settings/execution").then(({ tiers: tiers2 }) => setTiers(tiers2)).catch(() => {
    });
  }, []);
  const options = below === void 0 ? tiers : tiers.slice(0, Math.max(tiers.findIndex((tier) => tier.name === below), 0));
  return /* @__PURE__ */ React.createElement(Select, { label, value, onChange: (e) => onChange(e.target.value), options: tierOptions(options, "as proposed") });
}
function TpAddTierAmendment({ proposed, onChange }) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [tiers, setTiers] = React.useState(null);
  const [draft, setDraft] = React.useState(proposed);
  React.useEffect(() => {
    api("GET /api/settings/execution").then(({ tiers: tiers2 }) => setTiers(tiers2)).catch(() => {
    });
  }, []);
  React.useEffect(() => {
    const changed = {};
    if (TidepoolRules.normalizeText(draft.name) !== proposed.name) changed.name = TidepoolRules.normalizeText(draft.name);
    if (TidepoolRules.normalizeText(draft.description) !== proposed.description) changed.description = TidepoolRules.normalizeText(draft.description);
    if (draft.position !== proposed.position) changed.position = draft.position;
    onChange(changed);
  }, [draft]);
  if (!tiers) return null;
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Name",
      mono: true,
      value: draft.name,
      onChange: (e) => setDraft({ ...draft, name: e.target.value }),
      placeholder: "a lowercase letter, then a-z 0-9 - _"
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Position",
      value: String(draft.position),
      options: Array.from({ length: tiers.length + 1 }, (_, p) => ({ value: String(p), label: tierPositionLabel(tiers, p) })),
      onChange: (e) => setDraft({ ...draft, position: Number(e.target.value) })
    }
  ), tierNeighbour("next tier above", tiers[draft.position]), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Description",
      value: draft.description,
      onChange: (e) => setDraft({ ...draft, description: e.target.value }),
      placeholder: "one line: the work the tier below cannot do and this one can"
    }
  ), tierNeighbour("next tier below", tiers[draft.position - 1]));
}
function TpInterviewAmendment({ proposed, onChange }) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [workspaces, setWorkspaces] = React.useState([]);
  const [draft, setDraft] = React.useState(proposed);
  React.useEffect(() => {
    api("GET /api/registry/candidates").then(({ workspaces: workspaces2 }) => setWorkspaces(workspaces2)).catch(() => {
    });
  }, []);
  React.useEffect(() => {
    const changed = {};
    for (const field of ["hypothesis", "measured_work", "workspace"]) {
      if (TidepoolRules.normalizeText(draft[field]) !== proposed[field]) changed[field] = TidepoolRules.normalizeText(draft[field]);
    }
    if (draft.targets.some((t, i) => t.effort !== proposed.targets[i].effort)) changed.targets = draft.targets;
    onChange(changed);
  }, [draft]);
  const options = [.../* @__PURE__ */ new Set([proposed.workspace, ...workspaces])].map((w) => ({ value: w, label: workspaces.includes(w) ? w : `${w} (not in the registry)` }));
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(Input, { label: "Hypothesis", multiline: true, rows: 2, value: draft.hypothesis, onChange: (e) => setDraft({ ...draft, hypothesis: e.target.value }) }), /* @__PURE__ */ React.createElement(Input, { label: "Measured work (optional)", multiline: true, rows: 2, value: draft.measured_work, onChange: (e) => setDraft({ ...draft, measured_work: e.target.value }) }), /* @__PURE__ */ React.createElement(Select, { label: "Real environment", options, value: draft.workspace, onChange: (e) => setDraft({ ...draft, workspace: e.target.value }) }), draft.targets.map((t, i) => /* @__PURE__ */ React.createElement(
    Input,
    {
      key: `${t.provider}/${t.model}`,
      label: `Effort \u2014 ${t.provider} / ${t.model}`,
      mono: true,
      value: t.effort ?? "",
      placeholder: "none",
      onChange: (e) => setDraft({ ...draft, targets: draft.targets.map((u, j) => j === i ? { ...u, effort: e.target.value.trim() || null } : u) })
    }
  )));
}
function TpMemoryAmendment({ candidateId, onTranslate, onChange, onDeadAddressee }) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [base, setBase] = React.useState(null);
  const [draft, setDraft] = React.useState({ title: "", text: "", addressee: "", originalTitle: "", originalText: "", annotations: [] });
  const [back, setBack] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [agentNames, setAgentNames] = React.useState([]);
  const [agentsError, setAgentsError] = React.useState(null);
  React.useEffect(() => {
    api("GET /api/agents").then(({ agents }) => setAgentNames(agents.map((a) => a.name))).catch((err) => setAgentsError(String(err.message || err)));
  }, []);
  React.useEffect(() => {
    api("GET /api/settings/memory/entries", { query: { state: "candidate" } }).then(({ entries }) => {
      const candidate = entries.find((e) => e.id === candidateId);
      if (!candidate) return;
      const wording = {
        title: candidate.title.trim(),
        text: candidate.text.trim(),
        addressee: candidate.addressee?.trim() ?? "",
        annotations: (candidate.annotations ?? []).map(({ anchor, polarity, text }) => ({ anchor, polarity, text: text.trim(), original: "", back: null }))
      };
      setBase({ ...wording, kind: candidate.kind, source: typeof candidate.source.ref === "number" ? candidate.source.ref : null, dead: deadRefs(candidate).addressee?.trim() ?? null });
      setDraft({ ...wording, originalTitle: "", originalText: "" });
    }).catch((err) => setError(String(err.message || err)));
  }, [candidateId]);
  React.useEffect(() => {
    if (!base) return;
    const changed = {};
    if (TidepoolRules.normalizeText(draft.title) !== base.title) changed.title = TidepoolRules.normalizeText(draft.title);
    if (TidepoolRules.normalizeText(draft.text) !== base.text) changed.text = TidepoolRules.normalizeText(draft.text);
    if (draft.addressee.trim() !== base.addressee) changed.addressee = draft.addressee.trim() || null;
    const annotations = annotationsToSend(draft.annotations);
    if (JSON.stringify(annotations) !== JSON.stringify(annotationsToSend(base.annotations))) changed.annotations = annotations;
    if (draft.originalTitle.trim()) changed.original_title = draft.originalTitle.trim();
    if (draft.originalText.trim()) changed.original_text = draft.originalText.trim();
    onChange(changed);
    onDeadAddressee(draft.addressee === base.dead);
  }, [base, draft]);
  if (!base) return error ? /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)", marginBottom: 14 } }, error) : null;
  const titled = base.kind !== "definition";
  const set = (key) => (e) => {
    setDraft({ ...draft, [key]: e.target.value });
    if (key === "title" || key === "text") setBack(null);
  };
  const translate = async (toEnglish) => {
    setError(null);
    try {
      const out = await translateMemoryWording(onTranslate, { ...titled && { title: draft.title }, text: draft.text }, toEnglish ? { ...titled && { title: draft.originalTitle }, text: draft.originalText } : null);
      setDraft({ ...draft, ...out.english });
      setBack(titled ? `${out.back.title} \u2014 ${out.back.text}` : out.back.text);
    } catch (err) {
      setError(String(err.message || err));
    }
  };
  const addressee = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Addressee",
      value: draft.addressee,
      onChange: set("addressee"),
      options: [{ value: "", label: "every agent" }, ...offerNames(agentNames, draft.addressee, base.dead)]
    }
  ), agentsError && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, agentsError));
  if (base.kind === "exemplar") {
    return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(Input, { label: "Title (English)", value: draft.title, onChange: set("title") }), addressee, /* @__PURE__ */ React.createElement(
      MemoryExemplarAnnotations,
      {
        workspace: "",
        source: base.source,
        annotations: draft.annotations,
        onChange: (update) => setDraft((d) => ({ ...d, annotations: update(d.annotations) })),
        translate: onTranslate,
        onError: setError,
        busy,
        setBusy
      }
    ), error && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, error));
  }
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 } }, onTranslate && /* @__PURE__ */ React.createElement(React.Fragment, null, titled && /* @__PURE__ */ React.createElement(Input, { label: "Amend original title (optional)", value: draft.originalTitle, onChange: set("originalTitle") }), /* @__PURE__ */ React.createElement(Input, { label: "Amend original (optional)", multiline: true, rows: 3, value: draft.originalText, onChange: set("originalText") }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: titled && !!TidepoolRules.whyBlank(draft.originalTitle) || !!TidepoolRules.whyBlank(draft.originalText), onClick: () => translate(true) }, "Translate")), titled && /* @__PURE__ */ React.createElement(Input, { label: "Title (English)", value: draft.title, onChange: set("title") }), /* @__PURE__ */ React.createElement(Input, { label: "English (approved as the canonical text)", multiline: true, rows: 3, value: draft.text, onChange: set("text") }), base.kind === "behavior" && addressee, onTranslate && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: titled && !!TidepoolRules.whyBlank(draft.title) || !!TidepoolRules.whyBlank(draft.text), onClick: () => translate(false) }, "Back-translate"), back && /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" }, "data-testid": "amendment-back-translation" }, "back: ", back), error && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, error));
}
const tpBytes = (bytes) => bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
const tpMuted = { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" };
const TpBoardReadLink = ({ label, onOpen }) => /* @__PURE__ */ React.createElement("button", { type: "button", onClick: onOpen, style: { ...tpMuted, color: "var(--tide-5)", background: "none", border: "none", padding: 0, cursor: "pointer", textAlign: "left", overflowWrap: "anywhere" } }, label);
const TpBoardReadText = ({ testId, text }) => /* @__PURE__ */ React.createElement("pre", { "data-testid": testId, style: { margin: 0, padding: 8, maxHeight: 320, overflow: "auto", background: "var(--surface-recessed)", borderRadius: "var(--radius-md)", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", lineHeight: 1.6, color: "var(--text-body)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, text);
const KEPT_BASE_COPY = {
  task_branch: "changes since it left the task branch",
  fork_source: "changes since it left the commit the task started from (the task branch is gone)",
  empty_tree: "every file is shown as added: the board found no shared starting point, so it compares with the empty tree"
};
function TpKeptWork({ questionId }) {
  const [refs, setRefs] = React.useState([]);
  const [kept, setKept] = React.useState(null);
  const [error, setError] = React.useState(null);
  const failed = (err) => setError(String(err.message || err));
  React.useEffect(() => {
    api("GET /api/tasks/:id/kept-work", { params: { id: questionId } }).then((listed) => setRefs(listed.refs)).catch(failed);
  }, [questionId]);
  const [reading, setReading] = React.useState(false);
  const open = (ref) => {
    if (reading) return;
    setReading(true);
    setKept(null);
    setError(null);
    api("GET /api/tasks/:id/kept-work/diff", { params: { id: questionId }, query: { ref } }).then(setKept).catch(failed).finally(() => setReading(false));
  };
  if (refs.length === 0 && !error) return null;
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "kept-work", style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 6 } }, "Work the board kept off the task branch"), /* @__PURE__ */ React.createElement("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 } }, refs.map((ref) => /* @__PURE__ */ React.createElement("li", { key: ref }, /* @__PURE__ */ React.createElement(TpBoardReadLink, { label: ref, onOpen: () => open(ref) })))), reading && /* @__PURE__ */ React.createElement("div", { style: { ...tpMuted, marginTop: 8 } }, "Reading\u2026"), kept && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 8 } }, kept.type === "commit" ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: tpMuted }, kept.ref, " \xB7 ", KEPT_BASE_COPY[kept.base.from], kept.base.commit ? ` \xB7 ${kept.base.commit.slice(0, 12)}` : "", kept.truncated ? " \xB7 only the beginning is shown" : ""), kept.excluded.length > 0 && /* @__PURE__ */ React.createElement("div", { "data-testid": "kept-work-excluded", style: tpMuted }, "The kept work does not hold these paths, so a deletion shown for them is not the worker's: ", kept.excluded.join(", ")), kept.diff === "" ? /* @__PURE__ */ React.createElement("div", { style: tpMuted }, "No changes.") : /* @__PURE__ */ React.createElement(TpBoardReadText, { testId: "kept-work-diff", text: kept.diff })) : /* @__PURE__ */ React.createElement("div", { style: tpMuted }, kept.ref, " \xB7 ", kept.type, " \xB7 ", tpBytes(kept.size), " \xB7 not a commit, so the board shows only its size.")), error && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)", marginTop: 4 } }, error));
}
function TpHeldCheckout({ questionId }) {
  const [listing, setListing] = React.useState(null);
  const [file, setFile] = React.useState(null);
  const [error, setError] = React.useState(null);
  const failed = (err) => setError(String(err.message || err));
  React.useEffect(() => {
    api("GET /api/tasks/:id/held-checkout", { params: { id: questionId } }).then(setListing).catch(failed);
  }, [questionId]);
  const open = (path) => {
    setError(null);
    api("GET /api/tasks/:id/held-checkout/file", { params: { id: questionId }, query: { path } }).then(setFile).catch(failed);
  };
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "held-checkout", style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginBottom: 6 } }, "Files in the task checkout the board holds"), listing && /* @__PURE__ */ React.createElement("ul", { style: { listStyle: "none", margin: 0, padding: 0, display: "flex", flexDirection: "column", gap: 2 } }, listing.entries.map((entry) => /* @__PURE__ */ React.createElement("li", { key: entry.path, style: { display: "flex", gap: 8, alignItems: "baseline" } }, entry.kind === "file" ? /* @__PURE__ */ React.createElement(TpBoardReadLink, { label: entry.path, onOpen: () => open(entry.path) }) : /* @__PURE__ */ React.createElement("span", { style: tpMuted }, entry.path), /* @__PURE__ */ React.createElement("span", { style: tpMuted }, tpBytes(entry.size), entry.kind === "file" ? "" : ` \xB7 ${entry.kind}`)))), listing && !listing.complete && /* @__PURE__ */ React.createElement("div", { style: { ...tpMuted, marginTop: 4 } }, "The list stops at ", listing.entries.length, " entries; the rest are not shown."), file && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 8 } }, /* @__PURE__ */ React.createElement("div", { style: tpMuted }, file.path, " \xB7 ", tpBytes(file.size), file.truncated ? " \xB7 only the beginning is shown" : ""), file.binary ? /* @__PURE__ */ React.createElement("div", { style: tpMuted }, "A binary file: the board shows only its size.") : /* @__PURE__ */ React.createElement(TpBoardReadText, { testId: "held-checkout-file", text: file.content ?? "" })), error && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--coral-4)", marginTop: 4 } }, error));
}
function TpRefusal({ text }) {
  return /* @__PURE__ */ React.createElement("div", { role: "alert", style: { fontSize: "var(--text-sm)", color: "var(--coral-4)", background: "var(--coral-1)", border: "1px solid var(--coral-2)", borderRadius: "var(--radius-md)", padding: "8px 10px", marginBottom: 14, whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, text);
}
function answerRefusal(err) {
  const failure = apiErrorDetail(err, "POST /api/tasks/:id/answer 409");
  return { text: String(err.message || err), ...failure?.kind === "running_task" && { running: { id: failure.task_id, title: failure.title } } };
}
function TpQuestionCard({ q, answer, onAnswer, locked = false, refusal, onTranslate, onOpenSettings, onOpenConversation }) {
  const { Card, AgentChip, Switch, Input, Button } = window.TidepoolDesignSystem_8a0ead;
  const items = q.items;
  const [draft, setDraft] = React.useState(() => answer ?? items.map(() => null));
  React.useEffect(() => {
    if (answer) setDraft(answer);
  }, [answer]);
  const [amendment, setAmendment] = React.useState({});
  const [deadAddressee, setDeadAddressee] = React.useState(false);
  const [comment, setComment] = React.useState("");
  const setItemAnswer = (i, value) => setDraft(draft.map((v, j) => j === i ? value : v));
  const disabledOptions = deadAddressee ? ["approve"] : [];
  const pickedNeedingComment = draft.filter((v) => v && q.needsComment?.includes(v));
  const answerable = !locked && items.length > 0;
  const canSubmit = draft.every(Boolean) && !draft.some((v) => disabledOptions.includes(v)) && (pickedNeedingComment.length === 0 || !TidepoolRules.whyBlank(comment));
  const [submitting, setSubmitting] = React.useState(false);
  const stopping = draft[0] === TP_DROP_OPTION ? refusal?.running : void 0;
  const submit = () => {
    setSubmitting(true);
    const filled = q.amendable === "memory" || q.amendable === "add_tier" || q.amendable === "interview" ? amendment : Object.fromEntries(Object.entries(amendment).filter(([, v]) => v));
    onAnswer(draft, q.amendable && draft[0] === "approve" && Object.keys(filled).length > 0 ? filled : void 0, comment.trim() ? comment : void 0, stopping?.id).finally(() => setSubmitting(false));
  };
  const answeredCount = draft.filter(Boolean).length;
  const [translateOn, setTranslateOn] = React.useState(false);
  const [translation, setTranslation] = React.useState(null);
  const translateRequested = React.useRef(false);
  React.useEffect(() => {
    if (!translateOn || !onTranslate || translateRequested.current) return;
    translateRequested.current = true;
    setTranslation({ status: "loading" });
    onTranslate({ type: "question", task_id: q.id }).then(setTranslation).catch((err) => setTranslation({ status: "error", message: String(err.message || err) }));
  }, [translateOn]);
  const translatedItems = translation && translation.status === "translated" ? translation.items : null;
  return (
    // DS の Card は data-* を渡さないので、e2e が1枚を引く口は外側に持つ
    /* @__PURE__ */ React.createElement("div", { "data-testid": `question-card-${q.id}` }, /* @__PURE__ */ React.createElement(Card, { style: { marginBottom: 12 } }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 8, marginBottom: 6 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, q.id), /* @__PURE__ */ React.createElement(AgentChip, { name: q.agent, icon: q.agentIcon, board: q.board, size: "sm" }), /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-secondary)" } }, q.agent), q.blocking && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", marginLeft: "auto" } }, "blocks ", q.blocking)), q.conversationId && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 6 } }, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => onOpenConversation(q.conversationId) }, "\u4F1A\u8A71\u3092\u958B\u304F")), q.kind === "approval" && /* @__PURE__ */ React.createElement("span", { style: { display: "inline-block", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--sun-4)", background: "var(--sun-1)", borderRadius: "var(--radius-full)", padding: "2px 10px", marginBottom: 6 } }, "out-of-authority \u2192 approval"), onTranslate && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", justifyContent: "flex-end", marginBottom: 6 } }, /* @__PURE__ */ React.createElement(Switch, { label: "\u8A33\u3092\u6DFB\u3048\u308B", checked: translateOn, onChange: setTranslateOn })), /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", marginBottom: q.note ? 6 : 14, whiteSpace: "pre-wrap" } }, q.context), translateOn && translation && (translation.status === "translated" ? /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--tide-5)", marginBottom: q.note ? 6 : 14, whiteSpace: "pre-wrap" } }, translation.purpose) : /* @__PURE__ */ React.createElement("div", { style: { marginBottom: q.note ? 6 : 14 } }, /* @__PURE__ */ React.createElement(TpTranslationNote, { result: translation }))), q.allowlistRefusals && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement(TpAllowlistRefusals, { summary: q.allowlistRefusals })), q.boardHeldTotals && /* @__PURE__ */ React.createElement("div", { "data-testid": "held-checkouts", style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", marginBottom: 14 } }, "task checkouts the board holds: ", q.boardHeldTotals.count, " \xB7 ", q.boardHeldTotals.at_least ? "at least " : "", tpBytes(q.boardHeldTotals.bytes)), q.holdsCheckout && !locked && /* @__PURE__ */ React.createElement(TpHeldCheckout, { questionId: q.id }), q.keptWork && /* @__PURE__ */ React.createElement(TpKeptWork, { questionId: q.id }), q.interviewNotice.map((line) => /* @__PURE__ */ React.createElement("div", { key: line, "data-testid": "interview-notice", style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", marginBottom: 14 } }, line)), q.note && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--sun-4)", marginBottom: 14 } }, "\u26A0 ", q.note), q.opensSettings && onOpenSettings && !locked && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: onOpenSettings }, "Open settings")), q.amendable === "agent_tier" && !locked && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
      TpTierAmendment,
      {
        label: "Amend target tier (optional)",
        below: q.amendBelow,
        value: amendment.to ?? "",
        onChange: (to) => setAmendment({ ...amendment, to })
      }
    )), q.amendable === "tier_description" && !locked && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
      Input,
      {
        label: "Amend description (optional)",
        value: amendment.description ?? "",
        placeholder: "as proposed",
        onChange: (e) => setAmendment({ description: e.target.value })
      }
    )), q.amendable === "add_tier" && !locked && /* @__PURE__ */ React.createElement(TpAddTierAmendment, { proposed: q.proposedTier, onChange: setAmendment }), q.amendable === "interview" && !locked && /* @__PURE__ */ React.createElement(TpInterviewAmendment, { proposed: q.proposedInterview, onChange: setAmendment }), q.amendable === "memory" && !locked && /* @__PURE__ */ React.createElement(TpMemoryAmendment, { candidateId: q.candidateId, onTranslate, onChange: setAmendment, onDeadAddressee: setDeadAddressee }), q.amendable === "row" && !locked && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
      TpTierAmendment,
      {
        label: "Amend tier (optional)",
        value: amendment.tier ?? "",
        onChange: (tier) => setAmendment({ ...amendment, tier })
      }
    ), /* @__PURE__ */ React.createElement(
      Input,
      {
        label: "Amend effort (optional)",
        value: amendment.effort ?? "",
        placeholder: "as proposed",
        mono: true,
        onChange: (e) => setAmendment({ ...amendment, effort: e.target.value.trim() })
      }
    )), answerable && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
      Input,
      {
        label: pickedNeedingComment.length ? `Comment (required to ${pickedNeedingComment.join(" / ")})` : "Comment (optional)",
        multiline: true,
        rows: 2,
        value: comment,
        onChange: (e) => setComment(e.target.value),
        placeholder: "why"
      }
    )), refusal && /* @__PURE__ */ React.createElement(TpRefusal, { text: stopping ? `"${stopping.title}" (${stopping.id}) is running, so nothing was changed. Stop this session and drop this work?` : refusal.text }), items.length > 1 && !locked && /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 12 } }, answeredCount, " of ", items.length, " answered \u2014 sent together on Submit"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 18 } }, items.map((item, i) => /* @__PURE__ */ React.createElement(
      TpQuestionItemPicker,
      {
        key: i,
        item,
        value: draft[i],
        locked,
        freeText: q.freeText,
        onChange: (v) => setItemAnswer(i, v),
        translated: translatedItems ? translatedItems[i] : null,
        disabled: disabledOptions
      }
    ))), answerable && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", justifyContent: "flex-end", marginTop: 16 } }, /* @__PURE__ */ React.createElement(Button, { variant: "primary", disabled: !canSubmit || submitting, onClick: submit }, stopping ? `Stop "${stopping.title}" and drop this work` : "Submit"))))
  );
}
function TpScratchpad({ lines, onAdd, onRemove }) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const [open, setOpen] = React.useState(false);
  const [draft, setDraft] = React.useState("");
  const add = () => {
    if (!TidepoolRules.whyBlank(draft)) {
      onAdd(TidepoolRules.normalizeText(draft));
      setDraft("");
    }
  };
  React.useEffect(() => {
    lucide.createIcons();
  });
  return ReactDOM.createPortal(
    /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
      "button",
      {
        onClick: () => setOpen(!open),
        "aria-label": "scratchpad",
        style: {
          position: "fixed",
          bottom: 118,
          right: "max(16px, calc(50vw - 204px))",
          zIndex: 30,
          width: 44,
          height: 44,
          borderRadius: "var(--radius-full)",
          border: "none",
          cursor: "pointer",
          background: open ? "var(--tide-4)" : "var(--surface-card)",
          color: open ? "#fff" : "var(--tide-4)",
          boxShadow: "var(--shadow-card)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center"
        }
      },
      /* @__PURE__ */ React.createElement("i", { "data-lucide": "notebook-pen", style: { width: 18, height: 18 } }),
      lines.length > 0 && !open && /* @__PURE__ */ React.createElement("span", { style: { position: "absolute", top: -4, right: -4, minWidth: 16, height: 16, borderRadius: 999, background: "var(--sun-4)", color: "#fff", fontFamily: "var(--font-mono)", fontSize: 10, lineHeight: "16px", padding: "0 4px" } }, lines.length)
    ), open && /* @__PURE__ */ React.createElement("div", { style: { position: "fixed", bottom: 170, right: "max(16px, calc(50vw - 204px))", zIndex: 30, width: 300, background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", boxShadow: "var(--shadow-card)", padding: 12 } }, /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 8 } }, 'scratchpad \u2014 "this again?"'), lines.map((l, i) => /* @__PURE__ */ React.createElement("div", { key: l.id, style: { display: "flex", alignItems: "baseline", gap: 6, fontSize: "var(--text-xs)", color: "var(--text-body)", marginBottom: 6 } }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1 } }, l.text), /* @__PURE__ */ React.createElement("button", { onClick: () => onRemove(i), "aria-label": `remove ${l.text}`, style: { background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", padding: 0 } }, "\xD7"))), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 6, alignItems: "flex-end" } }, /* @__PURE__ */ React.createElement(Input, { multiline: true, rows: 1, placeholder: "jot the irritation \u2014 triaged at commit", value: draft, onChange: (e) => setDraft(e.target.value), style: { flex: 1 } }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: !!TidepoolRules.whyBlank(draft), onClick: add }, "Add")))),
    document.body
  );
}
const TP_SCRATCH_KINDS = [
  { key: "task", label: "task" },
  { key: "register", label: "register" },
  { key: "discard", label: "discard" }
];
const S_QUESTIONS = 0;
const S_CONVERSATIONS = 1;
const S_MERGE = 2;
const S_QUEUE = 3;
const S_COMMIT = 4;
const TP_LANDING_BLOCKED = {
  attached_children: "attached children unsettled",
  live_receivers: "merge conflict unresolved",
  objections: "objections not handed over to repair yet"
};
function TriageScreen({ data, conversationOpen, onCommit, onAnswer, onScratchAdd, loadPreview, loadLanding, onTranslate, onOpenConversation, onOpenSettings }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const generalQuestions = data.questions.filter((q) => !q.landing);
  const landingQuestions = data.questions.filter((q) => q.landing);
  const nQuestions = generalQuestions.length;
  const [section, setSection] = React.useState(nQuestions ? S_QUESTIONS : S_CONVERSATIONS);
  const [answers, setAnswers] = React.useState({});
  const [refusals, setRefusals] = React.useState({});
  const [scratch, setScratch] = React.useState(data.scratchpad ?? []);
  const [dropped, setDropped] = React.useState([]);
  const [scratchKinds, setScratchKinds] = React.useState({});
  const [preview, setPreview] = React.useState(null);
  const [landingNow, setLandingNow] = React.useState(null);
  const answerQ = async (q, a, amendment, comment, stopApproval) => {
    if (!a || answers[q.id]) return;
    setRefusals(({ [q.id]: _, ...rest }) => rest);
    let stillOpen;
    try {
      stillOpen = await onAnswer(q, a, amendment, comment, stopApproval);
    } catch (err) {
      setRefusals((prev) => ({ ...prev, [q.id]: answerRefusal(err) }));
      return;
    }
    if (stillOpen) setReopened((prev) => ({ ...prev, [q.id]: { card: stillOpen, n: (prev[q.id]?.n ?? 0) + 1 } }));
    else setAnswers((prev) => ({ ...prev, [q.id]: a }));
  };
  const [reopened, setReopened] = React.useState({});
  const shown = (q) => reopened[q.id]?.card ?? q;
  const addScratch = async (text) => {
    let entry;
    try {
      entry = await onScratchAdd(text);
    } catch {
      return;
    }
    setScratch((prev) => [...prev, entry]);
  };
  const removeScratch = (i) => {
    const entry = scratch[i];
    setScratch((prev) => prev.filter((_, j) => j !== i));
    setDropped((prev) => [...prev, entry]);
  };
  React.useEffect(() => {
    if (section === S_QUEUE) loadPreview().then(setPreview).catch(() => {
    });
  }, [section]);
  React.useEffect(() => {
    if (section === S_MERGE && !conversationOpen) loadLanding().then(setLandingNow).catch(() => {
    });
  }, [section, conversationOpen]);
  const answered = generalQuestions.filter((q) => answers[q.id]).length;
  const progress = (section + (section === S_QUESTIONS ? answered / Math.max(1, nQuestions) : 0)) / (S_COMMIT + 1);
  const landingNote = { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", margin: "0 0 8px", overflowWrap: "anywhere" };
  const landingOf = (q) => landingNow?.[q.id] ?? q.landing;
  const landingBlockOf = (q) => landingOf(q).blocked_by;
  const landingReady = landingQuestions.filter((q) => answers[q.id] || landingBlockOf(q) === null);
  const landingWaits = landingReady.filter((q) => !answers[q.id] && landingWaitText(landingOf(q)));
  const landingWaitNote = (q) => {
    const { content_left_behind, ...ciWait } = landingOf(q);
    const ci = landingWaitText(ciWait);
    return [
      ci && `this PR ${ci} \u2014 merge is refused until the PR's own CI is green`,
      content_left_behind && `${landingWaitText({ content_left_behind })} \u2014 merge is refused until it is there`
    ].filter(Boolean).join(" \xB7 ");
  };
  const nLandable = landingReady.length - landingWaits.length;
  const landingBlocked = landingQuestions.filter((q) => !answers[q.id] && landingBlockOf(q) !== null);
  const steps = [
    { step: "questions", title: `The tide brought ${nQuestions} question${nQuestions === 1 ? "" : "s"}.`, sub: "answers persist at once; unblocked parents surface at the front on commit.", next: answered === nQuestions ? "Conversations" : `Conversations (${nQuestions - answered} unanswered)` },
    { step: "conversations", title: data.conversations.some(hasUnread) ? "\u672A\u8AAD\u306E\u4F1A\u8A71" : "\u672A\u8AAD\u306A\u3057", next: "Merge decisions" },
    { step: "merge decisions", title: `${nLandable} branch${nLandable === 1 ? "" : "es"} ready to land.`, sub: "you have read the decisions behind these \u2014 merge or hold.", next: "Queue check" },
    { step: "queue", title: "The tide is going out.", sub: "front-inserted by this session highlighted. read-only \u2014 reorder on the Queue screen. applies at commit.", next: "Wrap up" },
    { step: "commit", title: "One last sort.", sub: "lines you leave unsorted carry over to the next triage.", next: "Commit" }
  ];
  const heads = steps.map((head, i) => ({ ...head, step: `${i + 1} / ${S_COMMIT + 1} \u2014 ${head.step}` }));
  const cur = heads[section];
  const scratchResolved = () => [
    ...scratch.map((s) => ({ id: s.id, text: s.text, kind: scratchKinds[s.id] || "task" })),
    ...dropped.map((s) => ({ id: s.id, text: s.text, kind: "discard" }))
  ];
  return /* @__PURE__ */ React.createElement("div", { key: section, style: { padding: "20px 16px 28px" } }, /* @__PURE__ */ React.createElement("div", { className: "tp-rise", style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", letterSpacing: "0.08em", textTransform: "uppercase", marginBottom: 8 } }, cur.step), /* @__PURE__ */ React.createElement("h1", { className: "tp-rise", style: { fontFamily: "var(--font-display)", fontStyle: section === S_CONVERSATIONS ? "normal" : "italic", fontSize: "var(--text-2xl)", fontWeight: 400, color: "var(--tide-5)", margin: "0 0 4px", lineHeight: 1.15, animationDelay: "60ms" } }, cur.title), "sub" in cur && /* @__PURE__ */ React.createElement("p", { className: "tp-rise", style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 20px", animationDelay: "120ms" } }, cur.sub), section === S_QUESTIONS ? /* @__PURE__ */ React.createElement(TpSegmentGauge, { total: nQuestions, filled: answered }) : /* @__PURE__ */ React.createElement(TpWaterline, { progress }), /* @__PURE__ */ React.createElement("div", { style: { height: 20 } }), section === S_QUESTIONS && /* @__PURE__ */ React.createElement("div", null, generalQuestions.map((q, i) => /* @__PURE__ */ React.createElement("div", { key: q.id, className: "tp-rise", style: { animationDelay: `${180 + i * 90}ms` } }, /* @__PURE__ */ React.createElement(TpQuestionCard, { key: `${q.id}-${reopened[q.id]?.n ?? 0}`, q: shown(q), answer: answers[q.id], onAnswer: (a, amendment, comment, stopApproval) => answerQ(q, a, amendment, comment, stopApproval), locked: !!answers[q.id], refusal: refusals[q.id], onTranslate, onOpenSettings, onOpenConversation })))), section === S_CONVERSATIONS && /* @__PURE__ */ React.createElement(TpConversationList, { conversations: data.conversations, onOpen: onOpenConversation }), section === S_MERGE && /* @__PURE__ */ React.createElement("div", null, landingReady.map((q, i) => /* @__PURE__ */ React.createElement("div", { key: q.id, className: "tp-rise", style: { animationDelay: `${180 + i * 90}ms` } }, /* @__PURE__ */ React.createElement(TpQuestionCard, { key: `${q.id}-${reopened[q.id]?.n ?? 0}`, q: shown(q), answer: answers[q.id], onAnswer: (a, amendment, comment, stopApproval) => answerQ(q, a, amendment, comment, stopApproval), locked: !!answers[q.id], refusal: refusals[q.id], onTranslate, onOpenConversation }), landingWaits.includes(q) && /* @__PURE__ */ React.createElement("p", { "data-testid": `landing-wait-${q.id}`, style: landingNote }, landingWaitNote(q)), !answers[q.id] && landingOf(q).conflict_awaits_merge && /* @__PURE__ */ React.createElement("p", { "data-testid": `landing-conflict-${q.id}`, style: landingNote }, "this PR ", LANDING_CONFLICT_COPY))), Object.keys(TP_LANDING_BLOCKED).map((kind) => {
    const blocked = landingBlocked.filter((q) => landingBlockOf(q) === kind);
    if (blocked.length === 0) return null;
    return /* @__PURE__ */ React.createElement(React.Fragment, { key: kind }, /* @__PURE__ */ React.createElement("p", { style: landingNote }, blocked.length, " landing question", blocked.length > 1 ? "s" : "", " not yet answerable \u2014 ", TP_LANDING_BLOCKED[kind]), blocked.map((q) => /* @__PURE__ */ React.createElement("div", { key: q.id, style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8 } }, /* @__PURE__ */ React.createElement("span", { "data-testid": `landing-wait-${q.id}`, style: { ...landingNote, flex: 1, minWidth: 0, margin: 0 } }, [q.items[0].title, landingWaitText(landingOf(q))].filter(Boolean).join(" \u2014 ")), q.conversationId && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => onOpenConversation(q.conversationId) }, "\u4F1A\u8A71\u3092\u958B\u304F"))), blocked.filter((q) => refusals[q.id]).map((q) => /* @__PURE__ */ React.createElement("div", { key: q.id, "data-testid": `landing-refusal-${q.id}` }, /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", marginBottom: 4, overflowWrap: "anywhere" } }, q.id), /* @__PURE__ */ React.createElement(TpRefusal, { text: refusals[q.id].text }))));
  })), section === S_QUEUE && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 6 } }, /* @__PURE__ */ React.createElement(TpQueueList, { tasks: preview ?? [] })), section === S_COMMIT && (() => {
    return /* @__PURE__ */ React.createElement("div", null, scratch.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 20, background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", padding: 14 } }, /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 10 } }, "scratchpad \u2014 triage before commit"), scratch.map((l) => /* @__PURE__ */ React.createElement("div", { key: l.id, style: { display: "flex", alignItems: "center", gap: 8, marginBottom: 8, flexWrap: "wrap" } }, /* @__PURE__ */ React.createElement("span", { style: { flex: "1 1 100%", fontSize: "var(--text-sm)", color: (scratchKinds[l.id] || "task") === "discard" ? "var(--text-muted)" : "var(--text-body)", textDecoration: (scratchKinds[l.id] || "task") === "discard" ? "line-through" : "none" } }, l.text), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 4 } }, TP_SCRATCH_KINDS.map((k) => {
      const picked = (scratchKinds[l.id] || "task") === k.key;
      return /* @__PURE__ */ React.createElement(
        "button",
        {
          key: k.key,
          onClick: () => setScratchKinds({ ...scratchKinds, [l.id]: k.key }),
          style: {
            fontFamily: "var(--font-mono)",
            fontSize: "var(--text-2xs)",
            cursor: "pointer",
            color: picked ? "#fff" : "var(--text-secondary)",
            background: picked ? k.key === "discard" ? "var(--rock-4)" : "var(--tide-4)" : "var(--surface-recessed)",
            border: "none",
            borderRadius: "var(--radius-full)",
            padding: "4px 12px"
          }
        },
        k.label
      );
    }))))));
  })(), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, marginTop: 20 } }, section > (nQuestions ? S_QUESTIONS : S_CONVERSATIONS) && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", onClick: () => setSection(section - 1) }, "Back"), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, onClick: () => section < S_COMMIT ? setSection(section + 1) : onCommit(answers, scratchResolved()) }, cur.next)), /* @__PURE__ */ React.createElement(TpScratchpad, { lines: scratch, onAdd: addScratch, onRemove: removeScratch }), section === S_COMMIT && /* @__PURE__ */ React.createElement("p", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textAlign: "center", marginTop: 12 } }, "commit applies scratchpad dispositions"));
}

// webui/conversation-screen.tsx
const CONVERSATION_STATE_COPY = { landing_decision: "\u7740\u5730\u306E\u5224\u65AD\u5F85\u3061", ended: "\u7D42\u4E86", in_progress: "\u9032\u884C\u4E2D" };
const ENTRY_KIND_COPY = {
  fact: "\u5224\u660E",
  decision: "\u6C7A\u5B9A",
  finding: "\u6307\u6458",
  finding_answer: "\u6307\u6458\u3078\u306E\u7B54\u3048",
  completion: "\u5B8C\u4E86",
  question: "\u8CEA\u554F",
  answer: "\u56DE\u7B54",
  line: "\u8A18\u9332",
  premise_breach: "\u524D\u63D0\u306E\u7834\u7DBB",
  memory_write: "\u8A18\u61B6\u306E\u66F8\u304D\u8FBC\u307F",
  landing: "\u7740\u5730",
  cancelled: "\u53D6\u308A\u3084\u3081",
  session_ended: "\u9014\u4E2D\u3067\u7D42\u4E86"
};
const HANDLING_COPY = { repair: "\u76F4\u3059", fixed: "\u76F4\u3057\u305F", tracked: "\u5225\u3067\u8FFD\u3046", left: "\u6B8B\u3059", not_a_problem: "\u554F\u984C\u3067\u306A\u3044" };
const LANDING_RESULT_COPY = {
  merged: "merge \u6E08\u307F",
  merge_observed: "\u76E4\u9762\u306E\u5916\u3067 merge \u6E08\u307F",
  close_observed: "PR \u306F merge \u3055\u308C\u305A\u306B\u9589\u3058\u305F",
  nothing_to_land: "\u7740\u5730\u3059\u308B\u3082\u306E\u306A\u3057",
  landed: "\u7740\u5730\u6E08\u307F",
  dropped: "\u6253\u3061\u5207\u308A",
  workspace_deleted: "workspace \u306E\u767B\u9332\u524A\u9664\u3067\u7D42\u4E86",
  branch_lost: "task \u306E\u30D6\u30E9\u30F3\u30C1\u3092\u5931\u3063\u3066\u7D42\u4E86"
};
const SESSION_CUT_COPY = {
  human: "\u4EBA\u9593\u304C\u505C\u6B62",
  usage_limit: "\u4F7F\u7528\u91CF\u306E\u4E0A\u9650",
  resource: "\u5FC5\u8981\u306A\u8CC7\u6E90\u306E\u4E0D\u8DB3",
  provider_refusal: "Provider \u306E\u62D2\u5426",
  failure: "\u5931\u6557"
};
const OBJECTION_STATUS_COPY = { awaiting_hand_over: "\u4FEE\u7406\u3078\u6E21\u3059\u524D", handed_to_repair: "\u4FEE\u7406\u3078\u6E21\u3057\u6E08\u307F", no_repair: "\u4FEE\u7406\u306A\u3057" };
const OPERATIONS_MISSING_COPY = {
  not_yet: "\u64CD\u4F5C\u306F session \u304C\u7D42\u308F\u308B\u3068\u8AAD\u3081\u307E\u3059",
  no_list: "\u64CD\u4F5C\u306E\u4E00\u89A7\u304C\u3042\u308A\u307E\u305B\u3093",
  unreadable: "\u64CD\u4F5C\u306E\u8A18\u9332\u3092\u8AAD\u307F\u53D6\u308C\u307E\u305B\u3093"
};
const ENTRY_HAS_AUTHOR = {
  fact: true,
  decision: true,
  finding: true,
  finding_answer: true,
  completion: true,
  question: true,
  line: true,
  premise_breach: true,
  memory_write: true,
  answer: false,
  landing: false,
  cancelled: false,
  session_ended: true
};
const tpProse = { whiteSpace: "pre-wrap", overflowWrap: "anywhere" };
const tpSmallHeading = { fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--text-secondary)", margin: "10px 0 2px", letterSpacing: 0 };
const tpSecondary = { ...tpProse, fontSize: "var(--text-sm)", color: "var(--text-secondary)", marginTop: 4 };
const tpMessageCard = { borderRadius: "var(--radius-md)", boxShadow: "var(--shadow-card)", marginBottom: 8 };
const tpList = { margin: 0, paddingLeft: 18, overflowWrap: "anywhere" };
const tpLinkButton = { background: "none", border: "none", padding: 0, color: "var(--tide-4)", fontFamily: "var(--font-ui)", fontSize: "var(--text-xs)", textAlign: "left", cursor: "pointer", overflowWrap: "anywhere" };
const tpConversationState = ({ type, state, waiting_for_answer, cancelled }) => (
  // 題は出題の題なので、印が無ければ普通の仕事に見える(ADR 0268 決定6)
  [type === "interview" && "interview", CONVERSATION_STATE_COPY[state], waiting_for_answer && "\u56DE\u7B54\u5F85\u3061", cancelled && "\u53D6\u308A\u3084\u3081"].filter(Boolean).join(" \xB7 ")
);
const hasUnread = ({ unread }) => unread.entries > 0;
function TpConversationRows({ conversations, onOpen }) {
  const clamped = { display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical", overflow: "hidden", overflowWrap: "anywhere" };
  return /* @__PURE__ */ React.createElement("div", { style: { background: "var(--surface-card)", border: "1px solid var(--border-hairline)", borderRadius: "var(--radius-md)", overflow: "hidden" } }, conversations.map((conversation, i) => {
    const { decisions, findings, cautions } = conversation.unread;
    const conclusion = conversation.conclusion_text ?? conversation.conclusion;
    return /* @__PURE__ */ React.createElement(
      "button",
      {
        key: conversation.id,
        type: "button",
        onClick: () => onOpen(conversation.id),
        style: { display: "block", width: "100%", padding: "12px 14px", textAlign: "left", font: "inherit", color: "inherit", background: "none", border: "none", borderTop: i > 0 ? "1px solid var(--border-hairline)" : "none", cursor: "pointer" }
      },
      /* @__PURE__ */ React.createElement("div", { style: { ...clamped, fontSize: "var(--text-md)", fontWeight: 600, lineHeight: 1.45, color: "var(--text-heading)" } }, conversation.title),
      /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2, overflowWrap: "anywhere" } }, [tpConversationState(conversation), conversation.workspace].filter(Boolean).join(" \xB7 ")),
      conclusion && /* @__PURE__ */ React.createElement("div", { style: { ...clamped, fontSize: "var(--text-sm)", lineHeight: 1.55, marginTop: 4 } }, conclusion),
      (decisions || findings || cautions) && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 12, marginTop: 6, fontSize: "var(--text-xs)", fontWeight: 500, color: "var(--tide-4)" } }, decisions && /* @__PURE__ */ React.createElement("span", null, "\u6C7A\u5B9A ", decisions), findings && /* @__PURE__ */ React.createElement("span", null, "\u6307\u6458 ", findings), cautions && /* @__PURE__ */ React.createElement("span", { style: { color: "var(--sun-4)" } }, "\u6CE8\u610F ", cautions))
    );
  }));
}
function TpConversationList({ conversations, onOpen }) {
  const read = conversations.filter((conversation) => !hasUnread(conversation));
  const heading = { ...tpSmallHeading, fontSize: "var(--text-sm)", margin: "20px 2px 8px" };
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "conversations" }, Object.keys(CONVERSATION_STATE_COPY).map((state) => {
    const inState = conversations.filter((conversation) => conversation.state === state && hasUnread(conversation));
    return inState.length > 0 && /* @__PURE__ */ React.createElement("section", { key: state }, /* @__PURE__ */ React.createElement("h2", { style: heading }, CONVERSATION_STATE_COPY[state]), /* @__PURE__ */ React.createElement(TpConversationRows, { conversations: inState, onOpen }));
  }), read.length > 0 && /* @__PURE__ */ React.createElement("details", { style: { marginTop: 20 } }, /* @__PURE__ */ React.createElement("summary", { style: { cursor: "pointer", padding: "6px 2px", marginBottom: 4, fontSize: "var(--text-sm)", color: "var(--tide-4)" } }, "\u65E2\u8AAD ", read.length), /* @__PURE__ */ React.createElement(TpConversationRows, { conversations: read, onOpen })));
}
const tpEntryTime = (iso) => new Date(iso).toLocaleString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const displayedUnrecorded = /* @__PURE__ */ new Set();
let displayedSending;
const displayedReported = () => displayedSending ?? Promise.resolve();
function reportDisplayed(ids) {
  for (const id of ids) displayedUnrecorded.add(id);
  displayedSending ??= sendDisplayed();
}
async function sendDisplayed() {
  while (displayedUnrecorded.size > 0) {
    const batch = [...displayedUnrecorded];
    try {
      await api("/api/triage/displayed", { entry_ids: batch });
    } catch (err) {
      if (!(err instanceof ApiError && err.status >= 400 && err.status < 500)) {
        await new Promise((done) => setTimeout(done, 3e3));
        continue;
      }
    }
    for (const id of batch) displayedUnrecorded.delete(id);
  }
  displayedSending = void 0;
}
function useHeldFocus() {
  const ref = React.useRef(null);
  React.useEffect(() => {
    const before = document.activeElement;
    ref.current?.focus({ preventScroll: true });
    return () => before?.focus({ preventScroll: true });
  }, []);
  return ref;
}
function tpRowsInView(view) {
  const { top, bottom } = view.getBoundingClientRect();
  const rows = [...view.querySelectorAll("[data-row]")].filter((el) => !el.closest("details:not([open])")).map((el) => ({ el, row: el.dataset.row, rect: el.getBoundingClientRect() })).filter(({ rect }) => rect.bottom > top + 1 && rect.top < bottom);
  return rows.filter(({ el }) => el.tagName !== "SUMMARY" || !rows.some((other) => other.el !== el && el.parentElement.contains(other.el))).map(({ row, rect }) => ({ row, offset: rect.top - top, height: rect.height }));
}
function tpKeepPlace(view, render) {
  if (!view) return;
  const before = tpRowsInView(view);
  view.style.overflowAnchor = "none";
  ReactDOM.flushSync(render);
  for (const { row, offset, height } of before) {
    const rect = view.querySelector(`[data-row="${row}"]`)?.getBoundingClientRect();
    if (!rect) continue;
    const wanted = offset < 0 && Math.abs(rect.height - height) >= 1 ? 0 : offset;
    view.scrollTop += rect.top - view.getBoundingClientRect().top - wanted;
    break;
  }
  view.style.overflowAnchor = "";
}
function TpEntryRecord({ entry, amended, findingAbove }) {
  const decided = (text) => amended ? /* @__PURE__ */ React.createElement("s", null, text) : text;
  const main = { ...tpProse, color: "var(--text-heading)" };
  switch (entry.kind) {
    case "fact":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: tpProse }, entry.fact), TidepoolRules.writtenByHuman(entry.actor_id) && entry.answers && entry.answers.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { ...tpMuted, overflowWrap: "anywhere" } }, entry.answers.join(", ")));
    case "decision":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { ...main, fontWeight: 500 } }, decided(entry.decision)), /* @__PURE__ */ React.createElement("div", { style: tpSecondary }, entry.why), entry.caution && /* @__PURE__ */ React.createElement("div", { style: { ...tpProse, marginTop: 8, padding: "6px 10px", borderRadius: "var(--radius-xs)", background: "var(--sun-1)", color: "var(--sun-4)", fontSize: "var(--text-sm)" } }, "\u6CE8\u610F: ", entry.caution));
    case "finding":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: main }, entry.finding), entry.reason && /* @__PURE__ */ React.createElement("div", { style: tpSecondary }, entry.reason), entry.where && /* @__PURE__ */ React.createElement("div", { style: tpSecondary }, "\u2192 ", entry.where));
    case "finding_answer":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, !findingAbove && /* @__PURE__ */ React.createElement("div", { style: { ...tpSecondary, margin: "0 0 2px" } }, entry.answered_finding.finding), entry.reason && /* @__PURE__ */ React.createElement("div", { style: main }, entry.reason), entry.where && /* @__PURE__ */ React.createElement("div", { style: { ...tpSecondary, ...!entry.reason && { marginTop: 0 } } }, "\u2192 ", entry.where));
    case "completion":
      if ("line" in entry) return /* @__PURE__ */ React.createElement("div", { style: main }, entry.line);
      return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { ...main, fontWeight: 500 } }, entry.conclusion), entry.not_done.length > 0 && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: tpSmallHeading }, "\u3067\u304D\u3066\u3044\u306A\u3044\u3053\u3068"), /* @__PURE__ */ React.createElement("ul", { style: tpList }, entry.not_done.map((item, i) => /* @__PURE__ */ React.createElement("li", { key: i }, item)))));
    case "question":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { ...main, fontWeight: 500 } }, entry.title), entry.items.map((item, i) => /* @__PURE__ */ React.createElement("div", { key: i, style: tpSecondary }, [...entry.items.length > 1 ? [item.title] : [], item.options.join(" / ")].filter(Boolean).join("\n"))));
    case "line":
    case "premise_breach":
    case "memory_write":
      return /* @__PURE__ */ React.createElement("div", { style: main }, decided(entry.line));
    default:
      return null;
  }
}
function TpCompletionMarks({ entry }) {
  const reverted = entry.instruction_files_reverted_by_board;
  const mark = { ...tpProse, marginTop: 8, fontSize: "var(--text-xs)", color: "var(--sun-4)" };
  return /* @__PURE__ */ React.createElement(React.Fragment, null, !entry.passed_completion && /* @__PURE__ */ React.createElement("div", { style: mark }, "\u5B8C\u4E86\u306E\u9580\u3092\u901A\u3063\u3066\u3044\u307E\u305B\u3093"), reverted && /* @__PURE__ */ React.createElement("div", { style: mark }, "\u5B8C\u4E86\u306E\u5F8C\u306B\u76E4\u9762\u304C\u623B\u3057\u305F file: ", reverted.paths.join(", ")));
}
function tpEntryHint(entry) {
  if (entry.kind === "decision") return [entry.rejected?.length && `\u9000\u3051\u305F\u6848 ${entry.rejected.length}`, entry.notes?.length && `\u30E1\u30E2 ${entry.notes.length}\u4EF6`].filter(Boolean).join(" \xB7 ");
  if (entry.kind === "completion") {
    return [
      "checked" in entry && entry.checked.length > 0 && `\u78BA\u304B\u3081\u305F\u3053\u3068 ${entry.checked.length}\u4EF6`,
      entry.commits && entry.commits.length > 0 && `commit ${entry.commits.length}\u4EF6`
    ].filter(Boolean).join(" \xB7 ");
  }
  if (entry.kind !== "question") return "";
  if (entry.settled_by_observation) return SETTLED_BY_OBSERVATION_COPY[entry.settled_by_observation];
  return entry.status === "cancelled" ? "\u53D6\u308A\u3084\u3081" : entry.status === "done" ? "" : "\u56DE\u7B54\u5F85\u3061";
}
const objectionBadge = (comments) => comments.length > 1 ? comments.map((comment) => `- ${comment}`).join("\n") : comments[0];
function TpEntryRow({ entry, amended, findingAbove, kindLabel, onPress, onOpenMemoryEntry, style }) {
  const { LogEntry } = window.TidepoolDesignSystem_8a0ead;
  const objectionsOf = (pending) => "objections" in entry ? objectionBadge(entry.objections.filter(({ status }) => status === "awaiting_hand_over" === pending).map(({ status, comment }) => `${OBJECTION_STATUS_COPY[status]} \xB7 ${comment}`)) : void 0;
  const hint = tpEntryHint(entry);
  return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    LogEntry,
    {
      entry: {
        kind: entry.kind === "completion" ? "completion" : "decision",
        objection: objectionsOf(true),
        bundledObjection: objectionsOf(false),
        ..."objections" in entry && { cause: entry.cause ?? void 0, causeEntries: entry.wrong_memory_entries ?? void 0, causeEvidence: entry.evidence ?? void 0 },
        ...entry.kind === "memory_write" && { memoryEntries: [...entry.created, ...entry.invalidated] }
      },
      objectionLabels: { pending: "\u7570\u8B70", bundled: "\u7570\u8B70" },
      onObject: onPress,
      onOpenMemoryEntry,
      style: { borderBottom: "none", ...style }
    },
    kindLabel && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", fontWeight: 600, color: entry.kind === "completion" ? "var(--grass-4)" : entry.kind === "question" ? "var(--sun-4)" : entry.kind === "fact" ? "var(--text-secondary)" : "var(--tide-4)", marginBottom: 2 } }, ENTRY_KIND_COPY[entry.kind]),
    /* @__PURE__ */ React.createElement(TpEntryRecord, { entry, amended, findingAbove }),
    entry.kind === "completion" && /* @__PURE__ */ React.createElement(TpCompletionMarks, { entry }),
    hint && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 6 } }, hint)
  ), entry.kind === "completion" && entry.allowlist_refusals && /* @__PURE__ */ React.createElement("div", { style: { padding: "0 12px 10px" } }, /* @__PURE__ */ React.createElement(TpAllowlistRefusals, { summary: entry.allowlist_refusals })));
}
function TpEntryAuthor({ entry, icon, taskTitle, session, style }) {
  const { AgentChip } = window.TidepoolDesignSystem_8a0ead;
  const [opened, setOpened] = React.useState(false);
  const chipBox = { flexShrink: 0, maxWidth: "50%", overflow: "hidden" };
  const chip = (box) => /* @__PURE__ */ React.createElement(AgentChip, { name: entry.actor_id, icon, human: TidepoolRules.writtenByHuman(entry.actor_id), board: entry.actor_id === "tidepool", hue: session?.hue, style: box });
  return /* @__PURE__ */ React.createElement("div", { style }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8 } }, session ? /* @__PURE__ */ React.createElement("button", { type: "button", "aria-expanded": opened, onClick: () => setOpened(!opened), style: { ...chipBox, background: "none", border: "none", padding: 0, cursor: "pointer" } }, chip()) : chip(chipBox), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: "var(--text-xs)", color: "var(--text-secondary)" } }, taskTitle), /* @__PURE__ */ React.createElement("span", { style: { ...tpMuted, flexShrink: 0 } }, tpEntryTime(entry.created_at))), session && opened && /* @__PURE__ */ React.createElement("div", { style: { ...tpMuted, overflowWrap: "anywhere", marginTop: 4 } }, [session.provider, session.model, session.effort].filter(Boolean).join(" \xB7 ")));
}
function TpNote({ label, note, texts }) {
  const [opened, setOpened] = React.useState(false);
  const box = { ...tpProse, display: "block", width: "100%", margin: "5px 0", padding: "6px 10px", borderRadius: "var(--radius-xs)", background: "var(--surface-recessed)", color: "var(--text-body)" };
  const body = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--text-secondary)", marginRight: 6 } }, label), texts[note.id]?.note ?? note.note);
  if (!texts[note.id]) return /* @__PURE__ */ React.createElement("div", { style: box }, body);
  return /* @__PURE__ */ React.createElement("button", { type: "button", "aria-expanded": opened, onClick: () => setOpened(!opened), style: { ...box, border: "none", font: "inherit", textAlign: "left", cursor: "pointer" } }, body, opened && /* @__PURE__ */ React.createElement("div", { style: tpSecondary }, note.note));
}
function TpOperation({ tool, args, failed }) {
  const [opened, setOpened] = React.useState(false);
  const line = { display: "block", width: "100%", padding: "2px 0", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", lineHeight: 1.6, color: "var(--text-secondary)", textAlign: "left" };
  const text = /* @__PURE__ */ React.createElement(React.Fragment, null, failed && /* @__PURE__ */ React.createElement("span", { style: { color: "var(--coral-4)" } }, "\u5931\u6557 "), /* @__PURE__ */ React.createElement("span", { style: { fontWeight: 600 } }, tool), args !== null && ` ${args}`);
  if (args === null) return /* @__PURE__ */ React.createElement("div", { style: { ...line, overflowWrap: "anywhere" } }, text, "(\u5F15\u6570\u306E\u8A18\u9332\u306A\u3057)");
  return /* @__PURE__ */ React.createElement(
    "button",
    {
      type: "button",
      "aria-expanded": opened,
      onClick: () => setOpened(!opened),
      style: { ...line, background: "none", border: "none", cursor: "pointer", ...opened ? tpProse : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }
    },
    text
  );
}
function TpSessionFold({ rootId, fold, texts, factRow, keepPlace, beginQuietly }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const { facts } = fold;
  const id = fold.session?.id;
  const version = JSON.stringify(fold.session);
  const [opened, setOpened] = React.useState(false);
  const [attempt, setAttempt] = React.useState(0);
  const [read, setRead] = React.useState(null);
  const [error, setError] = React.useState(null);
  const reads = React.useRef({ sent: 0, shown: 0 });
  const readSteps = (quiet) => {
    const n = ++reads.current.sent;
    api("GET /api/conversations/:id/sessions/:session", { params: { id: rootId, session: String(id) } }).then((session2) => {
      if (n < reads.current.shown || quiet && !quiet()) return;
      reads.current.shown = n;
      keepPlace(() => {
        setRead({ ...session2, version });
        setError(null);
      });
    }).catch((err) => {
      if (!quiet && n > reads.current.shown) keepPlace(() => setError(String(err.message || err)));
    });
  };
  React.useEffect(() => {
    if (opened && id !== void 0) readSteps();
  }, [opened, attempt]);
  React.useEffect(() => {
    if (!opened || id === void 0 || read?.version === version) return;
    const quiet = beginQuietly();
    if (quiet) readSteps(quiet);
  }, [fold]);
  const session = read && (opened || read.version === version) ? read : fold.session;
  const operations = session?.operations;
  const counted = operations && "count" in operations ? operations : void 0;
  const label = [
    facts.length > 0 && `${ENTRY_KIND_COPY.fact} ${facts.length}`,
    !!session?.notes && `\u30E1\u30E2 ${session.notes}`,
    counted ? (counted.count > 0 || counted.cut) && `\u64CD\u4F5C ${counted.count}${counted.cut ? "\u4EE5\u4E0A" : ""}` : operations && "\u64CD\u4F5C \u4E0D\u660E"
  ].filter(Boolean).join(" \xB7 ");
  const gap = operations && ("missing" in operations ? OPERATIONS_MISSING_COPY[operations.missing] : operations.cut && "\u64CD\u4F5C\u306E\u8A18\u9332\u306F\u4E0A\u9650\u3067\u5207\u308C\u3066\u3044\u307E\u3059");
  return /* @__PURE__ */ React.createElement("details", { "data-testid": "session-fold", onToggle: (e) => {
    setOpened(e.currentTarget.open);
    setError(null);
  }, style: { margin: "0 0 8px", fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, /* @__PURE__ */ React.createElement("summary", { "data-row": id && `fold-${id}`, style: { cursor: "pointer", padding: "6px 4px" } }, label), facts.map(factRow), /* @__PURE__ */ React.createElement("div", { style: { padding: "0 4px" } }, gap && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", marginBottom: 4 } }, gap), error !== null ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(TpRefusal, { text: error }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => {
    setError(null);
    setAttempt(attempt + 1);
  } }, "\u518D\u8AAD\u307F\u8FBC\u307F")) : fold.session && !read && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)" } }, "\u8AAD\u307F\u8FBC\u307F\u4E2D"), read?.steps.map((step) => step.kind === "note" ? /* @__PURE__ */ React.createElement("div", { key: `note-${step.id}`, "data-row": step.id }, /* @__PURE__ */ React.createElement(TpNote, { label: `\u30E1\u30E2 ${step.number}`, note: step, texts })) : /* @__PURE__ */ React.createElement("div", { key: `operation-${step.index}`, "data-row": `operation-${id}-${step.index}` }, /* @__PURE__ */ React.createElement(TpOperation, { tool: step.tool, args: step.args, failed: step.failed })))));
}
const tpPanelList = (heading, items) => items && items.length > 0 && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("h3", { style: tpSmallHeading }, heading), /* @__PURE__ */ React.createElement("ul", { style: tpList }, items.map((item, i) => /* @__PURE__ */ React.createElement("li", { key: i }, item))));
function TpEntryFolded({ entry }) {
  return /* @__PURE__ */ React.createElement(React.Fragment, null, entry.kind === "decision" && tpPanelList("\u9000\u3051\u305F\u6848", entry.rejected?.map(({ option, why }) => `${option} \u2014 ${why}`)), entry.kind === "completion" && "checked" in entry && tpPanelList("\u78BA\u304B\u3081\u305F\u3053\u3068", entry.checked.map(({ check, confidence }) => confidence ? `${check}(\u78BA\u4FE1\u5EA6: ${confidence})` : check)), (entry.kind === "finding" || entry.kind === "finding_answer") && entry.repair_instruction && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("h3", { style: tpSmallHeading }, "\u4FEE\u7406\u3078\u306E\u6307\u793A"), /* @__PURE__ */ React.createElement("div", { style: tpProse }, entry.repair_instruction)));
}
function TpEntryPanel({ entry, texts, amended, draft, onDraft, onObjected, onClose }) {
  const { Dialog, Input, Button } = window.TidepoolDesignSystem_8a0ead;
  const held = useHeldFocus();
  const [sending, setSending] = React.useState(false);
  const [refusal, setRefusal] = React.useState(null);
  const close = () => {
    if (!sending) onClose();
  };
  React.useEffect(() => {
    const escape = (e) => {
      if (e.key === "Escape" && !e.isComposing) close();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  });
  const send = async () => {
    setSending(true);
    setRefusal(null);
    try {
      await api("/api/triage/objection", { entry_id: entry.id, comment: draft });
    } catch (err) {
      setRefusal(String(err.message || err));
      setSending(false);
      return;
    }
    onObjected();
  };
  return /* @__PURE__ */ React.createElement(Dialog, { title: ENTRY_KIND_COPY[entry.kind], onClose: close }, /* @__PURE__ */ React.createElement("div", { ref: held, tabIndex: -1, "data-testid": "conversation-panel", style: { outline: "none", fontSize: "var(--text-sm)" } }, /* @__PURE__ */ React.createElement(TpEntryFolded, { entry: TidepoolRules.spoken(entry, texts) }), entry.kind === "completion" && tpPanelList("commit", entry.commits === null ? ["\u8AAD\u307F\u53D6\u308C\u307E\u305B\u3093\u3067\u3057\u305F"] : entry.commits), "notes" in entry && entry.notes && entry.notes.length > 0 && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("h3", { style: tpSmallHeading }, "\u30E1\u30E2"), entry.notes.map((note) => /* @__PURE__ */ React.createElement(TpNote, { key: note.id, label: note.worker_spawned_event_id === entry.worker_spawned_event_id ? `\u30E1\u30E2 ${note.number}` : `\u524D\u306E session \u306E\u30E1\u30E2 ${note.number}`, note, texts }))), /* @__PURE__ */ React.createElement("h3", { style: tpSmallHeading }, "\u5143\u306E\u8A18\u9332"), /* @__PURE__ */ React.createElement(TpEntryRecord, { entry, amended }), entry.kind === "question" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: tpSecondary }, entry.context), entry.items.map((item, i) => item.detail && /* @__PURE__ */ React.createElement("div", { key: i, style: tpSecondary }, item.detail))), texts[entry.id] && /* @__PURE__ */ React.createElement(TpEntryFolded, { entry }), "objections" in entry && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--border-hairline)" } }, entry.no_work_repair && /* @__PURE__ */ React.createElement("div", { style: { ...tpSecondary, margin: "0 0 8px" } }, "\u7570\u8B70\u3092\u9001\u3063\u3066\u3082\u3001\u4FEE\u7406\u306F\u7ACB\u3061\u307E\u305B\u3093\u3002\u5E30\u8CAC\u3068 RCA \u3060\u3051\u304C\u884C\u308F\u308C\u307E\u3059\u3002"), /* @__PURE__ */ React.createElement(Input, { label: "\u7570\u8B70", multiline: true, rows: 3, disabled: sending, placeholder: "\u3069\u3046\u3057\u3066\u307B\u3057\u3044\u304B", value: draft, onChange: (e) => onDraft(e.target.value) }), refusal && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 8 } }, /* @__PURE__ */ React.createElement(TpRefusal, { text: refusal })), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", justifyContent: "flex-end", marginTop: 8 } }, /* @__PURE__ */ React.createElement(Button, { variant: "danger", size: "sm", disabled: sending || !!TidepoolRules.whyBlank(draft), onClick: send }, "\u7570\u8B70\u3092\u9001\u308B"))), /* @__PURE__ */ React.createElement("div", { style: { marginTop: 12 } }, /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", full: true, disabled: sending, onClick: close }, "\u9589\u3058\u308B"))));
}
const TpUnreadLine = () => /* @__PURE__ */ React.createElement("div", { "data-unread-line": "", style: { display: "flex", alignItems: "center", gap: 10, color: "var(--coral-4)", fontSize: "var(--text-xs)", fontWeight: 500, margin: "16px 0 8px" } }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1, height: 1, background: "var(--coral-2)" } }), "\u3053\u3053\u304B\u3089\u672A\u8AAD", /* @__PURE__ */ React.createElement("span", { style: { flex: 1, height: 1, background: "var(--coral-2)" } }));
function ConversationScreen({ rootId, icons, drafts, onDraft, onObjected, onOpenConversation, onOpenMemoryEntry, onClose }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const held = useHeldFocus();
  const [shown, setShown] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [pressed, setPressed] = React.useState(null);
  const [handingOver, setHandingOver] = React.useState(false);
  const [handedElsewhere, setHandedElsewhere] = React.useState(false);
  const [handOverRefusal, setHandOverRefusal] = React.useState(null);
  const scroller = React.useRef(null);
  const reads = React.useRef({ sent: 0, shown: 0 });
  const pauses = React.useRef({ panel: false, touching: false, scrolledAt: -Infinity, interruptions: 0, placedAt: -1 });
  const beginQuietly = () => {
    const { panel, touching, scrolledAt, interruptions } = pauses.current;
    if (document.visibilityState !== "visible" || panel || touching || performance.now() - scrolledAt <= 150) return null;
    return () => pauses.current.interruptions === interruptions;
  };
  const keepPlace = (render) => {
    tpKeepPlace(scroller.current, render);
    pauses.current.placedAt = scroller.current?.scrollTop ?? -1;
  };
  const load = (quiet) => {
    const read = ++reads.current.sent;
    return api("GET /api/conversations/:id", { params: { id: rootId } }).then((conversation2) => {
      if (read < reads.current.shown || quiet && !quiet()) return conversation2;
      reads.current.shown = read;
      const blocks = TidepoolRules.conversationBlocks(conversation2);
      const unread = conversation2.entries.filter((entry) => entry.unread).map(({ id }) => id);
      keepPlace(() => {
        setShown((prev) => ({
          conversation: conversation2,
          blocks,
          amended: TidepoolRules.amendments(conversation2.entries),
          line: prev ? prev.line : TidepoolRules.unreadLineAt(blocks, new Set(unread)),
          unread: /* @__PURE__ */ new Set([...prev?.unread ?? [], ...unread])
        }));
        setError((failed) => failed && failed.read > read ? failed : null);
      });
      return conversation2;
    }).catch((err) => {
      if (!quiet && read > reads.current.shown) setError({ read, text: String(err.message || err) });
    });
  };
  const reread = () => {
    const quiet = beginQuietly();
    if (quiet) load(quiet);
  };
  React.useEffect(() => {
    load().then((opened) => {
      if (opened?.missing_texts) api("POST /api/conversations/:id/texts", { params: { id: rootId } }).then(reread, () => {
      });
    });
  }, []);
  React.useEffect(() => {
    const view = scroller.current;
    const closed = new AbortController();
    const { signal } = closed;
    const visibility = () => {
      if (document.visibilityState === "visible") reread();
      else pauses.current.interruptions++;
    };
    const lift = (e) => {
      pauses.current.touching = e.touches.length > 0;
    };
    const touch = (e) => {
      pauses.current.touching = true;
      pauses.current.interruptions++;
      for (const type of ["touchend", "touchcancel"]) e.target.addEventListener(type, lift, { passive: true, signal });
    };
    const scroll = () => {
      if (view.scrollTop === pauses.current.placedAt) return;
      pauses.current.scrolledAt = performance.now();
      pauses.current.interruptions++;
    };
    const iv = setInterval(reread, 15e3);
    document.addEventListener("visibilitychange", visibility, { signal });
    view.addEventListener("scroll", scroll, { passive: true, signal });
    window.addEventListener("touchstart", touch, { passive: true, signal });
    return () => {
      clearInterval(iv);
      closed.abort();
    };
  }, []);
  React.useLayoutEffect(() => {
    pauses.current.panel = pressed !== null;
    pauses.current.interruptions++;
  }, [pressed]);
  const seen = React.useRef(/* @__PURE__ */ new Set());
  const reported = React.useRef(/* @__PURE__ */ new Set());
  React.useLayoutEffect(() => {
    const view = scroller.current;
    if (!view || !shown) return;
    const line = view.querySelector("[data-unread-line]");
    view.scrollTop = line ? view.scrollTop + line.getBoundingClientRect().top - view.getBoundingClientRect().top : view.scrollHeight;
  }, [shown !== null]);
  React.useEffect(() => {
    const view = scroller.current;
    if (!view || !shown || pressed !== null) return;
    const messages = shown.blocks.flatMap((block) => block.messages.map((message) => TidepoolRules.messageIds(message).filter((id) => shown.unread.has(id))));
    const look = () => {
      if (document.visibilityState !== "visible") return;
      const { top, bottom } = view.getBoundingClientRect();
      for (const el of view.querySelectorAll("[data-entry-id]")) {
        const end = el.getBoundingClientRect().bottom;
        if (end > top && end <= bottom + 1) seen.current.add(Number(el.dataset.entryId));
      }
      const ids = TidepoolRules.displayedToReport(messages, seen.current).filter((id) => !reported.current.has(id));
      if (ids.length === 0) return;
      for (const id of ids) reported.current.add(id);
      reportDisplayed(ids);
    };
    view.addEventListener("scroll", look, { passive: true });
    document.addEventListener("visibilitychange", look);
    const resized = new ResizeObserver(look);
    for (const el of [view, ...view.children]) resized.observe(el);
    return () => {
      view.removeEventListener("scroll", look);
      document.removeEventListener("visibilitychange", look);
      resized.disconnect();
    };
  }, [shown, pressed]);
  const conversation = shown?.conversation;
  const waiting = conversation?.entries.reduce((n, entry) => n + ("objections" in entry ? entry.objections.filter(({ status }) => status === "awaiting_hand_over").length : 0), 0) ?? 0;
  const handOver = async () => {
    setHandingOver(true);
    setHandOverRefusal(null);
    setHandedElsewhere(false);
    try {
      const { handed } = await api("POST /api/conversations/:id/hand-over", { params: { id: rootId } });
      setHandedElsewhere(handed === 0);
    } catch (err) {
      setHandOverRefusal(String(err.message || err));
    }
    await load();
    setHandingOver(false);
  };
  const pressedEntry = conversation?.entries.find(({ id }) => id === pressed);
  const taskTitle = (id) => conversation?.tasks.find((task) => task.id === id)?.title;
  const recordLink = (id, text, key = id, style = { padding: "4px 12px", margin: "-6px 0 8px" }) => /* @__PURE__ */ React.createElement("button", { key, type: "button", style: { ...tpLinkButton, display: "block", fontSize: "var(--text-sm)", ...style }, onClick: () => {
    const record = scroller.current?.querySelector(`[data-row="${id}"]`);
    const fold = record?.closest("details");
    if (fold) fold.open = true;
    record?.scrollIntoView({ block: "start" });
    record?.querySelector('[role="button"]')?.focus({ preventScroll: true });
  } }, text);
  const entryRow = (entry, kindLabel, style) => {
    const said = TidepoolRules.spoken(entry, shown.conversation.texts);
    return /* @__PURE__ */ React.createElement(React.Fragment, { key: entry.id }, /* @__PURE__ */ React.createElement("div", { "data-row": entry.id, "data-entry-id": shown.unread.has(entry.id) ? entry.id : void 0 }, said.kind === "finding_answer" && recordLink(said.answered_finding.id, `${said.answered_finding.finding} \u2191`, void 0, { ...tpProse, width: "100%", padding: "7px 0 2px", color: "var(--text-secondary)" }), /* @__PURE__ */ React.createElement(TpEntryRow, { entry: said, findingAbove: said.kind === "finding_answer", amended: shown.amended.has(entry.id), kindLabel, onPress: () => setPressed(entry.id), onOpenMemoryEntry, style })), shown.amended.get(entry.id)?.map((id, i, { length }) => recordLink(id, `\u6539\u3081\u305F\u6C7A\u5B9A${length > 1 ? ` ${i + 1} ` : ""}\u3078 \u2193`)), entry.kind === "decision" && entry.amends !== void 0 && shown.amended.has(entry.amends) && recordLink(entry.amends, "\u5143\u306E\u6C7A\u5B9A\u3078 \u2191"), "objections" in entry && entry.objections.flatMap(({ id, comment, answers }) => answers.map((answer, i) => recordLink(
      answer,
      `${entry.objections.length > 1 ? `\u300C${comment.length > 16 ? `${comment.slice(0, 16)}\u2026` : comment}\u300D` : "\u7570\u8B70"}\u3078\u306E\u7B54\u3048${answers.length > 1 ? ` ${i + 1} ` : ""}\u3078 \u2193`,
      `${id}-${answer}`
    ))));
  };
  const card = (entry) => entryRow(entry, true, entry.kind === "fact" ? { padding: "2px 12px", marginBottom: 8 } : { ...tpMessageCard, ...entry.kind !== "completion" && { background: "var(--surface-card)" } });
  const boardRow = (text, id) => /* @__PURE__ */ React.createElement("div", { "data-row": id, style: { ...tpProse, textAlign: "center", fontSize: "var(--text-xs)", color: "var(--text-secondary)", margin: "16px 0" } }, text);
  const messageRow = (message) => {
    switch (message.kind) {
      case "findings":
      case "finding_answers": {
        const answers = message.kind === "finding_answers";
        return /* @__PURE__ */ React.createElement("div", { "data-testid": answers ? "finding-answers" : "findings", style: { ...tpMessageCard, background: "var(--surface-card)", padding: "10px 12px 4px" } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", fontWeight: 600, color: answers ? "var(--tide-4)" : "var(--sun-4)" } }, ENTRY_KIND_COPY[answers ? "finding_answer" : "finding"]), message.groups.map(({ handling, entries }) => /* @__PURE__ */ React.createElement("div", { key: handling }, /* @__PURE__ */ React.createElement("h3", { style: { ...tpSmallHeading, marginBottom: 0, ...handling === "repair" && { color: "var(--sun-4)" } } }, HANDLING_COPY[handling], " ", entries.length), entries.map((entry, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: entry.id }, entry.id === shown.line && entry.id !== TidepoolRules.messageIds(message)[0] && /* @__PURE__ */ React.createElement(TpUnreadLine, null), /* @__PURE__ */ React.createElement("div", { style: i > 0 ? { borderTop: "1px solid var(--border-hairline)" } : void 0 }, entryRow(entry, false, { padding: answers ? "0 0 7px" : "7px 0" })))))));
      }
      case "answer":
        return /* @__PURE__ */ React.createElement("div", { "data-row": message.id, style: { display: "flex", justifyContent: "flex-end", margin: "4px 0 12px" } }, /* @__PURE__ */ React.createElement("div", { style: { ...tpProse, maxWidth: "82%", background: "var(--tide-4)", color: "#fff", borderRadius: "var(--radius-md)", padding: "9px 13px" } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)" } }, ENTRY_KIND_COPY.answer), message.answers.join("\n"), message.comment && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", marginTop: 4 } }, message.comment)));
      case "landing":
        return boardRow([LANDING_RESULT_COPY[message.result], message.pr_number !== void 0 && `PR #${message.pr_number}`, tpEntryTime(message.created_at)].filter(Boolean).join(" \xB7 "), message.id);
      case "cancelled":
        return boardRow([ENTRY_KIND_COPY.cancelled, taskTitle(message.task_id), message.reason, tpEntryTime(message.created_at)].filter(Boolean).join(" \xB7 "), message.id);
      case "session_ended":
        return boardRow([`session \u304C${ENTRY_KIND_COPY.session_ended}`, SESSION_CUT_COPY[message.by], message.reason, tpEntryTime(message.created_at)].filter(Boolean).join(" \xB7 "), message.id);
      default:
        return card(message);
    }
  };
  const blockRow = ({ key, first, session, fold, messages }) => {
    const spoken = !first.kind || ENTRY_HAS_AUTHOR[first.kind];
    const human = TidepoolRules.writtenByHuman(first.actor_id);
    const lineBefore = (message) => shown?.line !== void 0 && TidepoolRules.messageIds(message)[0] === shown.line;
    return /* @__PURE__ */ React.createElement("div", { key }, messages[0] && lineBefore(messages[0]) && /* @__PURE__ */ React.createElement(TpUnreadLine, null), spoken && /* @__PURE__ */ React.createElement(TpEntryAuthor, { entry: first, icon: icons[first.actor_id], taskTitle: taskTitle(first.task_id), session, style: { margin: "20px 0 6px" } }), /* @__PURE__ */ React.createElement("div", { style: spoken ? { [human ? "marginLeft" : "marginRight"]: 24 } : void 0 }, fold && /* @__PURE__ */ React.createElement(TpSessionFold, { rootId, fold, texts: shown.conversation.texts, factRow: card, keepPlace, beginQuietly }), messages.map((message, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: TidepoolRules.messageIds(message)[0] }, i > 0 && lineBefore(message) && /* @__PURE__ */ React.createElement(TpUnreadLine, null), messageRow(message)))));
  };
  return ReactDOM.createPortal(
    /* @__PURE__ */ React.createElement(
      "div",
      {
        ref: held,
        tabIndex: -1,
        role: "dialog",
        "aria-modal": "true",
        "aria-label": "\u4F1A\u8A71",
        "data-testid": "conversation",
        style: { position: "fixed", inset: 0, zIndex: 110, outline: "none", background: "var(--rock-2)", display: "flex", justifyContent: "center" }
      },
      /* @__PURE__ */ React.createElement("div", { ...pressedEntry && { inert: "" }, style: { width: "100%", maxWidth: 440, minWidth: 0, display: "flex", flexDirection: "column", background: "var(--surface-page)" } }, /* @__PURE__ */ React.createElement("header", { style: { display: "flex", alignItems: "flex-start", gap: 4, padding: "10px 12px 10px 4px", borderBottom: "1px solid var(--border-hairline)" } }, /* @__PURE__ */ React.createElement("button", { onClick: onClose, "aria-label": "\u4F1A\u8A71\u3092\u9589\u3058\u308B", style: { flexShrink: 0, width: 40, height: 40, background: "none", border: "none", color: "var(--tide-4)", fontSize: 24, lineHeight: 1, cursor: "pointer" } }, "\u2039"), /* @__PURE__ */ React.createElement("div", { style: { flex: 1, minWidth: 0 } }, /* @__PURE__ */ React.createElement("h1", { style: { margin: 0, fontSize: "var(--text-sm)", lineHeight: 1.4, overflowWrap: "anywhere", maxHeight: "2.8em", overflow: "hidden" } }, conversation?.title), conversation && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-secondary)", marginTop: 2 } }, tpConversationState(conversation)), conversation?.origin && /* @__PURE__ */ React.createElement("button", { style: tpLinkButton, onClick: () => onOpenConversation(conversation.origin.conversation_id) }, "\u5206\u89E3\u5143: ", conversation.origin.title), conversation?.placed_roots.map((root) => /* @__PURE__ */ React.createElement("div", { key: root.id }, /* @__PURE__ */ React.createElement("button", { style: tpLinkButton, onClick: () => onOpenConversation(root.id) }, "\u5225\u306E workspace: ", root.title))), error && /* @__PURE__ */ React.createElement("div", { style: { marginTop: 6 } }, /* @__PURE__ */ React.createElement(TpRefusal, { text: error.text }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => load() }, "\u518D\u8AAD\u307F\u8FBC\u307F")))), /* @__PURE__ */ React.createElement("div", { ref: scroller, className: "tp-scroll", "data-testid": "conversation-entries", style: { flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" } }, /* @__PURE__ */ React.createElement("div", { style: { padding: "4px 12px 48px", fontSize: "var(--text-md)", lineHeight: 1.6 } }, shown?.blocks.length === 0 && boardRow("\u767A\u8A00\u306A\u3057"), shown?.blocks.map(blockRow))), (waiting > 0 || handOverRefusal) && /* @__PURE__ */ React.createElement("footer", { style: { padding: "10px 12px", borderTop: "1px solid var(--border-hairline)" } }, handedElsewhere && /* @__PURE__ */ React.createElement("div", { style: { ...tpSecondary, margin: "0 0 8px" } }, "\u3059\u3067\u306B\u4FEE\u7406\u3078\u6E21\u3057\u3066\u3044\u308B\u3068\u3053\u308D\u3067\u3059"), handOverRefusal && /* @__PURE__ */ React.createElement("div", { style: { marginBottom: 8 } }, /* @__PURE__ */ React.createElement(TpRefusal, { text: handOverRefusal })), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: handingOver || waiting === 0, onClick: handOver }, handingOver ? "\u4FEE\u7406\u3078\u6E21\u3057\u3066\u3044\u307E\u3059" : `\u4FEE\u7406\u3078\u6E21\u3059(${waiting}\u4EF6)`))),
      pressedEntry && /* @__PURE__ */ React.createElement(
        TpEntryPanel,
        {
          key: pressedEntry.id,
          entry: pressedEntry,
          texts: shown.conversation.texts,
          amended: shown.amended.has(pressedEntry.id),
          draft: drafts[pressedEntry.id] ?? "",
          onDraft: (text) => onDraft(pressedEntry.id, text),
          onClose: () => setPressed(null),
          onObjected: () => {
            onObjected(pressedEntry);
            setHandedElsewhere(false);
            setPressed(null);
            load();
          }
        }
      )
    ),
    document.body
  );
}

// webui/single-question-view.tsx
function TpSingleQuestion({ q, onAnswer, refusal, onClose, onTranslate, onOpenSettings, onOpenConversation }) {
  const heading = q.items.length === 0 ? "Nothing to answer \u2014 this closes on its own." : q.items.length > 1 ? `${q.items.length} answers, then back to your day.` : "One answer, then back to your day.";
  return /* @__PURE__ */ React.createElement("div", { className: "tp-rise", style: { position: "absolute", inset: 0, zIndex: 56, background: "var(--surface-page)", display: "flex", flexDirection: "column", padding: "20px 16px", overflowY: "auto" } }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", letterSpacing: "0.08em", textTransform: "uppercase" } }, "push \u2192 ", q.items.length === 0 ? "no answer" : q.items.length > 1 ? `${q.items.length} questions` : "one question"), /* @__PURE__ */ React.createElement("button", { onClick: onClose, style: { marginLeft: "auto", background: "none", border: "none", color: "var(--text-muted)", fontSize: "var(--text-lg)", cursor: "pointer", padding: 0 } }, "\xD7")), /* @__PURE__ */ React.createElement("h1", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: "var(--text-2xl)", fontWeight: 400, color: "var(--tide-5)", margin: "0 0 16px", lineHeight: 1.15 } }, heading), /* @__PURE__ */ React.createElement(TpQuestionCard, { q, answer: null, onAnswer, refusal, onTranslate, onOpenSettings, onOpenConversation }), q.items.length > 0 && /* @__PURE__ */ React.createElement("p", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textAlign: "center", marginTop: 12 } }, q.blocking ? `answering sends ${q.blocking} to the front \xB7 ` : "", "applies immediately \xB7 immediate poll if slot free \xB7 no transaction needed"));
}

// webui/board-screen.tsx
function BoardScreen({ data, onOpenTask }) {
  const { FadeScroll, TaskCard } = window.TidepoolDesignSystem_8a0ead;
  const cols = ["todo", "in_progress", "blocked", "done"];
  return /* @__PURE__ */ React.createElement("div", { style: { height: "100%", display: "flex", flexDirection: "column", minHeight: 0 } }, /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px 0" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Board"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, "progress overview \xB7 queue order lives in the queue")), /* @__PURE__ */ React.createElement("div", { className: "tp-scroll", style: { flex: 1, minHeight: 0, overflowX: "auto", display: "flex" } }, /* @__PURE__ */ React.createElement("div", { style: { display: "inline-flex", gap: 12, alignItems: "stretch", padding: "0 16px 16px", minHeight: "100%", boxSizing: "border-box" } }, cols.map((key) => /* @__PURE__ */ React.createElement("div", { key, style: { width: 210, flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 0, background: "var(--surface-recessed)", borderRadius: "var(--radius-md)", padding: 10, boxSizing: "border-box" } }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 6, padding: "2px 4px 10px", flexShrink: 0 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", fontWeight: 500, color: "var(--text-secondary)" } }, key), /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, data.board[key].length)), /* @__PURE__ */ React.createElement(FadeScroll, { style: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 8, paddingRight: 2 } }, data.board[key].map((t) => /* @__PURE__ */ React.createElement("div", { key: t.id, style: { flexShrink: 0, display: "flex", flexDirection: "column", gap: 4 } }, /* @__PURE__ */ React.createElement(TaskCard, { task: { ...t, status: key }, onClick: () => onOpenTask(t) }), [["settled-by-observation", t.settledByObservation], ["landing-state", t.landingState], ["landing-wait", t.landingWait], ["interview-place", t.interviewPlace], ["interview-waiting", t.interviewWaiting]].map(([testId, copy]) => copy && /* @__PURE__ */ React.createElement("span", { key: testId, "data-testid": `${testId}-${t.id}`, style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", padding: "0 4px" } }, copy))))))))));
}

// webui/register-screen.tsx
function ReviewerPicker({ candidates, value, onChange }) {
  const { Select, AgentChip, IconButton } = window.TidepoolDesignSystem_8a0ead;
  React.useEffect(() => {
    lucide.createIcons();
  });
  const addable = candidates.assignees.filter((n) => n !== "human" && !value.includes(n));
  const options = [
    { value: "", label: addable.length ? "add reviewer\u2026" : "no more to add" },
    ...addable.map((n) => ({ value: n, label: n }))
  ];
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 6 } }, /* @__PURE__ */ React.createElement(Select, { label: "Reviewers", options, value: "", onChange: (e) => {
    if (e.target.value) onChange([...value, e.target.value]);
  } }), value.map((n) => /* @__PURE__ */ React.createElement("div", { key: n, style: { display: "flex", alignItems: "center", gap: 6 } }, /* @__PURE__ */ React.createElement(AgentChip, { name: n, icon: candidates.icons[n] }), /* @__PURE__ */ React.createElement(IconButton, { label: `remove ${n}`, size: "sm", onClick: () => onChange(value.filter((x) => x !== n)) }, /* @__PURE__ */ React.createElement("i", { "data-lucide": "x", style: { width: 16, height: 16 } })))), /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "none \u2192 board auditor"));
}
function LeaveCiRedCheckbox({ checked, onChange }) {
  const { Checkbox } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(Checkbox, { label: "leave CI red \u2014 the board does not rerun or repair this task's PR when its CI is red", checked, onChange: () => onChange(!checked) });
}
function TpEffortSelect({ provider, model, value, onChange }) {
  const { Select } = window.TidepoolDesignSystem_8a0ead;
  const options = [null, ...TidepoolRules.EFFORT_LEVELS].filter((effort) => effort === value || !TidepoolRules.whyInvalidEffort(provider, model, effort));
  return /* @__PURE__ */ React.createElement(Select, { label: "Effort", options: options.map((effort) => effort ?? { value: "", label: "no effort" }), value: value ?? "", onChange: (e) => onChange(e.target.value || null) });
}
function InterviewTargetsField({ value, onChange, providers }) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const update = (i, patch) => onChange(value.map((t, j) => j === i ? { ...t, ...patch } : t));
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "interview-targets", style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "Interview targets \u2014 measure each (provider, model, effort) at the Interview's tier without putting it in the table"), value.map((t, i) => /* @__PURE__ */ React.createElement("div", { key: i, style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8, alignItems: "end" } }, /* @__PURE__ */ React.createElement(Select, { label: "Provider", options: providers, value: t.provider, onChange: (e) => update(i, { provider: e.target.value }) }), /* @__PURE__ */ React.createElement(Input, { label: "Model", mono: true, value: t.model, onChange: (e) => update(i, { model: e.target.value }), placeholder: "concrete model id \u2014 e.g. claude-opus-5-5" }), /* @__PURE__ */ React.createElement(TpEffortSelect, { provider: t.provider, model: t.model, value: t.effort, onChange: (effort) => update(i, { effort }) }), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange(value.filter((_, j) => j !== i)), "aria-label": `remove target ${i + 1}` }, "Remove"))), /* @__PURE__ */ React.createElement(
    Button,
    {
      variant: "secondary",
      size: "sm",
      disabled: !providers.length,
      onClick: () => onChange([...value, { provider: providers[0], model: "", effort: "high" }])
    },
    "Add target"
  ));
}
const REGISTER_SCREEN_COPY = {
  root: { heading: "Register", submit: "Register \u2014 appends to queue tail" },
  child: { heading: "Add child", submit: "Add child \u2014 queues after its parent" },
  place: { heading: "Place in another workspace", submit: "Place \u2014 queues after the task it came from" }
};
function RegisterScreen({ onRegister, parentTask, mode: modeUnderTask = "child", onClose }) {
  const { Button, Card, Input, Select, Checkbox } = window.TidepoolDesignSystem_8a0ead;
  const mode = parentTask ? modeUnderTask : "root";
  const [source, setSource] = React.useState("manual");
  const [type, setType] = React.useState("work");
  const [title, setTitle] = React.useState("");
  const [purpose, setPurpose] = React.useState("");
  const [criteria, setCriteria] = React.useState("");
  const [assignee, setAssignee] = React.useState("");
  const [workspace, setWorkspace] = React.useState("");
  const [tier, setTier] = React.useState("");
  const [reviewTier, setReviewTier] = React.useState("");
  const [risk, setRisk] = React.useState(false);
  const [review, setReview] = React.useState(false);
  const [leaveCiRed, setLeaveCiRed] = React.useState(false);
  const [reviewBy, setReviewBy] = React.useState([]);
  const [targets, setTargets] = React.useState([]);
  const [hypothesis, setHypothesis] = React.useState("");
  const [measuredWork, setMeasuredWork] = React.useState("");
  const [evidence, setEvidence] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [issueNumber, setIssueNumber] = React.useState("");
  const [gate, setGate] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [dump, setDump] = React.useState("");
  const [drafted, setDrafted] = React.useState(false);
  const [plainFormActive, setPlainFormActive] = React.useState(false);
  const [draftBusy, setDraftBusy] = React.useState(false);
  const [candidates, setCandidates] = React.useState({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  React.useEffect(() => {
    api("GET /api/registry/candidates", mode === "child" && parentTask ? { query: { parent_id: parentTask.id } } : {}).then(setCandidates).catch(() => {
    });
  }, []);
  const [tiers, setTiers] = React.useState([]);
  const [providers, setProviders] = React.useState([]);
  React.useEffect(() => {
    api("GET /api/settings/execution").then((d) => {
      setTiers(d.tiers);
      setProviders(d.providers.map((p) => p.value));
    }).catch(() => {
    });
  }, []);
  const issueMode = mode === "root" && source === "github issue";
  const childExtras = () => parentTask ? { parent_id: parentTask.id, decompose_reason: TidepoolRules.normalizeText(reason) } : {};
  const [issues, setIssues] = React.useState([]);
  const [issuesFailed, setIssuesFailed] = React.useState(false);
  const [truncated, setTruncated] = React.useState(false);
  React.useEffect(() => {
    setIssues([]);
    setIssuesFailed(false);
    setTruncated(false);
    if (!issueMode || TidepoolRules.whyBlank(workspace)) return;
    api("GET /api/github-issues", { query: { workspace: workspace.trim() } }).then((d) => {
      setIssues(d.issues);
      setTruncated(d.truncated);
    }).catch(() => setIssuesFailed(true));
  }, [issueMode, workspace]);
  const [pendingDumps, setPendingDumps] = React.useState([]);
  const [selectedDumpId, setSelectedDumpId] = React.useState(null);
  const refreshPendingDumps = () => api("GET /api/pending-dumps").then(setPendingDumps).catch(() => {
  });
  React.useEffect(() => {
    refreshPendingDumps();
  }, []);
  const pickPendingDump = (d) => {
    resetContent();
    setSelectedDumpId(d.id);
    setDump(d.line);
  };
  const discardPendingDump = async (id) => {
    try {
      await api(`/api/pending-dumps/${id}`, {}, "DELETE");
    } catch {
      return;
    }
    setSelectedDumpId((cur) => cur === id ? null : cur);
    refreshPendingDumps();
  };
  const issueListHintStyle = { fontSize: "var(--text-sm)", color: "var(--text-secondary)" };
  const filteredIssues = issueNumber.trim() ? issues.filter((i) => String(i.number).includes(issueNumber.trim()) || i.title.toLowerCase().includes(issueNumber.trim().toLowerCase())) : issues;
  const issueNumberReason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(issueNumber));
  const interview = mode === "root" && type === "interview";
  const ok = issueMode ? !TidepoolRules.whyBlank(workspace) && !issueNumberReason : interview ? ![title, hypothesis, tier].some((value) => TidepoolRules.whyBlank(value)) && targets.length > 0 : ![title, purpose, criteria].some((value) => TidepoolRules.whyBlank(value)) && (mode === "root" || !TidepoolRules.whyBlank(reason)) && (mode !== "place" || !TidepoolRules.whyBlank(workspace));
  const ruleSubject = { type: issueMode ? "work" : type, parent_id: mode === "child" ? parentTask?.id : void 0, assignee, review_flag: review, risk_flag: risk };
  const showReviewFlag = TidepoolRules.reviewFlagCarriesMeaning(ruleSubject);
  const showReviewBy = TidepoolRules.reviewDesignationCarriesMeaning(ruleSubject);
  const showLeaveCiRed = mode === "root" && TidepoolRules.leaveCiRedCarriesMeaning(ruleSubject);
  const reviewByField = showReviewBy && reviewBy.length ? { review_by: reviewBy } : {};
  const reviewTierField = showReviewBy && reviewTier ? { review_tier: reviewTier } : {};
  const leaveCiRedField = showLeaveCiRed && leaveCiRed ? { leave_ci_red: true } : {};
  const evidenceIds = evidence.split(/[\s,]+/).filter(Boolean);
  const fields = () => issueMode ? {
    type: "work",
    workspace: workspace.trim(),
    github_issue_number: readNumericDraft(issueNumber),
    risk_flag: risk,
    ...assignee ? { assignee } : {},
    ...tier ? { tier } : {},
    ...reviewTierField,
    ...reviewByField,
    ...leaveCiRedField
  } : {
    // a decompose child is always type work (decomposeTask's own
    // ChildSpec has no type field) — the type picker is dropped under a
    // parent task below, so `type` state never leaves its 'work' default
    type,
    title: TidepoolRules.normalizeText(title),
    // an Interview's purpose and criteria are the board's to compose (ADR 0273 決定9)
    ...interview ? {
      hypothesis: TidepoolRules.normalizeText(hypothesis),
      interview_targets: targets.map((t) => ({ ...t, model: t.model.trim() })),
      ...TidepoolRules.whyBlank(measuredWork) ? {} : { measured_work: TidepoolRules.normalizeText(measuredWork) },
      ...evidenceIds.length ? { evidence_task_ids: evidenceIds } : {},
      ...reviewTier ? { review_tier: reviewTier } : {}
    } : { purpose: TidepoolRules.normalizeText(purpose), completion_criteria: TidepoolRules.normalizeText(criteria) },
    risk_flag: risk,
    ...showReviewFlag ? { review_flag: review } : {},
    // unset assignee/workspace resolve to the board's defaults at
    // execution time (GLOSSARY.md) — omit rather than send '' so an
    // unknown-workspace 400 never fires on a field the human left blank
    ...assignee ? { assignee } : {},
    // a child takes no workspace (ADR 0384 決定1) — never send one for it, even when a draft filled the state; a placed root names its own (決定3)
    ...mode !== "child" && workspace.trim() ? { workspace: workspace.trim() } : {},
    ...tier ? type === "review" ? { review_tier: tier } : { tier } : {},
    ...reviewTierField,
    ...reviewByField,
    ...leaveCiRedField,
    ...childExtras()
  };
  const resetContent = () => {
    setDump("");
    setDrafted(false);
    setPlainFormActive(false);
    setType("work");
    setTitle("");
    setPurpose("");
    setCriteria("");
    setAssignee("");
    setWorkspace("");
    setTier("");
    setReviewTier("");
    setIssueNumber("");
    setRisk(false);
    setReview(false);
    setLeaveCiRed(false);
    setReviewBy([]);
    setTargets([]);
    setHypothesis("");
    setMeasuredWork("");
    setEvidence("");
    setSelectedDumpId(null);
  };
  const submitFields = async (f) => {
    setBusy(true);
    setGate(null);
    try {
      await onRegister(f);
      if (selectedDumpId != null) {
        const consumedId = selectedDumpId;
        setSelectedDumpId(null);
        api(`/api/pending-dumps/${consumedId}`, {}, "DELETE").then(refreshPendingDumps).catch(() => {
        });
      }
      resetContent();
      if (mode !== "root") onClose?.();
    } catch (rawErr) {
      const detail = apiErrorDetail(rawErr, "POST /api/tasks 422");
      if (detail && f.github_issue_number !== void 0) setGate({ ...detail, fields: f });
    }
    setBusy(false);
  };
  const submit = () => submitFields(fields());
  const approveComment = async () => {
    if (!gate) return;
    setBusy(true);
    try {
      await api("/api/issue-comments", {
        workspace: gate.fields.workspace,
        github_issue_number: gate.fields.github_issue_number,
        body: gate.suggested_comment
      });
    } catch (err) {
      setBusy(false);
      const unrecorded = apiErrorDetail(err, "POST /api/issue-comments 500");
      setGate({ ...gate, error: err instanceof Error ? err.message : String(err), ...unrecorded && { posted: true } });
      return;
    }
    setBusy(false);
    await submitFields(gate.fields);
  };
  const draftFields = async () => {
    setDraftBusy(true);
    try {
      const d = await api("POST /api/tasks/draft", { body: { dump: TidepoolRules.normalizeText(dump), ...childExtras() } });
      setTitle(d.title);
      setPurpose(d.purpose);
      setCriteria(d.completion_criteria);
      setAssignee(d.assignee ?? "");
      setWorkspace(d.workspace ?? "");
      setRisk(!!d.risk_flag);
      setReview(!!d.review_flag);
      setDrafted(true);
    } catch {
      setPlainFormActive(true);
    }
    setDraftBusy(false);
  };
  const togglePlainForm = () => {
    const next = !plainFormActive;
    resetContent();
    setPlainFormActive(next);
  };
  const withPlaceholder = (value, label, names) => [
    { value, label },
    ...names.map((n) => ({ value: n, label: n }))
  ];
  const canTake = (name, forType) => !TidepoolRules.whyAssigneeCannotTake(name, forType, candidates.builtIns.includes(name));
  const assigneeOptions = withPlaceholder("", candidates.lineageAssignee ? `(from lineage: ${candidates.lineageAssignee})` : "(default agent)", candidates.assignees.filter((n) => canTake(n, issueMode ? "work" : type)));
  const assigneeSelect = /* @__PURE__ */ React.createElement(Select, { label: "Assignee", options: assigneeOptions, value: assignee, onChange: (e) => setAssignee(e.target.value) });
  const reviewerPicker = showReviewBy && /* @__PURE__ */ React.createElement(ReviewerPicker, { candidates, value: reviewBy, onChange: setReviewBy });
  const reviewTierSelect = showReviewBy && /* @__PURE__ */ React.createElement(Select, { label: "Review tier", options: tierOptions(tiers, "(reviewer's tier, then board default)"), value: reviewTier, onChange: (e) => setReviewTier(e.target.value) });
  const riskCheckbox = /* @__PURE__ */ React.createElement(Checkbox, { label: "risk flag \u2014 this task has irreversible external effects", checked: risk, onChange: () => setRisk(!risk) });
  const leaveCiRedCheckbox = showLeaveCiRed && /* @__PURE__ */ React.createElement(LeaveCiRedCheckbox, { checked: leaveCiRed, onChange: setLeaveCiRed });
  const workspaceOptions = withPlaceholder("", "(default workspace)", candidates.workspaces);
  const requiredWorkspaceOptions = withPlaceholder("", "select workspace\u2026", candidates.workspaces);
  const primaryAction = issueMode || plainFormActive || drafted ? {
    label: REGISTER_SCREEN_COPY[mode].submit,
    disabled: !ok || busy,
    onClick: submit
  } : { label: draftBusy ? "Drafting\u2026" : "Draft fields", disabled: !!TidepoolRules.whyBlank(dump) || draftBusy, onClick: draftFields };
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, REGISTER_SCREEN_COPY[mode].heading), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, parentTask && mode === "place" ? `splitting "${parentTask.title}" \u2014 appears as its own root in the workspace you pick, and lands there` : parentTask ? `splitting "${parentTask.title}" \u2014 appears as a child, same dump \u2192 draft \u2192 edit flow` : issueMode ? "reference a GitHub issue \u2014 its title/purpose/completion criteria stay live on GitHub" : plainFormActive ? "the LLM is unreachable \u2014 fill the fields yourself" : "dump it \u2014 the LLM drafts the fields, you confirm"), mode !== "root" && /* @__PURE__ */ React.createElement(Card, { style: { marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Reason for splitting this",
      value: reason,
      onChange: (e) => setReason(e.target.value),
      placeholder: "why this work is being split"
    }
  )), !issueMode && mode === "root" && pendingDumps.length > 0 && /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", textTransform: "uppercase", letterSpacing: "0.08em" } }, "pending dump", pendingDumps.length > 1 ? "s" : "", " \u2014 sent here from scratchpad triage, awaiting writeup"), pendingDumps.map((d) => /* @__PURE__ */ React.createElement("div", { key: d.id, style: { display: "flex", alignItems: "center", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: {
    flex: 1,
    fontSize: "var(--text-sm)",
    color: "var(--text-body)",
    fontWeight: d.id === selectedDumpId ? 600 : 400
  } }, d.line), /* @__PURE__ */ React.createElement(Button, { variant: d.id === selectedDumpId ? "primary" : "secondary", size: "sm", onClick: () => pickPendingDump(d), "aria-label": `use ${d.line}` }, "Use"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => discardPendingDump(d.id), "aria-label": `discard ${d.line}` }, "Discard")))), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, mode === "root" && /* @__PURE__ */ React.createElement(Select, { label: "Source", options: ["manual", "github issue"], value: source, onChange: (e) => {
    const nextSource = e.target.value === "github issue" ? "github issue" : "manual";
    setSource(nextSource);
    setGate(null);
    if (!canTake(assignee, nextSource === "github issue" ? "work" : type)) setAssignee("");
    setTier("");
    setReviewTier("");
    setSelectedDumpId(null);
  } }), issueMode && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Select, { label: "Workspace", options: requiredWorkspaceOptions, value: workspace, onChange: (e) => setWorkspace(e.target.value) }), assigneeSelect, /* @__PURE__ */ React.createElement(Select, { label: "Tier", options: tierOptions(tiers, "(agent's tier, then board default)"), value: tier, onChange: (e) => setTier(e.target.value) }), riskCheckbox, leaveCiRedCheckbox, reviewTierSelect, reviewerPicker, /* @__PURE__ */ React.createElement(Input, { label: "Issue number", error: issueNumberReason, value: issueNumber, onChange: (e) => setIssueNumber(e.target.value), placeholder: "content stays on GitHub; the board keeps only this reference" }), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 4, maxHeight: 220, overflowY: "auto" } }, TidepoolRules.whyBlank(workspace) && /* @__PURE__ */ React.createElement("span", { style: issueListHintStyle }, "select a workspace to browse its open issues"), !TidepoolRules.whyBlank(workspace) && issuesFailed && /* @__PURE__ */ React.createElement("span", { style: issueListHintStyle }, "couldn't fetch open issues \u2014 type the number directly"), !TidepoolRules.whyBlank(workspace) && !issuesFailed && filteredIssues.map((i) => /* @__PURE__ */ React.createElement(
    "div",
    {
      key: i.number,
      onClick: () => setIssueNumber(String(i.number)),
      style: {
        display: "flex",
        gap: 8,
        padding: "6px 8px",
        borderRadius: 6,
        cursor: "pointer",
        fontSize: "var(--text-sm)",
        color: "var(--text-body)",
        background: String(i.number) === issueNumber.trim() ? "var(--surface-sunken, rgba(0,0,0,0.06))" : "transparent"
      }
    },
    /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-muted)" } }, "#", i.number),
    /* @__PURE__ */ React.createElement("span", null, i.title)
  )), !TidepoolRules.whyBlank(workspace) && !issuesFailed && truncated && /* @__PURE__ */ React.createElement("span", { style: issueListHintStyle }, "older issues exist \u2014 type the number directly"))), !issueMode && !plainFormActive && !drafted && /* @__PURE__ */ React.createElement(Input, { multiline: true, rows: 4, placeholder: "what needs doing, in your own words \u2014 sloppy is fine here, sloppy completion criteria are not", value: dump, onChange: (e) => setDump(e.target.value) }), !issueMode && (plainFormActive || drafted) && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: drafted ? "var(--tide-4)" : "var(--sun-4)", textTransform: "uppercase", letterSpacing: "0.08em" } }, drafted ? "drafted \u2014 edit freely" : "plain form \u2014 same fields, no draft"), /* @__PURE__ */ React.createElement(Input, { label: "Title", error: TidepoolRules.whyBlank(title), value: title, onChange: (e) => setTitle(e.target.value) }), interview ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Hypothesis", error: TidepoolRules.whyBlank(hypothesis), multiline: true, rows: 2, value: hypothesis, onChange: (e) => setHypothesis(e.target.value), placeholder: "what you suspect, and what would settle it" }), /* @__PURE__ */ React.createElement(Input, { label: "Measured work", multiline: true, rows: 2, value: measuredWork, onChange: (e) => setMeasuredWork(e.target.value), placeholder: "optional \u2014 the kind of work in the real environment to reproduce" }), /* @__PURE__ */ React.createElement(Input, { label: "Evidence tasks", mono: true, value: evidence, onChange: (e) => setEvidence(e.target.value), placeholder: "optional \u2014 task ids, comma-separated" })) : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Purpose", error: TidepoolRules.whyBlank(purpose), multiline: true, rows: 2, value: purpose, onChange: (e) => setPurpose(e.target.value), placeholder: "state prerequisites here \u2014 the agent verifies and escalates cheaply" }), /* @__PURE__ */ React.createElement(Input, { label: "Completion criteria", error: TidepoolRules.whyBlank(criteria), multiline: true, rows: 2, value: criteria, onChange: (e) => setCriteria(e.target.value), placeholder: "sloppy completion criteria are the expensive kind" })), mode === "root" && /* @__PURE__ */ React.createElement(Select, { label: "Type", options: ["work", "review", "interview"], value: type, onChange: (e) => {
    const next = e.target.value === "review" || e.target.value === "interview" ? e.target.value : "work";
    setType(next);
    if (!canTake(assignee, next)) setAssignee("");
  } }), mode === "child" ? assigneeSelect : /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, assigneeSelect, /* @__PURE__ */ React.createElement(Select, { label: interview ? "\u5B9F\u74B0\u5883(root \u304C\u8AAD\u3080 workspace)" : "Workspace", options: mode === "place" ? requiredWorkspaceOptions : workspaceOptions, value: workspace, onChange: (e) => setWorkspace(e.target.value) })), interview && /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "\u53D7\u9A13\u8005\u306F\u9762\u63A5\u5BA4\u3067\u89E3\u304F"), /* @__PURE__ */ React.createElement(Select, { label: interview ? "Measured tier" : "Tier", options: tierOptions(tiers, interview ? "choose the tier to measure\u2026" : "(agent's tier, then board default)"), value: tier, onChange: (e) => setTier(e.target.value) }), interview && /* @__PURE__ */ React.createElement(Select, { label: "Root tier", options: tierOptions(tiers, "(the higher of the measured tier and the board judgement tier)"), value: reviewTier, onChange: (e) => setReviewTier(e.target.value) }), riskCheckbox, leaveCiRedCheckbox, showReviewFlag && /* @__PURE__ */ React.createElement(Checkbox, { label: "review flag \u2014 request an on-completion review", checked: review, onChange: () => setReview(!review) }), reviewTierSelect, reviewerPicker, interview && /* @__PURE__ */ React.createElement(InterviewTargetsField, { value: targets, onChange: setTargets, providers })), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: primaryAction.disabled, onClick: primaryAction.onClick }, primaryAction.label), mode !== "root" && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onClose }, "Cancel")), !issueMode && /* @__PURE__ */ React.createElement(
    "button",
    {
      onClick: togglePlainForm,
      style: { background: "none", border: "none", color: "var(--text-muted)", fontSize: "var(--text-xs)", cursor: "pointer", padding: "10px 0 0", display: "block" }
    },
    plainFormActive ? "\u2190 back to brain dump" : "LLM unavailable? use the plain form"
  ), gate && /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 10, marginTop: 14, borderColor: "var(--coral-3, var(--rock-3))" } }, /* @__PURE__ */ React.createElement("div", { style: { fontWeight: 600 } }, "the issue fails the registration gate"), /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, gate.missing), gate.suggested_comment && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)" } }, "suggested comment \u2014 posting it to the issue is your approval:"), /* @__PURE__ */ React.createElement("pre", { style: { whiteSpace: "pre-wrap", fontSize: "var(--text-sm)", background: "var(--surface-sunken, rgba(0,0,0,0.06))", borderRadius: 8, padding: 10, margin: 0 } }, gate.suggested_comment), !gate.posted && /* @__PURE__ */ React.createElement(Button, { variant: "primary", full: true, disabled: busy, onClick: approveComment }, "Approve \u2014 post to issue & retry")), gate.error && /* @__PURE__ */ React.createElement("div", { role: "alert", style: { fontSize: "var(--text-sm)", color: "var(--coral-5, var(--text-secondary))" } }, gate.error)));
}

// webui/settings-screen.tsx
function readNumericDraft(value) {
  return typeof value === "number" ? value : value?.trim() ? Number(value) : NaN;
}
function landingPath(baseDir, name) {
  return `${baseDir.path.replace(/\/+$/, "")}/${TidepoolRules.normalizeText(name)}`;
}
function RecordCardHead({ children, editing, onEdit }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8, minHeight: 26 } }, children, !editing && onEdit && /* @__PURE__ */ React.createElement("div", { style: { marginLeft: "auto" } }, /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: onEdit }, "Edit")));
}
function EditActions({ dirty = true, ok = true, busy, saveLabel, onSave, onCancel }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: busy || !dirty || !ok, onClick: onSave }, busy ? "Working\u2026" : saveLabel), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onCancel }, "Cancel"));
}
function useDirtySignal(edit, open, dirty) {
  React.useEffect(() => {
    if (open) edit.setDirty(dirty);
  }, [open, dirty]);
}
function FreeEntryAllowlistInput({
  values,
  onChange,
  label = "Review allowed commands",
  description = "command prefixes a review session in this workspace may run beyond the read-only default. Empty means review stays read-only (confirmed on save if non-empty).",
  placeholder = 'command prefix \u2014 e.g. "npm test"'
}) {
  const { Input, Button, Tag } = window.TidepoolDesignSystem_8a0ead;
  const [free, setFree] = React.useState("");
  const addFree = () => {
    const v = free.trim();
    if (TidepoolRules.whyBlank(v) || values.includes(v)) return;
    onChange([...values, v]);
    setFree("");
  };
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, label), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, description), values.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 6 } }, values.map((v) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: v,
      type: "button",
      title: "remove",
      onClick: () => onChange(values.filter((x) => x !== v)),
      style: { border: "none", background: "none", padding: 0, cursor: "pointer" }
    },
    /* @__PURE__ */ React.createElement(Tag, { color: "tide", mono: true }, v, " \u2715")
  ))), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 6, alignItems: "flex-start" } }, /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement(
    Input,
    {
      value: free,
      mono: true,
      onChange: (e) => {
        setFree(e.target.value);
      },
      placeholder
    }
  )), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", disabled: !!TidepoolRules.whyBlank(free), onClick: addFree }, "Add")));
}
function itemRows(declared) {
  if (!Array.isArray(declared)) return [];
  return declared.map((row) => ({ item: String(row?.item ?? ""), question: String(row?.question ?? "") }));
}
function ItemsToAnswerInput({ rows, onChange }) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const change = (at, patch) => onChange(rows.map((row, i) => i === at ? { ...row, ...patch } : row));
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, "Items to answer"), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "What a worker is asked when it completes a work task here, in this order. With no item listed, the board's seven default items apply."), rows.map((row, i) => /* @__PURE__ */ React.createElement("div", { key: i, style: { display: "flex", flexDirection: "column", gap: 6, paddingBottom: 8, borderBottom: "1px dashed var(--border-hairline)" } }, /* @__PURE__ */ React.createElement(Input, { label: `Item ${i + 1} name`, mono: true, value: row.item, onChange: (e) => change(i, { item: e.target.value }), placeholder: "lower-case letters, digits and underscores" }), /* @__PURE__ */ React.createElement(Input, { label: `Item ${i + 1} question`, multiline: true, rows: 2, value: row.question, onChange: (e) => change(i, { question: e.target.value }), placeholder: "what the worker is asked" }), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange(rows.filter((_, at) => at !== i)) }, "Remove item ", i + 1))), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", onClick: () => onChange([...rows, { item: "", question: "" }]) }, "Add an item"));
}
function prBodyInputs(declared) {
  const { skill, text } = declared ?? {};
  return { skill: typeof skill === "string" ? skill : "", text: typeof text === "string" ? text : "" };
}
function PublishWorkspace({ ws, say, onPublished }) {
  const { Button, Input } = window.TidepoolDesignSystem_8a0ead;
  const [repo, setRepo] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const { message } = await api("POST /api/workspaces/:name/publish", { params: { name: ws.name }, body: { repo: TidepoolRules.normalizeText(repo) } });
      setRepo("");
      say("success", "workspace published \u2014 the protected branch is on the remote", message);
      await onPublished();
    } catch (err) {
      say("danger", "publish failed \u2014 nothing landed, safe to retry", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, "Publish"), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "give this purely-local workspace a remote source of truth \u2014 its protected branch is pushed to an empty repository you created and invited the bot to. The board creates nothing on GitHub. Task branches go to the head repo (a fork) you set afterwards."), /* @__PURE__ */ React.createElement(
    Input,
    {
      value: repo,
      onChange: (e) => setRepo(e.target.value),
      placeholder: "the destination repository URL \u2014 must be empty"
    }
  ), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || !!TidepoolRules.whyBlank(repo), onClick: submit }, "Publish \u2014 pushes the protected branch, then commits to the registry"));
}
const workspaceProtectionCaptions = {
  registry_repository: "shares the registry's repository \u2014 protection stays on",
  unreadable_registry_origin: "the registry clone's origin could not be read \u2014 protection stays on"
};
function WorkspaceRecord({ ws, baseDir, say, onChanged, edit }) {
  const { Button, Card, FieldRow, Input, Switch, Tag } = window.TidepoolDesignSystem_8a0ead;
  const publishable = !ws.repo;
  const sharesRegistryRepo = ws.protectionReason === "registry_repository";
  const id = `workspace:${ws.name}`;
  const open = edit.isOpen(id);
  const [notes, setNotes] = React.useState(ws.notes ?? "");
  const [prot, setProt] = React.useState(!!ws.protected);
  const [cmds, setCmds] = React.useState(ws.review_allowed_commands ?? []);
  const [domains, setDomains] = React.useState(ws.allowed_domains ?? []);
  const [fetchAnySite, setFetchAnySite] = React.useState(!!ws.web_fetch_any_site);
  const [mergePaths, setMergePaths] = React.useState(ws.human_merge_paths ?? []);
  const [originalMergePaths, setOriginalMergePaths] = React.useState(ws.human_merge_paths ?? []);
  const [instructionPaths, setInstructionPaths] = React.useState(ws.instruction_paths ?? []);
  const [originalInstructionPaths, setOriginalInstructionPaths] = React.useState(ws.instruction_paths ?? []);
  const [items, setItems] = React.useState(null);
  const [prBody, setPrBody] = React.useState(null);
  const declaredPrBody = prBodyInputs(ws.pr_body);
  const shownPrBody = prBody ?? declaredPrBody;
  const [headRepo, setHeadRepo] = React.useState(ws.head_repo ?? "");
  const [headRepoTouched, setHeadRepoTouched] = React.useState(false);
  const sendHeadRepo = headRepo.trim() !== (ws.head_repo ?? "") || headRepoTouched && headRepo.trim() !== "";
  const [stateLabels, setStateLabels] = React.useState(!!ws.issue_state_labels);
  const origin = ws.repo ?? ws.path;
  const dirty = notes.trim() !== (ws.notes ?? "") || prot !== !!ws.protected || !sameStrings(cmds, ws.review_allowed_commands ?? []) || !sameStrings(domains, ws.allowed_domains ?? []) || fetchAnySite !== !!ws.web_fetch_any_site || !sameStrings(mergePaths, originalMergePaths) || !sameStrings(instructionPaths, originalInstructionPaths) || items !== null || prBody !== null || stateLabels !== !!ws.issue_state_labels || sendHeadRepo;
  useDirtySignal(edit, open, dirty);
  const { busy, save: submit, dialog } = useWorkspaceSave(say, async () => {
    edit.close();
    await onChanged();
  });
  const startEdit = () => edit.open(id, () => {
    setNotes(ws.notes ?? "");
    setProt(!!ws.protected);
    setCmds(ws.review_allowed_commands ?? []);
    setDomains(ws.allowed_domains ?? []);
    setFetchAnySite(!!ws.web_fetch_any_site);
    setMergePaths(ws.human_merge_paths ?? []);
    setOriginalMergePaths(ws.human_merge_paths ?? []);
    setInstructionPaths(ws.instruction_paths ?? []);
    setOriginalInstructionPaths(ws.instruction_paths ?? []);
    setItems(null);
    setPrBody(null);
    setHeadRepo(ws.head_repo ?? "");
    setHeadRepoTouched(false);
    setStateLabels(!!ws.issue_state_labels);
  });
  const save = () => {
    const body = { notes: notes.trim() };
    if (prot !== !!ws.protected) body.protected = prot;
    if (!sameStrings(cmds, ws.review_allowed_commands ?? [])) body.review_allowed_commands = cmds;
    if (!sameStrings(domains, ws.allowed_domains ?? [])) body.allowed_domains = domains;
    if (fetchAnySite !== !!ws.web_fetch_any_site) body.web_fetch_any_site = fetchAnySite;
    if (!sameStrings(mergePaths, originalMergePaths)) {
      body.human_merge_paths = mergePaths;
      body.expected_human_merge_paths = originalMergePaths;
    }
    if (!sameStrings(instructionPaths, originalInstructionPaths)) {
      body.instruction_paths = instructionPaths;
      body.expected_instruction_paths = originalInstructionPaths;
    }
    if (items !== null) body.items_to_answer = items.length > 0 ? items : null;
    if (prBody !== null) {
      const filled = Object.fromEntries(Object.entries(prBody).filter(([, value]) => !TidepoolRules.whyBlank(value)));
      body.pr_body = Object.keys(filled).length > 0 ? filled : null;
    }
    if (stateLabels !== !!ws.issue_state_labels) body.issue_state_labels = stateLabels;
    if (sendHeadRepo) body.head_repo = headRepo.trim();
    submit(async (confirm) => {
      await api(`/api/workspaces/${encodeURIComponent(ws.name)}`, { ...body, ...confirm }, "PATCH");
    }, "updated", ws.name);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: startEdit }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "var(--text-sm)" } }, ws.name), sharesRegistryRepo && /* @__PURE__ */ React.createElement(Tag, { color: "tide", mono: true }, "registry"), ws.protected && /* @__PURE__ */ React.createElement(Tag, { color: "sun" }, "protected")), ws.protectionReason && /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, workspaceProtectionCaptions[ws.protectionReason]), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: ws.repo ? "repository" : "path",
      kind: origin ? "mono" : "unset",
      value: origin ? `${origin}${ws.branch ? ` \xB7 ${ws.branch}` : ""}` : "",
      unsetLabel: "not recorded on the entry"
    }
  ), !ws.path && baseDir && /* @__PURE__ */ React.createElement(FieldRow, { label: "checkout (derived)", kind: "mono", value: landingPath(baseDir, ws.name) }), /* @__PURE__ */ React.createElement(FieldRow, { label: "notes", kind: ws.notes ? "text" : "unset", value: ws.notes ?? "", unsetLabel: "\u2014" }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "protected",
      kind: "bool",
      checked: !!ws.protected,
      onLabel: "changes here always need human approval",
      offLabel: "not protected"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "review allowed commands",
      kind: (ws.review_allowed_commands ?? []).length ? "tags" : "unset",
      tags: ws.review_allowed_commands ?? [],
      unsetLabel: "no extra commands allowed \u2014 review stays read-only"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "allowed domains",
      kind: (ws.allowed_domains ?? []).length ? "tags" : "unset",
      tags: ws.allowed_domains ?? [],
      unsetLabel: "commands reach no external domain"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "fetch any site",
      kind: "bool",
      checked: !!ws.web_fetch_any_site,
      onLabel: "the web fetch tool may open any site",
      offLabel: "the web fetch tool opens only the allowed domains"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "human merge paths",
      kind: (ws.human_merge_paths ?? []).length ? "tags" : "unset",
      tags: ws.human_merge_paths ?? [],
      unsetLabel: "built-in workflow and CODEOWNERS paths only"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "instruction paths",
      kind: (ws.instruction_paths ?? []).length ? "tags" : "unset",
      tags: ws.instruction_paths ?? [],
      unsetLabel: "built-in instruction files only"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "items to answer",
      kind: itemRows(ws.items_to_answer).length ? "tags" : "unset",
      tags: itemRows(ws.items_to_answer).map(({ item }) => item),
      unsetLabel: ws.items_to_answer === void 0 ? "the board's default items" : "the declaration in the registry lists no item"
    }
  ), ws.tree_context !== void 0 && /* @__PURE__ */ React.createElement(FieldRow, { label: "tree context fields", kind: "text", value: "No longer read, and work here is stopped until this is removed. Saving the items to answer removes it." }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "PR body form",
      kind: declaredPrBody.skill || declaredPrBody.text ? "text" : "unset",
      value: [declaredPrBody.skill && `skill ${declaredPrBody.skill}`, declaredPrBody.text].filter(Boolean).join(" \xB7 "),
      unsetLabel: ws.pr_body === void 0 ? "rendered by the board from the task log" : "the declaration in the registry names no form"
    }
  ), ws.repo && /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "head repo",
      kind: ws.head_repo ? "mono" : "unset",
      value: ws.head_repo ?? "",
      unsetLabel: "no fork declared"
    }
  ), ws.repo && /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "issue labels",
      kind: "bool",
      checked: !!ws.issue_state_labels,
      onLabel: "the board puts state labels on delegated issues",
      offLabel: "the board puts no state labels on issues"
    }
  ), publishable && /* @__PURE__ */ React.createElement(PublishWorkspace, { ws, say, onPublished: onChanged })), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Notes",
      value: notes,
      onChange: (e) => setNotes(e.target.value),
      placeholder: "setup hints for humans \u2014 e.g. run npm install before first use"
    }
  ), /* @__PURE__ */ React.createElement(
    Switch,
    {
      label: "protected \u2014 changes here always need human approval",
      checked: prot,
      disabled: busy || !!ws.protectionReason,
      onChange: (next) => setProt(next)
    }
  ), /* @__PURE__ */ React.createElement(FreeEntryAllowlistInput, { values: cmds, onChange: setCmds }), /* @__PURE__ */ React.createElement(
    FreeEntryAllowlistInput,
    {
      values: domains,
      onChange: setDomains,
      label: "Allowed domains",
      description: "Domains that commands in this workspace's worker sessions may reach. Unless fetch any site is on, the web fetch tool is held to them too. Empty lets commands reach no external domain (confirmed on save if non-empty).",
      placeholder: 'domain \u2014 e.g. "registry.npmjs.org"'
    }
  ), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement(
    Switch,
    {
      label: "fetch any site \u2014 agents that may use the web can open a page on any site with the web fetch tool",
      checked: fetchAnySite,
      disabled: busy,
      onChange: setFetchAnySite
    }
  ), /* @__PURE__ */ React.createElement("p", { "data-testid": "fetch-any-site-note", style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "A worker can send this workspace's content out in a URL it opens, and may also reach https services on this host or your tailnet. Commands still reach only the allowed domains. This has no effect on Codex's web tool (confirmed on save when turned on).")), /* @__PURE__ */ React.createElement(
    FreeEntryAllowlistInput,
    {
      values: mergePaths,
      onChange: setMergePaths,
      label: "Human merge paths",
      description: "Repository-relative globs for additional paths that require a human merge. Name any leading dot explicitly. .github/workflows/** and CODEOWNERS in the root, .github and docs always require a human merge.",
      placeholder: 'path glob \u2014 e.g. "deploy/**"'
    }
  ), /* @__PURE__ */ React.createElement(
    FreeEntryAllowlistInput,
    {
      values: instructionPaths,
      onChange: setInstructionPaths,
      label: "Instruction paths",
      description: "Repository-relative globs for more files agents read as instructions in this workspace. Name any leading dot explicitly. Only an instruction maintainer may change them; another worker's change waits for your approval. CLAUDE.md, AGENTS.md and the skill, rules and command folders always count (removing a path is confirmed on save).",
      placeholder: 'path glob \u2014 e.g. "docs/agents/**"'
    }
  ), /* @__PURE__ */ React.createElement(ItemsToAnswerInput, { rows: items ?? itemRows(ws.items_to_answer), onChange: setItems }), (ws.items_to_answer !== void 0 || ws.tree_context !== void 0) && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setItems([]) }, "Use the default items"), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "PR body skill",
      mono: true,
      value: shownPrBody.skill,
      onChange: (e) => setPrBody({ ...shownPrBody, skill: e.target.value }),
      placeholder: "name of a skill in the repository that says how to write PR bodies"
    }
  ), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "PR body text",
      multiline: true,
      rows: 3,
      value: shownPrBody.text,
      onChange: (e) => setPrBody({ ...shownPrBody, text: e.target.value }),
      placeholder: "or the instructions themselves \u2014 fill in one of the two; with neither, the board renders the PR body"
    }
  ), ws.repo && /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Head repo",
      value: headRepo,
      onChange: (e) => {
        setHeadRepo(e.target.value);
        setHeadRepoTouched(true);
      },
      placeholder: "owner/name of the fork task branches go to \u2014 empty removes it (confirmed on save if set)"
    }
  ), ws.repo && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement(
    Switch,
    {
      label: "state labels \u2014 delegated GitHub issues say who is working on them and when a human must act",
      checked: stateLabels,
      disabled: busy,
      onChange: setStateLabels
    }
  ), /* @__PURE__ */ React.createElement("p", { "data-testid": "state-labels-note", style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "In a public repository anyone can see the agents' names, when they are running, and how long the work has waited for a human. GitHub Actions workflows in the repository that run on label events will be started. Turning this off takes the board's labels off again.")), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      busy,
      saveLabel: "Save \u2014 commits to the registry",
      onSave: save,
      onCancel: () => edit.close()
    }
  )), dialog);
}
const AGENT_ICON_SEA = ["\u{1F419}", "\u{1F980}", "\u{1F990}", "\u{1F99E}", "\u{1F991}", "\u{1F9AA}", "\u{1F41A}", "\u{1F421}", "\u{1F420}", "\u{1F41F}", "\u{1F42C}", "\u{1F433}", "\u{1F988}", "\u{1F9AD}", "\u{1F422}", "\u{1FABC}", "\u{1FAB8}"];
const AGENT_ICON_LAND = ["\u{1F9A6}", "\u{1F415}", "\u{1F408}", "\u{1F98A}", "\u{1F43B}", "\u{1F43C}", "\u{1F428}", "\u{1F981}", "\u{1F42F}", "\u{1F42E}", "\u{1F437}", "\u{1F438}", "\u{1F435}", "\u{1F414}", "\u{1F427}", "\u{1F989}", "\u{1F985}", "\u{1F434}", "\u{1F98B}", "\u{1F41D}"];
function AgentIconPicker({ value, onChange }) {
  const { Input } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, "Icon"), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 4 } }, [...AGENT_ICON_SEA, ...AGENT_ICON_LAND].map((emoji) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: emoji,
      type: "button",
      onClick: () => onChange(emoji),
      style: {
        width: 32,
        height: 32,
        padding: 0,
        borderRadius: "var(--radius-md)",
        cursor: "pointer",
        fontSize: 16,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        border: value === emoji ? "2px solid var(--tide-4)" : "1px solid var(--rock-3)",
        background: value === emoji ? "var(--tide-1)" : "none"
      }
    },
    emoji
  ))), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Custom icon",
      value: value ?? "",
      onChange: (e) => onChange(e.target.value),
      placeholder: "paste any single emoji, or pick one above"
    }
  ));
}
function agentDraftOf(agent) {
  return {
    icon: agent.icon ?? "",
    description: agent.description,
    systemPrompt: agent.systemPrompt,
    authority: agent.authority,
    provider: agent.provider,
    // GET /api/agents already returns skills (ADR 0025)
    skills: agent.skills,
    injectSkills: agent.injectSkills ?? [],
    unlockSkills: agent.unlockSkills ?? [],
    instructionMaintainer: agent.instructionMaintainer === true
  };
}
const NEW_AGENT_DRAFT = {
  icon: "",
  description: "",
  systemPrompt: "",
  authority: "",
  provider: "",
  skills: ["@workspace"],
  injectSkills: [],
  unlockSkills: [],
  instructionMaintainer: false
};
function agentBody(d) {
  return {
    authority: d.authority,
    description: TidepoolRules.normalizeText(d.description),
    provider: d.provider,
    icon: d.icon.trim() || void 0,
    skills: d.skills,
    injectSkills: d.injectSkills.length ? d.injectSkills : void 0,
    unlockSkills: d.unlockSkills.length ? d.unlockSkills : void 0,
    systemPrompt: d.systemPrompt,
    instructionMaintainer: d.instructionMaintainer || void 0
  };
}
function agentDraftDirty(d, base) {
  return d.icon !== base.icon || TidepoolRules.normalizeText(d.description) !== base.description || d.systemPrompt !== base.systemPrompt || d.authority !== base.authority || d.provider !== base.provider || d.instructionMaintainer !== base.instructionMaintainer || !sameStrings(d.injectSkills, base.injectSkills) || !sameStrings(d.unlockSkills, base.unlockSkills) || !sameStrings(d.skills, base.skills);
}
const PROVIDER_PLACEHOLDER = { value: "", label: "choose one \u2014 provider is required" };
function tierOptions(tiers, blank = "board default") {
  return [{ value: "", label: blank }, ...tiers.map((tier) => ({ value: tier.name, label: `${tier.name} \u2014 ${tier.description}` }))];
}
function AgentFields({ draft, set, authorityOptions, providerOptions, hostSkills, hostSkillsDegraded }) {
  const { Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(AgentIconPicker, { value: draft.icon, onChange: (v) => set("icon", v) }), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Description",
      value: draft.description,
      onChange: (e) => set("description", e.target.value),
      placeholder: "when a delegating agent should pick this one"
    }
  ), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Specialty \u2014 persona, perspective, or this agent's own steps (optional; the worker protocol itself is injected separately, not written here)",
      multiline: true,
      rows: 4,
      value: draft.systemPrompt,
      onChange: (e) => set("systemPrompt", e.target.value)
    }
  ), /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, /* @__PURE__ */ React.createElement(Select, { label: "Authority", options: authorityOptions, value: draft.authority, onChange: (e) => set("authority", e.target.value) }), /* @__PURE__ */ React.createElement(Select, { label: "Provider", options: [PROVIDER_PLACEHOLDER, ...providerOptions], value: draft.provider, onChange: (e) => set("provider", e.target.value) })), /* @__PURE__ */ React.createElement(SkillListInput, { candidates: hostSkills, degraded: hostSkillsDegraded, values: draft.skills, onChange: (v) => set("skills", v) }), /* @__PURE__ */ React.createElement(
    FreeEntryAllowlistInput,
    {
      values: draft.injectSkills,
      onChange: (v) => set("injectSkills", v),
      label: "Inject skills",
      description: "These workspace skills are included in the worker prompt. A missing skill pauses this agent in that workspace.",
      placeholder: "workspace skill name"
    }
  ), /* @__PURE__ */ React.createElement(
    FreeEntryAllowlistInput,
    {
      values: draft.unlockSkills,
      onChange: (v) => set("unlockSkills", v),
      label: "Unlock skills",
      description: "Workers can call these workspace skills even when the skill turns off model invocation. A missing skill is skipped and noted on the spawn.",
      placeholder: "workspace skill name"
    }
  ), /* @__PURE__ */ React.createElement(
    Checkbox,
    {
      label: "instruction maintainer \u2014 this agent may change the files agents read as instructions (CLAUDE.md, AGENTS.md, skills, rules, commands, the workspace's instruction paths)",
      checked: draft.instructionMaintainer,
      onChange: () => set("instructionMaintainer", !draft.instructionMaintainer)
    }
  ));
}
function AgentRecord({ agent, authorityProfiles, providerOptions, hostSkills, hostSkillsDegraded, say, onChanged, edit }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const { AgentChip } = window.TidepoolDesignSystem_8a0ead;
  const id = `agent:${agent.name}`;
  const open = edit.isOpen(id);
  const [draft, setDraft] = React.useState(() => agentDraftOf(agent));
  const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }));
  const { busy, save: submit, dialog } = useAgentSave(say, async () => {
    edit.close();
    await onChanged();
  }, "PATCH /api/agents/:name 409");
  const dirty = agentDraftDirty(draft, agentDraftOf(agent));
  const ok = !TidepoolRules.whyBlank(draft.description) && !!draft.authority && !!draft.provider;
  useDirtySignal(edit, open, dirty);
  const startEdit = () => edit.open(id, () => setDraft(agentDraftOf(agent)));
  const save = () => submit(async (confirm) => {
    await api(`/api/agents/${encodeURIComponent(agent.name)}`, { ...agentBody(draft), ...confirm }, "PATCH");
  }, "updated", agent.name);
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: agent.builtin ? void 0 : startEdit }, /* @__PURE__ */ React.createElement(AgentChip, { name: agent.name, icon: open ? draft.icon : agent.icon ?? "" })), !open && (agent.builtin || agent.shadowsBuiltIn) && /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "definition",
      kind: "text",
      value: agent.builtin ? "built-in \u2014 no registry file; create an agent with this name to shadow it" : "shadows built-in \u2014 this entry wins; delete it to fall back to the board's own"
    }
  ), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(FieldRow, { label: "description", kind: agent.description ? "text" : "unset", value: agent.description, unsetLabel: "\u2014" }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "specialty",
      kind: agent.systemPrompt ? "text" : "unset",
      value: agent.systemPrompt,
      unsetLabel: "no specialty \u2014 worker protocol only"
    }
  ), /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, /* @__PURE__ */ React.createElement(FieldRow, { label: "authority", kind: agent.authority ? "mono" : "unset", value: agent.authority, unsetLabel: "\u2014" }), /* @__PURE__ */ React.createElement(FieldRow, { label: "provider", kind: agent.provider ? "mono" : "unset", value: agent.provider, unsetLabel: "\u2014" })), /* @__PURE__ */ React.createElement(FieldRow, { label: "default tier", kind: agent.tier ? "mono" : "unset", value: agent.tier ?? "", unsetLabel: "board default" }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "skills",
      kind: agent.skills.length ? "tags" : "unset",
      tags: agent.skills,
      scheme: "skills",
      wildcardHint: "every skill",
      unsetLabel: "no skills allowed"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "injected skills",
      kind: agent.injectSkills?.length ? "tags" : "unset",
      tags: agent.injectSkills,
      scheme: "skills",
      unsetLabel: "no skills injected"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "unlocked skills",
      kind: agent.unlockSkills?.length ? "tags" : "unset",
      tags: agent.unlockSkills,
      scheme: "skills",
      unsetLabel: "no skills unlocked"
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "instruction maintainer",
      kind: agent.instructionMaintainer ? "mono" : "unset",
      value: agent.instructionMaintainer ? "yes" : "",
      unsetLabel: "no \u2014 its changes to instruction files wait for your approval"
    }
  )), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    AgentFields,
    {
      draft,
      set,
      authorityOptions: authorityProfiles,
      providerOptions,
      hostSkills,
      hostSkillsDegraded
    }
  ), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save changes \u2014 commits to the registry",
      onSave: save,
      onCancel: () => edit.close()
    }
  )), dialog);
}
const DANGEROUS_REASON_LABEL = {
  merge_auto_if_ci_green: "Merge is auto_if_ci_green \u2014 a PR under this authority merges unattended once CI is green, with no human in the loop.",
  assignable_to_wildcard: 'Assignable-to carries the wildcard "*" \u2014 an agent with this authority may delegate to any agent.',
  unprotect: "Protection is being removed. Its PRs will follow the merge dial.",
  review_allowed_commands_set: "Review-allowed commands is non-empty \u2014 review sessions in this workspace gain Bash access to those command prefixes, beyond the read-only default.",
  allowed_domains_set: "Allowed domains is non-empty \u2014 worker sessions in this workspace gain an external data-transfer path to those domains.",
  web_fetch_any_site_set: "Workers may fetch any site \u2014 a worker can send this workspace's content out in a URL it opens, and may also reach https services on this host or your tailnet.",
  human_merge_paths_removed: "Human merge paths are being removed. Changes matching those paths may become eligible for unattended merge.",
  head_repo_set: "The head repo is being set \u2014 the fork this workspace's task branches go to and its PRs are opened from.",
  instruction_paths_removed: "Instruction paths are being removed. Workers may change those files without your approval, and later workers follow them as instructions.",
  instruction_maintainer_set: "This agent becomes an instruction maintainer \u2014 its changes to CLAUDE.md, AGENTS.md, skills and other instruction files pass without your approval."
};
const LIVE_CHECKOUT_SIGNAL_LABEL = {
  uncommitted_changes: "The checkout has uncommitted changes or untracked files \u2014 someone is working in this tree right now.",
  worktree_unreadable: "The checkout has no readable working tree \u2014 the board could not tell whether work is in progress there.",
  claude_settings_local: "The checkout has .claude/settings.local.json \u2014 host-local state a human put there for their own sessions.",
  claude_settings_hooks: "The checkout's .claude/settings.json carries hooks \u2014 the shape of a development checkout, not a disposable one.",
  claude_settings_untracked: "The checkout has an untracked .claude/settings.json \u2014 host-local settings that live only in this tree, not in the repository.",
  claude_subagents: "The checkout has subagent definitions in .claude/agents \u2014 workers do not use this checkout's subagent definitions."
};
const MERGE_OPTIONS = [
  { value: "", label: "choose one \u2014 the dial is required" },
  { value: "escalate", label: "escalate \u2014 always ask a human before merging" },
  { value: "auto_if_ci_green", label: "auto_if_ci_green \u2014 merge unattended once CI is green" },
  { value: "external", label: "external \u2014 the merge lives on GitHub, off the board" }
];
const OUTWARD_CEILING_OPTIONS = [
  { value: "", label: "choose one \u2014 the ceiling is required" },
  { value: "read", label: "read \u2014 only read outside the board" },
  { value: "external_append", label: "external_append \u2014 also add to outside services, never changing what others wrote" },
  { value: "external_write", label: "external_write \u2014 also change what others wrote in outside services" },
  { value: "workspace_or_host_write", label: "workspace_or_host_write \u2014 also change a workspace or the host" }
];
function sameStrings(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}
function ProfileListInput({ label, hint, candidates, wildcardHint, values, onChange }) {
  const { Select, Tag } = window.TidepoolDesignSystem_8a0ead;
  const addable = candidates.filter((c) => !values.includes(c));
  const wildcardAddable = !values.includes("*");
  const options = [
    { value: "", label: addable.length || wildcardAddable ? "add\u2026" : "no more to add" },
    ...addable.map((c) => ({ value: c, label: c })),
    ...wildcardAddable ? [{ value: "*", label: `* \u2014 ${wildcardHint}` }] : []
  ];
  const pick = (e) => {
    if (e.target.value) onChange([...values, e.target.value]);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, label), hint && /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, hint), values.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 6 } }, values.map((v) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: v,
      type: "button",
      title: "remove",
      onClick: () => onChange(values.filter((x) => x !== v)),
      style: { border: "none", background: "none", padding: 0, cursor: "pointer" }
    },
    /* @__PURE__ */ React.createElement(Tag, { color: v === "*" ? "sun" : "tide", mono: true }, v, " \u2715")
  ))), /* @__PURE__ */ React.createElement(Select, { value: "", options, onChange: pick }));
}
function skillAddError(entry, existing) {
  const v = entry.trim();
  if (existing.includes(v)) return "already added";
  return TidepoolRules.whyInvalidSkillAllowlist([...existing, v]) ?? null;
}
function SkillListInput({ candidates, degraded, values, onChange }) {
  const { Input, Button, Select, Tag } = window.TidepoolDesignSystem_8a0ead;
  const [free, setFree] = React.useState("");
  const [freeError, setFreeError] = React.useState(null);
  const offerable = ["@workspace", "@host", ...candidates, "*"].filter(
    (c) => skillAddError(c, values) === null
  );
  const options = [
    { value: "", label: offerable.length ? "add a scope or skill\u2026" : "no more to add" },
    ...offerable.map((c) => ({ value: c, label: c === "*" ? "* \u2014 every skill" : c }))
  ];
  const pick = (e) => {
    if (e.target.value) onChange([...values, e.target.value]);
  };
  const addFree = () => {
    const err = skillAddError(free, values);
    if (err) {
      setFreeError(err);
      return;
    }
    onChange([...values, free.trim()]);
    setFree("");
    setFreeError(null);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", textTransform: "uppercase", letterSpacing: "0.08em" } }, "Skills"), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, `which skills this agent may use \u2014 a scope (@workspace / @host), an enumerated host skill, "plugin-name:*", or "*" for all. Free entry adds a workspace-specific name the picker can't list.`), degraded && /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-secondary)" } }, "host skill list unavailable \u2014 scope words and free entry still work."), values.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", gap: 6 } }, values.map((v) => /* @__PURE__ */ React.createElement(
    "button",
    {
      key: v,
      type: "button",
      title: "remove",
      onClick: () => onChange(values.filter((x) => x !== v)),
      style: { border: "none", background: "none", padding: 0, cursor: "pointer" }
    },
    /* @__PURE__ */ React.createElement(Tag, { color: v === "*" ? "sun" : v.startsWith("@") ? "grass" : "tide", mono: true }, v, " \u2715")
  ))), /* @__PURE__ */ React.createElement(Select, { value: "", options, onChange: pick }), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 6, alignItems: "flex-start" } }, /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement(
    Input,
    {
      value: free,
      mono: true,
      error: freeError || void 0,
      onChange: (e) => {
        setFree(e.target.value);
        setFreeError(null);
      },
      placeholder: 'free entry \u2014 e.g. a workspace skill name or "plugin-name:*"'
    }
  )), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: addFree }, "Add")));
}
function ProfileFields({ agentNames, guidance, setGuidance, assignableTo, setAssignableTo, merge, setMerge, outwardCeiling, setOutwardCeiling }) {
  const { Input, Select } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Guidance \u2014 prose injected into the agent's system prompt at spawn",
      multiline: true,
      rows: 4,
      value: guidance,
      onChange: (e) => setGuidance(e.target.value),
      hint: 'name the act you want stopped \u2014 offering it as one example of a category ("irreversible or outward-facing") leaves the category call to the reader. And guidance is never a floor: a boundary that must hold goes in Assignable to, or in a protected workspace \u2014 never in a flag, which declares rather than gates',
      placeholder: "how an agent carrying this authority should act"
    }
  ), /* @__PURE__ */ React.createElement(
    ProfileListInput,
    {
      label: "Assignable to",
      hint: 'who this authority may delegate to \u2014 a registered agent or the human, or "*" for any (confirmed on save)',
      candidates: agentNames.includes("human") ? agentNames : [...agentNames, "human"],
      wildcardHint: "any agent",
      values: assignableTo,
      onChange: setAssignableTo
    }
  ), /* @__PURE__ */ React.createElement(Select, { label: "Merge authority", options: MERGE_OPTIONS, value: merge, onChange: (e) => setMerge(e.target.value) }), /* @__PURE__ */ React.createElement(Select, { label: "Outward ceiling", options: OUTWARD_CEILING_OPTIONS, value: outwardCeiling, onChange: (e) => setOutwardCeiling(e.target.value) }));
}
function DeleteRecord({ section, sectionKey, name, say, onDeleted }) {
  const { Button, Card } = window.TidepoolDesignSystem_8a0ead;
  const { busy, save, dialog } = useDangerousSave(say, onDeleted, {
    noun: section.singular,
    confirmKey: "confirm",
    dialogTitle: `Delete this ${section.singular}?`,
    // 削除の確認に理由コードは無い(危険な値と違い「消す」1つきり)ので、
    // ダイアログの本文がそのまま資源ごとの説明である
    dialogLead: section.deleteLead,
    confirmLabel: "Delete",
    confirmOf: (err) => apiErrorDetail(err, `DELETE /api/${sectionKey}/:name 409`)?.confirm_required ? { reasons: [], note: section.deleteConfirmNote?.(err) } : null
  });
  const remove = section.remove ?? (async (confirm) => {
    await api(`/api/${sectionKey}/${encodeURIComponent(name)}`, confirm, "DELETE");
  });
  return /* @__PURE__ */ React.createElement(Card, null, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 } }, /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, section.deleteNote), /* @__PURE__ */ React.createElement(
    Button,
    {
      variant: "danger",
      size: "sm",
      disabled: busy,
      onClick: () => save((confirm) => remove(confirm, name), "deleted", name)
    },
    "Delete ",
    section.singular
  )), dialog);
}
function useDangerousSave(say, onDone, { noun, confirmKey, dialogTitle, dialogLead, confirmLabel, failDetail, labels = DANGEROUS_REASON_LABEL, confirmOf, savedOf }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const [busy, setBusy] = React.useState(false);
  const [confirm, setConfirm] = React.useState(null);
  const save = async (send, verb, name) => {
    const attempt = async (confirmed) => {
      setBusy(true);
      try {
        const detail = await send(confirmed ? { [confirmKey]: true } : {});
        setConfirm(null);
        say("success", `${noun} ${verb} \u2014 committed to the registry`, detail || name);
        await onDone();
      } catch (err) {
        const asked = confirmOf(err);
        const saved = savedOf?.(err);
        if (asked) {
          setConfirm({ ...asked, resend: () => attempt(true) });
        } else if (saved) {
          setConfirm(null);
          say("warn", saved, String(err.message || err));
          await onDone();
        } else {
          setConfirm(null);
          say("danger", `${noun} not ${verb}${failDetail ? ` \u2014 ${failDetail}` : ""}`, String(err.message || err));
        }
      }
      setBusy(false);
    };
    await attempt(false);
  };
  const dialog = /* @__PURE__ */ React.createElement(
    PortalDialog,
    {
      open: !!confirm,
      title: dialogTitle,
      onClose: busy ? void 0 : () => setConfirm(null),
      footer: /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", disabled: busy, onClick: () => setConfirm(null) }, "Cancel"), /* @__PURE__ */ React.createElement(Button, { variant: "danger", disabled: busy, onClick: () => confirm && confirm.resend() }, confirmLabel ?? "Save anyway"))
    },
    /* @__PURE__ */ React.createElement("p", { style: { margin: "0 0 8px", fontSize: "var(--text-sm)" } }, dialogLead),
    /* @__PURE__ */ React.createElement("ul", { style: { margin: 0, paddingLeft: 18, fontSize: "var(--text-sm)", display: "flex", flexDirection: "column", gap: 6 } }, (confirm?.reasons ?? []).map((r) => /* @__PURE__ */ React.createElement("li", { key: r }, labels[r] ?? r))),
    confirm?.note
  );
  return { busy, save, dialog };
}
function dangerousValuesOf(key) {
  return (err) => {
    const detail = apiErrorDetail(err, key);
    return detail?.confirm_required ? { reasons: detail.dangerous_values } : null;
  };
}
function useProfileSave(say, onDone, conflict) {
  return useDangerousSave(say, onDone, {
    noun: "profile",
    confirmKey: "confirmDangerous",
    dialogTitle: "Save a profile with broad power?",
    dialogLead: "This profile grants broad power. Review before saving:",
    confirmOf: dangerousValuesOf(conflict)
  });
}
function useAgentSave(say, onDone, conflict) {
  return useDangerousSave(say, onDone, {
    noun: "agent",
    confirmKey: "confirmDangerous",
    dialogTitle: "Save an agent with broad power?",
    dialogLead: "This agent gains broad power. Review before saving:",
    confirmOf: dangerousValuesOf(conflict)
  });
}
function useWorkspaceSave(say, onDone) {
  return useDangerousSave(say, onDone, {
    noun: "workspace",
    confirmKey: "confirm",
    dialogTitle: "Save a change that widens what agents may do?",
    dialogLead: "This change widens what agents may do here. Review before saving:",
    confirmOf: dangerousValuesOf("PATCH /api/workspaces/:name 409"),
    savedOf: (err) => apiErrorDetail(err, "PATCH /api/workspaces/:name 502")?.saved ? "workspace updated \u2014 its task branches need a look" : null
  });
}
function ProfileRecord({ profile, agentNames, agentIcons, say, onChanged, edit }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const id = `profile:${profile.name}`;
  const open = edit.isOpen(id);
  const [guidance, setGuidance] = React.useState(profile.guidance);
  const [assignableTo, setAssignableTo] = React.useState(profile.assignable_to ?? []);
  const [merge, setMerge] = React.useState(profile.merge ?? "");
  const [outwardCeiling, setOutwardCeiling] = React.useState(profile.outward_ceiling);
  const { busy, save, dialog } = useProfileSave(say, async () => {
    edit.close();
    await onChanged();
  }, "PATCH /api/profiles/:name 409");
  const changed = {
    guidance: guidance !== profile.guidance,
    assignable_to: !sameStrings(assignableTo, profile.assignable_to ?? []),
    merge: (merge || "") !== (profile.merge ?? ""),
    outward_ceiling: outwardCeiling !== profile.outward_ceiling
  };
  const dirty = Object.values(changed).some(Boolean);
  useDirtySignal(edit, open, dirty);
  const startEdit = () => edit.open(id, () => {
    setGuidance(profile.guidance);
    setAssignableTo(profile.assignable_to ?? []);
    setMerge(profile.merge ?? "");
    setOutwardCeiling(profile.outward_ceiling);
  });
  const submit = () => {
    const body = {};
    if (changed.guidance) body.guidance = guidance;
    if (changed.assignable_to) body.assignable_to = assignableTo;
    if (changed.merge) body.merge = merge;
    if (changed.outward_ceiling) body.outward_ceiling = outwardCeiling;
    save(async (confirm) => {
      await api(`/api/profiles/${encodeURIComponent(profile.name)}`, { ...body, ...confirm }, "PATCH");
    }, "updated", profile.name);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: startEdit }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontWeight: 600, fontSize: "var(--text-sm)" } }, profile.name)), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(FieldRow, { label: "guidance", kind: profile.guidance ? "text" : "unset", value: profile.guidance, unsetLabel: "\u2014" }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "assignable to",
      kind: (profile.assignable_to ?? []).length ? "tags" : "unset",
      tags: profile.assignable_to ?? [],
      agentIcons,
      wildcardHint: "any agent",
      unsetLabel: "nobody \u2014 this authority can't be delegated"
    }
  ), /* @__PURE__ */ React.createElement(FieldRow, { label: "merge authority", kind: "mono", value: profile.merge }), /* @__PURE__ */ React.createElement(FieldRow, { label: "outward ceiling", kind: "mono", value: profile.outward_ceiling })), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    ProfileFields,
    {
      agentNames,
      guidance,
      setGuidance,
      assignableTo,
      setAssignableTo,
      merge,
      setMerge,
      outwardCeiling,
      setOutwardCeiling
    }
  ), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok: !!merge && !!outwardCeiling,
      busy,
      saveLabel: "Save changes \u2014 commits to the registry",
      onSave: submit,
      onCancel: () => edit.close()
    }
  )), dialog);
}
const settingsFootnote = { margin: 0, fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" };
const settingsCardLabel = {
  margin: 0,
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-2xs)",
  color: "var(--text-muted)",
  textTransform: "uppercase",
  letterSpacing: "0.08em"
};
function GitHubLoginCard({ loggedIn }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "github"), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "login",
      kind: loggedIn ? "mono" : "unset",
      value: loggedIn ? "logged in" : "",
      unsetLabel: loggedIn === null ? githubLoginUnavailable : "not logged in"
    }
  ), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "the board acts on GitHub as tidepool[bot], and reaches only the repositories the Tidepool App is installed on. run ", /* @__PURE__ */ React.createElement("code", null, "npm run github-login"), " in a terminal on this host to log in \u2014 the same command re-logs in, and the board picks it up without a restart."));
}
function TranslateUsageCard({ records }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const last = records?.at(-1);
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "translation spend"), last ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(FieldRow, { label: "calls", kind: "mono", value: `${records.length}` }), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "estimated cost",
      kind: "mono",
      value: `$${records.reduce((sum, r) => sum + (r.usage.estimated_cost_usd ?? 0), 0).toFixed(4)}`
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "calls with unknown cost",
      kind: "mono",
      value: `${records.filter((r) => r.usage.estimated_cost_usd === null).length}`
    }
  ), /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "last call",
      kind: "mono",
      value: `${last.usage.input_tokens} in / ${last.usage.output_tokens} out`
    }
  )) : /* @__PURE__ */ React.createElement(
    FieldRow,
    {
      label: "calls",
      kind: "unset",
      unsetLabel: records ? "none made yet" : translationSpendUnavailable
    }
  ));
}
function DisplayLanguageCard({ language, options, say, onSaved, edit }) {
  const { Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:language";
  const open = edit.isOpen(id);
  const [draft, setDraft] = React.useState(language);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft !== language;
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      const { language: saved } = await api("POST /api/settings/display-language", { body: { language: draft } });
      say("success", "display language saved", saved);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "display language save failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(language)) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "display language")), !open && /* @__PURE__ */ React.createElement(FieldRow, { label: "language", kind: language ? "mono" : "unset", value: language, unsetLabel: "unset" }), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Select, { label: "Language", options, value: draft, onChange: (e) => setDraft(e.target.value) }), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok: !!draft,
      busy,
      saveLabel: "Save display language",
      onSave: save,
      onCancel: () => edit.close()
    }
  )));
}
function ConversationTextCard({ setting, say, onSaved, edit }) {
  const { Card, FieldRow, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:conversation-text";
  const open = edit.isOpen(id);
  const asDraft = () => ({ on: setting !== null, model: setting?.model ?? "sonnet", effort: setting ? setting.effort : "low" });
  const [draft, setDraft] = React.useState(asDraft);
  const [busy, setBusy] = React.useState(false);
  const summary = (s) => s ? [s.provider, s.model, s.effort ?? "no effort"].join(" \xB7 ") : "not written";
  const chosen = draft.on ? { provider: "anthropic", model: draft.model.trim(), effort: draft.effort } : null;
  const dirty = summary(chosen) !== summary(setting);
  const blank = TidepoolRules.whyBlank(draft.model);
  const effortReason = TidepoolRules.whyInvalidEffort("anthropic", draft.model.trim(), draft.effort);
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      const { setting: saved } = await api("POST /api/settings/conversation-text", { body: { setting: chosen } });
      say("success", "conversation text saved", summary(saved));
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "conversation text save failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "conversation-text" }, /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(asDraft())) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "conversation text")), !open && /* @__PURE__ */ React.createElement(FieldRow, { label: "written by", kind: setting ? "mono" : "unset", value: summary(setting), unsetLabel: summary(null) }), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Select, { label: "Provider", options: ["anthropic", { value: "", label: "none \u2014 leave the records as written" }], value: draft.on ? "anthropic" : "", onChange: (e) => setDraft({ ...draft, on: e.target.value !== "" }) }), draft.on && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Model", error: blank, mono: true, value: draft.model, onChange: (e) => setDraft({ ...draft, model: e.target.value }), placeholder: "e.g. sonnet" }), /* @__PURE__ */ React.createElement(TpEffortSelect, { provider: "anthropic", model: draft.model.trim(), value: draft.effort, onChange: (effort) => setDraft({ ...draft, effort }) })), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "rewrites what a worker recorded as chat in the display language, once its session ends. a session that ends while this is none keeps its records, even after you turn it back on."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok: !draft.on || !blank && !effortReason,
      busy,
      saveLabel: "Save conversation text",
      onSave: save,
      onCancel: () => edit.close()
    }
  ))));
}
function QuietHoursCard({ start, end, tz, say, onSaved, edit }) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:quiet-hours";
  const open = edit.isOpen(id);
  const [draftStart, setDraftStart] = React.useState(start);
  const [draftEnd, setDraftEnd] = React.useState(end);
  const [busy, setBusy] = React.useState(false);
  const dirty = draftStart !== start || draftEnd !== end;
  const startReason = TidepoolRules.whyInvalidClockTime(draftStart);
  const endReason = TidepoolRules.whyInvalidClockTime(draftEnd);
  const ok = !startReason && !endReason;
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      const saved = await api("POST /api/settings/quiet-hours", { body: { start: draftStart, end: draftEnd } });
      say("success", "quiet hours saved", `${saved.start}\u2013${saved.end}`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "quiet hours save failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => {
    setDraftStart(start);
    setDraftEnd(end);
  }) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "quiet hours")), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "notifications wait until these hours end, except a question about a protected branch's CI, which is sent right away. a usage window that keeps your share only while you are awake also lets the board work ahead during them."), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, /* @__PURE__ */ React.createElement(FieldRow, { label: "start", kind: "mono", value: start }), /* @__PURE__ */ React.createElement(FieldRow, { label: "end", kind: "mono", value: end })), /* @__PURE__ */ React.createElement(FieldRow, { label: "timezone", kind: tz ? "mono" : "unset", value: tz, unsetLabel: "unset" })), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 } }, /* @__PURE__ */ React.createElement(Input, { label: "Start", error: startReason, mono: true, value: draftStart, onChange: (e) => setDraftStart(e.target.value), placeholder: "HH:MM" }), /* @__PURE__ */ React.createElement(Input, { label: "End", error: endReason, mono: true, value: draftEnd, onChange: (e) => setDraftEnd(e.target.value), placeholder: "HH:MM" })), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "start after end wraps past midnight (e.g. 23:00\u201307:00) \u2014 that's valid, not an error. timezone: ", tz || "unset", " \u2014 change it from the timezone setting, not here."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save quiet hours",
      onSave: save,
      onCancel: () => edit.close()
    }
  )));
}
function PaceCard({ offsets, shares, quietHours, say, onSaved, edit }) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:provider-pace-offsets";
  const open = edit.isOpen(id);
  const keyOf = (value) => `${value.provider}:${value.window}`;
  const offsetDraft = () => Object.fromEntries(offsets.map((value) => [keyOf(value), value.offset]));
  const keptDraft = () => Object.fromEntries(shares.map((share) => [keyOf(share), share.kept]));
  const [draft, setDraft] = React.useState(offsetDraft);
  const [kept, setKept] = React.useState(keptDraft);
  const [busy, setBusy] = React.useState(false);
  const changedOffsets = offsets.filter((value) => String(draft[keyOf(value)]) !== String(value.offset));
  const changedShares = shares.filter((share) => kept[keyOf(share)] !== share.kept);
  const dirty = changedOffsets.length + changedShares.length > 0;
  const offsetReason = (key) => TidepoolRules.whyInvalidOffset(readNumericDraft(draft[key]));
  const ok = offsets.every((value) => !offsetReason(keyOf(value)));
  useDirtySignal(edit, open, dirty);
  const says = {
    always: "the board holds this window at its pace line day and night. a task that is already running may still go past it.",
    awake: quietHours && quietHours.start === quietHours.end ? "quiet hours start and end at the same time, so there are none and this works like always." : `in quiet hours${quietHours ? ` (${quietHours.start}\u2013${quietHours.end})` : ""} the board starts work up to where the pace line will be when they end, or up to 100% if the window resets before that. a task that is still running then may eat into your share.`,
    never: "the board may use the whole window, so your own sessions can hit the limit until it resets. the longer window still holds its pace line."
  };
  const note = (text) => /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, text);
  const save = async () => {
    setBusy(true);
    try {
      const results = await Promise.allSettled([
        ...changedOffsets.map(({ provider, window: window2 }) => api("/api/settings/provider-pace-offsets", {
          provider,
          window: window2,
          offset: readNumericDraft(draft[keyOf({ provider, window: window2 })])
        })),
        ...changedShares.map(({ provider, window: window2 }) => api("POST /api/settings/human-shares", {
          body: { provider, window: window2, kept: kept[keyOf({ provider, window: window2 })] }
        }))
      ]);
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
      const changed = new Set([...changedOffsets, ...changedShares].map(keyOf)).size;
      say("success", "provider pace saved", `${changed} window${changed === 1 ? "" : "s"} updated`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "provider pace save failed", String(err.message || err));
      await onSaved();
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => {
    setDraft(offsetDraft());
    setKept(keptDraft());
  }) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "provider pace")), shares.map((share) => {
    const key = keyOf(share);
    const label = `keep my share of ${share.provider} ${share.window}`;
    if (!open) return /* @__PURE__ */ React.createElement("div", { key }, /* @__PURE__ */ React.createElement(FieldRow, { label, kind: "mono", value: share.kept }), note(says[share.kept]));
    return /* @__PURE__ */ React.createElement("div", { key, style: { display: "flex", flexDirection: "column", gap: 6 } }, /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", fontWeight: "var(--weight-medium)", color: "var(--text-body)" } }, label), /* @__PURE__ */ React.createElement("div", { role: "group", "aria-label": label, style: { display: "flex", gap: 4 } }, Object.keys(says).map((value) => {
      const on = kept[key] === value;
      return /* @__PURE__ */ React.createElement(
        "button",
        {
          key: value,
          type: "button",
          "aria-pressed": on,
          onClick: () => setKept({ ...kept, [key]: value }),
          style: {
            flex: 1,
            minHeight: 38,
            cursor: "pointer",
            borderRadius: "var(--radius-sm)",
            border: `1px solid ${on ? "var(--tide-5)" : "var(--border-default)"}`,
            fontFamily: "var(--font-mono)",
            fontSize: "var(--text-sm)",
            background: on ? "var(--tide-5)" : "var(--surface-card)",
            color: on ? "#fff" : "var(--text-body)"
          }
        },
        value
      );
    })), note(says[kept[key]]));
  }), !open && /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 12 } }, offsets.map((value) => /* @__PURE__ */ React.createElement(FieldRow, { key: keyOf(value), label: `${value.provider} \xB7 ${value.window}`, kind: "mono", value: `${value.offset} pt` }))), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 } }, offsets.map((value) => {
    const key = keyOf(value);
    return /* @__PURE__ */ React.createElement(
      Input,
      {
        key,
        error: offsetReason(key),
        label: `${value.provider} \xB7 ${value.window}`,
        mono: true,
        value: String(draft[key]),
        onChange: (e) => setDraft({ ...draft, [key]: e.target.value }),
        placeholder: String(value.offset)
      }
    );
  })), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "your reserved share of each usage window, in points (0\u2013100). while your share is kept, the board stays this far behind the elapsed-time pace, leaving that slice for your own sessions."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save provider pace",
      onSave: save,
      onCancel: () => edit.close()
    }
  )));
}
function MemorySettingsCard({ settings, say, onSaved, edit }) {
  const { Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:memory";
  const open = edit.isOpen(id);
  const cap = String(settings.injection_token_cap);
  const [draft, setDraft] = React.useState(cap);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft.trim() !== cap;
  const reason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(draft));
  const ok = !reason;
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      const saved = await api("POST /api/settings/memory", { body: { injection_token_cap: readNumericDraft(draft) } });
      say("success", "memory settings saved", `${saved.injection_token_cap} tokens`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "memory settings save failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(cap)) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "memory")), !open && /* @__PURE__ */ React.createElement(FieldRow, { label: "injection cap", kind: "mono", value: `${cap} tokens` }), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Injection cap (tokens)", error: reason, mono: true, value: draft, onChange: (e) => setDraft(e.target.value), placeholder: cap }), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "the most memory a worker is handed at spawn. past the cap, entry text is dropped first, then the index gets shallower, then relevant entries go one at a time from the bottom."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save memory settings",
      onSave: save,
      onCancel: () => edit.close()
    }
  )));
}
const haltedRefiresUnavailable = "halted refires unavailable";
const cutReadsUnavailable = "cut reads unavailable";
const displayLanguageUnavailable = "display language unavailable";
const conversationTextUnavailable = "conversation text unavailable";
const quietHoursUnavailable = "quiet hours unavailable";
const providerPaceUnavailable = "provider pace unavailable";
const executionSettingsUnavailable = "execution settings unavailable";
const memorySettingsUnavailable = "memory unavailable";
const metaReviewUnavailable = "meta-review unavailable";
const githubLoginUnavailable = "github login unavailable";
const translationSpendUnavailable = "translation spend unavailable";
function UnavailableSettingsCard({ title, says }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, title), /* @__PURE__ */ React.createElement(FieldRow, { label: "settings", kind: "unset", unsetLabel: says }));
}
function HaltedRefiresCard({ rows, say, onChanged }) {
  const { Button, Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  const [busy, setBusy] = React.useState(false);
  const act = async (row, verb) => {
    setBusy(true);
    try {
      await api(`/api/settings/execution/halted-refires/${row.refire}/${row.target}/${verb}`, {});
      say("success", verb === "retry" ? "refire retried" : "refire dismissed", row.task.title);
      await onChanged();
    } catch (err) {
      say("danger", `${verb} failed`, String(err.message || err));
    }
    setBusy(false);
  };
  if (rows?.length === 0) return null;
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 10 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "halted refires"), rows ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: muted }, "retrospective Board calls (allocation review, attribution, drafting) the board stopped retrying after 3 failed calls. retry to fire again, dismiss to never fire it."), rows.map((row) => /* @__PURE__ */ React.createElement("div", { key: `${row.refire}:${row.target}`, style: { display: "flex", flexDirection: "column", gap: 4, borderTop: "1px solid var(--border-default)", paddingTop: 10 } }, row.refire === "allocation" ? /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, "allocation review \xB7 ", row.review.title, " \xB7 ", row.task.title) : "stop" in row ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, row.refire === "draft" ? `behavior draft \xB7 stop \xB7 ${row.task.title} \xB7 ${row.cause} \xB7 ${row.round}` : `stop attribution \xB7 stop #${row.target} \xB7 ${row.task.title}`), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)" } }, row.stop.reason)) : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, row.refire === "draft" ? "behavior draft" : `second-round attribution \xB7 objection #${row.target}`, " \xB7 entry #", row.entry.id, " \xB7 ", row.task.title, " \xB7 ", row.cause ?? "unattributed", " \xB7 ", row.round), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)" } }, row.entry.text)), /* @__PURE__ */ React.createElement("p", { style: muted }, "last failure ", new Date(row.last_failure.at).toLocaleString(), ": ", row.last_failure.reason), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy, onClick: () => act(row, "retry") }, "Retry"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: () => act(row, "dismiss") }, "Dismiss"))))) : /* @__PURE__ */ React.createElement(FieldRow, { label: "refires", kind: "unset", unsetLabel: haltedRefiresUnavailable }));
}
function ResponseFloorsCard({ rows }) {
  const { Card, FieldRow } = window.TidepoolDesignSystem_8a0ead;
  if (rows?.length === 0) return null;
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 10 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "reads cut at the response budget"), rows ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: muted }, "these reads returned more than the response budget, so the board cut the response and the reader got an incomplete body. this is a tidepool defect: report it so the read can be fixed."), rows.map((row) => /* @__PURE__ */ React.createElement("p", { key: `${row.surface}:${row.verb}`, style: { ...muted, fontFamily: "var(--font-mono)", borderTop: "1px solid var(--border-default)", paddingTop: 10 } }, row.surface, " \xB7 ", row.verb, " \xB7 ", row.count, "\xD7 \xB7 up to ", row.max_bytes, " bytes \xB7 last ", new Date(row.last_at).toLocaleString(), row.last_task_id && ` \xB7 task ${row.last_task_id}`))) : /* @__PURE__ */ React.createElement(FieldRow, { label: "reads", kind: "unset", unsetLabel: cutReadsUnavailable }));
}
function MetaReviewSettingsCard({ settings, status, say, onSaved, edit }) {
  const { Button, Card, FieldRow, Input } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:meta-review";
  const open = edit.isOpen(id);
  const period = String(settings.period_days);
  const [draft, setDraft] = React.useState(period);
  const [busy, setBusy] = React.useState(false);
  const dirty = draft.trim() !== period;
  const reason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(draft));
  const ok = !reason;
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      const saved = await api("POST /api/settings/meta-review", { body: { period_days: readNumericDraft(draft) } });
      say("success", "meta-review settings saved", `every ${saved.period_days} days`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "meta-review settings save failed", String(err.message || err));
    }
    setBusy(false);
  };
  const startFirst = async (subject) => {
    setBusy(true);
    try {
      await api("POST /api/settings/meta-review/first", { body: { subject } });
      say("success", `first ${subject} meta-review started`, "the period counts from it");
      await onSaved();
    } catch (err) {
      say("danger", `first ${subject} meta-review not started`, String(err.message || err));
    }
    setBusy(false);
  };
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(period)) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "meta-review")), !open && /* @__PURE__ */ React.createElement(FieldRow, { label: "period", kind: "mono", value: `${period} days` }), !open && Object.keys(status).map((subject) => {
    const row = status[subject];
    return row.first_review === "not_started" ? /* @__PURE__ */ React.createElement("div", { key: subject, style: { display: "flex", flexDirection: "column", gap: 4, borderTop: "1px solid var(--border-default)", paddingTop: 10 } }, /* @__PURE__ */ React.createElement(FieldRow, { label: subject, kind: "mono", value: `first not started \xB7 ${row.material} material${row.first_material_at ? ` since ${new Date(row.first_material_at).toLocaleString()}` : ""}` }), /* @__PURE__ */ React.createElement("p", { style: muted }, "the period only registers this subject's meta-reviews after its first one. start it once the material looks enough to judge from."), /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || row.material === 0, onClick: () => startFirst(subject) }, "Start first ", subject, " meta-review"))) : /* @__PURE__ */ React.createElement(
      FieldRow,
      {
        key: subject,
        label: subject,
        kind: "mono",
        value: `last ${new Date(row.last_registered_at).toLocaleString()} \xB7 next from ${new Date(row.next_earliest_at).toLocaleString()} \xB7 ${row.material_since} events since`
      }
    );
  }), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Period (days)", error: reason, mono: true, value: draft, onChange: (e) => setDraft(e.target.value), placeholder: period }), /* @__PURE__ */ React.createElement("p", { style: muted }, "the fewest days between two meta-reviews of the same subject (memory or routing). once past it, the board registers the next one as soon as there is something new to review."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save meta-review settings",
      onSave: save,
      onCancel: () => edit.close()
    }
  )));
}
function MemoryCasePicker({ workspace, value, onChange, onQuote }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  const [conversations, setConversations] = React.useState(null);
  const [opened, setOpened] = React.useState(null);
  const [conversation, setConversation] = React.useState(null);
  const [rendered, setRendered] = React.useState(null);
  React.useEffect(() => {
    if (!onChange) return;
    api("GET /api/conversations").then((listed) => setConversations(listed.conversations)).catch((err) => setConversations(String(err.message || err)));
  }, []);
  React.useEffect(() => {
    setConversation(null);
    if (opened === null) return;
    let left = false;
    const show = (read) => {
      if (!left) setConversation(read);
    };
    api("GET /api/conversations/:id", { params: { id: opened } }).then(show).catch((err) => show(String(err.message || err)));
    return () => {
      left = true;
    };
  }, [opened]);
  React.useEffect(() => {
    setRendered(null);
    if (value !== null) {
      api("GET /api/settings/memory/cases/:event_id", { params: { event_id: String(value) } }).then(setRendered).catch((err) => setRendered(String(err.message || err)));
    }
  }, [value]);
  const caseBox = React.useRef(null);
  const quoteTo = React.useRef(onQuote);
  quoteTo.current = onQuote;
  React.useEffect(() => {
    const onSelection = () => {
      const selection = document.getSelection();
      const quote = selection?.toString() ?? "";
      const fieldOf = (node) => (node instanceof Element ? node : node?.parentElement)?.closest("[data-field]");
      const field = fieldOf(selection?.anchorNode);
      if (TidepoolRules.whyBlank(quote) || !field || field !== fieldOf(selection?.focusNode) || !caseBox.current?.contains(field)) return;
      quoteTo.current?.({ field: field.dataset.field, quote });
    };
    document.addEventListener("selectionchange", onSelection);
    return () => document.removeEventListener("selectionchange", onSelection);
  }, []);
  if (value !== null) {
    const fields = rendered === null || typeof rendered === "string" ? [] : [...rendered.decision === void 0 ? [] : [["decision", [rendered.decision]], ["steering", rendered.steering]], ["task_log", rendered.task_log]];
    return /* @__PURE__ */ React.createElement("div", { ref: caseBox, "data-testid": "memory-case", style: { display: "flex", flexDirection: "column", gap: 6 } }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: muted }, "case: event #", value), onChange && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange(null) }, "Pick another")), rendered === null && /* @__PURE__ */ React.createElement("p", { style: muted }, "loading\u2026"), typeof rendered === "string" && /* @__PURE__ */ React.createElement("p", { style: muted }, rendered), fields.map(([name, texts]) => texts.map((text, i) => /* @__PURE__ */ React.createElement("div", { key: `${name}-${i}` }, /* @__PURE__ */ React.createElement("span", { style: muted }, name), /* @__PURE__ */ React.createElement("pre", { "data-field": name, style: { margin: 0, whiteSpace: "pre-wrap", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", lineHeight: 1.6 } }, text)))));
  }
  const shown = Array.isArray(conversations) ? conversations.filter((c) => !workspace || c.workspace === workspace) : [];
  const picked = shown.find(({ id }) => id === opened);
  const fetched = picked ? conversation : conversations;
  const citable = typeof conversation === "string" || !conversation ? [] : conversation.entries.flatMap((e) => "objections" in e ? [e] : []);
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "memory-case-picker", style: { display: "flex", flexDirection: "column", gap: 6, maxHeight: 360, overflowY: "auto" } }, picked && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8 } }, /* @__PURE__ */ React.createElement("span", { style: { ...muted, flex: 1, minWidth: 0, overflowWrap: "anywhere" } }, picked.title), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setOpened(null) }, "Pick another conversation")), fetched === null && /* @__PURE__ */ React.createElement("p", { style: muted }, "loading\u2026"), typeof fetched === "string" && /* @__PURE__ */ React.createElement("p", { style: muted }, fetched), Array.isArray(conversations) && shown.length === 0 && /* @__PURE__ */ React.createElement("p", { style: muted }, "no conversations"), !picked && shown.length > 0 && /* @__PURE__ */ React.createElement(TpConversationRows, { conversations: shown, onOpen: setOpened }), picked && conversation !== null && typeof conversation !== "string" && citable.length === 0 && /* @__PURE__ */ React.createElement("p", { style: muted }, "no entry to cite in this conversation"), picked && conversation !== null && typeof conversation !== "string" && citable.map((e) => /* @__PURE__ */ React.createElement("div", { key: e.id, "data-testid": `memory-case-row-${e.id}` }, /* @__PURE__ */ React.createElement(TpEntryAuthor, { entry: e, taskTitle: conversation.tasks.find(({ id }) => id === e.task_id)?.title, style: { marginTop: 6 } }), /* @__PURE__ */ React.createElement(
    TpEntryRow,
    {
      entry: e,
      kindLabel: true,
      style: { padding: "4px 0" },
      onOpenMemoryEntry: (id) => document.querySelector(`[data-testid="memory-entry-${id}"]`)?.scrollIntoView({ block: "center" })
    }
  ), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange?.(e.id) }, "This entry"), e.worker_spawned_event_id !== null && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange?.(e.worker_spawned_event_id) }, "This session")))));
}
const annotationsToSend = (annotations) => annotations.map(({ anchor, polarity, text, original }) => ({ anchor, polarity, text: text.trim(), ...original.trim() ? { original: original.trim() } : {} }));
function MemoryExemplarAnnotations({ workspace, source, onSource, annotations, copied = [], onChange, language, translate, onError, busy, setBusy }) {
  const { Button, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  const [current, setCurrent] = React.useState(0);
  const blank = { anchor: "whole", polarity: "", text: "", original: "", back: null };
  const set = (i, patch) => onChange((list) => list.map((a, j) => j === i ? { ...a, ...patch } : a));
  const quote = (anchor) => onChange((list) => list.length === 0 ? [{ ...blank, anchor }] : list.map((a, j) => j === Math.min(current, list.length - 1) ? { ...a, anchor } : a));
  const translateOne = async (i, toEnglish) => {
    setBusy(true);
    try {
      const a = annotations[i];
      const { english, back } = await translateMemoryWording(translate, { text: a.text }, toEnglish ? { text: a.original } : null);
      set(i, { text: english.text, back: back.text });
    } catch (err) {
      onError(String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("span", { style: muted }, onSource ? "case \u2014 pick one, then select text in it to anchor the current annotation" : "case \u2014 select text in it to anchor the current annotation"), /* @__PURE__ */ React.createElement(
    MemoryCasePicker,
    {
      workspace,
      value: source,
      onQuote: quote,
      onChange: onSource && ((picked) => {
        onSource(picked);
        onChange((list) => list.map((a) => ({ ...a, anchor: "whole" })));
      })
    }
  ), annotations.map((a, i) => /* @__PURE__ */ React.createElement(
    "div",
    {
      key: i,
      "data-testid": `exemplar-annotation-${i}`,
      onFocus: () => setCurrent(i),
      style: { display: "flex", flexDirection: "column", gap: 6, paddingLeft: 8, borderLeft: `2px solid ${i === current ? "var(--tide-4)" : "var(--border-default)"}` }
    },
    /* @__PURE__ */ React.createElement("p", { style: muted, "data-testid": "exemplar-anchor" }, "anchor: ", a.anchor === "whole" ? "whole" : `${a.anchor.field} \u201C${a.anchor.quote}\u201D`, a.anchor !== "whole" && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => set(i, { anchor: "whole" }) }, "Use whole")),
    /* @__PURE__ */ React.createElement(
      Select,
      {
        label: "Polarity",
        value: a.polarity,
        onChange: (e) => set(i, { polarity: e.target.value }),
        options: [{ value: "", label: "choose\u2026" }, "imitate", "avoid"]
      }
    ),
    translate && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: language ? `Original (${TidepoolRules.copiedOriginalLanguage({ text: a.original }, copied, language)})` : "Original", multiline: true, rows: 2, value: a.original, onChange: (e) => set(i, { original: e.target.value }) }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || !!TidepoolRules.whyBlank(a.original), onClick: () => translateOne(i, true) }, "Translate")),
    /* @__PURE__ */ React.createElement(Input, { label: "Annotation (English)", multiline: true, rows: 2, value: a.text, onChange: (e) => set(i, { text: e.target.value, back: null }) }),
    translate && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || !!TidepoolRules.whyBlank(a.text), onClick: () => translateOne(i, false) }, "Back-translate"),
    a.back && /* @__PURE__ */ React.createElement("p", { style: muted }, "back", language ? ` in ${language}` : "", ": ", a.back),
    /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => onChange((list) => list.filter((_, j) => j !== i)) }, "Remove annotation")
  )), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => {
    setCurrent(annotations.length);
    onChange((list) => [...list, blank]);
  } }, "Add annotation"));
}
const MEMORY_KINDS = ["knowledge", "behavior", "definition", "exemplar"];
const MEMORY_INVALIDATION_REASONS = ["capability", "environment", "requirement_change"];
const invalidatedBy = (by) => !by ? "" : ` by ${"question_id" in by ? `answer to ${by.question_id}` : "activity" in by ? by.activity : by.worker}`;
const deadRefs = ({ orphaned, addressee, scope }) => ({
  addressee: orphaned === "addressee" || orphaned === "both" ? addressee : null,
  workspace: orphaned === "scope" || orphaned === "both" ? scope : null
});
const offerNames = (names, current, dead) => [.../* @__PURE__ */ new Set([...names, ...current ? [current] : []])].map((name) => name === dead ? { value: name, label: `${name} (not registered)`, disabled: true } : name);
const successorKinds = (kinds) => kinds.every((k) => k === "behavior" || k === "exemplar") ? ["behavior", "exemplar"] : new Set(kinds).size === 1 ? [kinds[0]] : [];
const sharedCase = ([head, ...rest]) => head && head.source.kind === "event" && head.source.ref !== head.id && rest.every((e) => e.source.kind === "event" && e.source.ref === head.source.ref) ? head.source.ref : null;
function OneTreePanel({ pairs, entries, translations, busy, onWiden, onWrite, onRename, onClose }) {
  const { Button } = window.TidepoolDesignSystem_8a0ead;
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  const rows = [];
  for (const { definition: { id, existing, path, scope } } of pairs) {
    if (!existing || id === null) continue;
    const row = rows.find((r) => r.path === path) ?? rows[rows.push({ path, defs: [] }) - 1];
    if (!row.defs.some((d) => d.id === id)) row.defs.push({ id, scope, entry: entries.find((e) => e.id === id) });
  }
  rows.sort((a, b) => a.path.split("/").length - b.path.split("/").length);
  const resolved = (row) => row.defs.every((d) => d.entry?.invalidation_reason);
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "memory-blocking", style: { display: "flex", flexDirection: "column", gap: 8, border: "1px solid var(--border-default)", borderRadius: 6, padding: 10 } }, /* @__PURE__ */ React.createElement("p", { style: muted }, "a whole-board entry cannot sit at or under a path a workspace defines. For each path, top first: widen a definition board-wide as it is, write a board-wide wording that replaces it, or rename the workspace's branch \u2014 then try again. Or close this and change your path."), rows.map((row) => {
    const waiting = rows.some((above) => row.path.startsWith(`${above.path}/`) && !resolved(above));
    const done = resolved(row);
    return /* @__PURE__ */ React.createElement("div", { key: row.path, "data-testid": `memory-blocking-${row.path}`, style: { display: "flex", flexDirection: "column", gap: 4, borderTop: "1px solid var(--border-default)", paddingTop: 8 } }, /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, row.path, done ? " \xB7 resolved" : waiting ? " \xB7 resolve the path above first" : ""), row.defs.length > 1 && !done && /* @__PURE__ */ React.createElement("p", { style: muted }, "defined by ", row.defs.length, " workspaces: widening one wording replaces them all"), row.defs.map(({ id, scope, entry }) => {
      const shown = entry?.original ?? translations[id];
      return /* @__PURE__ */ React.createElement("div", { key: id, style: { display: "flex", flexDirection: "column", gap: 2 } }, /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, "#", id, " \xB7 ", scope), entry && /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)" } }, entry.text), shown?.text && /* @__PURE__ */ React.createElement("p", { style: muted }, entry?.original ? "original" : "translation", ": ", shown.text), !done && entry && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || waiting, onClick: () => onWiden(row, entry) }, "Widen board-wide"), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || waiting, onClick: () => onRename(scope, row.path) }, "Rename ", scope, "'s branch")));
    }), !done && /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || waiting, onClick: () => onWrite(row) }, "Write a board-wide wording")));
  }), /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: onClose }, "Close")));
}
function MemoryEntriesCard({ workspaceNames, agentNames, language, say, edit, focus }) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [filter, setFilter] = React.useState({ workspace: "", kind: "", state: "" });
  const [entries, setEntries] = React.useState(null);
  const [entriesFailed, setEntriesFailed] = React.useState(false);
  const [translations, setTranslations] = React.useState({});
  const displayed = entries?.filter((entry) => (!filter.workspace || entry.scope === (filter.workspace === "(board)" ? null : filter.workspace)) && (!filter.kind || entry.kind === filter.kind) && (!filter.state || (filter.state === "invalidated" ? entry.invalidation_reason !== null : entry.invalidation_reason === null && entry.state === filter.state)));
  const load = async () => {
    try {
      setEntries((await api("GET /api/settings/memory/entries")).entries);
      setEntriesFailed(false);
    } catch {
      setEntries(null);
      setEntriesFailed(true);
    }
  };
  React.useEffect(() => {
    load();
  }, []);
  const [blocked, setBlocked] = React.useState(null);
  const blockingIds = new Set(blocked?.pairs.map((p) => p.definition.id));
  const translating = React.useRef(/* @__PURE__ */ new Set());
  React.useEffect(() => {
    if (language === "English") return;
    for (const entry of [...displayed ?? [], ...(entries ?? []).filter((e) => blockingIds.has(e.id))]) {
      if (entry.original !== null || translations[entry.id] || translating.current.has(entry.id)) continue;
      translating.current.add(entry.id);
      translateTarget({ type: "memory_entry", entry_id: entry.id }).then((out) => out.status === "translated" && setTranslations((t) => ({ ...t, [entry.id]: out }))).catch(() => {
      }).finally(() => translating.current.delete(entry.id));
    }
  }, [entries, filter.workspace, filter.kind, filter.state, language, blocked]);
  const focused = React.useRef(false);
  React.useEffect(() => {
    if (focused.current || focus === null || !entries) return;
    focused.current = true;
    document.querySelector(`[data-testid="memory-entry-${focus}"]`)?.scrollIntoView({ block: "center" });
  }, [focus, entries]);
  const setFilterField = (key) => (e) => setFilter({ ...filter, [key]: e.target.value });
  const muted = { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" };
  const writeId = "board:memory-write";
  const writing = edit.isOpen(writeId);
  const blank = { kind: "knowledge", kinds: MEMORY_KINDS, workspace: "", path: "", originalTitle: "", originalText: "", title: "", text: "", backTranslation: null, supersedes: [], addressee: "", source: null, inheritedSource: null, annotations: [], dead: { addressee: null, workspace: null }, copied: null };
  const [draft, setDraft] = React.useState(blank);
  const [busy, setBusy] = React.useState(false);
  const setDraftField = (key) => (e) => setDraft({ ...draft, [key]: e.target.value, ...key === "title" || key === "text" ? { backTranslation: null } : {}, ...key === "workspace" ? { source: null } : {} });
  useDirtySignal(edit, writing, [draft.originalTitle, draft.originalText, draft.title, draft.text, ...draft.annotations.map((a) => a.text)].some((v) => !TidepoolRules.whyBlank(v)));
  const translatable = language !== "English";
  const fields = draft.kind === "definition" ? ["text"] : ["title", "text"];
  const replacing = draft.supersedes.map((id) => `#${id}`).join(", ");
  const holdsOrphan = draft.workspace === draft.dead.workspace || (draft.kind === "behavior" || draft.kind === "exemplar") && draft.addressee === draft.dead.addressee;
  const filled = draft.kind === "exemplar" ? !TidepoolRules.whyBlank(draft.title) && (draft.source ?? draft.inheritedSource) !== null && draft.annotations.length > 0 && draft.annotations.every((a) => a.polarity && !TidepoolRules.whyBlank(a.text)) : fields.every((key) => !TidepoolRules.whyBlank(draft[key]));
  const originalOf = { title: draft.originalTitle, text: draft.originalText };
  const originalLanguage = TidepoolRules.copiedOriginalLanguage({ title: originalOf[fields[0]], text: draft.originalText }, [draft.copied?.original], language);
  const changedOutOfSight = (english, copied) => !translatable && copied !== void 0 && TidepoolRules.normalizeText(english) !== copied;
  const dropsOriginal = !!draft.originalText && fields.some((key) => changedOutOfSight(draft[key], draft.copied?.[key]));
  const dropsAnnotationOriginal = draft.annotations.map((a) => !!a.original && changedOutOfSight(a.text, a.copiedEnglish));
  const notKept = (what) => `The original wording of ${what} is not kept: the English changed and the original isn't shown on this board.`;
  const runTranslation = async (toEnglish) => {
    setBusy(true);
    try {
      const { english, back } = await translateMemoryWording(translateTarget, Object.fromEntries(fields.map((key) => [key, draft[key]])), toEnglish ? originalOf : null);
      setDraft({ ...draft, ...english, backTranslation: back });
    } catch (err) {
      say("danger", "translate failed", String(err.message || err));
    }
    setBusy(false);
  };
  const save = async () => {
    setBusy(true);
    try {
      const originals = dropsOriginal ? [] : fields.map((key) => [`original_${key}`, originalOf[key].trim()]).filter(([, v]) => v);
      const body = { workspace: draft.workspace || null, path: TidepoolRules.normalizeText(draft.path), text: TidepoolRules.normalizeText(draft.text), ...Object.fromEntries(originals) };
      const supersedes = draft.supersedes.length > 0 ? { supersedes: draft.supersedes } : {};
      const source = draft.source !== null ? { source_event_id: draft.source } : {};
      if (draft.kind === "knowledge") await api("/api/settings/memory/knowledge", { ...body, title: TidepoolRules.normalizeText(draft.title), ...supersedes });
      else if (draft.kind === "behavior") {
        await api("/api/settings/memory/behaviors", { ...body, title: TidepoolRules.normalizeText(draft.title), addressee: draft.addressee || null, ...supersedes, ...source });
      } else if (draft.kind === "exemplar") {
        await api("/api/settings/memory/exemplars", {
          workspace: body.workspace,
          path: body.path,
          title: TidepoolRules.normalizeText(draft.title),
          addressee: draft.addressee || null,
          ...supersedes,
          ...source,
          annotations: annotationsToSend(draft.annotations.map((a, i) => dropsAnnotationOriginal[i] ? { ...a, original: "" } : a))
        });
      } else await api("/api/settings/memory/definitions", { ...body, ...supersedes });
      say("success", `${draft.kind} saved`, body.path);
      if (parked) unpark();
      else edit.close();
      if (draft.supersedes.length > 0) setSelected([]);
      await load();
    } catch (err) {
      const route = { knowledge: "knowledge", behavior: "behaviors", exemplar: "exemplars", definition: "definitions" }[draft.kind];
      if (!blockedBy(err, `POST /api/settings/memory/${route} 409`, "write")) say("danger", `${draft.kind} save failed`, String(err.message || err));
    }
    setBusy(false);
  };
  const blockedBy = (err, key, at) => {
    const pairs = apiErrorDetail(err, key)?.pairs;
    if (!pairs?.some((p) => p.definition.existing)) return false;
    setBlocked({ at, pairs });
    load();
    return true;
  };
  const submit = async (path, body, [title, detail], failed, close, gate) => {
    setBusy(true);
    try {
      await api(path, body);
      say("success", title, detail);
      if (gate && blocked?.at === gate.at) setBlocked(null);
      close?.();
      await load();
    } catch (err) {
      if (!(gate && blockedBy(err, gate.key, gate.at))) say("danger", failed, String(err.message || err));
    }
    setBusy(false);
  };
  const [invalidating, setInvalidating] = React.useState(null);
  const invalidate = () => submit(
    `/api/settings/memory/entries/${invalidating.id}/invalidate`,
    { reason: invalidating.reason },
    ["entry invalidated", `#${invalidating.id} \xB7 ${invalidating.reason}`],
    "invalidate failed",
    () => setInvalidating(null)
  );
  const [selected, setSelected] = React.useState([]);
  const [foldTarget, setFoldTarget] = React.useState("");
  const foldReason = TidepoolRules.whyNotPositiveInteger(readNumericDraft(foldTarget));
  const selectedIds = selected.map((e) => `#${e.id}`).join(", ");
  const candidateSelected = selected.some((e) => e.state === "candidate");
  const foldKinds = candidateSelected ? [] : successorKinds(selected.map((e) => e.kind));
  const toggle = (entry) => setSelected((s) => s.some((e) => e.id === entry.id) ? s.filter((e) => e.id !== entry.id) : [...s, entry]);
  const foldIntoNew = () => edit.open(writeId, () => setDraft({
    ...blank,
    kind: foldKinds[0],
    kinds: foldKinds,
    workspace: selected[0].scope ?? "",
    path: selected[0].path,
    supersedes: selected.map((e) => e.id),
    inheritedSource: sharedCase(selected),
    dead: deadRefs(selected[0])
  }));
  const foldIntoExisting = () => submit(
    "/api/settings/memory/fold",
    { replaces: selected.map((e) => e.id), successor_id: readNumericDraft(foldTarget) },
    ["folded", `${selectedIds} \u2192 #${foldTarget}`],
    "fold failed",
    () => {
      setSelected([]);
      setFoldTarget("");
    }
  );
  const startEntryEdit = (entry) => edit.open(writeId, () => setDraft({
    ...blank,
    kind: entry.kind,
    kinds: [entry.kind],
    workspace: entry.scope ?? "",
    path: entry.path,
    title: entry.title,
    text: entry.text,
    originalTitle: entry.original?.title ?? "",
    originalText: entry.original?.text ?? "",
    addressee: entry.addressee ?? "",
    supersedes: [entry.id],
    inheritedSource: sharedCase([entry]),
    dead: deadRefs(entry),
    copied: entry,
    annotations: (entry.annotations ?? []).map(({ anchor, polarity, text, original }) => ({ anchor, polarity, text, original: original?.text ?? "", back: null, copiedEnglish: text }))
  }));
  const [moving, setMoving] = React.useState(null);
  const [branchMove, setBranchMove] = React.useState(null);
  const workspaceOptions = [{ value: "", label: "board-wide" }, ...workspaceNames];
  const orphanedOptions = (rows) => [...new Set(rows.map((e) => deadRefs(e).workspace))].filter((name) => name !== null && !workspaceNames.includes(name)).map((name) => ({ value: name, label: `${name} (not registered)` }));
  const orphanedFrom = orphanedOptions((entries ?? []).filter((e) => e.invalidation_reason === null));
  const recordOptions = (scope) => [...new Set((entries ?? []).filter((e) => e.scope === scope && e.invalidation_reason === null).map(({ declared_repo, declared_commit }) => declared_repo !== null ? JSON.stringify({ repo: declared_repo }) : declared_commit !== null ? JSON.stringify({ commit: declared_commit }) : ""))].filter((value) => value !== "").map((value) => ({ value, label: Object.entries(JSON.parse(value)).flat().join(" ") }));
  const move = (path, body, detail, close, gate) => submit(path, body, ["moved", detail], "move failed", close, gate);
  const openForms = [writing && "write", branchMove && "branch", moving && `move:${moving.id}`];
  React.useEffect(() => {
    if (blocked && !blocked.at.startsWith("restore:") && !openForms.includes(blocked.at)) setBlocked(null);
  }, [writing, branchMove, moving, blocked]);
  const widen = (row, entry) => row.defs.length === 1 ? submit(`/api/settings/memory/entries/${entry.id}/move`, { workspace: null, path: row.path }, ["widened", `#${entry.id} \u2192 board-wide`], "widen failed") : submit("/api/settings/memory/definitions", {
    workspace: null,
    path: row.path,
    text: entry.text,
    ...entry.original ? { original_text: entry.original.text } : {},
    supersedes: row.defs.map((d) => d.id)
  }, ["widened", `#${entry.id}'s wording \u2192 board-wide`], "widen failed");
  const [parked, setParked] = React.useState(null);
  React.useEffect(() => {
    if (!writing) setParked(null);
  }, [writing]);
  const unpark = () => {
    setDraft(parked.draft);
    setBlocked(parked.blocked);
    setParked(null);
  };
  const writeBoardWide = (row) => {
    const one = row.defs.length === 1 ? row.defs[0].entry : void 0;
    const fill = () => setDraft({
      ...blank,
      kind: "definition",
      kinds: ["definition"],
      path: row.path,
      supersedes: row.defs.map((d) => d.id),
      text: one?.text ?? "",
      originalText: one?.original?.text ?? "",
      copied: one ?? null
    });
    if (!writing) return edit.open(writeId, fill);
    setParked({ draft, blocked: blocked?.at === "write" ? blocked : null });
    if (blocked?.at === "write") setBlocked(null);
    fill();
  };
  const [parkedMove, setParkedMove] = React.useState(null);
  React.useEffect(() => {
    if (!branchMove) setParkedMove(null);
  }, [branchMove]);
  const closeBranchMove = () => {
    if (!parkedMove) return setBranchMove(null);
    setBranchMove(parkedMove.draft);
    setBlocked(parkedMove.blocked);
    setParkedMove(null);
  };
  const renameBranch = (scope, path) => {
    if (branchMove && blocked?.at === "branch") {
      setParkedMove({ draft: branchMove, blocked });
      setBlocked(null);
    }
    setBranchMove({ workspace: scope, path, record: "", to_workspace: scope, to_path: "", merge: false });
  };
  const blockingPanel = (at) => blocked?.at === at && entries && /* @__PURE__ */ React.createElement(
    OneTreePanel,
    {
      pairs: blocked.pairs,
      entries,
      translations,
      busy,
      onWiden: widen,
      onWrite: writeBoardWide,
      onRename: renameBranch,
      onClose: () => setBlocked(null)
    }
  );
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8, minHeight: 26 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "memory entries"), !writing && /* @__PURE__ */ React.createElement("div", { style: { marginLeft: "auto", display: "flex", gap: 8 } }, !branchMove && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setBranchMove({ workspace: "", path: "", record: "", to_workspace: "", to_path: "", merge: false }) }, "Move branch"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => edit.open(writeId, () => setDraft(blank)) }, "Write"))), branchMove && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: muted }, `moves the branch and every live entry under it in the workspace (moving a whole-board branch to another whole-board path also carries every workspace's entries under it); a registered workspace's entries from an earlier registration stay behind unless "From record" names their record, and naming one moves only the entries carrying it; invalidated entries stay where they are`), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "From workspace",
      value: branchMove.workspace,
      options: [...workspaceOptions, ...orphanedFrom],
      onChange: (e) => setBranchMove({ ...branchMove, workspace: e.target.value, record: "" })
    }
  ), recordOptions(branchMove.workspace).length > 0 && /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "From record",
      value: branchMove.record,
      options: [{ value: "", label: workspaceNames.includes(branchMove.workspace) ? "current registration" : "every record" }, ...recordOptions(branchMove.workspace)],
      onChange: (e) => setBranchMove({ ...branchMove, record: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement(Input, { label: "From branch path", mono: true, value: branchMove.path, onChange: (e) => setBranchMove({ ...branchMove, path: e.target.value }), placeholder: "build" }), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "To workspace",
      value: branchMove.to_workspace,
      options: workspaceOptions,
      onChange: (e) => setBranchMove({ ...branchMove, to_workspace: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement(Input, { label: "To branch path", mono: true, value: branchMove.to_path, onChange: (e) => setBranchMove({ ...branchMove, to_path: e.target.value }), placeholder: "toolchain" }), /* @__PURE__ */ React.createElement(Checkbox, { label: "Merge into the branch already defined there", checked: branchMove.merge, onChange: () => setBranchMove({ ...branchMove, merge: !branchMove.merge }) }), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(
    Button,
    {
      variant: "secondary",
      size: "sm",
      disabled: busy || !!TidepoolRules.whyBlank(branchMove.path) || !!TidepoolRules.whyBlank(branchMove.to_path),
      onClick: () => move(
        "/api/settings/memory/branches/move",
        {
          workspace: branchMove.workspace || null,
          path: TidepoolRules.normalizeText(branchMove.path),
          ...branchMove.record && { record: JSON.parse(branchMove.record) },
          to_workspace: branchMove.to_workspace || null,
          to_path: TidepoolRules.normalizeText(branchMove.to_path),
          merge: branchMove.merge
        },
        `${TidepoolRules.normalizeText(branchMove.path)} \u2192 ${TidepoolRules.normalizeText(branchMove.to_path)}`,
        closeBranchMove,
        { key: "POST /api/settings/memory/branches/move 409", at: "branch" }
      )
    },
    "Move branch"
  ), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: closeBranchMove }, "Cancel")), blockingPanel("branch")), selected.length > 0 && !writing && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: muted }, "selected ", selectedIds), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, alignItems: "flex-end", flexWrap: "wrap" } }, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || foldKinds.length === 0, onClick: foldIntoNew }, "Fold into a new entry"), /* @__PURE__ */ React.createElement(Input, { label: "Fold into existing (entry id)", error: foldReason, mono: true, value: foldTarget, onChange: (e) => setFoldTarget(e.target.value) }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || !!foldReason, onClick: foldIntoExisting }, "Fold into #", foldTarget || "\u2026"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: () => setSelected([]) }, "Clear")), foldKinds.length === 0 && /* @__PURE__ */ React.createElement("p", { style: muted }, candidateSelected ? "a candidate cannot be replaced by a new entry; fold it into an existing approved one" : "no one kind may replace all of these; fold them into an existing entry of their kind")), writing && /* @__PURE__ */ React.createElement(React.Fragment, null, replacing && /* @__PURE__ */ React.createElement("p", { style: muted }, "replacing ", replacing, " \u2014 saving writes a new approved entry and supersedes ", draft.supersedes.length === 1 ? "it" : "them"), draft.kinds.length > 1 && /* @__PURE__ */ React.createElement(Select, { label: "Kind", value: draft.kind, onChange: setDraftField("kind"), options: draft.kinds }), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Workspace",
      value: draft.workspace,
      onChange: setDraftField("workspace"),
      options: [workspaceOptions[0], ...offerNames(workspaceNames, draft.workspace, draft.dead.workspace)]
    }
  ), /* @__PURE__ */ React.createElement(Input, { label: draft.kind === "definition" ? "Branch path" : "Path", mono: true, value: draft.path, onChange: setDraftField("path"), placeholder: "build/tests" }), (draft.kind === "behavior" || draft.kind === "exemplar") && // a current addressee whose agent has left the registry is shown but cannot be saved again
  /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Addressee",
      value: draft.addressee,
      onChange: setDraftField("addressee"),
      options: [{ value: "", label: "every agent" }, ...offerNames(agentNames, draft.addressee, draft.dead.addressee)]
    }
  ), draft.kind === "behavior" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("span", { style: muted }, "case (optional)"), /* @__PURE__ */ React.createElement(MemoryCasePicker, { workspace: draft.workspace, value: draft.source, onChange: (source) => setDraft((d) => ({ ...d, source })) }), draft.source === null && draft.inheritedSource !== null && /* @__PURE__ */ React.createElement("p", { style: muted }, "saving without a pick keeps the case of ", replacing)), draft.kind === "exemplar" && // a shared case of the replaced entries stays fixed and is not sent: the server keeps it
  /* @__PURE__ */ React.createElement(
    MemoryExemplarAnnotations,
    {
      workspace: draft.workspace,
      source: draft.source ?? draft.inheritedSource,
      onSource: draft.inheritedSource === null ? (source) => setDraft((d) => ({ ...d, source })) : void 0,
      annotations: draft.annotations,
      copied: draft.copied?.annotations?.map((a) => a.original),
      onChange: (update) => setDraft((d) => ({ ...d, annotations: update(d.annotations) })),
      language,
      translate: translatable ? translateTarget : void 0,
      onError: (message) => say("danger", "translate failed", message),
      busy,
      setBusy
    }
  ), translatable && draft.kind !== "exemplar" && /* @__PURE__ */ React.createElement(React.Fragment, null, draft.kind !== "definition" && /* @__PURE__ */ React.createElement(Input, { label: `Original title (${originalLanguage})`, value: draft.originalTitle, onChange: setDraftField("originalTitle") }), /* @__PURE__ */ React.createElement(Input, { label: `Original (${originalLanguage})`, multiline: true, rows: 3, value: draft.originalText, onChange: setDraftField("originalText") }), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || fields.some((key) => !!TidepoolRules.whyBlank(originalOf[key])), onClick: () => runTranslation(true) }, "Translate")), draft.kind !== "definition" && /* @__PURE__ */ React.createElement(Input, { label: "Title (English)", value: draft.title, onChange: setDraftField("title") }), draft.kind !== "exemplar" && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "English (saved as the canonical text)", multiline: true, rows: 3, value: draft.text, onChange: setDraftField("text") }), translatable && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy || fields.some((key) => !!TidepoolRules.whyBlank(draft[key])), onClick: () => runTranslation(false) }, "Back-translate")), draft.backTranslation && /* @__PURE__ */ React.createElement("p", { style: muted, "data-testid": "memory-back-translation" }, "back in ", language, ": ", fields.map((key) => draft.backTranslation[key]).join(" \u2014 ")), dropsOriginal && /* @__PURE__ */ React.createElement("p", { style: muted }, notKept(`#${draft.copied.id}`)), dropsAnnotationOriginal.map((drops, i) => drops && /* @__PURE__ */ React.createElement("p", { key: i, style: muted }, notKept(`annotation ${i + 1}`))), blockingPanel("write"), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      busy,
      saveLabel: `Save ${draft.kind}`,
      ok: !holdsOrphan && filled,
      onSave: save,
      onCancel: () => parked ? unpark() : edit.close()
    }
  )), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, flexWrap: "wrap" } }, /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Workspace",
      value: filter.workspace,
      onChange: setFilterField("workspace"),
      style: { flex: "1 1 120px" },
      options: [{ value: "", label: "all" }, { value: "(board)", label: "board-wide" }, ...workspaceNames, ...orphanedOptions(entries ?? [])]
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Kind",
      value: filter.kind,
      onChange: setFilterField("kind"),
      style: { flex: "1 1 120px" },
      options: [{ value: "", label: "all" }, ...MEMORY_KINDS]
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "State",
      value: filter.state,
      onChange: setFilterField("state"),
      style: { flex: "1 1 120px" },
      options: [{ value: "", label: "all" }, "approved", "candidate", "invalidated"]
    }
  )), entries === null && /* @__PURE__ */ React.createElement("p", { style: muted }, entriesFailed ? "memory entries unavailable" : "loading\u2026"), displayed?.length === 0 && /* @__PURE__ */ React.createElement("p", { style: muted }, "no entries"), displayed?.map((entry) => {
    const shown = entry.original ?? translations[entry.id];
    return /* @__PURE__ */ React.createElement(
      "div",
      {
        key: entry.id,
        "data-testid": `memory-entry-${entry.id}`,
        style: { display: "flex", flexDirection: "column", gap: 4, borderTop: "1px solid var(--border-default)", paddingTop: 10 }
      },
      /* @__PURE__ */ React.createElement("p", { style: { ...muted, fontFamily: "var(--font-mono)" } }, "#", entry.id, " \xB7 ", entry.kind, " \xB7 ", entry.invalidation_reason ? `invalidated: ${entry.invalidation_reason}${entry.successor_id ? ` \u2192 #${entry.successor_id}` : ""}${invalidatedBy(entry.invalidated_by)}${entry.restored_as ? ` \xB7 restored \u2192 #${entry.restored_as}` : ""}` : entry.state, " \xB7 ", entry.scope ?? "board-wide", " \xB7 ", entry.path, (entry.kind === "behavior" || entry.kind === "exemplar") && ` \xB7 to ${entry.addressee ?? "every agent"}`, entry.orphaned && ` \xB7 orphaned: ${entry.orphaned}`, " \xB7 ", entry.author.activity, entry.cause && ` \xB7 ${entry.cause}`, entry.replaced_ids.length > 0 && ` \xB7 replaces ${entry.replaced_ids.map((id) => `#${id}`).join(", ")}`),
      entry.kind !== "definition" && /* @__PURE__ */ React.createElement("strong", { style: { fontSize: "var(--text-sm)" } }, entry.title),
      /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)" } }, entry.text),
      shown && // a definition's title is its text, so the Set shows it once
      /* @__PURE__ */ React.createElement("p", { style: muted }, entry.original ? "original" : "translation", ": ", [.../* @__PURE__ */ new Set([shown.title, shown.text])].join(" \u2014 ")),
      !entry.invalidation_reason && invalidating?.id !== entry.id && moving?.id !== entry.id && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8, alignItems: "center" } }, /* @__PURE__ */ React.createElement(Checkbox, { testId: `memory-select-${entry.id}`, label: "select", checked: selected.some((e) => e.id === entry.id), onChange: () => toggle(entry) }), entry.state === "approved" && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => startEntryEdit(entry) }, "Edit"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setMoving({ id: entry.id, workspace: entry.scope ?? "", path: entry.path }) }, "Move"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setInvalidating({ id: entry.id, reason: "capability" }) }, "Invalidate")),
      entry.invalidation_reason && entry.invalidation_reason !== "path_moved" && !entry.restored_as && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(
        Button,
        {
          variant: "ghost",
          size: "sm",
          disabled: busy,
          onClick: () => submit(
            `/api/settings/memory/entries/${entry.id}/restore`,
            {},
            ["entry restored", `#${entry.id}`],
            "restore failed",
            void 0,
            { key: "POST /api/settings/memory/entries/:entry_id/restore 409", at: `restore:${entry.id}` }
          )
        },
        "Restore"
      )),
      blockingPanel(`restore:${entry.id}`),
      moving?.id === entry.id && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
        Select,
        {
          label: "Workspace",
          value: moving.workspace,
          options: [workspaceOptions[0], ...offerNames(workspaceNames, moving.workspace, deadRefs(entry).workspace)],
          onChange: (e) => setMoving({ ...moving, workspace: e.target.value })
        }
      ), /* @__PURE__ */ React.createElement(Input, { label: "Path", mono: true, value: moving.path, onChange: (e) => setMoving({ ...moving, path: e.target.value }) }), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(
        Button,
        {
          variant: "secondary",
          size: "sm",
          disabled: busy || !!TidepoolRules.whyBlank(moving.path) || moving.workspace === deadRefs(entry).workspace,
          onClick: () => move(
            `/api/settings/memory/entries/${entry.id}/move`,
            { workspace: moving.workspace || null, path: TidepoolRules.normalizeText(moving.path) },
            `#${entry.id} \u2192 ${TidepoolRules.normalizeText(moving.path)}`,
            () => setMoving(null),
            { key: "POST /api/settings/memory/entries/:entry_id/move 409", at: `move:${entry.id}` }
          )
        },
        "Move #",
        entry.id
      ), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: () => setMoving(null) }, "Cancel")), blockingPanel(`move:${entry.id}`)),
      invalidating?.id === entry.id && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
        Select,
        {
          label: "Reason",
          value: invalidating.reason,
          options: MEMORY_INVALIDATION_REASONS,
          onChange: (e) => setInvalidating({ ...invalidating, reason: e.target.value })
        }
      ), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", gap: 8 } }, /* @__PURE__ */ React.createElement(Button, { variant: "danger", size: "sm", onClick: invalidate, disabled: busy }, "Invalidate #", entry.id), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", disabled: busy, onClick: () => setInvalidating(null) }, "Cancel")))
    );
  }));
}
function ExecutionDefaultsCard({ settings, say, onSaved, edit }) {
  const { Button, Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:execution-defaults";
  const open = edit.isOpen(id);
  const current = {
    rank: settings.providerRank,
    priority: settings.priority,
    reviewPriority: settings.reviewPriority,
    defaultTier: settings.defaultTier,
    judgementTier: settings.judgementTier
  };
  const [draft, setDraft] = React.useState(current);
  const [busy, setBusy] = React.useState(false);
  const rankChanged = draft.rank.join() !== current.rank.join();
  const changes = [
    rankChanged && { setting: "provider_rank", value: draft.rank },
    draft.priority !== current.priority && { setting: "priority", value: draft.priority },
    draft.reviewPriority !== current.reviewPriority && { setting: "review_priority", value: draft.reviewPriority },
    draft.defaultTier !== current.defaultTier && { setting: "default_tier", value: draft.defaultTier },
    draft.judgementTier !== current.judgementTier && { setting: "judgement_tier", value: draft.judgementTier }
  ].filter(Boolean);
  const dirty = changes.length > 0;
  const tierNames = settings.tiers.map((tier) => tier.name);
  const rankReason = TidepoolRules.whyInvalidProviderRank(draft.rank);
  const ok = !rankReason;
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      for (const change of changes) await api("/api/settings/execution", change);
      say("success", "execution defaults saved", `${changes.length} setting${changes.length === 1 ? "" : "s"} updated`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "execution defaults save failed", String(err.message || err));
    }
    setBusy(false);
  };
  const demote = async () => {
    setBusy(true);
    try {
      await api("/api/settings/execution", { setting: "learner_promoted", value: false });
      say("success", "learner demoted", "work tasks run on the table again");
      await onSaved();
    } catch (err) {
      say("danger", "learner demote failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "execution-defaults" }, /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(current)) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "execution defaults")), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(FieldRow, { label: "provider rank", kind: "mono", value: settings.providerRank.join(" \u203A ") }), /* @__PURE__ */ React.createElement(FieldRow, { label: "default priority", kind: "mono", value: settings.priority }), /* @__PURE__ */ React.createElement(FieldRow, { label: "review priority", kind: "mono", value: settings.reviewPriority }), /* @__PURE__ */ React.createElement(FieldRow, { label: "default tier", kind: "mono", value: settings.defaultTier }), /* @__PURE__ */ React.createElement(FieldRow, { label: "judgement tier", kind: "mono", value: settings.judgementTier }), /* @__PURE__ */ React.createElement(FieldRow, { label: "learner", kind: "mono", value: settings.learnerPromoted ? "promoted \u2014 chooses work tasks" : "shadow \u2014 the table chooses" }), settings.learnerPromoted && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", disabled: busy, onClick: demote }, "Demote learner")), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12 } }, draft.rank.map((provider, i) => /* @__PURE__ */ React.createElement(
    Select,
    {
      key: i,
      label: `Rank ${i + 1}`,
      options: [...settings.providers],
      value: provider,
      onChange: (e) => setDraft({ ...draft, rank: draft.rank.map((p, j) => j === i ? e.target.value : p) })
    }
  ))), rankReason && /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, rankReason), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Default priority",
      options: [...settings.priorities],
      value: draft.priority,
      onChange: (e) => setDraft({ ...draft, priority: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Review priority",
      options: [...settings.priorities],
      value: draft.reviewPriority,
      onChange: (e) => setDraft({ ...draft, reviewPriority: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Board default tier",
      options: tierNames,
      value: draft.defaultTier,
      onChange: (e) => setDraft({ ...draft, defaultTier: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Judgement tier",
      options: tierNames,
      value: draft.judgementTier,
      onChange: (e) => setDraft({ ...draft, judgementTier: e.target.value })
    }
  ), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "rank orders the providers a task may run on (first = preferred; every provider exactly once). priority is the default for work tasks that request none, and review priority orders every review task: quality = rank then price, cost = price then rank. default tier is the tier of tasks that request none and whose agent has no default tier, and of the board's drafts. judgement tier is the tier the board's own judgement runs on: its retrospective Board calls (allocation review, attribution, Behavior candidate drafting) and its periodic meta-reviews."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save execution defaults",
      onSave: save,
      onCancel: () => edit.close()
    }
  ))));
}
function AgentTiersCard({ settings, agents, orphans, say, onSaved, edit }) {
  const { Button, Card, FieldRow, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:agent-tiers";
  const open = edit.isOpen(id);
  const own = agents.filter((agent) => !agent.builtin);
  const current = Object.fromEntries(own.map((agent) => [agent.name, agent.tier ?? ""]));
  const [snapshot, setSnapshot] = React.useState(current);
  const [draft, setDraft] = React.useState(current);
  const [busy, setBusy] = React.useState(false);
  const changes = Object.keys(snapshot).filter((name) => draft[name] !== snapshot[name]).map((name) => ({ setting: "agent_tier", agent: name, tier: draft[name] || null }));
  useDirtySignal(edit, open, changes.length > 0);
  const send = async (list, title, saving = false) => {
    setBusy(true);
    try {
      for (const change of list) await api("/api/settings/execution", change);
      say("success", title, `${list.length} agent${list.length === 1 ? "" : "s"} updated`);
      if (saving) edit.close();
    } catch (err) {
      say("danger", "agent default tier refused", String(err.message || err));
    } finally {
      await onSaved();
      setBusy(false);
    }
  };
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "agent-tiers" }, /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => {
    setSnapshot(current);
    setDraft(current);
  }) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "agents' default tiers")), !open && own.map((agent) => /* @__PURE__ */ React.createElement(FieldRow, { key: agent.name, label: agent.name, kind: agent.tier ? "mono" : "unset", value: agent.tier ?? "", unsetLabel: "board default" })), open && /* @__PURE__ */ React.createElement(React.Fragment, null, Object.keys(snapshot).map((name) => /* @__PURE__ */ React.createElement(
    Select,
    {
      key: name,
      label: name,
      options: tierOptions(settings.tiers),
      value: draft[name] ?? "",
      onChange: (e) => setDraft({ ...draft, [name]: e.target.value })
    }
  )), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "the tier an agent runs on when its task requests none. board default runs it on the board's default tier."), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty: changes.length > 0,
      ok: true,
      busy,
      saveLabel: "Save default tiers",
      onSave: () => send(changes, "default tiers saved", true),
      onCancel: () => edit.close()
    }
  )), orphans.map((row) => /* @__PURE__ */ React.createElement("div", { key: row.agent, "data-testid": "agent-tier-orphan", style: { display: "flex", gap: 12, alignItems: "baseline", fontSize: "var(--text-xs)" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)" } }, row.agent), /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-muted)", flex: 1 } }, row.tier, " \u2014 not in the registry"), /* @__PURE__ */ React.createElement(
    Button,
    {
      variant: "ghost",
      size: "sm",
      disabled: busy,
      "aria-label": `remove ${row.agent}'s default tier`,
      onClick: () => send([{ setting: "agent_tier", agent: row.agent, tier: null }], "orphaned default tier removed")
    },
    "Remove"
  )))));
}
function tierPositionLabel(tiers, p) {
  return p === 0 ? tiers[0] ? `lowest \u2014 below ${tiers[0].name}` : "lowest" : p === tiers.length ? `highest \u2014 above ${tiers[p - 1].name}` : `between ${tiers[p - 1].name} and ${tiers[p].name}`;
}
function tierNeighbour(label, tier) {
  return /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, label, ": ", tier ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)" } }, tier.name), " \u2014 ", tier.description) : "none");
}
function TiersCard({ settings, say, onSaved, edit }) {
  const { Button, Card, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const { tiers } = settings;
  const [target, setTarget] = React.useState(null);
  const [draft, setDraft] = React.useState({ name: "", description: "", position: 0 });
  const [busy, setBusy] = React.useState(false);
  const open = target !== null && edit.isOpen(`board:tier:${target}`);
  const index = tiers.findIndex((tier) => tier.name === target);
  const original = tiers[index];
  const others = tiers.filter((tier) => tier.name !== target);
  const isNew = target === "";
  const renamed = !isNew && TidepoolRules.normalizeText(draft.name) !== target;
  const edited = !isNew && (draft.description !== original?.description || draft.position !== index);
  const dirty = isNew ? !TidepoolRules.whyBlank(draft.name) || !TidepoolRules.whyBlank(draft.description) : renamed || edited;
  const ok = !TidepoolRules.whyBlank(draft.description) && !TidepoolRules.whyBlank(draft.name);
  useDirtySignal(edit, open, dirty);
  const start = (name) => edit.open(`board:tier:${name}`, () => {
    const at = tiers.findIndex((tier) => tier.name === name);
    setTarget(name);
    setDraft({ name, description: at < 0 ? "" : tiers[at].description, position: at < 0 ? tiers.length : at });
  });
  const send = async (changes, done) => {
    setBusy(true);
    try {
      for (const change of changes) await api("/api/settings/execution", change);
      say("success", done, TidepoolRules.normalizeText(draft.name));
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "tier change refused", String(err.message || err));
    }
    setBusy(false);
  };
  const save = () => send(isNew ? [{ setting: "insert_tier", name: TidepoolRules.normalizeText(draft.name), description: TidepoolRules.normalizeText(draft.description), position: draft.position }] : [
    ...renamed ? [{ setting: "rename_tier", name: target, to: TidepoolRules.normalizeText(draft.name) }] : [],
    ...edited ? [{
      setting: "edit_tier",
      name: TidepoolRules.normalizeText(draft.name),
      ...draft.description !== original?.description && { description: TidepoolRules.normalizeText(draft.description) },
      ...draft.position !== index && { position: draft.position }
    }] : []
  ], isNew ? "tier added" : "tier saved");
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "execution-tiers" }, /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, open ? isNew ? "add a tier" : `tier ${target}` : "tiers"), !open && /* @__PURE__ */ React.createElement(React.Fragment, null, tiers.map((tier) => /* @__PURE__ */ React.createElement("div", { key: tier.name, style: { display: "flex", gap: 12, alignItems: "baseline", fontSize: "var(--text-xs)" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", minWidth: 90 } }, tier.name), /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-muted)", flex: 1 } }, tier.description), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => start(tier.name), "aria-label": `edit tier ${tier.name}` }, "Edit"))), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => start("") }, "Add tier"), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, "lowest first. a description says what work the tier right below cannot do and this one can \u2014 task writers read it to request a tier.")), open && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Name",
      mono: true,
      value: draft.name,
      onChange: (e) => setDraft({ ...draft, name: e.target.value }),
      placeholder: "a lowercase letter, then a-z 0-9 - _"
    }
  ), /* @__PURE__ */ React.createElement(
    Select,
    {
      label: "Position",
      value: String(draft.position),
      options: Array.from({ length: others.length + 1 }, (_, p) => ({ value: String(p), label: tierPositionLabel(others, p) })),
      onChange: (e) => setDraft({ ...draft, position: Number(e.target.value) })
    }
  ), tierNeighbour("next tier above", others[draft.position]), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Description",
      value: draft.description,
      onChange: (e) => setDraft({ ...draft, description: e.target.value }),
      placeholder: "one line: the work the tier below cannot do and this one can"
    }
  ), tierNeighbour("next tier below", others[draft.position - 1]), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: isNew ? "Add tier" : "Save tier",
      onSave: save,
      onCancel: () => edit.close()
    }
  ), !isNew && /* @__PURE__ */ React.createElement(Button, { variant: "danger", size: "sm", disabled: busy, onClick: () => send([{ setting: "delete_tier", name: target }], "tier deleted") }, "Delete tier"))));
}
function ExecutionTableCard({ settings, say, onSaved, edit }) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const id = "board:execution-table";
  const open = edit.isOpen(id);
  const rowKey = (row) => `${row.provider}:${row.model}:${row.effort}`;
  const asDraft = (table) => table.map((row) => ({ ...row, key: rowKey(row), price_in: String(row.price_in), price_out: String(row.price_out) }));
  const [draft, setDraft] = React.useState(() => asDraft(settings.table));
  const [busy, setBusy] = React.useState(false);
  const current = new Map(settings.table.map((row) => [rowKey(row), row]));
  const toRow = (d) => ({ provider: d.provider, tier: d.tier, model: TidepoolRules.normalizeText(d.model), effort: d.effort, price_in: readNumericDraft(d.price_in), price_out: readNumericDraft(d.price_out) });
  const same = (a, b) => a && rowKey(a) === rowKey(b) && a.tier === b.tier && a.price_in === b.price_in && a.price_out === b.price_out;
  const writes = draft.filter((d) => !same(current.get(d.key), toRow(d))).map((d) => {
    const original = current.get(d.key);
    if (original) return { key: { provider: original.provider, model: original.model, effort: original.effort }, row: toRow(d) };
    return { row: toRow(d), ...d.seed !== void 0 && { seed: { comment: d.seed } } };
  });
  const deletes = [...current.values()].filter((row) => !draft.some((d) => d.key === rowKey(row)));
  const dirty = writes.length > 0 || deletes.length > 0;
  const unique = (of) => new Set(draft.map((d) => of(toRow(d)))).size === draft.length;
  const ok = draft.every((d) => !TidepoolRules.whyBlank(d.model) && !TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_in)) && !TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_out)) && (d.seed === void 0 || !TidepoolRules.whyBlank(d.seed))) && unique(rowKey) && unique((row) => `${row.provider}:${row.model}:${row.tier}`);
  useDirtySignal(edit, open, dirty);
  const save = async () => {
    setBusy(true);
    try {
      for (const row of deletes) await api("/api/settings/execution", { setting: "delete_row", provider: row.provider, model: row.model, effort: row.effort });
      for (const write of writes) await api("/api/settings/execution", { setting: "row", ...write });
      say("success", "execution table saved", `${writes.length} row${writes.length === 1 ? "" : "s"} written, ${deletes.length} removed`);
      edit.close();
      await onSaved();
    } catch (err) {
      say("danger", "execution table save failed", String(err.message || err));
    }
    setBusy(false);
  };
  const update = (i, patch) => setDraft(draft.map((d, j) => j === i ? { ...d, ...patch } : d));
  const updateModel = (i, patch) => {
    const next = { ...draft[i], ...patch };
    const effort = TidepoolRules.whyInvalidEffort(next.provider, next.model, next.effort) ? TidepoolRules.whyInvalidEffort(next.provider, next.model, "high") ? null : "high" : next.effort;
    update(i, { ...patch, effort });
  };
  const addRow = () => setDraft([...draft, {
    key: "new",
    provider: settings.providers[0].value,
    tier: settings.tiers[0].name,
    model: "",
    effort: "high",
    price_in: "",
    price_out: ""
  }]);
  return /* @__PURE__ */ React.createElement("div", { "data-testid": "execution-table" }, /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(RecordCardHead, { editing: open, onEdit: () => edit.open(id, () => setDraft(asDraft(settings.table))) }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "execution table")), !open && settings.table.map((row) => /* @__PURE__ */ React.createElement("div", { key: rowKey(row), style: { display: "flex", gap: 12, fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)" } }, /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-muted)", minWidth: 140 } }, row.provider, " \xB7 ", row.tier), /* @__PURE__ */ React.createElement("span", null, row.model, " \xB7 ", row.effort ?? "no effort", " \xB7 $", row.price_in, " / $", row.price_out, row.quarantine_question_id && /* @__PURE__ */ React.createElement("span", { style: { color: "var(--sun-4)" } }, " \xB7 out of pickup \xB7 ", /* @__PURE__ */ React.createElement("a", { href: `?question=${row.quarantine_question_id}`, style: { color: "var(--tide-4)" } }, "see question"))))), open && /* @__PURE__ */ React.createElement(React.Fragment, null, draft.map((d, i) => /* @__PURE__ */ React.createElement(
    "div",
    {
      key: d.key,
      "data-testid": `execution-row-${d.key}`,
      style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8, alignItems: "end", paddingBottom: 8, borderBottom: "1px solid var(--border-default)" }
    },
    /* @__PURE__ */ React.createElement(Select, { label: "Provider", options: settings.providers.map((p) => p.value), value: d.provider, onChange: (e) => updateModel(i, { provider: e.target.value }) }),
    /* @__PURE__ */ React.createElement(Select, { label: "Tier", options: settings.tiers.map((tier) => tier.name), value: d.tier, onChange: (e) => update(i, { tier: e.target.value }) }),
    /* @__PURE__ */ React.createElement(Input, { label: "Model", mono: true, value: d.model, onChange: (e) => updateModel(i, { model: e.target.value }), placeholder: "concrete model id \u2014 e.g. claude-opus-5-5" }),
    /* @__PURE__ */ React.createElement(TpEffortSelect, { provider: d.provider, model: d.model, value: d.effort, onChange: (effort) => update(i, { effort }) }),
    /* @__PURE__ */ React.createElement(Input, { label: "Price in", error: TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_in)), mono: true, value: d.price_in, onChange: (e) => update(i, { price_in: e.target.value }), placeholder: "USD / MTok" }),
    /* @__PURE__ */ React.createElement(Input, { label: "Price out", error: TidepoolRules.whyInvalidPrice(readNumericDraft(d.price_out)), mono: true, value: d.price_out, onChange: (e) => update(i, { price_out: e.target.value }), placeholder: "USD / MTok" }),
    /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => setDraft(draft.filter((_, j) => j !== i)), "aria-label": `remove ${d.provider} ${d.tier} ${d.model}`.trim() }, "Remove"),
    d.key === "new" && /* @__PURE__ */ React.createElement("div", { style: { gridColumn: "1 / -1", display: "flex", flexDirection: "column", gap: 8 } }, /* @__PURE__ */ React.createElement(
      Checkbox,
      {
        label: "Start as observed \u2014 the learner may move to this row before it has run here",
        checked: d.seed !== void 0,
        onChange: () => update(i, { seed: d.seed === void 0 ? "" : void 0 })
      }
    ), d.seed !== void 0 && /* @__PURE__ */ React.createElement(
      Input,
      {
        label: "Why (recorded with the change)",
        value: d.seed,
        error: TidepoolRules.whyBlank(d.seed),
        onChange: (e) => update(i, { seed: e.target.value }),
        placeholder: "e.g. accepted by the standard Interview of the parser probe"
      }
    ))
  )), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: addRow, disabled: draft.some((d) => d.key === "new") }, "Add row"), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, `a row says "this model meets this tier's quality on this provider" \u2014 classify by measured capability, not price. prices are USD per MTok. removing every row of a provider \xD7 tier just excludes that provider for tasks of that tier.`), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      dirty,
      ok,
      busy,
      saveLabel: "Save execution table",
      onSave: save,
      onCancel: () => edit.close()
    }
  ))));
}
function NewWorkspaceForm({ baseDir, say, onCreated, edit }) {
  const { Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [mode, setMode] = React.useState("clone");
  const [name, setName] = React.useState("");
  const [repo, setRepo] = React.useState("");
  const [path, setPath] = React.useState("");
  const [notes, setNotes] = React.useState("");
  const [prot, setProt] = React.useState(false);
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const ok = !nameReason && (mode === "clone" ? !TidepoolRules.whyBlank(repo) : mode === "register" ? !TidepoolRules.whyBlank(path) : true);
  const dirty = mode !== "clone" || !TidepoolRules.whyBlank(name) || !TidepoolRules.whyBlank(repo) || !TidepoolRules.whyBlank(path) || !!notes.trim() || prot;
  useDirtySignal(edit, true, dirty);
  const { busy, save, dialog } = useDangerousSave(say, async () => {
    edit.close();
    await onCreated();
  }, {
    noun: "workspace",
    confirmKey: "confirm",
    dialogTitle: "Register this checkout?",
    dialogLead: "Review these warnings before registering.",
    confirmOf: (err) => {
      const detail = apiErrorDetail(err, "POST /api/workspaces 409");
      return detail?.confirm_required ? {
        reasons: detail.live_checkout_signals.map(
          (signal) => signal === "claude_settings_unhideable" ? detail.claude_settings_unhideable_warning ?? signal : signal
        ),
        note: detail.clone_landing ? /* @__PURE__ */ React.createElement("p", { style: { margin: "8px 0 0", fontSize: "var(--text-sm)" } }, "The clone entrance would give the board its own checkout at", " ", /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)" } }, detail.clone_landing), " instead \u2014 one repository, two checkouts.") : null
      } : null;
    },
    confirmLabel: "Register anyway",
    labels: LIVE_CHECKOUT_SIGNAL_LABEL,
    // creation is idempotent server-side — a failed attempt leaves only
    // orphans the registry never saw, so "just press it again" is honest
    failDetail: "safe to retry as-is"
  });
  const submit = () => save(async (confirm) => {
    await api("/api/workspaces", {
      mode,
      name: TidepoolRules.normalizeText(name),
      ...mode === "clone" ? { repo: TidepoolRules.normalizeText(repo) } : {},
      ...mode === "register" ? { path: TidepoolRules.normalizeText(path) } : {},
      ...notes.trim() ? { notes: notes.trim() } : {},
      ...prot ? { protected: true } : {},
      ...confirm
    });
  }, "added", TidepoolRules.normalizeText(name));
  const modeOptions = [
    { value: "clone", label: "clone a repository" },
    { value: "create", label: "create a new local checkout" },
    { value: "register", label: "register an existing path" }
  ];
  const modeHint = {
    clone: "clones into the workspaces directory \u2014 the entry stays host-independent",
    create: "creates a fresh, purely-local git checkout \u2014 nothing touches GitHub",
    register: "points at a checkout already on this host \u2014 the one mode that records a path"
  }[mode];
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "add a workspace"), /* @__PURE__ */ React.createElement(Select, { label: "Mode", options: modeOptions, value: mode, onChange: (e) => setMode(e.target.value) }), /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, modeHint), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Name",
      error: nameReason,
      value: name,
      onChange: (e) => setName(e.target.value),
      placeholder: "letters, digits, - _ . \u2014 safe as a directory and a repo name"
    }
  ), mode !== "register" && !nameReason && baseDir && /* @__PURE__ */ React.createElement("p", { "data-testid": "workspace-landing-preview", style: { margin: 0, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)" } }, mode === "clone" ? "will clone to" : "will create at", " ", landingPath(baseDir, name)), baseDir.source === "default" && " \u2014 default; TIDEPOOL_WORKSPACES_DIR is not set on this host"), mode === "clone" && /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Repository",
      value: repo,
      onChange: (e) => setRepo(e.target.value),
      placeholder: "anything git clone accepts \u2014 recorded on the entry"
    }
  ), mode === "register" && /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Path",
      value: path,
      onChange: (e) => setPath(e.target.value),
      placeholder: "an existing checkout on this host"
    }
  ), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Notes",
      value: notes,
      onChange: (e) => setNotes(e.target.value),
      placeholder: "setup hints for humans \u2014 optional"
    }
  ), /* @__PURE__ */ React.createElement(Checkbox, { label: "protected \u2014 changes here always need human approval", checked: prot, onChange: () => setProt(!prot) }), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      ok,
      busy,
      saveLabel: "Add workspace \u2014 commits to the registry",
      onSave: submit,
      onCancel: () => edit.close()
    }
  ), dialog);
}
function NewAgentForm({ authorityProfiles, providerOptions, hostSkills, hostSkillsDegraded, say, onCreated, edit }) {
  const { Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [name, setName] = React.useState("");
  const [draft, setDraft] = React.useState(() => ({ ...NEW_AGENT_DRAFT }));
  const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }));
  const { busy, save, dialog } = useAgentSave(say, async () => {
    edit.close();
    await onCreated();
  }, "POST /api/agents 409");
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const ok = !nameReason && !TidepoolRules.whyBlank(draft.description) && !!draft.authority && !!draft.provider;
  const dirty = !TidepoolRules.whyBlank(name) || agentDraftDirty(draft, NEW_AGENT_DRAFT);
  useDirtySignal(edit, true, dirty);
  const authorityCreateOptions = [
    { value: "", label: "select authority\u2026" },
    ...authorityProfiles.map((n) => ({ value: n, label: n }))
  ];
  const submit = () => save(async (confirm) => {
    const created = await api("POST /api/agents", { body: { name: TidepoolRules.normalizeText(name), ...agentBody(draft), ...confirm } });
    return created.shadows_built_in ? `${TidepoolRules.normalizeText(name)} \u2014 shadows the board's built-in agent of the same name` : void 0;
  }, "added", TidepoolRules.normalizeText(name));
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "add an agent"), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Name",
      error: nameReason,
      value: name,
      onChange: (e) => setName(e.target.value),
      placeholder: "letters, digits, - _ . \u2014 becomes agents/<name>.md, not renameable later"
    }
  ), /* @__PURE__ */ React.createElement(
    AgentFields,
    {
      draft,
      set,
      authorityOptions: authorityCreateOptions,
      providerOptions,
      hostSkills,
      hostSkillsDegraded
    }
  ), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      ok,
      busy,
      saveLabel: "Add agent \u2014 commits to the registry",
      onSave: submit,
      onCancel: () => edit.close()
    }
  ), dialog);
}
function NewProfileForm({ agentNames, say, onCreated, edit }) {
  const { Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [name, setName] = React.useState("");
  const nameReason = TidepoolRules.whyInvalidRegistryName(TidepoolRules.normalizeText(name));
  const [guidance, setGuidance] = React.useState("");
  const [assignableTo, setAssignableTo] = React.useState([]);
  const [merge, setMerge] = React.useState("");
  const [outwardCeiling, setOutwardCeiling] = React.useState("");
  const { busy, save, dialog } = useProfileSave(say, async () => {
    edit.close();
    await onCreated();
  }, "POST /api/profiles 409");
  const dirty = !TidepoolRules.whyBlank(name) || !!guidance.trim() || assignableTo.length > 0 || !!merge || !!outwardCeiling;
  useDirtySignal(edit, true, dirty);
  const submit = () => save(
    async (confirm) => {
      await api("/api/profiles", { name: TidepoolRules.normalizeText(name), guidance, assignable_to: assignableTo, merge, outward_ceiling: outwardCeiling, ...confirm });
    },
    "created",
    TidepoolRules.normalizeText(name)
  );
  return /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("span", { style: settingsCardLabel }, "add an authority profile"), /* @__PURE__ */ React.createElement(
    Input,
    {
      label: "Name",
      error: nameReason,
      value: name,
      onChange: (e) => setName(e.target.value),
      placeholder: "letters, digits, - _ . \u2014 becomes authority/<name>.yaml, not renameable later"
    }
  ), /* @__PURE__ */ React.createElement(
    ProfileFields,
    {
      agentNames,
      guidance,
      setGuidance,
      assignableTo,
      setAssignableTo,
      merge,
      setMerge,
      outwardCeiling,
      setOutwardCeiling
    }
  ), /* @__PURE__ */ React.createElement(
    EditActions,
    {
      ok: !nameReason && !!merge && !!outwardCeiling,
      busy,
      saveLabel: "Add authority profile \u2014 commits to the registry",
      onSave: submit,
      onCancel: () => edit.close()
    }
  ), dialog);
}
function SettingsScreen({ say, memoryFocus, registerLeaveGuard }) {
  const { Button, Card, NavRow, ScreenHeader } = window.TidepoolDesignSystem_8a0ead;
  const [displayLanguage, setDisplayLanguage] = React.useState("");
  const [displayLanguageOptions, setDisplayLanguageOptions] = React.useState([]);
  const [displayLanguageLoaded, setDisplayLanguageLoaded] = React.useState(false);
  const [displayLanguageFailed, setDisplayLanguageFailed] = React.useState(false);
  const loadDisplayLanguage = async () => {
    try {
      const { language, options } = await api("GET /api/settings/display-language");
      setDisplayLanguage(language);
      setDisplayLanguageOptions([...options]);
      setDisplayLanguageLoaded(true);
    } catch {
      setDisplayLanguageFailed(true);
    }
  };
  React.useEffect(() => {
    loadDisplayLanguage();
  }, []);
  const [conversationText, setConversationText] = React.useState(null);
  const [conversationTextFailed, setConversationTextFailed] = React.useState(false);
  const loadConversationText = async () => {
    try {
      setConversationText(await api("GET /api/settings/conversation-text"));
      setConversationTextFailed(false);
    } catch (_err) {
      setConversationTextFailed(true);
    }
  };
  React.useEffect(() => {
    loadConversationText();
  }, []);
  const [quietHoursStart, setQuietHoursStart] = React.useState("");
  const [quietHoursEnd, setQuietHoursEnd] = React.useState("");
  const [quietHoursTz, setQuietHoursTz] = React.useState("");
  const [quietHoursLoaded, setQuietHoursLoaded] = React.useState(false);
  const [quietHoursFailed, setQuietHoursFailed] = React.useState(false);
  const loadQuietHours = async () => {
    try {
      const { start, end, tz } = await api("GET /api/settings/quiet-hours");
      setQuietHoursStart(start);
      setQuietHoursEnd(end);
      setQuietHoursTz(tz);
      setQuietHoursLoaded(true);
    } catch {
      setQuietHoursFailed(true);
    }
  };
  React.useEffect(() => {
    loadQuietHours();
  }, []);
  const [providerPace, setProviderPace] = React.useState(null);
  const [providerPaceFailed, setProviderPaceFailed] = React.useState(false);
  const loadProviderPace = async () => {
    try {
      const [offsets, shares] = await Promise.all([api("GET /api/settings/provider-pace-offsets"), api("GET /api/settings/human-shares")]);
      setProviderPace({ ...offsets, ...shares });
      setProviderPaceFailed(false);
    } catch {
      setProviderPaceFailed(true);
    }
  };
  React.useEffect(() => {
    loadProviderPace();
  }, []);
  const [executionSettings, setExecutionSettings] = React.useState(null);
  const [executionSettingsFailed, setExecutionSettingsFailed] = React.useState(false);
  const loadExecutionSettings = async () => {
    try {
      setExecutionSettings(await api("GET /api/settings/execution"));
    } catch {
      setExecutionSettingsFailed(true);
    }
  };
  React.useEffect(() => {
    loadExecutionSettings();
  }, []);
  const [memorySettings, setMemorySettings] = React.useState(null);
  const [memorySettingsFailed, setMemorySettingsFailed] = React.useState(false);
  const loadMemorySettings = async () => {
    try {
      setMemorySettings(await api("GET /api/settings/memory"));
    } catch {
      setMemorySettingsFailed(true);
    }
  };
  React.useEffect(() => {
    loadMemorySettings();
  }, []);
  const [metaReviewSettings, setMetaReviewSettings] = React.useState(null);
  const [metaReviewStatus, setMetaReviewStatus] = React.useState(null);
  const [metaReviewFailed, setMetaReviewFailed] = React.useState(false);
  const loadMetaReviewSettings = async () => {
    try {
      const [settings, status] = await Promise.all([api("GET /api/settings/meta-review"), api("GET /api/settings/meta-review/status")]);
      setMetaReviewSettings(settings);
      setMetaReviewStatus(status);
    } catch {
      setMetaReviewFailed(true);
    }
  };
  React.useEffect(() => {
    loadMetaReviewSettings();
  }, []);
  const [haltedRefires, setHaltedRefires] = React.useState(null);
  const [haltedRefiresFailed, setHaltedRefiresFailed] = React.useState(false);
  const loadHaltedRefires = async () => {
    try {
      setHaltedRefires((await api("GET /api/settings/execution/halted-refires")).halted);
    } catch {
      setHaltedRefires(null);
      setHaltedRefiresFailed(true);
    }
  };
  React.useEffect(() => {
    loadHaltedRefires();
  }, []);
  const [responseFloors, setResponseFloors] = React.useState(null);
  const [responseFloorsFailed, setResponseFloorsFailed] = React.useState(false);
  React.useEffect(() => {
    api("GET /api/settings/response-floors").then((r) => setResponseFloors(r.floors)).catch(() => setResponseFloorsFailed(true));
  }, []);
  const [githubLoggedIn, setGithubLoggedIn] = React.useState(null);
  const [githubLoginFailed, setGithubLoginFailed] = React.useState(false);
  React.useEffect(() => {
    api("GET /api/settings/github").then(({ loggedIn }) => setGithubLoggedIn(loggedIn)).catch(() => setGithubLoginFailed(true));
  }, []);
  const [translateUsage, setTranslateUsage] = React.useState(null);
  const [translateUsageFailed, setTranslateUsageFailed] = React.useState(false);
  React.useEffect(() => {
    api("GET /api/translate/usage").then(({ records }) => setTranslateUsage(records)).catch(() => setTranslateUsageFailed(true));
  }, []);
  const [workspaces, setWorkspaces] = React.useState(null);
  const [baseDir, setBaseDir] = React.useState(null);
  const [unavailable, setUnavailable] = React.useState(false);
  const load = async () => {
    try {
      const res = await api("GET /api/workspaces");
      setWorkspaces(res.workspaces);
      setBaseDir(res.workspacesBaseDir);
    } catch {
      setUnavailable(true);
      setWorkspaces([]);
    }
  };
  React.useEffect(() => {
    load();
  }, []);
  const [labelledIssues, setLabelledIssues] = React.useState([]);
  const [agents, setAgents] = React.useState(null);
  const [authorityProfiles, setAuthorityProfiles] = React.useState([]);
  const [providerOptions, setProviderOptions] = React.useState([]);
  const [agentsUnavailable, setAgentsUnavailable] = React.useState(false);
  const [orphanTiers, setOrphanTiers] = React.useState([]);
  const loadAgents = async () => {
    try {
      const res = await api("GET /api/agents");
      setAgents(res.agents);
      setOrphanTiers(res.orphanTiers);
      setAuthorityProfiles(res.authorityProfiles);
      setProviderOptions([...res.providers]);
    } catch {
      setAgentsUnavailable(true);
      setAgents([]);
    }
  };
  React.useEffect(() => {
    loadAgents();
  }, []);
  const [profiles, setProfiles] = React.useState(null);
  const [profilesUnavailable, setProfilesUnavailable] = React.useState(false);
  const loadProfiles = async () => {
    try {
      const res = await api("GET /api/profiles");
      setProfiles(res.profiles);
    } catch {
      setProfilesUnavailable(true);
      setProfiles([]);
    }
  };
  React.useEffect(() => {
    loadProfiles();
  }, []);
  const [hostSkills, setHostSkills] = React.useState([]);
  const [hostSkillsDegraded, setHostSkillsDegraded] = React.useState(false);
  const loadSkills = async () => {
    try {
      const res = await api("GET /api/skills");
      setHostSkills(res.skills);
      setHostSkillsDegraded(res.degraded);
    } catch {
      setHostSkills([]);
      setHostSkillsDegraded(true);
    }
  };
  React.useEffect(() => {
    loadSkills();
  }, []);
  const refreshAfterProfile = async () => {
    await loadProfiles();
    await loadAgents();
  };
  const agentNames = (agents ?? []).map((a) => a.name);
  const workspaceNames = (workspaces ?? []).map((w) => w.name);
  const agentIcons = {};
  (agents ?? []).forEach((a) => {
    if (a.icon) agentIcons[a.name] = a.icon;
  });
  const [stack, setStack] = React.useState(memoryFocus === null ? [] : ["board"]);
  const [editing, setEditing] = React.useState(null);
  const [dirty, setDirty] = React.useState(false);
  const [pending, setPending] = React.useState(null);
  const unsaved = React.useRef(false);
  unsaved.current = editing !== null && dirty;
  const guard = (move) => {
    if (unsaved.current) {
      setPending({ move });
      return true;
    }
    move();
    return false;
  };
  const closeEdit = () => {
    setEditing(null);
    setDirty(false);
  };
  const edit = {
    isOpen: (id) => editing === id,
    // `prime` fills the card's draft from the record. It runs with the open,
    // not before it, so a parked open (another card holds unsaved work) primes
    // only once the human has answered the discard dialog.
    open: (id, prime) => guard(() => {
      if (prime) prime();
      setEditing(id);
      setDirty(false);
    }),
    // `close` is the deliberate discard behind Cancel and the exit after a
    // successful save; `requestClose` is for a control that merely folds the
    // card away (the Add toggle), which must not drop a draft silently
    close: closeEdit,
    requestClose: () => guard(closeEdit),
    setDirty
  };
  const go = (next) => guard(() => {
    setStack(next);
    closeEdit();
  });
  const boardLoaded = (displayLanguageLoaded || displayLanguageFailed) && (!!conversationText || conversationTextFailed) && (quietHoursLoaded || quietHoursFailed) && (!!providerPace || providerPaceFailed) && (!!executionSettings || executionSettingsFailed) && (!!memorySettings || memorySettingsFailed) && (!!metaReviewSettings || metaReviewFailed) && (!!haltedRefires || haltedRefiresFailed) && (!!responseFloors || responseFloorsFailed);
  React.useEffect(() => {
    registerLeaveGuard((move) => guard(move));
    return () => registerLeaveGuard(null);
  }, []);
  const SECTIONS = {
    workspaces: {
      title: "Workspaces",
      singular: "workspace",
      note: "where tasks run",
      items: workspaces,
      unavailable,
      footnote: "edits commit to the registry",
      indexSummary: (items) => `${items.length} \xB7 ${items.filter((w) => w.protected).length} protected`,
      rowIdentity: (w) => ({ label: w.name }),
      rowSummary: (w) => w.repo || w.path || "\u2014",
      record: (rec) => /* @__PURE__ */ React.createElement(WorkspaceRecord, { ws: rec, baseDir, say, onChanged: load, edit }),
      createForm: () => /* @__PURE__ */ React.createElement(NewWorkspaceForm, { baseDir, say, onCreated: load, edit }),
      reload: load,
      deleteNote: "removes the registry entry only \u2014 the checkout on this host is left where it is",
      deleteLead: "This workspace is being removed from the registry. The checkout on the host is left untouched \u2014 the board just stops knowing about it.",
      // ADR 0087 決定4: 残る checkout の場所は応答が運ぶ(WebUI が組み立てない)
      remove: async (confirm, name) => {
        const { checkout, labelled_issues = [] } = await api("DELETE /api/workspaces/:name", { params: { name }, body: confirm });
        setLabelledIssues(labelled_issues);
        return `checkout remains at ${checkout}`;
      },
      // ADR 0421 決定1: 削除は名前に残る完了 task の着地を終える —— 何を手放すかを、PR が GitHub に残ることと一緒に名指す
      deleteConfirmNote: (err) => {
        const ends = apiErrorDetail(err, "DELETE /api/workspaces/:name 409")?.landing_ends ?? [];
        return ends.length === 0 ? null : /* @__PURE__ */ React.createElement("div", { style: { margin: "8px 0 0", fontSize: "var(--text-sm)" } }, /* @__PURE__ */ React.createElement("p", { style: { margin: "0 0 4px" } }, "Deleting ends the landing of these completed tasks \u2014 the board will not push to, merge or close their PRs:"), /* @__PURE__ */ React.createElement("ul", { style: { margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 } }, ends.map((task) => /* @__PURE__ */ React.createElement("li", { key: task.id }, task.title, " ", /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)" } }, task.id.slice(0, 8)), task.pr_number !== null && ` \u2014 PR #${task.pr_number} stays on GitHub as it is`, task.pr_head_lacks_unpushed_content && "; its head lacks work the board had not pushed yet"))));
      }
    },
    agents: {
      title: "Agents",
      singular: "agent",
      note: "who does the work",
      items: agents,
      unavailable: agentsUnavailable,
      footnote: "edits commit to agents/<name>.md in the registry",
      indexSummary: (items) => `${items.length} agents`,
      rowIdentity: (a) => ({ agentName: a.name, agentIcon: a.icon ?? "" }),
      // the built-in / shadows built-in mark (ADR 0117 決定2) — server-derived
      // (GET /api/agents), never decided here: the display only mirrors which
      // fugu the machine resolves. A built-in has no registry profile to show.
      rowSummary: (a) => a.builtin ? "built-in" : a.shadowsBuiltIn ? `${a.authority} \xB7 shadows built-in` : a.authority,
      record: (rec) => /* @__PURE__ */ React.createElement(
        AgentRecord,
        {
          agent: rec,
          authorityProfiles,
          providerOptions,
          hostSkills,
          hostSkillsDegraded,
          say,
          onChanged: loadAgents,
          edit
        }
      ),
      createForm: () => /* @__PURE__ */ React.createElement(
        NewAgentForm,
        {
          authorityProfiles,
          providerOptions,
          hostSkills,
          hostSkillsDegraded,
          say,
          onCreated: loadAgents,
          edit
        }
      ),
      reload: loadAgents,
      deleteNote: "removes agents/<name>.md from the registry \u2014 past tasks still read the body at their own commit",
      deleteLead: "This agent is being removed from the registry. Its definition stays in git history, but the board stops offering it."
    },
    profiles: {
      title: "Authority Profiles",
      singular: "authority profile",
      note: "what the work is allowed to do",
      items: profiles,
      unavailable: profilesUnavailable,
      footnote: "edits commit to authority/<name>.yaml in the registry",
      indexSummary: (items) => `${items.length} profiles`,
      rowIdentity: (p) => ({ label: p.name }),
      rowSummary: (p) => (p.assignable_to ?? []).join(", ") || "\u2014",
      record: (rec) => /* @__PURE__ */ React.createElement(
        ProfileRecord,
        {
          profile: rec,
          agentNames,
          agentIcons,
          say,
          onChanged: refreshAfterProfile,
          edit
        }
      ),
      createForm: () => /* @__PURE__ */ React.createElement(
        NewProfileForm,
        {
          agentNames,
          say,
          onCreated: refreshAfterProfile,
          edit
        }
      ),
      reload: refreshAfterProfile,
      deleteNote: "removes authority/<name>.yaml from the registry \u2014 an agent still pointing at it blocks the delete",
      deleteLead: "This authority profile is being removed from the registry. Its file stays in git history, but no agent can be pointed at it again."
    }
  };
  const sectionSummary = (s, count = (items) => `${items.length} registered`) => s.unavailable ? "no registry configured" : s.items === null ? "loading\u2026" : count(s.items);
  const sectionKey = stack[0];
  const recordName = stack[1];
  const sec = SECTIONS[sectionKey];
  const addId = `new:${sectionKey}`;
  const adding = editing === addId;
  let body;
  if (stack.length === 0) {
    const floors = responseFloors?.length ?? 0;
    const halted = haltedRefires?.length ?? 0;
    const boardFlags = [
      displayLanguageFailed ? displayLanguageUnavailable : null,
      conversationTextFailed ? conversationTextUnavailable : null,
      quietHoursFailed ? quietHoursUnavailable : null,
      providerPaceFailed ? providerPaceUnavailable : null,
      executionSettingsFailed ? executionSettingsUnavailable : null,
      haltedRefiresFailed ? haltedRefiresUnavailable : halted > 0 ? `${halted} halted refire${halted === 1 ? "" : "s"}` : null,
      responseFloorsFailed ? cutReadsUnavailable : floors > 0 ? `${floors} read${floors === 1 ? "" : "s"} cut` : null,
      memorySettingsFailed ? memorySettingsUnavailable : null,
      metaReviewFailed ? metaReviewUnavailable : null,
      githubLoginFailed ? githubLoginUnavailable : null,
      translateUsageFailed ? translationSpendUnavailable : null
    ].filter((part) => part !== null);
    const rows = [
      {
        key: "board",
        label: "Board",
        summary: boardFlags.length > 0 ? boardFlags.join(" \xB7 ") : displayLanguageLoaded && quietHoursLoaded ? `${displayLanguage} \xB7 ${quietHoursStart}\u2013${quietHoursEnd}` : "loading\u2026",
        alert: boardFlags.length > 0
      },
      ...Object.keys(SECTIONS).map((key) => {
        const s = SECTIONS[key];
        return { key, label: s.title, summary: sectionSummary(s, s.indexSummary), alert: s.unavailable };
      })
    ];
    body = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", null, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Settings"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: 0 } }, "the board's preferences, and the registry it works from")), /* @__PURE__ */ React.createElement(Card, { padding: "0", style: { overflow: "hidden" } }, rows.map((r, i) => /* @__PURE__ */ React.createElement(
      NavRow,
      {
        key: r.key,
        label: r.label,
        summary: r.summary,
        testId: `settings-section-${r.key}`,
        summaryTone: r.alert ? "alert" : "muted",
        divider: i > 0,
        first: i === 0,
        last: i === rows.length - 1,
        onClick: () => go([r.key])
      }
    ))));
  } else if (sectionKey === "board") {
    body = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(ScreenHeader, { title: "Board", backLabel: "Settings", meta: "board-wide preferences, and the board's state", onBack: () => go([]) }), displayLanguageFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "display language", says: displayLanguageUnavailable }) : displayLanguageLoaded && /* @__PURE__ */ React.createElement(
      DisplayLanguageCard,
      {
        language: displayLanguage,
        options: displayLanguageOptions,
        say,
        onSaved: loadDisplayLanguage,
        edit
      }
    ), conversationTextFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "conversation text", says: conversationTextUnavailable }) : conversationText && /* @__PURE__ */ React.createElement(ConversationTextCard, { setting: conversationText.setting, say, onSaved: loadConversationText, edit }), quietHoursFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "quiet hours", says: quietHoursUnavailable }) : quietHoursLoaded && /* @__PURE__ */ React.createElement(
      QuietHoursCard,
      {
        start: quietHoursStart,
        end: quietHoursEnd,
        tz: quietHoursTz,
        say,
        onSaved: loadQuietHours,
        edit
      }
    ), !providerPace ? providerPaceFailed && /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "provider pace", says: providerPaceUnavailable }) : /* @__PURE__ */ React.createElement(
      PaceCard,
      {
        offsets: providerPace.offsets,
        shares: providerPace.shares,
        quietHours: quietHoursLoaded ? { start: quietHoursStart, end: quietHoursEnd } : null,
        say,
        onSaved: loadProviderPace,
        edit
      }
    ), executionSettingsFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "execution settings", says: executionSettingsUnavailable }) : executionSettings && /* @__PURE__ */ React.createElement(ExecutionDefaultsCard, { settings: executionSettings, say, onSaved: loadExecutionSettings, edit }), (haltedRefires || haltedRefiresFailed) && /* @__PURE__ */ React.createElement(HaltedRefiresCard, { rows: haltedRefires, say, onChanged: loadHaltedRefires }), (responseFloors || responseFloorsFailed) && /* @__PURE__ */ React.createElement(ResponseFloorsCard, { rows: responseFloors }), !executionSettingsFailed && executionSettings && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
      TiersCard,
      {
        settings: executionSettings,
        say,
        edit,
        onSaved: async () => {
          await Promise.all([loadExecutionSettings(), loadAgents()]);
        }
      }
    ), agents && !agentsUnavailable && /* @__PURE__ */ React.createElement(
      AgentTiersCard,
      {
        settings: executionSettings,
        agents,
        orphans: orphanTiers,
        say,
        edit,
        onSaved: async () => {
          await Promise.all([loadExecutionSettings(), loadAgents()]);
        }
      }
    ), /* @__PURE__ */ React.createElement(ExecutionTableCard, { settings: executionSettings, say, onSaved: loadExecutionSettings, edit })), memorySettingsFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "memory", says: memorySettingsUnavailable }) : memorySettings && /* @__PURE__ */ React.createElement(MemorySettingsCard, { settings: memorySettings, say, onSaved: loadMemorySettings, edit }), (displayLanguageLoaded || displayLanguageFailed) && // the focus waits for every card above: one that loads later would push the entry back out of view.
    // An unreadable display language reads as English: no translation, no original field — never '', which
    // is not 'English' and would translate every entry (issue #1686)
    /* @__PURE__ */ React.createElement(
      MemoryEntriesCard,
      {
        workspaceNames,
        agentNames,
        language: displayLanguageFailed ? "English" : displayLanguage,
        say,
        edit,
        focus: boardLoaded ? memoryFocus : null
      }
    ), metaReviewFailed ? /* @__PURE__ */ React.createElement(UnavailableSettingsCard, { title: "meta-review", says: metaReviewUnavailable }) : metaReviewSettings && metaReviewStatus && /* @__PURE__ */ React.createElement(MetaReviewSettingsCard, { settings: metaReviewSettings, status: metaReviewStatus, say, onSaved: loadMetaReviewSettings, edit }), !boardLoaded && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "loading\u2026"), /* @__PURE__ */ React.createElement("p", { style: settingsFootnote }, "applies to every task the board picks up"), (githubLoggedIn !== null || githubLoginFailed || translateUsage !== null || translateUsageFailed) && /* @__PURE__ */ React.createElement("p", { style: settingsCardLabel }, "board state"), (githubLoggedIn !== null || githubLoginFailed) && /* @__PURE__ */ React.createElement(GitHubLoginCard, { loggedIn: githubLoggedIn }), (translateUsage !== null || translateUsageFailed) && /* @__PURE__ */ React.createElement(TranslateUsageCard, { records: translateUsage }));
  } else if (!sec) {
    body = /* @__PURE__ */ React.createElement(ScreenHeader, { title: "Settings", backLabel: "Settings", onBack: () => go([]) });
  } else if (recordName === void 0) {
    body = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(ScreenHeader, { title: sec.title, backLabel: "Settings", meta: sectionSummary(sec), onBack: () => go([]) }, !sec.unavailable && sec.items && /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "sm", onClick: () => adding ? edit.requestClose() : edit.open(addId) }, adding ? "Close" : "Add")), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: 0 } }, sec.note), sec.unavailable && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "no registry configured on this board \u2014 ", sec.title.toLowerCase(), " need one"), adding && sec.createForm(), !sec.unavailable && sec.items === null && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "loading\u2026"), !sec.unavailable && sec.items && sec.items.length === 0 && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "none registered yet \u2014 Add is above"), !sec.unavailable && sec.items && sec.items.length > 0 && /* @__PURE__ */ React.createElement(Card, { padding: "0", style: { overflow: "hidden" } }, sec.items.map((it, i) => /* @__PURE__ */ React.createElement(
      NavRow,
      {
        key: it.name,
        ...sec.rowIdentity(it),
        summary: sec.rowSummary(it),
        testId: `settings-record-${sectionKey}-${it.name}`,
        divider: i > 0,
        first: i === 0,
        last: i === sec.items.length - 1,
        onClick: () => go([sectionKey, it.name])
      }
    ))), /* @__PURE__ */ React.createElement("p", { style: settingsFootnote }, sec.footnote));
  } else {
    const items = sec.items ?? [];
    const idx = items.findIndex((x) => x.name === recordName);
    const rec = idx === -1 ? null : items[idx];
    body = /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
      ScreenHeader,
      {
        title: recordName,
        backLabel: sec.title,
        meta: rec ? `${sec.singular} \xB7 ${idx + 1} of ${items.length}` : sec.singular,
        onBack: () => go([sectionKey])
      }
    ), !rec && sec.items === null && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "loading\u2026"), !rec && sec.items !== null && /* @__PURE__ */ React.createElement(Card, { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "no longer in the registry \u2014 it may have been removed outside the board"), rec && sec.record(rec), rec && editing === null && !rec.builtin && /* @__PURE__ */ React.createElement(
      DeleteRecord,
      {
        section: sec,
        sectionKey,
        name: recordName,
        say,
        onDeleted: async () => {
          await sec.reload();
          go([sectionKey]);
        }
      }
    ), /* @__PURE__ */ React.createElement("p", { style: settingsFootnote }, sec.footnote));
  }
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px", display: "flex", flexDirection: "column", gap: 14 } }, body, /* @__PURE__ */ React.createElement(
    PortalDialog,
    {
      open: labelledIssues.length > 0,
      title: "The board's labels may still be on these issues",
      footer: /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: () => setLabelledIssues([]) }, "Close")
    },
    /* @__PURE__ */ React.createElement("p", { style: { margin: "0 0 8px", fontSize: "var(--text-sm)" } }, "The workspace is deleted, so the board no longer takes its state labels off. Remove them by hand on GitHub where they are still on:"),
    /* @__PURE__ */ React.createElement("ul", { style: { margin: 0, paddingLeft: 18, fontSize: "var(--text-sm)" } }, labelledIssues.map((issue) => `${issue.issue_repo}#${issue.number}`).map((name) => /* @__PURE__ */ React.createElement("li", { key: name }, name)))
  ), /* @__PURE__ */ React.createElement(
    PortalDialog,
    {
      open: !!pending,
      title: "Discard unsaved changes?",
      onClose: () => setPending(null),
      footer: /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: () => setPending(null) }, "Keep editing"), /* @__PURE__ */ React.createElement(Button, { variant: "danger", onClick: () => {
        const p = pending;
        setPending(null);
        closeEdit();
        p.move();
      } }, "Discard"))
    },
    /* @__PURE__ */ React.createElement("p", { style: { margin: 0, fontSize: "var(--text-sm)" } }, "The card you're editing has changes that were never saved. Leaving now drops them.")
  ));
}

// webui/app.tsx
const WASH_MS = 1250;
const tabs = [
  { key: "triage", label: "Triage", icon: "sunrise" },
  { key: "board", label: "Board", icon: "columns-3" },
  { key: "queue", label: "Queue", icon: "list-ordered" },
  { key: "register", label: "Register", icon: "plus" },
  { key: "settings", label: "Settings", icon: "settings" }
];
const SETTLED_BY_OBSERVATION_COPY = {
  pr_merged: "board merged \xB7 no answer recorded",
  pr_merge_observed: "observed \xB7 PR merged",
  pr_close_observed: "observed \xB7 PR closed",
  auto_merge_requeued: "observed \xB7 the reason to ask went away, so the PR went back to the auto-merge queue",
  pr_promotion_observed: "observed \xB7 PR promoted",
  landing_failure_over: "observed \xB7 the PR no longer fails, or the board no longer handles it",
  landing_failure_replaced: "observed \xB7 replaced by a newer question about this landing",
  closed_pr_nothing_left: "observed \xB7 no work is left to decide on",
  root_pr_merged_observed: "observed \xB7 the PR was merged",
  conflict_settled_outside_observed: "observed \xB7 conflict settled outside the board",
  task_branch_lost_observed: "observed \xB7 task branch lost",
  pair_retired_observed: "observed \xB7 this branch no longer waits for this content",
  workspace_deleted_observed: "observed \xB7 workspace registration deleted",
  quarantine_released: "observed \xB7 quarantine lifted",
  quarantine_replaced: "observed \xB7 replaced by a containment breach question",
  routing_proposal_stale: "observed \xB7 routing proposal stale",
  memory_proposal_stale: "observed \xB7 memory proposal stale"
};
const LANDING_STATE_COPY = {
  auto_merge_queue: "landing \xB7 auto-merge queue",
  merge_question: "landing \xB7 merge question",
  merged: "landing \xB7 merged by the board",
  merge_observed: "landing \xB7 merged outside",
  close_observed: "landing \xB7 PR closed",
  withdrawn: "landing \xB7 withdrawn from auto-merge",
  landed: "landing \xB7 landed",
  branch_lost: "landing \xB7 ended \u2014 the task branch was lost",
  // ADR 0421 決定2: PR を持つ task は、行の写しが PR が残ることを足す
  workspace_deleted: "landing \xB7 ended \u2014 the workspace registration was deleted",
  dropped: "landing \xB7 dropped by a human \u2014 its branch and any PR were left as they are"
};
const shortId = (id) => id.slice(0, 8);
const ALLOTMENT_COPY = {
  memory: "memory",
  pids: "process count",
  disk: "disk space",
  inodes: "file count",
  transcript: "transcript size",
  stderr: "stderr size",
  hook_ledger: "hook ledger size",
  subagent_ledger: "subagent ledger size",
  tip: "copied work size"
};
const stoppedResourceText = (waited) => {
  switch (waited.quarantine) {
    case "workspace":
      return `workspace ${waited.workspace} is stopped`;
    case "agent":
      return `agent ${waited.agent} is stopped`;
    case "workspaceContainment":
      return `${waited.harness} is stopped in workspace ${waited.workspace}`;
    case "skillInjection":
      return `agent ${waited.agent} is stopped in workspace ${waited.workspace} (missing skills)`;
    case "workspaceDeclaration":
      return `agent ${waited.agent} is stopped in workspace ${waited.workspace} (invalid registry entry)`;
    case "workerAllotment":
      return `its session reached the board's limit on ${ALLOTMENT_COPY[waited.resource]}`;
    case "ghVersion":
      return "the board's gh is not the pinned version";
    case "proxiedServer":
      return `MCP server ${waited.server} cannot be used`;
  }
};
const UNREAD_USAGE_COPY = {
  unauthorized: "refuses the board's credentials",
  unobservable: "usage cannot be read",
  absent: "has no credentials on this board"
};
const providerWaitText = (provider, reason) => {
  switch (reason.kind) {
    case "usage":
      return `${provider} ${UNREAD_USAGE_COPY[reason.status]}`;
    case "window":
      return `${provider} opens ${usageTime(reason.opens_at)}`;
    case "no_tier_row":
      return `${provider} has no row for tier ${reason.tier}`;
    case "undeclared":
      return `${provider} is not a provider of its agent`;
    case "question":
      return stoppedProviderText(provider, reason);
  }
};
const stoppedProviderText = (provider, reason) => {
  switch (reason.quarantine) {
    case "providerAuth":
      return `${provider} authentication is unavailable`;
    case "harnessContainment":
      return `${provider} is stopped: ${reason.harness} containment is not established`;
    case "harnessContainmentUnobservable":
      return `${provider} is stopped: the ${reason.harness} containment check got no answer`;
    case "workerMcpReachability":
      return `${provider} is stopped: ${reason.harness} workers cannot reach the board`;
    case "workspaceContainment":
      return `${provider} is stopped: ${reason.harness} cannot be contained in workspace ${reason.workspace}`;
    case "tableRow":
    case "interviewTarget":
      return `${provider} refused ${reason.model}`;
    case "tableRowEffort":
    case "interviewTargetEffort":
      return `${provider} cannot run ${reason.model} at ${reason.effort === null ? "no effort" : `effort ${reason.effort}`}`;
  }
};
const providerQuestionNote = (reason) => reason.quarantine === "harnessContainmentUnobservable" ? ` (question ${shortId(reason.question_id)})` : ` ${needsAnswer(reason.question_id)}`;
const waitedExecutionText = ({ any_of }) => any_of.map(({ provider, all_of }) => all_of.map((reason) => providerWaitText(provider, reason) + (reason.kind === "question" ? providerQuestionNote(reason) : "")).join(" and ")).join(", or ");
const waitedExecutionDetail = ({ any_of }, chip) => /* @__PURE__ */ React.createElement(React.Fragment, null, any_of.length > 1 ? "Runs once any one of these is over: " : "Runs once this is over: ", any_of.map(({ provider, all_of }, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: i }, i > 0 && ", or ", all_of.map((reason, j) => /* @__PURE__ */ React.createElement(React.Fragment, { key: j }, j > 0 && " and ", providerWaitText(provider, reason), reason.kind === "question" && /* @__PURE__ */ React.createElement(React.Fragment, null, " ", chip(reason.question_id)))))), ".");
const needsAnswer = (questionId) => `(question ${shortId(questionId)} needs an answer)`;
const waitedRootText = (waited) => {
  switch (waited.reason) {
    case "pr_closed":
      return "PR closed";
    case "landing_dropped":
      return "root dropped";
    case "overlap_landing":
      return `overlaps #${waited.pr_number} (landing first)`;
    case "overlap_resolver":
      return `overlaps resolver ${shortId(waited.task_id)} (goes first)`;
  }
};
const waitedRootDetail = (waited, root) => {
  switch (waited.reason) {
    case "pr_closed":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Will not run: PR #", waited.pr_number, " of ", root, " was closed outside the board. Answer the question about the work left under that PR: \u201Ccontinue in a new PR\u201D lets this task run, and \u201Cdrop this work\u201D cancels it with the rest. To stop only this task, cancel it.");
    case "landing_dropped":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Will not run: ", root, " was dropped with ", waited.pr_number === null ? "the branch it pushed" : `PR #${waited.pr_number}`, " left as it was. Answer the question about the work that appeared under it: the answer to continue lets this task run, and \u201Cdrop this work\u201D cancels it with the rest. To stop only this task, cancel it.");
    case "overlap_landing":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for PR #", waited.pr_number, " of ", root, ": it changes some of the same files and lands first.");
    case "overlap_resolver":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for ", root, ": it resolves a conflict over some of the same files and goes first.");
  }
};
const WAITED_WORK_COPY = {
  below: "work",
  dependency: "dependency work"
};
const waitedWorkText = ({ reason, task_id, question_id }) => {
  const work = WAITED_WORK_COPY[reason] + (task_id ? ` of ${shortId(task_id)}` : "");
  return question_id ? `delivery of ${work} stopped ${needsAnswer(question_id)}` : `${work} not delivered yet`;
};
const waitedWorkDetail = ({ reason, task_id, question_id }, chip, questionShown) => {
  const work = /* @__PURE__ */ React.createElement(React.Fragment, null, WAITED_WORK_COPY[reason], task_id && /* @__PURE__ */ React.createElement(React.Fragment, null, " of ", chip(task_id)));
  if (!question_id) return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for ", work, ", which the board has yet to bring to the branch this task starts from.");
  return questionShown ? /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for ", work, ", whose delivery stopped with it.") : /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for ", work, ", which the board failed to deliver. Answer ", chip(question_id), " to go on.");
};
const PROTECTED_BRANCH_WAIT_COPY = {
  failure: "whose CI is red",
  cancelled: "whose CI was cancelled",
  unreported: "whose CI has not reported"
};
const LANDING_CONFLICT_COPY = "conflicts with the protected branch \u2014 answer merge and the board resolves it, then answer merge again once CI is green";
const CI_REPAIR_WAIT_COPY = "waits for its CI repair";
const CONTENT_LEFT_BEHIND_COPY = "some finished work is missing from what would merge";
const QUEUE_WAIT_COPY = {
  ci: "waits for its CI to pass",
  landing_gate: "waits for attached children or objections to settle",
  ci_repair: CI_REPAIR_WAIT_COPY,
  ci_rerun: "waits for the CI jobs the board re-ran",
  catch_up: "waits for the board to merge the protected branch in and re-run its CI",
  retest_turn: "waits for another PR that is re-running its CI first",
  protected_branch_ci: "waits for the protected branch's CI",
  conflict: "waits for a merge conflict to be resolved",
  question: "waits for your answer to an open question",
  content_left_behind: CONTENT_LEFT_BEHIND_COPY
};
const QUEUE_FAILURE_COPY = {
  pr_unreadable: "the board cannot read the PR from GitHub",
  head_uncomparable: "the board cannot compare the head it pushed with the finished work",
  step_failed: "the board hit an error while handling the PR, and tries again every minute"
};
const queueReasonText = (reason) => "waiting" in reason ? QUEUE_WAIT_COPY[reason.waiting] : `failing: ${QUEUE_FAILURE_COPY[reason.failing]}`;
const landingWaitText = ({ ci_repair, ci_protected_branch_wait: wait, content_left_behind, queue_reason, remote }) => [
  ci_repair && CI_REPAIR_WAIT_COPY,
  wait && `waits for the protected branch, ${PROTECTED_BRANCH_WAIT_COPY[wait.result]}`,
  content_left_behind && CONTENT_LEFT_BEHIND_COPY,
  queue_reason && queueReasonText(queue_reason),
  remote && `waits for the remote, which has not let the landing through since ${usageTime(remote.since)}: ${remote.cause.split("\n")[0]}`
].filter(Boolean).join(" \xB7 ");
const waitedDependencyText = (waited) => {
  const from = waited.inherited_from;
  return from ? `${waitedIssueText(waited)} via ${from.repo}#${from.number}` : waitedIssueText(waited);
};
const waitedIssueText = (waited) => {
  if (waited.reason === "unreadable") return `${waited.count} ${waited.count === 1 ? "issue" : "issues"} the board cannot read`;
  const { repo, number, task } = waited;
  if (!task) return `${repo}#${number} (no task on the board)`;
  if (task.status !== "done") return `${repo}#${number} (${task.status})`;
  const landing = task.landing_state ? LANDING_STATE_COPY[task.landing_state] : task.yet_to_land ? "waiting to land" : "nothing left to land";
  return `${repo}#${number} (done \xB7 ${landing}${task.yet_to_land ? "" : ", issue still open"})`;
};
const waitedServerText = (waited) => {
  switch (waited.reason) {
    case "not_configured":
      return `MCP server ${waited.server} is not set up on this board`;
    case "in_use":
      return `MCP server ${waited.server} is in use by ${shortId(waited.task_id)}`;
  }
};
const waitedServerDetail = (waited, chip) => {
  switch (waited.reason) {
    case "not_configured":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for MCP server ", waited.server, ": this board has no URL for it, or not the host relay's secret. Set it up on the machine the board runs on.");
    case "in_use":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for ", chip(waited.task_id), ": it is using MCP server ", waited.server, ", which takes one task at a time.");
  }
};
const WAITED_REMOTE_COPY = {
  issue_read: {
    text: () => "GitHub cannot be read",
    detail: (repo) => `Waits for GitHub: the board has failed to read the issues of ${repo}`,
    retry: ", and tries again every minute."
  },
  workspace_fetch: {
    text: (repo) => `the workspace cannot be fetched from ${repo}`,
    detail: (repo) => `Waits for the workspace's remote: the board has failed to fetch from ${repo}`,
    retry: ". It checks the remote every minute and fetches again once it answers; when the remote answers but the fetch still fails, the next fetch is ten minutes later."
  }
};
const waitedForText = (waited) => {
  switch (waited.kind) {
    case "question":
      return `${stoppedResourceText(waited)} ${needsAnswer(waited.question_id)}`;
    case "execution":
      return waitedExecutionText(waited);
    case "mcp_server":
      return waitedServerText(waited);
    case "remote":
      return `${WAITED_REMOTE_COPY[waited.reason].text(waited.repo)} since ${usageTime(waited.since)}: ${waited.cause.split("\n")[0]}${waited.question_id ? ` (question ${shortId(waited.question_id)})` : ""}`;
    case "root":
      return waitedRootText(waited);
    case "undelivered":
      return waitedWorkText(waited);
    case "issue":
      return waitedDependencyText(waited);
  }
};
const waitingOnText = (waiting) => waiting?.map((waited, i) => {
  const text = waitedForText(waited);
  if (waited.kind === "execution" && waited.any_of.length > 1 && waiting.length > 1) return `(${text})`;
  return waited.kind === "issue" && waiting[i - 1]?.kind !== "issue" ? `waits for ${text}` : text;
}).join(", ");
const stoppedBy = (waited, questionId) => waited.kind === "undelivered" && questionId !== null && waited.question_id === questionId;
const waitedForDetail = (waiting, i, chip) => {
  const waited = waiting[i];
  switch (waited.kind) {
    case "question":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for an answer to ", chip(waited.question_id), ": ", stoppedResourceText(waited), ".");
    case "execution":
      return waitedExecutionDetail(waited, chip);
    case "mcp_server":
      return waitedServerDetail(waited, chip);
    case "remote":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, WAITED_REMOTE_COPY[waited.reason].detail(waited.repo), " since ", usageTime(waited.since), WAITED_REMOTE_COPY[waited.reason].retry, " Latest failure: ", waited.cause, waited.question_id && /* @__PURE__ */ React.createElement(React.Fragment, null, " ", chip(waited.question_id)));
    case "root":
      return waitedRootDetail(waited, chip(waited.task_id));
    case "undelivered":
      return waitedWorkDetail(waited, chip, waiting.slice(0, i).some((earlier) => stoppedBy(earlier, waited.question_id)));
    case "issue":
      return /* @__PURE__ */ React.createElement(React.Fragment, null, "waits for ", waitedDependencyText(waited), waited.reason === "open" && waited.task && /* @__PURE__ */ React.createElement(React.Fragment, null, " ", chip(waited.task.id)), waited.inherited_from && /* @__PURE__ */ React.createElement(React.Fragment, null, " above: ", chip(waited.inherited_from.id)));
  }
};
const DELIVERY_STOP_DETAIL_COPY = (question) => /* @__PURE__ */ React.createElement(React.Fragment, null, "Waits for work the board stopped delivering to this branch. Answer ", question, " to retry or discard that work.");
class ApiError extends Error {
  status;
  detail;
  constructor(message, status, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}
function apiErrorDetail(err, key) {
  return err instanceof ApiError && err.status === Number(key.split(" ")[2]) ? err.detail : null;
}
async function api(pathOrKey, bodyOrOpts, method = "POST") {
  let [verb, path, body] = [method, pathOrKey, bodyOrOpts];
  if (!pathOrKey.startsWith("/")) {
    const { params = {}, query, body: optsBody } = bodyOrOpts ?? {};
    [verb, path] = pathOrKey.split(" ");
    path = path.replace(/:(\w+)/g, (_, name) => encodeURIComponent(params[name]));
    if (query) path += `?${new URLSearchParams(query)}`;
    body = optsBody;
  }
  const res = await fetch(path, {
    method: verb,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const message = typeof err === "object" && err !== null && "error" in err && typeof err.error === "string" ? err.error : res.statusText;
    throw new ApiError(message, res.status, err);
  }
  return res.json();
}
const MAX_CONCURRENT_TRANSLATIONS = 2;
let translationsInFlight = 0;
const translationQueue = [];
function paceTranslation(run) {
  return new Promise((resolve, reject) => {
    const dispatch = () => {
      translationsInFlight += 1;
      run().then(resolve, reject).finally(() => {
        translationsInFlight -= 1;
        const next = translationQueue.shift();
        if (next) next();
      });
    };
    if (translationsInFlight < MAX_CONCURRENT_TRANSLATIONS) dispatch();
    else translationQueue.push(dispatch);
  });
}
const translateTarget = (target) => paceTranslation(() => api("POST /api/translate", { body: target }));
function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return void 0;
  return navigator.serviceWorker.register("/sw.js");
}
async function subscribeToPush(registration) {
  const { publicKey } = await api("GET /api/push/vapid-public-key");
  if (!publicKey || !registration) return null;
  const existing = await registration.pushManager.getSubscription();
  const subscription = existing ?? await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(publicKey)
  });
  await api("/api/push/subscribe", subscription.toJSON());
  return subscription;
}
const RECENT_FRONTS = /* @__PURE__ */ new Set();
function markFront(id) {
  RECENT_FRONTS.add(id);
  setTimeout(() => RECENT_FRONTS.delete(id), 4e3);
}
function liveTitle(t) {
  if (t.issue_live_state === "stale") return `${t.title} (out of sync)`;
  if (t.issue_live_state === "unavailable") return `${t.title} (unavailable)`;
  if (t.issue_live_state === "unreadable") return `${t.issue_reference ?? t.title} (not read)`;
  return t.title;
}
async function stillOpenQuestion(answered, id) {
  return answered.status === "todo" ? api("GET /api/tasks/:id", { params: { id } }) : void 0;
}
const TP_DROP_OPTION = "drop this work";
function toQuestionCardShape(q, icons) {
  const registrant = q.registrant;
  const isBoard = registrant === "tidepool";
  const moved = q.moved ?? [];
  const movedNote = moved.map((m) => `#${m.id} moved \u2192 #${m.tail_id} at ${m.path} (${m.scope ?? "whole board"})`).join("\n");
  const candidateId = q.question_proposal?.kind === "memory" ? q.question_proposal.candidate_id : void 0;
  return {
    // 付帯子の提案 question は親を塞がない — 塞ぐ親は盤面の `blocking` が答える(issue #935)
    id: q.id,
    blocking: q.blocking,
    conversationId: q.conversation_id,
    agent: registrant,
    agentIcon: isBoard ? void 0 : icons[registrant],
    board: isBoard,
    // 面接室の Quarantine に表示のたびに添える RCA を倒す選択肢(ADR 0385 決定5): 説明は本文の後に、選択肢は1つめの項目の末尾に、
    // 捨てられる done の work はその脇に —— 保存された選択肢には無い
    context: q.room_rca_choice ? `${q.purpose}

${q.room_rca_choice.description}` : q.purpose,
    // ADR 0456 決定1・2: 人間にだけ見せる Interview の文は purpose に無く、盤面の注釈から英語の固定の文で示す(翻訳に回さない)
    interviewNotice: [
      ...q.cancel_may_end_interview ? ["If no other target of this Interview is done or still unsettled, the Interview ends too."] : [],
      ...q.only_this_target ? ["The answer and comment reach only this target of the Interview."] : []
    ],
    // 1-4 items, each with its own title/detail/options (issue #30) — a
    // single-item bundle is the degenerate, most common case
    items: (q.question_items ?? []).map((item, i) => ({
      title: item.title,
      detail: item.detail,
      ...movedNote && { movedNote },
      // cancel option の脇に、捨てられる done の work(ADR 0271 決定4)と倒れる未決着の根(ADR 0384 決定4)
      options: [
        ...item.options.map((o) => ({ label: o, recommended: o === item.recommendation, description: q.option_descriptions?.[o], ...(o === q.question_cancel_option || o === TP_DROP_OPTION) && { discards: q.discards ?? [], fallingRoots: q.falling_roots } })),
        ...i === 0 && q.room_rca_choice ? [{ label: q.room_rca_choice.option, recommended: false, discards: q.room_rca_choice.discards }] : []
      ],
      // 宛先の question のセレクトボックス(ADR 0459 決定5)—— 候補は盤面が表示の時点の registry から読む
      ...i === 0 && q.recipient && { recipient: q.recipient }
    })),
    // 承認 question(決裁権外の子の登録)と、approve で親の risk が上がるかは
    // 盤面の `approval` 注釈が答える(issue #757)— ここは描画の形に写すだけ
    ...q.question_proposal?.kind === "routing" && q.question_proposal.op === "row" && { amendable: "row" },
    ...q.question_proposal?.kind === "routing" && q.question_proposal.op === "tier_description" && { amendable: "tier_description" },
    ...q.question_proposal?.kind === "routing" && q.question_proposal.op === "add_tier" && typeof q.question_proposal.tier === "object" && { amendable: "add_tier", proposedTier: q.question_proposal.tier },
    ...q.question_proposal?.kind === "routing" && q.question_proposal.op === "interview" && {
      amendable: "interview",
      proposedInterview: {
        hypothesis: q.question_proposal.hypothesis,
        measured_work: q.question_proposal.measured_work ?? "",
        targets: q.question_proposal.targets,
        workspace: q.question_proposal.workspace
      }
    },
    ...q.question_proposal?.kind === "routing" && q.question_proposal.op === "agent_tier" && { amendable: "agent_tier", amendBelow: q.question_proposal.pin && "tier" in q.question_proposal.pin ? q.question_proposal.pin.tier : void 0 },
    // 修正値の初期値は candidate の今の本文 —— 移されていれば末尾の複製
    ...candidateId !== void 0 && { amendable: "memory", candidateId: moved.find((m) => m.id === candidateId)?.tail_id ?? candidateId },
    // 理由必須の選択肢は盤面の `needs_comment` 注釈が答える(ADR 0179 決定4)
    needsComment: q.needs_comment ?? [],
    // 自由記述を受けるかも盤面の `free_text` 注釈が答える(issue #1309)
    freeText: q.free_text ?? true,
    // ADR 0485 決定3: 取り置きの question は盤面が持つ checkout 全部の数と大きさを、この question の checkout を持つ間はその一覧と中身を出す
    ...q.held_checkout && { keptWork: true, boardHeldTotals: q.held_checkout.board, holdsCheckout: q.held_checkout.held },
    // ADR 0490 決定5: 結ばれた task の許可リストの拒否は盤面の `allowlist_refusals` 注釈が答える
    allowlistRefusals: q.allowlist_refusals,
    // 行の Quarantine の修復は表の修正が先頭(ADR 0184 決定6)
    ...(q.question_quarantine_kind === "tableRow" || q.question_quarantine_kind === "tableRowEffort") && { opensSettings: true },
    // 宛先の question は承認を畳む(ADR 0459 決定5)—— 承認の印は付けず、名前での登録が親の risk を上げることだけを注記する
    ...q.approval && {
      ...!q.recipient && { kind: "approval" },
      ...q.approval.raises_parent_risk && { note: `${q.recipient ? "registering it" : "approving"} raises ${q.parent_id} risk (upward propagation)` }
    }
  };
}
const INTERVIEW_WAITING_COPY = { audit: "awaiting audit", examinees: "awaiting examinees" };
function mapData(board, conversations, pause, icons, triage, queueEnvelope, yourTasks) {
  const halts = queueEnvelope.halts;
  const paused = halts.some((h) => h.kind === "pause");
  const teardown = queueEnvelope.teardown;
  const providerUsage = pause.providerUsage ?? queueEnvelope.providerUsage ?? [];
  const fmtTime = (iso) => {
    const d = new Date(iso);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };
  const questions = board.filter((t) => t.status === "todo" && t.type === "question").map((q) => ({
    ...toQuestionCardShape(q, icons),
    // 着地 question(purely-local の land question / PR の merge question)は
    // `landing` を持ち、その blocked_by は着地の門が閉じている理由 — 一般 question は null
    // (ADR 0092 決定4)。判定は盤面側、triage-screen は描画だけ
    landing: q.landing ?? null
  }));
  const heldReason = (t) => [t.awaiting_issue_version && "issue version awaits approval", t.awaiting_kept_work && "kept work awaits an answer"].filter(Boolean).join(", ") || void 0;
  const queue = queueEnvelope.tasks.filter((t) => t.status === "todo" || t.status === "blocked" || t.status === "skipped" || !!heldReason(t)).map((t) => ({
    id: t.id,
    title: liveTitle(t),
    assignee: t.assignee ?? void 0,
    assigneeIcon: t.assignee ? icons[t.assignee] : void 0,
    risk: !!t.risk_flag,
    blocked: t.status === "blocked",
    // 行に現れる止まりは、待っている相手のある skipped(理由つき、ADR 0543 決定2)と、issue の版の承認 question か取り置きの question による held(理由つき、ADR 0481 決定5)。
    // held は資源の停止ではないので skipped に書き換えない(#4087)。盤面全体の停止はスロット行が1回で言う
    skipped: t.status === "skipped",
    skipReason: waitingOnText(t.waiting_on),
    heldReason: heldReason(t),
    frontInserted: RECENT_FRONTS.has(t.id),
    flash: RECENT_FRONTS.has(t.id)
  }));
  const openChildren = {};
  for (const t of board) {
    const parent = t.parent_id ?? t.interview_root_id;
    if (parent && t.status !== "done") {
      openChildren[parent] = (openChildren[parent] || 0) + 1;
    }
  }
  const cols = { todo: [], in_progress: [], blocked: [], done: [] };
  for (const t of board) {
    const col = t.status;
    if (!cols[col]) continue;
    const wait = [landingWaitText(t.landing_wait ?? t.landing ?? {}), t.landing?.conflict_awaits_merge && LANDING_CONFLICT_COPY].filter(Boolean).join(" \xB7 ");
    cols[col].push({
      id: t.id,
      title: liveTitle(t),
      type: t.type,
      assignee: t.assignee === "human" ? "you" : t.assignee ?? void 0,
      assigneeIcon: t.assignee ? icons[t.assignee] : void 0,
      human: t.assignee === "human",
      risk: !!t.risk_flag,
      children: openChildren[t.id],
      // the card's raw column status + assignee (issue #129's Add-child
      // dialog gates on these client-side — a display convenience only, the
      // API's own assertHumanDecomposable is the real gate) — kept separate
      // from `assignee` above, which is resolved for display and would
      // misrepresent an unset assignee here
      status: col,
      rawAssignee: t.raw_assignee,
      parent_id: t.parent_id,
      interview_root_id: t.interview_root_id,
      review_flag: t.review_flag,
      review_by: t.review_by,
      // issue #130: the edit form hides content/workspace for an issue-backed
      // task (immutable — the source of truth is GitHub); a display cue only,
      // editTask on the server is the real gate
      githubIssueNumber: t.github_issue_number,
      settledByObservation: t.settled_by_observation ? SETTLED_BY_OBSERVATION_COPY[t.settled_by_observation] : void 0,
      landingState: t.landing_state ? `${LANDING_STATE_COPY[t.landing_state]}${t.landing_state === "workspace_deleted" && t.pr_number !== null ? ` \u2014 PR #${t.pr_number} stays on GitHub as it is` : ""}` : void 0,
      landingWait: wait ? `landing \xB7 ${wait}` : void 0,
      // ADR 0273 決定8: 受験者の workspace 列は実環境の名前で、走る場所は出題の head を fetch した自分の checkout(ADR 0276 決定1)—— 列の値をそのまま見せない
      interviewPlace: t.type === "interview" ? `real environment: ${t.workspace ?? "default workspace"}` : t.interview_root_id ? "own checkout of the posed head" : void 0,
      interviewWaiting: t.interview_waiting && INTERVIEW_WAITING_COPY[t.interview_waiting]
    });
  }
  const running = board.find((t) => t.status === "in_progress" && t.id !== teardown?.taskId);
  const halt = (slot2, kind, msg, detail) => ({ slot: slot2, toast: { kind, msg, detail } });
  const registryWait = halts.find((h) => h.kind === "registryRemoteWait");
  const HALT_COPY = {
    triage: () => halt(
      { color: "var(--sun-4)", line: "triage in progress \xB7 nothing starts", meta: "close triage session to resume", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "triage in progress \u2014 close the session to resume"
    ),
    pause: () => halt(
      { color: "var(--rock-4)", line: "pickup paused \u2014 nothing starts until resumed", meta: "poll idle", taskId: null },
      "warn",
      "moved to front \u2014 pickup is paused",
      "resume to run it"
    ),
    containment: () => halt(
      { color: "var(--coral-4)", line: "worker containment unavailable \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "worker containment is not established"
    ),
    // ADR 0112 決定1: 盤面自身のコードが投げた後始末。想定どおり走っている後始末を
    // 報せる下の待ちの行と違い、これは止まっている
    failedTeardown: () => halt(
      { color: "var(--coral-4)", line: "board teardown failed \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "the board's own teardown failed"
    ),
    // ADR 0344 決定1: 枠ではなく session の記録が閉じられない停止。枠が次の session に移っていても立つ
    unclosedSession: () => halt(
      { color: "var(--coral-4)", line: "board could not close a worker session \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "the board could not close a worker session"
    ),
    registryUnreadable: () => halt(
      { color: "var(--coral-4)", line: "registry unavailable \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "registry is unavailable"
    ),
    // ADR 0266 決定3: worker transcript と受験者の答案の写しを置く盤面の状態
    recordContainer: () => halt(
      { color: "var(--coral-4)", line: "board record container unwritable \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "the board's record container cannot be written"
    ),
    // ADR 0477 決定6: 当たったのが worker session か Board call かは question が言う
    workerAllotment: () => halt(
      { color: "var(--coral-4)", line: "a session reached its limit \xB7 nothing starts", meta: "see the repair question", taskId: null },
      "warn",
      "moved to front \u2014 pickup blocked",
      "a worker session or Board call reached its limit"
    ),
    // ADR 0553 決定3: 盤面が自分で再開する待ち。question を指さず、理由と始まりをここで言う
    registryRemoteWait: () => halt(
      {
        color: "var(--sun-4)",
        line: "waiting for the registry remote \xB7 nothing new starts",
        taskId: null,
        meta: registryWait ? `no answer since ${fmtTime(registryWait.since)}: ${registryWait.cause.split("\n")[0]}` : ""
      },
      "warn",
      "moved to front \u2014 pickup is waiting",
      "the registry remote gives no answer \u2014 the board keeps trying"
    )
    // 門そのもの (ADR 0133 決定3 / #749 User Story 8): HALT_KINDS に1つ足して
    // ここを更新しないと typecheck が落ちる。これがあるので下の引きに `?.` は要らない
  };
  const pickupHalt = halts[0] && HALT_COPY[halts[0].kind]();
  const TEARDOWN_META = {
    completed: "waiting for this session's processes to exit",
    interrupted: "usage limit hit \xB7 task returns to the queue once processes exit",
    ended: "waiting for this session's processes to exit",
    never_ran: "worker never ran \xB7 freeing the slot"
  };
  const slot = running ? paused ? { color: "var(--rock-4)", line: "pickup paused \xB7 task finishes, nothing new starts", meta: "poll idle", taskId: running.id } : { color: "var(--tide-4)", line: liveTitle(running), meta: running.assignee ?? "", taskId: running.id } : pickupHalt ? pickupHalt.slot : teardown ? {
    // ADR 0109 決定2 / GLOSSARY.md「後始末」: 枠を握っているのは task ではなく
    // session である。**停止ではない**ので HALT_COPY には居ない —— 人間から見た
    // 「タスクは done なのに次が始まらない」に、待ちの色で答える行がこれ
    color: "var(--sun-4)",
    taskId: teardown.taskId,
    line: teardown.humanStop ? "stopped by human \xB7 session teardown" : "session teardown \xB7 nothing new starts",
    meta: `${teardown.humanStop ? teardown.humanStop.reason ?? "no reason given" : TEARDOWN_META[teardown.settlement]} \xB7 since ${fmtTime(teardown.startedAt)}`
  } : queueEnvelope.pendingReclaim ? {
    // ADR 0347 決定3: 枠は空いているが、空を観測できていない容器が pickup を待たせている。
    // 後始末と同じく**停止ではない**ので HALT_COPY には居ない
    color: "var(--sun-4)",
    taskId: null,
    line: "waiting for a container to empty \xB7 nothing new starts",
    meta: `${queueEnvelope.pendingReclaim} \xB7 kill its processes by hand`
  } : { color: "var(--rock-3)", line: "slot free \u2014 nothing running", taskId: null, meta: "concurrency=1" };
  const failure = queueEnvelope.lastPollFailure;
  const pollFailureMeta = failure && `${failure.message} \xB7 at ${fmtTime(failure.at)}`;
  return {
    questions,
    conversations,
    queue,
    board: cols,
    icons,
    scratchpad: triage.scratchpad.map((line) => ({ id: line.id, text: line.line })),
    // human 宛ての未決着タスクは /api/your-tasks が持つ (issue #301) — 実行キューと
    // 同じく行集合の出所はサーバ1箇所で、blocking(この行が塞いでいる親)も
    // ADR 0049 の述語をサーバが当てた答えをそのまま運ぶ
    humanTasks: yourTasks.map((t) => ({ id: t.id, title: liveTitle(t), blocking: t.blocking, waiting: waitingOnText(t.waiting_on) })),
    slot,
    pollFailureMeta,
    pickupHalt,
    running: !!running,
    paused: !!paused,
    triageActive: halts.some((h) => h.kind === "triage"),
    // Spend-down (ADR 0143 / 0260) — Provider × 窓ごとの盤面状態応答から素通し
    spendDown: pause.spendDown,
    humanShares: pause.humanShares,
    providerUsage
  };
}
async function fetchData() {
  const [board, { conversations }, pause, candidates, triage, queue, yourTasks] = await Promise.all([
    api("GET /api/tasks"),
    api("GET /api/conversations"),
    api("GET /api/pause"),
    api("GET /api/registry/candidates").catch(() => ({ icons: {} })),
    api("GET /api/triage"),
    api("GET /api/queue"),
    api("GET /api/your-tasks")
  ]);
  return mapData(board, conversations, pause, candidates.icons, triage, queue, yourTasks);
}
function TpTideWash({ label, emoji, duration = 1250 }) {
  const dur = `${duration}ms`;
  return /* @__PURE__ */ React.createElement("div", { style: { position: "absolute", inset: 0, zIndex: 60, overflow: "hidden", pointerEvents: "none" }, "aria-hidden": "true" }, /* @__PURE__ */ React.createElement("div", { className: "tp-wash-water", style: { position: "absolute", inset: "-40px 0 0 0", animationDuration: dur } }, /* @__PURE__ */ React.createElement("div", { style: { animation: `tp-bob ${dur} ease-in-out both` } }, /* @__PURE__ */ React.createElement("svg", { width: "calc(100% + 36px)", height: "40", viewBox: "0 0 476 40", preserveAspectRatio: "none", style: { display: "block" } }, /* @__PURE__ */ React.createElement("path", { d: "M0 24 Q30 10 60 22 T120 22 T180 20 T240 24 T300 18 T360 22 T420 20 T476 22 L476 40 L0 40 Z", fill: "var(--tide-4)", opacity: "0.92" }), /* @__PURE__ */ React.createElement("path", { d: "M0 30 Q40 18 80 28 T160 28 T240 30 T320 26 T400 30 T476 28 L476 40 L0 40 Z", fill: "var(--tide-3)", opacity: "0.5" }))), /* @__PURE__ */ React.createElement("div", { style: { position: "absolute", top: 39, left: 0, right: 0, bottom: -80, background: "var(--tide-4)", opacity: 0.94 } }), /* @__PURE__ */ React.createElement("div", { className: "tp-wash-label", style: { position: "absolute", top: "36%", left: 0, right: 0, textAlign: "center", padding: "0 24px", animationDuration: dur } }, emoji && /* @__PURE__ */ React.createElement("div", { style: { fontSize: 44, marginBottom: 12 } }, emoji), /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: "var(--text-2xl)", lineHeight: 1.2, color: "#fff" } }, label))));
}
function PortalDialog(props) {
  const { Dialog } = window.TidepoolDesignSystem_8a0ead;
  return ReactDOM.createPortal(/* @__PURE__ */ React.createElement(Dialog, { ...props }), document.body);
}
function QuestionDeepLinkView({ questionId, onDone, onTranslate, onOpenSettings, onOpenConversation }) {
  const { Button, Card } = window.TidepoolDesignSystem_8a0ead;
  const [q, setQ] = React.useState(void 0);
  const [rawTask, setRawTask] = React.useState(null);
  const [icons, setIcons] = React.useState({});
  const [reloads, setReloads] = React.useState(0);
  const [err, setErr] = React.useState(null);
  React.useEffect(() => {
    let cancelled = false;
    (async () => {
      const [task, candidates] = await Promise.all([
        api("GET /api/tasks/:id", { params: { id: questionId } }).catch(() => null),
        api("GET /api/registry/candidates").catch(() => ({ icons: {} }))
      ]);
      if (cancelled) return;
      setRawTask(task);
      setIcons(candidates.icons);
      if (!task || task.type !== "question" || task.status !== "todo") return setQ(null);
      setQ(toQuestionCardShape(task, candidates.icons));
    })().catch(() => {
      if (!cancelled) setQ(null);
    });
    return () => {
      cancelled = true;
    };
  }, [questionId]);
  const answer = async (answers, amendment, comment, stopApproval) => {
    setErr(null);
    try {
      const answered = await api("POST /api/tasks/:id/answer", { params: { id: questionId }, body: { answers, amendment, comment, stop_approval: stopApproval } });
      if (answered.settled_by_observation) {
        setRawTask((task) => task && { ...task, settled_by_observation: answered.settled_by_observation });
        setQ(null);
        return;
      }
      const open = await stillOpenQuestion(answered, questionId);
      if (open) {
        setRawTask(open);
        setQ(toQuestionCardShape(open, icons));
        setReloads((n) => n + 1);
        return;
      }
      onDone(rawTask);
    } catch (e) {
      setErr(answerRefusal(e));
    }
  };
  if (q === void 0) {
    return /* @__PURE__ */ React.createElement("div", { style: { height: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--surface-page)" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: "var(--text-2xl)", color: "var(--tide-5)" } }, "tidepool"));
  }
  if (q === null || rawTask?.landing) {
    return /* @__PURE__ */ React.createElement("div", { style: { height: "100vh", display: "flex", flexDirection: "column", justifyContent: "center", padding: 24, boxSizing: "border-box", background: "var(--surface-page)" } }, /* @__PURE__ */ React.createElement(Card, { style: { textAlign: "center", padding: 24, display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, q === null ? rawTask?.settled_by_observation ? /* @__PURE__ */ React.createElement("span", { "data-testid": "settled-by-observation" }, "The board closed this question without an answer \u2014 ", SETTLED_BY_OBSERVATION_COPY[rawTask.settled_by_observation]) : "This question is no longer available \u2014 it may already be answered." : "Merge decisions are made in triage, after the conversations."), rawTask?.conversation_id && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: () => onOpenConversation(rawTask.conversation_id) }, "\u4F1A\u8A71\u3092\u958B\u304F"), /* @__PURE__ */ React.createElement(Button, { variant: "primary", onClick: () => onDone(null) }, "Open board")));
  }
  return (
    // TpSingleQuestion is `position: absolute; inset: 0` (same as the design
    // kit's own shell) — needs this positioned, width-capped ancestor so it
    // covers the 440px column instead of the full viewport.
    /* @__PURE__ */ React.createElement("div", { style: { height: "100vh", position: "relative", overflow: "hidden", background: "var(--surface-page)" } }, /* @__PURE__ */ React.createElement(TpSingleQuestion, { key: reloads, q, onAnswer: answer, refusal: err, onClose: () => onDone(null), onTranslate, onOpenSettings, onOpenConversation }))
  );
}
function completionReviewLine(task) {
  if (!TidepoolRules.reviewDesignationCarriesMeaning({
    type: task.type,
    parent_id: task.parent_id,
    assignee: task.rawAssignee,
    review_flag: task.review_flag,
    risk_flag: task.risk,
    examinee: task.interview_root_id != null
  })) return null;
  return `review \u2192 ${task.review_by?.length ? task.review_by.join(", ") : "board auditor"}`;
}
const consumedStatus = (status) => status === "in_progress" || status === "done";
const takesLeaveCiRed = (t) => TidepoolRules.leaveCiRedCarriesMeaning({ type: t.type, parent_id: t.parent_id, examinee: t.interview_root_id != null });
const GITHUB_WRITE_KIND = { issue: "filed issue", comment: "commented on issue", issue_edit: "edited issue", comment_edit: "edited a comment on issue" };
const ISSUE_EDIT_FIELD = { title: "title", body: "body", add_label: "add label", remove_label: "remove label" };
function GitHubWriteLine({ write }) {
  const issue = `${write.repo}#${write.number ?? "?"}`;
  return /* @__PURE__ */ React.createElement(React.Fragment, null, GITHUB_WRITE_KIND[write.kind], " \xB7 ", write.url ? /* @__PURE__ */ React.createElement("a", { href: write.url, target: "_blank", rel: "noreferrer", style: { color: "var(--tide-4)" } }, issue) : issue, write.kind === "issue" && ` ${write.title}`, "edits" in write && write.edits?.map(({ field, value, failure }, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: i }, /* @__PURE__ */ React.createElement("br", null), ISSUE_EDIT_FIELD[field], value !== null && ` ${value}`, failure !== null && ` \xB7 not confirmed: ${failure}`)), "dependencies" in write && write.dependencies?.map(({ waiting_issue, blocking_issue, action, failure }, i) => /* @__PURE__ */ React.createElement(React.Fragment, { key: i }, /* @__PURE__ */ React.createElement("br", null), action, " dependency: #", waiting_issue ?? "?", " waits for #", blocking_issue ?? "?", failure !== null && ` \xB7 not confirmed: ${failure}`)));
}
function TaskActionsDialog({ task, onOpenConversation, onAddChild, onPlace, onEdit, onCancel, onStop, onClose }) {
  const { Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  const review = completionReviewLine(task);
  const settled = TidepoolRules.isSettled(task.status);
  const [yetToLand, setYetToLand] = React.useState(false);
  const [landingWait, setLandingWait] = React.useState("");
  const [conversationId, setConversationId] = React.useState(null);
  const [interview, setInterview] = React.useState(null);
  const [humanStops, setHumanStops] = React.useState([]);
  const [workbench, setWorkbench] = React.useState(null);
  const [waitingOn, setWaitingOn] = React.useState([]);
  const [deliveryStop, setDeliveryStop] = React.useState(null);
  const [origin, setOrigin] = React.useState(null);
  const [placedRoots, setPlacedRoots] = React.useState([]);
  const [githubWrites, setGithubWrites] = React.useState([]);
  const [issueTexts, setIssueTexts] = React.useState([]);
  React.useEffect(() => {
    setInterview(null);
    setHumanStops([]);
    setWorkbench(null);
    setWaitingOn([]);
    setDeliveryStop(null);
    setOrigin(null);
    setPlacedRoots([]);
    setGithubWrites([]);
    setYetToLand(false);
    setLandingWait("");
    setConversationId(null);
    setIssueTexts([]);
    api("GET /api/tasks/:id", { params: { id: task.id } }).then((full) => {
      setHumanStops(full.human_stops);
      setConversationId(full.conversation_id);
      setIssueTexts(full.issue_texts ?? []);
      setOrigin(full.origin_task_id);
      setPlacedRoots(full.placed_roots);
      setGithubWrites(full.github_writes);
      setYetToLand(full.yet_to_land ?? false);
      setLandingWait(landingWaitText(full.landing_wait ?? {}));
      setWaitingOn(full.waiting_on ?? []);
      setDeliveryStop(full.delivery_stopped_by);
      if (full.workbench) setWorkbench({ path: full.workbench, commands: full.workbench_commands ?? [] });
      if (task.type === "interview") setInterview({ room: full.interview_room ?? "not opened yet", head: full.posed_head ?? "not posed yet" });
    }).catch(() => {
    });
  }, [task.id]);
  const meta = { fontSize: "var(--text-2xs)", fontFamily: "var(--font-mono)", color: "var(--text-muted)", margin: "0 0 8px", overflowWrap: "anywhere" };
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px", display: "flex", flexDirection: "column", gap: 10 } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-lg)", margin: "0 0 2px" } }, task.title), /* @__PURE__ */ React.createElement("p", { style: meta }, task.id, " \xB7 ", task.type), review && /* @__PURE__ */ React.createElement("p", { style: meta }, review), landingWait && /* @__PURE__ */ React.createElement("p", { style: meta, "data-testid": "detail-landing-wait" }, "landing \xB7 ", landingWait), humanStops.map((row) => /* @__PURE__ */ React.createElement("p", { key: row.id, style: meta }, "stopped by human \xB7 ", row.reason, row.cause && ` \xB7 ${row.cause}: ${row.evidence}`)), origin && /* @__PURE__ */ React.createElement("p", { style: meta, "data-testid": "origin" }, "placed from ", /* @__PURE__ */ React.createElement(IdChip, { id: origin, style: { display: "inline-block", verticalAlign: "bottom" } })), placedRoots.map((root) => /* @__PURE__ */ React.createElement("p", { key: root.id, style: meta, "data-testid": "placed-root" }, "placed in another workspace \xB7 ", /* @__PURE__ */ React.createElement(IdChip, { id: root.id, style: { display: "inline-block", verticalAlign: "bottom" } }), " ", root.title, " \xB7 ", root.status)), interview && /* @__PURE__ */ React.createElement("p", { style: meta, "data-testid": "interview-room" }, "interview room: ", interview.room, /* @__PURE__ */ React.createElement("br", null), "posed head: ", interview.head), waitingOn.map((waited, i) => /* @__PURE__ */ React.createElement("p", { key: waitedForText(waited), style: { ...meta, color: "var(--text-secondary)" }, "data-testid": "waiting-on" }, waitedForDetail(waitingOn, i, (id) => /* @__PURE__ */ React.createElement(IdChip, { id, style: { display: "inline-block", verticalAlign: "bottom" } })))), deliveryStop && !waitingOn.some((waited) => stoppedBy(waited, deliveryStop)) && /* @__PURE__ */ React.createElement("p", { style: { ...meta, color: "var(--text-secondary)" }, "data-testid": "delivery-stop" }, DELIVERY_STOP_DETAIL_COPY(/* @__PURE__ */ React.createElement(IdChip, { id: deliveryStop, style: { display: "inline-block", verticalAlign: "bottom" } }))), workbench && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("p", { style: meta }, "workbench: ", workbench.path), workbench.commands.map((command) => /* @__PURE__ */ React.createElement("div", { key: command, style: { display: "flex", alignItems: "center", gap: 8 } }, /* @__PURE__ */ React.createElement("code", { style: { ...meta, margin: 0, flex: 1, userSelect: "all" } }, command), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "sm", "aria-label": `copy ${command}`, onClick: () => {
    navigator.clipboard?.writeText(command).catch(() => {
    });
  } }, "Copy")))), conversationId && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, onClick: () => onOpenConversation(conversationId) }, "\u4F1A\u8A71\u3092\u958B\u304F"), task.status === "in_progress" && /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, onClick: onStop }, "Stop session"), settled || task.status === "in_progress" ? takesLeaveCiRed(task) && (!settled || task.status === "done" && yetToLand) && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, onClick: onEdit }, "Edit") : /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, onClick: onAddChild }, "Add child"), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, onClick: onPlace }, "Place in another workspace"), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, onClick: onEdit }, "Edit")), !settled && /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, onClick: onCancel }, "Cancel task"), githubWrites.map((write) => /* @__PURE__ */ React.createElement("p", { key: write.id, style: meta, "data-testid": "github-write" }, /* @__PURE__ */ React.createElement(GitHubWriteLine, { write }))), issueTexts.map((text) => /* @__PURE__ */ React.createElement("div", { key: text.url ?? text.part, "data-testid": "issue-text" }, /* @__PURE__ */ React.createElement("p", { style: { ...meta, margin: "0 0 2px" } }, text.heading, text.awaiting_approval ? " \xB7 awaiting approval" : !text.delivered && " \xB7 not delivered to the worker"), text.url && /* @__PURE__ */ React.createElement("p", { style: { ...meta, margin: "0 0 2px", overflowWrap: "anywhere" } }, text.url), /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: text.delivered ? "var(--text-secondary)" : "var(--text-muted)" } }, text.text))), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, onClick: onClose }, "Close"));
}
function EditTaskDialog({ taskCard, onSaved, onClose, say }) {
  const { Button, Card, Input, Select, Checkbox } = window.TidepoolDesignSystem_8a0ead;
  const [full, setFull] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [candidates, setCandidates] = React.useState({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  const [fields, setFields] = React.useState(null);
  React.useEffect(() => {
    api("GET /api/registry/candidates").then(setCandidates).catch(() => {
    });
    api("GET /api/tasks/:id", { params: { id: taskCard.id } }).then((t) => {
      setFull(t);
      setFields({
        title: t.title ?? "",
        purpose: t.purpose ?? "",
        completion_criteria: t.completion_criteria ?? "",
        assignee: t.raw_assignee ?? "",
        workspace: t.workspace ?? "",
        risk_flag: !!t.risk_flag,
        review_flag: !!t.review_flag,
        leave_ci_red: t.leave_ci_red !== null,
        review_by: t.review_by ?? []
      });
    }).catch((err) => say("danger", "could not load task", String(err.message || err)));
  }, [taskCard.id]);
  if (!full || !fields) {
    return /* @__PURE__ */ React.createElement("div", { style: { padding: "24px 16px", color: "var(--text-muted)" } }, "loading\u2026");
  }
  const issueBacked = full.github_issue_number != null;
  const child = !TidepoolRules.hasWorkspaceField(full);
  const showWorkspace = !issueBacked && !child;
  const composedContent = full.type === "interview";
  const set = (k, v) => setFields((f) => ({ ...f, [k]: v }));
  const withPlaceholder = (label, names) => [{ value: "", label }, ...names.map((n) => ({ value: n, label: n }))];
  const ruleSubject = { ...fields, type: full.type, parent_id: full.parent_id };
  const showReviewFlag = TidepoolRules.reviewFlagCarriesMeaning(ruleSubject);
  const showReviewBy = TidepoolRules.reviewDesignationCarriesMeaning(ruleSubject);
  const showLeaveCiRed = takesLeaveCiRed(full);
  const onlyLeaveCiRed = showLeaveCiRed && consumedStatus(full.status);
  const currentAssignee = full.raw_assignee ?? "";
  const assigneeNames = candidates.assignees.filter((n) => n === currentAssignee || !TidepoolRules.whyAssigneeCannotTake(n, full.type, candidates.builtIns.includes(n)));
  if (currentAssignee && !assigneeNames.includes(currentAssignee)) assigneeNames.push(currentAssignee);
  const blankContent = !issueBacked && [fields.title, ...composedContent ? [] : [fields.purpose, fields.completion_criteria]].some((value) => TidepoolRules.whyBlank(value));
  const changed = () => {
    const out = {};
    if (showLeaveCiRed && fields.leave_ci_red !== (full.leave_ci_red !== null)) out.leave_ci_red = fields.leave_ci_red;
    if (onlyLeaveCiRed) return out;
    if (!issueBacked) {
      if (fields.title !== (full.title ?? "")) out.title = TidepoolRules.normalizeText(fields.title);
      if (!composedContent && fields.purpose !== (full.purpose ?? "")) out.purpose = TidepoolRules.normalizeText(fields.purpose);
      if (!composedContent && fields.completion_criteria !== (full.completion_criteria ?? "")) out.completion_criteria = TidepoolRules.normalizeText(fields.completion_criteria);
      if (showWorkspace && fields.workspace !== (full.workspace ?? "")) out.workspace = fields.workspace;
    }
    if (fields.assignee !== (full.raw_assignee ?? "")) out.assignee = fields.assignee;
    if (fields.risk_flag !== !!full.risk_flag) out.risk_flag = fields.risk_flag;
    if (!showReviewFlag) {
      if (full.review_flag) out.review_flag = false;
    } else if (fields.review_flag !== !!full.review_flag) out.review_flag = fields.review_flag;
    const savedReviewBy = full.review_by ?? [];
    if (!showReviewBy) {
      if (savedReviewBy.length) out.review_by = [];
    } else if (fields.review_by.length !== savedReviewBy.length || fields.review_by.some((n) => !savedReviewBy.includes(n))) {
      out.review_by = fields.review_by;
    }
    return out;
  };
  const submit = async () => {
    const patch = changed();
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    setBusy(true);
    try {
      await api(`/api/tasks/${taskCard.id}`, patch, "PATCH");
      say("info", "task edited", taskCard.id);
      await onSaved();
      onClose();
    } catch (err) {
      say("danger", "edit failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Edit"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, onlyLeaveCiRed ? "the other fields are already consumed \u2014 only how the board treats red CI is editable" : issueBacked ? "issue-backed \u2014 content and workspace stay on GitHub, only board-side fields are editable" : child ? "unconsumed fields only \u2014 type and parent link are not editable; a child runs in its parent's workspace" : "unconsumed fields only \u2014 type and parent link are not editable"), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, !onlyLeaveCiRed && /* @__PURE__ */ React.createElement(React.Fragment, null, !issueBacked && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Title", error: TidepoolRules.whyBlank(fields.title), value: fields.title, onChange: (e) => set("title", e.target.value) }), !composedContent && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(Input, { label: "Purpose", error: TidepoolRules.whyBlank(fields.purpose), multiline: true, rows: 2, value: fields.purpose, onChange: (e) => set("purpose", e.target.value) }), /* @__PURE__ */ React.createElement(Input, { label: "Completion criteria", error: TidepoolRules.whyBlank(fields.completion_criteria), multiline: true, rows: 2, value: fields.completion_criteria, onChange: (e) => set("completion_criteria", e.target.value) }))), /* @__PURE__ */ React.createElement("div", { style: { display: "grid", gridTemplateColumns: showWorkspace ? "1fr 1fr" : "1fr", gap: 12 } }, /* @__PURE__ */ React.createElement(Select, { label: "Assignee", options: withPlaceholder("(default agent)", assigneeNames), value: fields.assignee, onChange: (e) => set("assignee", e.target.value) }), showWorkspace && /* @__PURE__ */ React.createElement(Select, { label: "Workspace", options: withPlaceholder("(default workspace)", candidates.workspaces), value: fields.workspace, onChange: (e) => set("workspace", e.target.value) })), /* @__PURE__ */ React.createElement(Checkbox, { label: "risk flag \u2014 this task has irreversible external effects", checked: fields.risk_flag, onChange: () => set("risk_flag", !fields.risk_flag) }), showReviewFlag && /* @__PURE__ */ React.createElement(Checkbox, { label: "review flag \u2014 request an on-completion review", checked: fields.review_flag, onChange: () => set("review_flag", !fields.review_flag) }), showReviewBy && /* @__PURE__ */ React.createElement(ReviewerPicker, { candidates, value: fields.review_by, onChange: (v) => set("review_by", v) })), showLeaveCiRed && /* @__PURE__ */ React.createElement(LeaveCiRedCheckbox, { checked: fields.leave_ci_red, onChange: (v) => set("leave_ci_red", v) }), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: busy || blankContent, onClick: submit }, "Save changes"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onClose }, "Cancel")));
}
function CancelTaskDialog({ task, onCancelled, onClose, say }) {
  const { Button, Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [stopApproval, setStopApproval] = React.useState(null);
  const reasonError = reason === "" ? void 0 : TidepoolRules.whyBlank(reason);
  const [fallingRoots, setFallingRoots] = React.useState([]);
  const [discards, setDiscards] = React.useState([]);
  React.useEffect(() => {
    api("GET /api/tasks/:id", { params: { id: task.id } }).then((t) => {
      setDiscards(t.discards);
      setFallingRoots(t.falling_roots);
    }).catch(() => {
    });
  }, [task.id]);
  const submit = async () => {
    if (reasonError) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/cancel`, { ...reason === "" ? {} : { reason }, ...stopApproval && { stop_approval: stopApproval.task_id } }, "POST");
      say("info", "task cancelled", task.id);
      await onCancelled();
      onClose();
    } catch (err) {
      const failure = apiErrorDetail(err, "POST /api/tasks/:id/cancel 400");
      if (failure?.kind === "running_task") setStopApproval(failure);
      else say("danger", "cancel failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Cancel task"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, 'cancels "', task.title, '" and its unfinished descendants \u2014 the record is kept, never erased'), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(TpCancelledTasks, { tasks: fallingRoots, roots: true }), /* @__PURE__ */ React.createElement(TpCancelledTasks, { tasks: discards }), /* @__PURE__ */ React.createElement(Input, { label: "Reason (optional)", error: reasonError, multiline: true, rows: 2, value: reason, onChange: (e) => setReason(e.target.value), placeholder: "left blank, a stopped session's reason will be asked afterwards" }), stopApproval && /* @__PURE__ */ React.createElement("p", null, '"', stopApproval.title, '" (', stopApproval.task_id, ") is running. Stop this session and cancel the plan?"), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: busy || !!reasonError, onClick: submit }, stopApproval ? `Stop "${stopApproval.title}" and cancel` : "Cancel this task"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onClose }, "Keep it")));
}
function StopTaskDialog({ task, onStopped, onClose, say }) {
  const { Button, Card, Input } = window.TidepoolDesignSystem_8a0ead;
  const [reason, setReason] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const reasonError = reason === "" ? void 0 : TidepoolRules.whyBlank(reason);
  const submit = async () => {
    if (reasonError) return;
    setBusy(true);
    try {
      await api(`/api/tasks/${task.id}/stop`, reason === "" ? {} : { reason }, "POST");
      await onStopped();
      onClose();
    } catch (err) {
      say("danger", "stop failed", String(err.message || err));
    }
    setBusy(false);
  };
  return /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)" } }, "Stop session"), /* @__PURE__ */ React.createElement("p", null, 'Stop "', task.title, '" now. Choose retry or abandon in the question that follows.'), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, /* @__PURE__ */ React.createElement(Input, { label: "Reason (optional)", error: reasonError, multiline: true, rows: 2, value: reason, onChange: (e) => setReason(e.target.value) }), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: busy || !!reasonError, onClick: submit }, "Stop this session"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onClose }, "Keep running")));
}
function CompleteHumanTaskDialog({ task, onCompleted, onClose, say }) {
  const { Button, Card, Checkbox, Input, Select } = window.TidepoolDesignSystem_8a0ead;
  const [dump, setDump] = React.useState("");
  const [fields, setFields] = React.useState({});
  const [missing, setMissing] = React.useState([]);
  const [drafting, setDrafting] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [refusal, setRefusal] = React.useState(null);
  const [reviewFlag, setReviewFlag] = React.useState(false);
  const [reviewBy, setReviewBy] = React.useState([]);
  const [reviewTier, setReviewTier] = React.useState("");
  const [candidates, setCandidates] = React.useState({ assignees: [], builtIns: [], workspaces: [], icons: {} });
  const [tiers, setTiers] = React.useState([]);
  const review = TidepoolRules.humanCompletionReviewFields({
    ...task,
    examinee: task.interview_root_id != null,
    review_flag: reviewFlag
  });
  const showReviewControls = review.flag || review.designation;
  const items = task.items_to_answer ?? [];
  const completionFields = [
    { name: "conclusion", title: "Conclusion", required: true, hint: "The result against the completion criteria" },
    { name: "checked", title: "Checked", required: task.has_task_branch, hint: "What you checked, how, and what came out \u2014 one per line" },
    { name: "not_done", title: "Not done", required: false, hint: "What you did not check, and what is not met \u2014 one per line" },
    ...items.map(({ item, question }) => ({ name: `answers.${item}`, title: item, required: false, hint: question })),
    // ADR 0453 決定6: 要るかは着地する中身で決まり、完了の扉が判じる —— ここでは必須と言い切らない
    ...task.pr_body_form ? [{ name: "pr_body", title: "PR body \u2014 required if the branch has content to land", required: false, placeholder: "text" in task.pr_body_form ? task.pr_body_form.text : `the pull request's description, in the form of the repository's ${task.pr_body_form.skill} skill` }] : []
  ];
  React.useEffect(() => {
    if (!showReviewControls) return;
    api("GET /api/registry/candidates").then(setCandidates).catch(() => {
    });
    api("GET /api/settings/execution").then((d) => setTiers(d.tiers)).catch(() => {
    });
  }, [showReviewControls]);
  const draft = async () => {
    setDrafting(true);
    try {
      const d = await api("POST /api/tasks/:id/complete/draft", { params: { id: task.id }, body: { dump: TidepoolRules.normalizeText(dump) } });
      const lines = (entries) => entries?.map((entry) => entry.replace(/\s*\n\s*/g, " ")).join("\n");
      const drafted = Object.fromEntries(Object.entries({
        conclusion: d.conclusion,
        checked: lines(d.checked),
        not_done: lines(d.not_done),
        pr_body: d.pr_body,
        ...Object.fromEntries(Object.entries(d.answers ?? {}).map(([item, text]) => [`answers.${item}`, text]))
      }).flatMap(([name, text]) => text ? [[name, text]] : []));
      setFields((current) => ({ ...current, ...drafted }));
      setMissing(d.missing);
    } catch (err) {
      say("info", "no draft \u2014 fill it in yourself", String(err.message || err));
    }
    setDrafting(false);
  };
  const submit = async () => {
    setBusy(true);
    setRefusal(null);
    try {
      const answers = Object.fromEntries(items.map(({ item }) => [item, TidepoolRules.normalizeText(fields[`answers.${item}`] ?? "")]).filter(([, value]) => value));
      const pr_body = TidepoolRules.normalizeText(fields.pr_body ?? "");
      const body = {
        conclusion: fields.conclusion,
        checked: fields.checked?.split("\n"),
        not_done: fields.not_done?.split("\n"),
        answers,
        ...pr_body && { pr_body },
        ...review.flag && reviewFlag && { review_flag: true },
        ...review.designation && reviewBy.length > 0 && { review_by: reviewBy },
        ...review.designation && reviewTier && { review_tier: reviewTier }
      };
      const done = await api("POST /api/tasks/:id/complete", { params: { id: task.id }, body });
      if (done?.notice) say("info", "task completed \u2014 workbench kept", done.notice);
      else say("success", "task completed", task.id);
      await onCompleted();
      onClose();
    } catch (err) {
      setRefusal(String(err.message || err));
    }
    setBusy(false);
  };
  return (
    // DS の Dialog は高さを縛らないので、この面自身が巻き取る。
    /* @__PURE__ */ React.createElement("div", { style: { padding: "20px 16px", maxHeight: "70vh", overflowY: "auto" } }, /* @__PURE__ */ React.createElement("h1", { style: { fontSize: "var(--text-xl)", margin: "0 0 2px" } }, "Complete task"), /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px" } }, '"', task.title, '" \u2014 required: ', completionFields.filter(({ required }) => required).map(({ title }) => title).join(", "), task.blocking && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("br", null), "It blocks ", task.blocking, " \u2014 these records are available to the parent when it resumes")), task.workbench && /* @__PURE__ */ React.createElement("p", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)", margin: "0 0 16px", overflowWrap: "anywhere" } }, "Completing deletes the workbench at ", task.workbench, ", including ignored files."), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14, marginBottom: 14 } }, /* @__PURE__ */ React.createElement(
      Input,
      {
        label: "How did it go?",
        multiline: true,
        rows: 3,
        value: dump,
        onChange: (e) => setDump(e.target.value),
        placeholder: "Paste your notes to draft the completion fields"
      }
    ), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", size: "lg", full: true, disabled: !!TidepoolRules.whyBlank(dump) || drafting, onClick: draft }, drafting ? "Drafting\u2026" : "Draft completion")), /* @__PURE__ */ React.createElement(Card, { style: { display: "flex", flexDirection: "column", gap: 14 } }, completionFields.map(({ name: field, title, hint, placeholder }) => /* @__PURE__ */ React.createElement("div", { key: field }, /* @__PURE__ */ React.createElement(
      Input,
      {
        label: title,
        multiline: true,
        rows: 2,
        hint,
        placeholder,
        value: fields[field] ?? "",
        onChange: (e) => setFields((f) => ({ ...f, [field]: e.target.value }))
      }
    ), missing.includes(field) && !fields[field] && /* @__PURE__ */ React.createElement("span", { style: { display: "block", marginTop: 5, fontSize: "var(--text-xs)", color: "var(--sun-4)" } }, "\u26A0 the draft found nothing for this, and completing needs it"))), review.flag && /* @__PURE__ */ React.createElement(Checkbox, { label: "Send to review individually", checked: reviewFlag, onChange: () => setReviewFlag(!reviewFlag) }), review.designation && /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(ReviewerPicker, { candidates, value: reviewBy, onChange: setReviewBy }), /* @__PURE__ */ React.createElement(Select, { label: "Review tier", options: tierOptions(tiers, "(reviewer's tier, then board default)"), value: reviewTier, onChange: (e) => setReviewTier(e.target.value) })), refusal && /* @__PURE__ */ React.createElement(TpRefusal, { text: refusal }), /* @__PURE__ */ React.createElement(Button, { variant: "primary", size: "lg", full: true, disabled: busy || completionFields.some(({ name, required }) => required && TidepoolRules.whyBlank(fields[name] ?? "")), onClick: submit }, "Done"), /* @__PURE__ */ React.createElement(Button, { variant: "ghost", size: "lg", full: true, disabled: busy, onClick: onClose }, "Not yet")))
  );
}
function App() {
  const { Toast, Button, IdChip } = window.TidepoolDesignSystem_8a0ead;
  const [data, setData] = React.useState(null);
  const [tab, setTabRaw] = React.useState("triage");
  const [memoryFocus, setMemoryFocus] = React.useState(null);
  const [conversationId, setConversationId] = React.useState(null);
  const [objectionDrafts, setObjectionDrafts] = React.useState({});
  const [tabDir, setTabDir] = React.useState("right");
  const [toast, setToast] = React.useState(null);
  const [wash, setWash] = React.useState(null);
  const [addChildParent, setAddChildParent] = React.useState(null);
  const [placeFrom, setPlaceFrom] = React.useState(null);
  const [actionsTask, setActionsTask] = React.useState(null);
  const [editTaskCard, setEditTaskCard] = React.useState(null);
  const [cancelTaskCard, setCancelTaskCard] = React.useState(null);
  const [stopTaskCard, setStopTaskCard] = React.useState(null);
  const [completeHumanCard, setCompleteHumanCard] = React.useState(null);
  const [deepLinkQuestionId, setDeepLinkQuestionId] = React.useState(
    () => new URLSearchParams(location.search).get("question")
  );
  const [notifPermission, setNotifPermission] = React.useState(
    () => typeof Notification !== "undefined" ? Notification.permission : "unsupported"
  );
  const [translationEnabled, setTranslationEnabled] = React.useState(true);
  React.useEffect(() => {
    api("GET /api/settings/display-language").then(({ language }) => setTranslationEnabled(language !== "English")).catch(() => {
    });
  }, []);
  const onTranslateProp = translationEnabled ? translateTarget : void 0;
  const tabOrder = tabs.map((x) => x.key);
  const pointersDown = React.useRef(/* @__PURE__ */ new Set());
  const tabRef = React.useRef(tab);
  tabRef.current = tab;
  React.useEffect(() => {
    const subscribeIfGranted = () => registerServiceWorker().then((reg) => {
      if (reg && typeof Notification !== "undefined" && Notification.permission === "granted") {
        subscribeToPush(reg).catch(() => {
        });
      }
    });
    subscribeIfGranted();
    if (typeof Notification === "undefined" || !navigator.permissions) return;
    let status;
    let unmounted = false;
    const onChange = () => {
      setNotifPermission(Notification.permission);
      subscribeIfGranted();
    };
    navigator.permissions.query({ name: "notifications" }).then((s) => {
      if (unmounted) return;
      status = s;
      status.addEventListener("change", onChange);
      setNotifPermission(Notification.permission);
    }).catch(() => {
    });
    return () => {
      unmounted = true;
      status?.removeEventListener("change", onChange);
    };
  }, []);
  React.useEffect(() => {
    api("GET /api/settings/timezone").then(({ tz }) => {
      const observed = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (observed && observed !== tz) return api("/api/settings/timezone", { tz: observed });
    }).catch(() => {
    });
  }, []);
  const enableNotifications = async () => {
    try {
      const permission = await Notification.requestPermission();
      setNotifPermission(permission);
      if (permission === "granted") {
        const reg = await registerServiceWorker();
        await subscribeToPush(reg);
        say("success", "notifications enabled", "questions outside quiet hours arrive immediately");
      }
    } catch (err) {
      say("danger", "failed to enable notifications", String(err.message || err));
    }
  };
  const [enteringTriage, setEnteringTriage] = React.useState(false);
  const lastRead = React.useRef(0);
  const readBoard = async (show) => {
    const read = ++lastRead.current;
    const isLast = () => read === lastRead.current;
    try {
      const fresh = await fetchData();
      if (isLast()) setData((shown) => show(fresh, shown));
      return fresh;
    } finally {
      if (isLast()) setEnteringTriage(false);
    }
  };
  const refreshFull = () => readBoard((fresh) => fresh).then(() => {
  }, () => {
  });
  const applyTab = (next) => {
    setTabRaw((prev) => {
      if (next !== prev) setTabDir(tabOrder.indexOf(next) > tabOrder.indexOf(prev) ? "right" : "left");
      return next;
    });
    if (next === "triage" && tabRef.current !== "triage") setEnteringTriage(true);
    refreshFull();
  };
  const leaveGuard = React.useRef(null);
  const setTab = (next) => {
    if (leaveGuard.current) {
      leaveGuard.current(() => applyTab(next));
      return;
    }
    applyTab(next);
  };
  React.useEffect(() => {
    refreshFull();
    const dn = (e) => {
      if (e.isPrimary) pointersDown.current.clear();
      pointersDown.current.add(e.pointerId);
    };
    const up = (e) => {
      pointersDown.current.delete(e.pointerId);
    };
    window.addEventListener("pointerdown", dn);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    const iv = setInterval(() => {
      if (pointersDown.current.size > 0 || tabRef.current === "triage") return;
      refreshFull();
    }, 15e3);
    return () => {
      clearInterval(iv);
      window.removeEventListener("pointerdown", dn);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, []);
  React.useEffect(() => {
    lucide.createIcons();
  });
  const dismissToast = React.useCallback(() => {
    setToast((cur) => cur && !cur.leaving ? { ...cur, leaving: true } : cur);
    setTimeout(() => setToast(null), 260);
  }, []);
  React.useEffect(() => {
    if (!toast || toast.leaving) return;
    const t = setTimeout(dismissToast, 3200);
    return () => clearTimeout(t);
  }, [toast, dismissToast]);
  const say = (kind, msg, detail) => setToast({ kind, msg, detail });
  const runWash = (label, emoji, apply) => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      apply();
      return;
    }
    setWash({ label, emoji });
    setTimeout(apply, WASH_MS * 0.4);
    setTimeout(() => setWash(null), WASH_MS + 50);
  };
  const refresh = () => readBoard((fresh, shown) => tab === "triage" && !enteringTriage && shown ? { ...fresh, questions: shown.questions } : fresh);
  const answerNow = async (q, a, amendment, comment, stopApproval) => {
    const answered = await api("POST /api/tasks/:id/answer", { params: { id: q.id }, body: { answers: a, triage: true, amendment, comment, stop_approval: stopApproval } });
    if (answered.settled_by_observation) say("warn", "settled by the board, not by your answer", SETTLED_BY_OBSERVATION_COPY[answered.settled_by_observation]);
    const open = await stillOpenQuestion(answered, q.id);
    return open && { ...toQuestionCardShape(open, {}), agentIcon: q.agentIcon, landing: null };
  };
  const scratchAdd = async (text) => {
    try {
      const l = await api("POST /api/triage/scratchpad", { body: { line: text } });
      return { id: l.id, text: l.line };
    } catch (err) {
      say("danger", "scratchpad failed", String(err.message || err));
      throw err;
    }
  };
  const loadPreview = async () => {
    const { queue } = await api("GET /api/triage");
    return queue.map((t) => ({
      id: t.id,
      title: liveTitle(t),
      assignee: t.assignee ?? void 0,
      assigneeIcon: t.assignee ? data.icons[t.assignee] : void 0,
      risk: !!t.risk_flag,
      blocked: t.status === "blocked",
      frontInserted: t.front_inserted
    }));
  };
  const loadLanding = async () => {
    const board = await api("GET /api/tasks");
    return Object.fromEntries(
      board.filter((t) => t.type === "question" && t.landing).map((t) => [t.id, t.landing])
    );
  };
  const closeTriage = (body) => api("POST /api/triage/close", { body });
  const commitTriage = async (answers, scratch) => {
    let result;
    try {
      result = await closeTriage({
        // kit dispositions already speak the domain vocabulary
        scratchpad: scratch.filter((s) => typeof s.id === "number").map((s) => ({ id: s.id, disposition: s.kind }))
      });
    } catch (err) {
      refresh();
      say("danger", "triage commit failed \u2014 nothing applied", String(err.message || err));
      return;
    }
    for (const [qid, a] of Object.entries(answers)) {
      if (!a) continue;
      const q = data.questions.find((x) => x.id === qid);
      if (q && q.blocking) markFront(q.blocking);
    }
    const answered = Object.values(answers).filter(Boolean).length;
    const summary = [];
    if (answered) summary.push(`${answered} answered`);
    if (scratch.length) summary.push(`${scratch.length} scratchpad applied`);
    let message = "triage committed";
    if (result.outcome === "closed_now") {
      message = "triage committed \u2014 session closed";
      summary.push("immediate poll fired");
    } else if (result.outcome === "already_closed_by_timeout") {
      const closed = new Date(result.closed_at);
      const hhmm = `${String(closed.getHours()).padStart(2, "0")}:${String(closed.getMinutes()).padStart(2, "0")}`;
      message = "triage committed \u2014 session already timed out";
      summary.push(`session closed at ${hhmm}; staged steering was already applied`);
    }
    runWash("The tide is going out.", "\u{1F30A}", () => {
      setTab("queue");
      say("success", message, summary.join(" \xB7 "));
    });
  };
  const closeTriageSession = async () => {
    try {
      const result = await closeTriage({ close_only: true });
      await refresh();
      if (result.outcome === "closed_now") {
        say("success", "triage session closed", "pickup resumed \xB7 immediate poll fired");
      } else {
        say("info", "triage session was already closed", "pickup was not stopped");
      }
    } catch (err) {
      say("danger", "failed to close triage session", String(err.message || err));
    }
  };
  const sayPollFired = (fresh, shown) => {
    if (fresh.pickupHalt) {
      const { kind, msg, detail } = fresh.pickupHalt.toast;
      say(kind, msg, detail);
    } else {
      say("success", "moved to front \u2014 immediate poll fired", shown);
    }
  };
  const moveFront = async (id) => {
    try {
      const { poll_fired } = await api("POST /api/tasks/:id/move", { params: { id }, body: { after: null } });
      markFront(id);
      const fresh = await refresh();
      const row = fresh.queue.find((t) => t.id === id);
      const waiting = row?.skipped ? row.skipReason ? `skipped \xB7 ${row.skipReason}` : "skipped" : row?.heldReason && `held \xB7 ${row.heldReason}`;
      if (poll_fired) sayPollFired(fresh, waiting ?? id);
      else say("info", "moved to front", waiting ?? (row?.blocked && row.skipReason ? `blocked \xB7 ${row.skipReason}` : "reordered only \u2014 press \u2191 again to run it now"));
    } catch (err) {
      say("danger", "move failed", String(err.message || err));
    }
  };
  const doneHuman = async (id) => {
    const { title, blocking } = data.humanTasks.find((t) => t.id === id);
    try {
      setCompleteHumanCard({ ...await api("GET /api/tasks/:id", { params: { id } }), title, blocking });
    } catch (err) {
      say("danger", "could not open the completion dialog", String(err.message || err));
    }
  };
  const togglePause = async () => {
    const next = !data.paused;
    try {
      await api("/api/pause", { paused: next });
      await refresh();
      say(
        next ? "info" : "success",
        next ? "pickup paused" : "pickup resumed",
        next ? data.slot?.taskId ? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(IdChip, { id: data.slot.taskId, style: { display: "inline-block", verticalAlign: "bottom" } }), " finishes \xB7 nothing new starts") : "nothing starts until resumed" : "immediate poll fired"
      );
    } catch (err) {
      say("danger", "pause toggle failed", String(err.message || err));
    }
  };
  const setSpendDown = async (provider, window2, active) => {
    try {
      await api("/api/spend-down", { provider, window: window2, active });
      await refresh();
      say(
        active ? "warn" : "info",
        active ? `spend-down armed \xB7 ${provider} ${window2}` : `spend-down cancelled \xB7 ${provider} ${window2}`,
        active ? "pace line off for the bound window (or the next one to open) \u2014 burns to the 100% cap, expires at that window's reset" : "pace line back on"
      );
    } catch (err) {
      say("danger", "spend-down failed", String(err.message || err));
    }
  };
  const reorder = async (next, movedId) => {
    try {
      const idx = next.findIndex((t) => t.id === movedId);
      const after = idx <= 0 ? null : next[idx - 1].id;
      setData((d) => ({ ...d, queue: next }));
      const { poll_fired } = await api("POST /api/tasks/:id/move", { params: { id: movedId }, body: { after } });
      const fresh = await refresh();
      const position = fresh.queue.findIndex((t) => t.id === movedId) + 1;
      if (poll_fired) sayPollFired(fresh, movedId);
      else say("info", "queue reordered", position === 0 ? movedId : `${movedId} \u2192 position ${position}`);
    } catch (err) {
      await refresh();
      say("danger", "reorder failed", String(err.message || err));
    }
  };
  const register = async (fields) => {
    try {
      const t = await api("POST /api/tasks", { body: fields });
      runWash("Into the pool.", "\u{1FAE7}", () => {
        setTab("queue");
        say("info", "registered \u2014 appended to queue tail", t.notice ?? t.id);
      });
    } catch (err) {
      if (!(err instanceof ApiError) || err.status !== 422) say("danger", "registration failed", String(err.message || err));
      throw err;
    }
  };
  const addChild = async (fields) => {
    try {
      const t = await api("POST /api/tasks", { body: fields });
      say(
        "info",
        t.type === "question" ? "sent for approval" : "child added \u2014 queued after its parent",
        [t.warning, t.notice].filter(Boolean).join(" \xB7 ") || t.id
      );
      await refreshFull();
    } catch (err) {
      say("danger", "add child failed", String(err.message || err));
      throw err;
    }
  };
  const placeRoot = async (fields) => {
    if (!placeFrom || !("title" in fields)) return;
    const { type: _type, parent_id: _parent, decompose_reason, review_flag: _review, ...root } = fields;
    try {
      const t = await api("POST /api/tasks/:id/place", { params: { id: placeFrom.id }, body: { ...root, reason: decompose_reason } });
      say("info", "placed in another workspace \u2014 queued after the task it came from", t.id);
      await refreshFull();
    } catch (err) {
      say("danger", "place in another workspace failed", String(err.message || err));
      throw err;
    }
  };
  const leaveDeepLink = () => {
    history.replaceState(null, "", location.pathname);
    setDeepLinkQuestionId(null);
  };
  const closeConversation = () => {
    setConversationId(null);
    displayedReported().then(() => api("GET /api/conversations")).then(({ conversations }) => setData((d) => d && { ...d, conversations })).catch(() => {
    });
  };
  const openMemoryEntry = (id) => {
    leaveDeepLink();
    closeConversation();
    setActionsTask(null);
    setMemoryFocus(id);
    setTab("settings");
  };
  const conversation = conversationId && /* @__PURE__ */ React.createElement(
    ConversationScreen,
    {
      key: conversationId,
      rootId: conversationId,
      icons: data?.icons ?? {},
      drafts: objectionDrafts,
      onDraft: (entryId, text) => setObjectionDrafts((prev) => ({ ...prev, [entryId]: text })),
      onObjected: (entry) => setObjectionDrafts(({ [entry.id]: _, ...rest }) => rest),
      onOpenConversation: setConversationId,
      onOpenMemoryEntry: openMemoryEntry,
      onClose: closeConversation
    }
  );
  if (deepLinkQuestionId) {
    return /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement(
      QuestionDeepLinkView,
      {
        questionId: deepLinkQuestionId,
        onTranslate: onTranslateProp,
        onDone: (answeredTask) => {
          if (answeredTask?.blocking) markFront(answeredTask.blocking);
          leaveDeepLink();
          setEnteringTriage(true);
          refreshFull();
        },
        onOpenSettings: () => {
          leaveDeepLink();
          setTab("settings");
        },
        onOpenConversation: setConversationId
      }
    ), conversation);
  }
  if (!data) {
    return /* @__PURE__ */ React.createElement("div", { style: { height: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "var(--surface-page)" } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: "var(--text-2xl)", color: "var(--tide-5)" } }, "tidepool"));
  }
  const unreadCount = data.conversations.filter(hasUnread).length;
  return /* @__PURE__ */ React.createElement("div", { style: { height: "100vh", display: "flex", flexDirection: "column", background: "var(--surface-page)", boxShadow: "0 0 40px rgba(23,33,30,0.12)", position: "relative", overflow: "hidden" } }, wash && /* @__PURE__ */ React.createElement(TpTideWash, { label: wash.label, emoji: wash.emoji, duration: WASH_MS }), /* @__PURE__ */ React.createElement("header", { style: { display: "flex", alignItems: "center", gap: 8, padding: "14px 16px 10px", borderBottom: "1px solid var(--border-hairline)", position: "sticky", top: 0, background: "var(--surface-page)", zIndex: 10 } }, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: 22, color: "var(--tide-5)" } }, "tidepool"), /* @__PURE__ */ React.createElement("span", { style: { marginLeft: "auto", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: data.paused ? "var(--rock-4)" : "var(--text-muted)" } }, data.paused ? "pickup paused \xB7 " : "", data.questions.length, " questions \xB7 ", unreadCount, " unread \xB7 queue ", data.queue.length)), data.triageActive && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", borderBottom: "1px solid var(--sun-2)", background: "var(--sun-1)" } }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1, fontSize: "var(--text-sm)", color: "var(--text-body)" } }, "triage in progress \u2014 pickup is stopped"), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: closeTriageSession }, "close triage session")), notifPermission === "default" && "serviceWorker" in navigator && "PushManager" in window && /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 10, padding: "10px 16px", borderBottom: "1px solid var(--border-hairline)", background: "var(--rock-2)" } }, /* @__PURE__ */ React.createElement("span", { style: { flex: 1, fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "Enable notifications to get questions outside quiet hours the moment they're asked."), /* @__PURE__ */ React.createElement(Button, { variant: "secondary", onClick: enableNotifications }, "Enable")), /* @__PURE__ */ React.createElement("main", { className: "tp-scroll", style: { flex: 1, minHeight: 0, overflowY: tab === "board" ? "hidden" : "auto", paddingBottom: tab === "board" ? 56 : 76, boxSizing: "border-box" } }, /* @__PURE__ */ React.createElement("div", { key: tab, className: tabDir === "right" ? "tp-tab-right" : "tp-tab-left", style: tab === "board" ? { height: "100%" } : { minHeight: "100%" } }, tab === "triage" && !enteringTriage && (data.questions.length || data.conversations.length || data.scratchpad.length || data.triageActive ? /* @__PURE__ */ React.createElement(
    TriageScreen,
    {
      data,
      conversationOpen: conversationId !== null,
      onCommit: commitTriage,
      onAnswer: answerNow,
      onScratchAdd: scratchAdd,
      loadPreview,
      loadLanding,
      onTranslate: onTranslateProp,
      onOpenConversation: setConversationId,
      onOpenSettings: () => setTab("settings")
    }
  ) : /* @__PURE__ */ React.createElement("div", { style: { padding: "64px 24px", textAlign: "center" } }, /* @__PURE__ */ React.createElement("div", { style: { fontSize: 28, marginBottom: 6 } }, "\u{1F41A}"), /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-display)", fontStyle: "italic", fontSize: "var(--text-2xl)", color: "var(--tide-5)", marginBottom: 8 } }, "Low tide. Go enjoy your coffee."), /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: "var(--text-secondary)" } }, "the pool refills as tasks come in."))), tab === "board" && /* @__PURE__ */ React.createElement(BoardScreen, { data, onOpenTask: setActionsTask }), tab === "queue" && /* @__PURE__ */ React.createElement(QueueScreen, { data, paused: data.paused, onTogglePause: togglePause, spendDown: data.spendDown, humanShares: data.humanShares, onSpendDown: setSpendDown, onFront: moveFront, onDoneHuman: doneHuman, onReorder: reorder }), tab === "register" && /* @__PURE__ */ React.createElement(RegisterScreen, { onRegister: register }), tab === "settings" && /* @__PURE__ */ React.createElement(SettingsScreen, { say, memoryFocus, registerLeaveGuard: (fn) => {
    leaveGuard.current = fn;
  } }))), toast && /* @__PURE__ */ React.createElement("div", { style: { position: "fixed", bottom: 86, left: "50%", transform: "translateX(-50%)", zIndex: 50, width: "calc(100% - 32px)", maxWidth: 408 } }, /* @__PURE__ */ React.createElement("div", { className: toast.leaving ? "tp-toast-out" : "tp-toast-in" }, /* @__PURE__ */ React.createElement(Toast, { kind: toast.kind, detail: toast.detail, onDismiss: dismissToast }, toast.msg))), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!addChildParent, onClose: () => setAddChildParent(null) }, addChildParent && /* @__PURE__ */ React.createElement(RegisterScreen, { parentTask: addChildParent, onRegister: addChild, onClose: () => setAddChildParent(null) })), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!placeFrom, onClose: () => setPlaceFrom(null) }, placeFrom && /* @__PURE__ */ React.createElement(RegisterScreen, { parentTask: placeFrom, mode: "place", onRegister: placeRoot, onClose: () => setPlaceFrom(null) })), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!actionsTask, onClose: () => setActionsTask(null) }, actionsTask && /* @__PURE__ */ React.createElement(
    TaskActionsDialog,
    {
      task: actionsTask,
      onOpenConversation: setConversationId,
      onAddChild: () => {
        setAddChildParent(actionsTask);
        setActionsTask(null);
      },
      onPlace: () => {
        setPlaceFrom(actionsTask);
        setActionsTask(null);
      },
      onEdit: () => {
        setEditTaskCard(actionsTask);
        setActionsTask(null);
      },
      onCancel: () => {
        setCancelTaskCard(actionsTask);
        setActionsTask(null);
      },
      onStop: () => {
        setStopTaskCard(actionsTask);
        setActionsTask(null);
      },
      onClose: () => setActionsTask(null)
    }
  )), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!editTaskCard, onClose: () => setEditTaskCard(null) }, editTaskCard && /* @__PURE__ */ React.createElement(EditTaskDialog, { taskCard: editTaskCard, say, onSaved: refreshFull, onClose: () => setEditTaskCard(null) })), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!cancelTaskCard, onClose: () => setCancelTaskCard(null) }, cancelTaskCard && /* @__PURE__ */ React.createElement(CancelTaskDialog, { task: cancelTaskCard, say, onCancelled: refreshFull, onClose: () => setCancelTaskCard(null) })), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!stopTaskCard, onClose: () => setStopTaskCard(null) }, stopTaskCard && /* @__PURE__ */ React.createElement(StopTaskDialog, { task: stopTaskCard, say, onStopped: refreshFull, onClose: () => setStopTaskCard(null) })), /* @__PURE__ */ React.createElement(PortalDialog, { open: !!completeHumanCard, onClose: () => setCompleteHumanCard(null) }, completeHumanCard && /* @__PURE__ */ React.createElement(CompleteHumanTaskDialog, { task: completeHumanCard, say, onCompleted: refreshFull, onClose: () => setCompleteHumanCard(null) })), conversation, /* @__PURE__ */ React.createElement("nav", { style: { position: "fixed", bottom: 0, left: "50%", transform: "translateX(-50%)", width: "100%", maxWidth: 440, display: "flex", background: "var(--surface-card)", borderTop: "1px solid var(--border-hairline)", zIndex: 20 } }, tabs.map((t) => {
    const active = tab === t.key;
    return /* @__PURE__ */ React.createElement(
      "button",
      {
        key: t.key,
        onClick: () => {
          setMemoryFocus(null);
          setTab(t.key);
        },
        style: {
          flex: 1,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 3,
          padding: "10px 0 12px",
          minHeight: 56,
          background: "none",
          border: "none",
          cursor: "pointer",
          color: active ? "var(--tide-4)" : "var(--text-muted)",
          borderTop: `2px solid ${active ? "var(--tide-4)" : "transparent"}`,
          marginTop: -1
        }
      },
      /* @__PURE__ */ React.createElement("i", { "data-lucide": t.icon, style: { width: 20, height: 20 } }),
      /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-2xs)", fontFamily: "var(--font-mono)" } }, t.label.toLowerCase()),
      t.key === "triage" && data.questions.length + unreadCount > 0 && !active && /* @__PURE__ */ React.createElement("span", { style: { position: "absolute", transform: "translate(16px, -2px)", minWidth: 15, height: 15, borderRadius: 999, background: "var(--tide-4)", color: "#fff", fontFamily: "var(--font-mono)", fontSize: 10, lineHeight: "15px", padding: "0 3px" } }, data.questions.length + unreadCount)
    );
  })));
}
(function mountWhenReady(tries) {
  if (window.TidepoolDesignSystem_8a0ead) {
    ReactDOM.createRoot(document.getElementById("root")).render(/* @__PURE__ */ React.createElement(App, null));
  } else if (tries > 0) {
    setTimeout(() => mountWhenReady(tries - 1), 100);
  } else {
    document.getElementById("root").innerHTML = '<p style="padding:24px;font-family:monospace;font-size:12px;color:#5c6b66">_ds_bundle.js failed to load \u2014 recompile the design system.</p>';
  }
})(50);
