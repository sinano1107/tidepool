/* @ds-bundle: {"format":4,"namespace":"TidepoolDesignSystem_8a0ead","components":[{"name":"Button","sourcePath":"design-system/components/actions/Button.jsx"},{"name":"IconButton","sourcePath":"design-system/components/actions/IconButton.jsx"},{"name":"AgentChip","sourcePath":"design-system/components/board/AgentChip.jsx"},{"name":"IdChip","sourcePath":"design-system/components/board/IdChip.jsx"},{"name":"LogEntry","sourcePath":"design-system/components/board/LogEntry.jsx"},{"name":"QueueItem","sourcePath":"design-system/components/board/QueueItem.jsx"},{"name":"RiskFlag","sourcePath":"design-system/components/board/RiskFlag.jsx"},{"name":"StatusBadge","sourcePath":"design-system/components/board/StatusBadge.jsx"},{"name":"TaskCard","sourcePath":"design-system/components/board/TaskCard.jsx"},{"name":"TypeBadge","sourcePath":"design-system/components/board/TypeBadge.jsx"},{"name":"Checkbox","sourcePath":"design-system/components/forms/Checkbox.jsx"},{"name":"FieldRow","sourcePath":"design-system/components/forms/FieldRow.jsx"},{"name":"Input","sourcePath":"design-system/components/forms/Input.jsx"},{"name":"Select","sourcePath":"design-system/components/forms/Select.jsx"},{"name":"Switch","sourcePath":"design-system/components/forms/Switch.jsx"},{"name":"NavRow","sourcePath":"design-system/components/navigation/NavRow.jsx"},{"name":"ScreenHeader","sourcePath":"design-system/components/navigation/ScreenHeader.jsx"},{"name":"Card","sourcePath":"design-system/components/surfaces/Card.jsx"},{"name":"FadeScroll","sourcePath":"design-system/components/surfaces/FadeScroll.jsx"},{"name":"Dialog","sourcePath":"design-system/components/surfaces/Dialog.jsx"},{"name":"Tag","sourcePath":"design-system/components/surfaces/Tag.jsx"},{"name":"Toast","sourcePath":"design-system/components/surfaces/Toast.jsx"}]} */

(() => {

const __ds_ns = (window.TidepoolDesignSystem_8a0ead = window.TidepoolDesignSystem_8a0ead || {});

const __ds_scope = {};

(__ds_ns.__errors = __ds_ns.__errors || []);

// design-system/components/actions/Button.jsx
try { (() => {
const btnBase = {
  fontFamily: "var(--font-ui)",
  fontWeight: "var(--weight-semibold)",
  border: "none",
  borderRadius: "var(--radius-full)",
  cursor: "pointer",
  transition: "background var(--duration-quick) var(--ease-tidal), color var(--duration-quick) var(--ease-tidal), box-shadow var(--duration-quick) var(--ease-tidal)",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: "6px",
  whiteSpace: "nowrap"
};
const btnSizes = {
  sm: { fontSize: "var(--text-sm)", padding: "6px 14px", minHeight: "30px" },
  md: { fontSize: "var(--text-md)", padding: "9px 20px", minHeight: "38px" },
  lg: { fontSize: "var(--text-md)", padding: "11px 24px", minHeight: "44px" }
};
const btnVariants = {
  primary: { background: "var(--action-primary)", color: "#fff", boxShadow: "var(--shadow-primary)" },
  secondary: { background: "var(--surface-card)", color: "var(--tide-5)", boxShadow: "var(--shadow-raised)" },
  ghost: { background: "transparent", color: "var(--text-secondary)" },
  danger: { background: "var(--coral-1)", color: "var(--coral-4)" }
};
const btnHover = {
  primary: { background: "var(--action-primary-hover)" },
  secondary: { background: "var(--surface-hover)" },
  ghost: { background: "var(--surface-hover)", color: "var(--text-body)" },
  danger: { background: "var(--coral-2)" }
};
function Button({ variant = "primary", size = "md", full = false, disabled = false, children, onClick, style, ...rest }) {
  const [hover, setHover] = React.useState(false);
  return /* @__PURE__ */ React.createElement(
    "button",
    {
      ...rest,
      onClick: disabled ? void 0 : onClick,
      disabled,
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      style: {
        ...btnBase,
        ...btnSizes[size],
        ...btnVariants[variant],
        ...hover && !disabled ? btnHover[variant] : {},
        ...full ? { width: "100%" } : {},
        ...disabled ? { opacity: 0.45, cursor: "default" } : {},
        ...style
      }
    },
    children
  );
}
Object.assign(__ds_scope, { Button });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/actions/Button.jsx", error: String((e && e.message) || e) }); }

// design-system/components/actions/IconButton.jsx
try { (() => {
function IconButton({ label, size = "md", variant = "ghost", disabled = false, children, onClick, style }) {
  const [hover, setHover] = React.useState(false);
  const px = size === "sm" ? 28 : size === "lg" ? 44 : 36;
  return /* @__PURE__ */ React.createElement(
    "button",
    {
      "aria-label": label,
      title: label,
      onClick: disabled ? void 0 : onClick,
      disabled,
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      style: {
        width: px,
        height: px,
        padding: 0,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        border: "none",
        borderRadius: "var(--radius-full)",
        boxShadow: variant === "outline" ? "var(--shadow-raised)" : "none",
        background: hover && !disabled ? "var(--surface-hover)" : variant === "outline" ? "var(--surface-card)" : "transparent",
        color: hover && !disabled ? "var(--text-body)" : "var(--text-secondary)",
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.45 : 1,
        transition: "background var(--duration-quick) var(--ease-tidal)",
        ...style
      }
    },
    children
  );
}
Object.assign(__ds_scope, { IconButton });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/actions/IconButton.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/AgentChip.jsx
try { (() => {
const chipPalette = ["var(--tide-3)", "var(--sun-3)", "var(--coral-3)", "var(--grass-3)", "var(--rock-5)"];
function isSingleGrapheme(value) {
  if (!value) return false;
  const segments = [...new Intl.Segmenter().segment(value)];
  return segments.length === 1 && segments[0].segment === value;
}
const BOARD_MARK_VIEWBOX = "76 76 360 360";
const BOARD_MARK_PATH = "M 384.1 223.0 L 388.8 220.8 L 393.2 218.2 L 397.3 215.1 L 401.2 211.7 L 404.8 208.1 L 408.1 204.2 L 411.1 200.0 L 413.8 195.6 L 416.1 191.0 L 418.0 186.2 L 419.4 181.2 L 420.2 176.0 L 420.6 170.8 L 420.3 165.6 L 419.6 160.5 L 418.4 155.5 L 416.8 150.6 L 414.8 145.8 L 412.5 141.3 L 409.9 136.8 L 407.0 132.6 L 403.7 128.7 L 400.0 125.0 L 396.0 121.7 L 391.7 118.9 L 387.1 116.5 L 382.2 114.8 L 377.2 113.5 L 372.1 112.8 L 367.1 112.6 L 362.0 112.8 L 357.1 113.4 L 352.2 114.2 L 347.4 115.3 L 342.6 116.6 L 337.9 118.3 L 333.3 120.2 L 328.8 122.5 L 324.5 125.3 L 320.4 128.4 L 316.7 132.0 L 313.4 136.0 C 299.2 156.7 306.1 162.0 252.4 152.2 L 241.4 150.8 L 230.2 150.6 L 219.1 151.5 L 208.2 153.4 L 197.5 156.2 L 187.1 159.7 L 177.0 164.0 L 167.2 168.9 L 157.6 174.5 L 148.4 180.7 L 139.7 187.7 L 131.5 195.4 L 124.1 203.9 L 117.6 213.2 L 112.1 223.2 L 107.8 233.8 L 104.7 244.8 L 102.8 256.0 L 102.1 267.4 L 102.5 278.7 L 103.9 289.8 L 106.2 300.7 L 109.3 311.4 L 113.1 321.8 L 117.8 331.8 L 123.2 341.4 L 129.5 350.5 L 136.5 359.0 L 144.3 366.8 L 152.7 373.8 L 161.8 380.0 L 171.3 385.4 L 181.2 390.0 L 191.5 393.8 L 202.0 396.9 L 212.7 399.2 L 223.5 400.9 L 234.6 401.8 L 245.8 401.7 L 257.0 400.7 L 268.1 398.6 L 279.0 395.3 L 289.5 390.8 L 299.4 385.1 L 308.5 378.2 L 316.8 370.5 L 324.3 361.9 L 330.9 352.8 L 336.6 343.1 L 341.6 333.2 L 345.8 322.9 L 349.3 312.4 L 352.1 301.7 L 354.0 290.8 L 355.1 279.8 C 356.5 225.2 360.9 232.7 384.1 223.0 Z";
function AgentChip({ name = "", icon, human = false, board = false, size = "md", style }) {
  const px = size === "sm" ? 20 : 26;
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = hash * 31 + name.charCodeAt(i) | 0;
  const glyph = human ? "\u{1F9CD}" : isSingleGrapheme(icon) ? icon : void 0;
  const bg = glyph || board ? "var(--tide-1)" : chipPalette[Math.abs(hash) % chipPalette.length];
  const initials = name.split(/[-_ ]/).map((w) => w[0]).join("").slice(0, 2);
  return /* @__PURE__ */ React.createElement("span", { title: human ? "you" : name, style: { display: "inline-flex", alignItems: "center", gap: 6, ...style } }, /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true", style: {
    width: px,
    height: px,
    borderRadius: "50%",
    background: bg,
    color: "#fff",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    fontFamily: "var(--font-mono)",
    fontSize: glyph ? px * 0.58 : px * 0.42,
    fontWeight: 500,
    flexShrink: 0
  } }, board ? /* @__PURE__ */ React.createElement("svg", { viewBox: BOARD_MARK_VIEWBOX, width: px * 0.58, height: px * 0.58, style: { fill: "currentColor", color: "var(--tide-4)" } }, /* @__PURE__ */ React.createElement("path", { d: BOARD_MARK_PATH })) : glyph || initials), size !== "sm" && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-xs)", color: "var(--text-secondary)" } }, human ? "you" : name));
}
Object.assign(__ds_scope, { AgentChip });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/AgentChip.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/IdChip.jsx
try { (() => {
function IdChip({ id, style }) {
  return /* @__PURE__ */ React.createElement(
    "span",
    {
      title: id,
      style: {
        maxWidth: "9ch",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        fontFamily: "var(--font-mono)",
        fontSize: "var(--text-2xs)",
        color: "var(--text-muted)",
        flexShrink: 0,
        ...style
      }
    },
    id
  );
}
Object.assign(__ds_scope, { IdChip });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/IdChip.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/LogEntry.jsx
try { (() => {
const kindColors = {
  decision: "var(--text-body)",
  completion: "var(--grass-4)",
  escalation: "var(--sun-4)",
  objection: "var(--coral-4)"
};
function LogEntry({ entry = {}, onObject, onExpand, onOpenMemoryEntry, objectionLabels = {}, active = false, style, children }) {
  const { time, taskId, agent, agentIcon, human = false, kind = "decision", text, objection, bundledObjection, cause, causeEntries = [], causeEvidence, memoryEntries = [], unread = false } = entry;
  const completion = kind === "completion";
  const clickable = !!onObject;
  const causeText = cause === "uncertain" ? "cause: not yet determined (uncertain)" : cause ? `cause: ${cause}` : null;
  const entryLinks = (ids) => ids.map((id) => /* @__PURE__ */ React.createElement(React.Fragment, { key: id }, " ", /* @__PURE__ */ React.createElement(
    "a",
    {
      href: `#memory-entry-${id}`,
      onClick: (e) => {
        e.preventDefault();
        onOpenMemoryEntry?.(id);
      },
      style: { color: "var(--tide-4)" }
    },
    `#${id}`
  )));
  const causeNote = causeText && /* @__PURE__ */ React.createElement("span", { style: { color: "var(--text-muted)" } }, /* @__PURE__ */ React.createElement("span", null, causeText), entryLinks(causeEntries), causeEvidence && ` \u2014 ${causeEvidence}`);
  const band = { display: "flex", flexDirection: "column", gap: 8, marginTop: 6, padding: "6px 10px", borderRadius: "var(--radius-xs)", fontSize: "var(--text-xs)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" };
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      className: "tp-log-entry",
      "data-clickable": clickable ? "" : void 0,
      "data-active": active ? "" : void 0,
      style: {
        display: "grid",
        gridTemplateColumns: onExpand ? "minmax(0, 1fr) auto" : "minmax(0, 1fr)",
        alignItems: "start",
        gap: "0 10px",
        padding: "10px 12px",
        background: completion ? "var(--grass-1)" : void 0,
        borderBottom: "1px solid var(--border-hairline)",
        borderLeft: unread ? "2px solid var(--tide-4)" : "2px solid transparent",
        ...style
      }
    },
    /* @__PURE__ */ React.createElement(
      "div",
      {
        onClick: clickable ? onObject : void 0,
        role: clickable ? "button" : void 0,
        tabIndex: clickable ? 0 : void 0,
        onKeyDown: clickable ? (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onObject();
          }
        } : void 0,
        style: { minWidth: 0 }
      },
      children ?? /* @__PURE__ */ React.createElement(React.Fragment, null, /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 6, fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, /* @__PURE__ */ React.createElement("span", null, time), /* @__PURE__ */ React.createElement(__ds_scope.AgentChip, { name: agent, icon: agentIcon, human, size: "sm" }), /* @__PURE__ */ React.createElement(__ds_scope.IdChip, { id: taskId }), active && /* @__PURE__ */ React.createElement("span", { style: { marginLeft: "auto", color: "var(--coral-4)" } }, "objecting\u2026")), /* @__PURE__ */ React.createElement("div", { style: { fontSize: "var(--text-sm)", color: kindColors[kind], lineHeight: "var(--leading-normal)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, completion && /* @__PURE__ */ React.createElement("strong", { style: { fontWeight: "var(--weight-semibold)", marginRight: 4 } }, "done \u2014"), text))
    ),
    onExpand && /* @__PURE__ */ React.createElement(
      "button",
      {
        type: "button",
        "aria-label": "Expand tree context",
        title: "Expand tree context",
        onClick: onExpand,
        style: { padding: "2px 4px", border: "none", background: "none", color: "var(--text-secondary)", cursor: "pointer", fontSize: "var(--text-sm)", lineHeight: 1 }
      },
      "\u2304"
    ),
    memoryEntries.length > 0 && /* @__PURE__ */ React.createElement("div", { style: { gridColumn: "1 / -1", fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, /* @__PURE__ */ React.createElement("span", null, "entries:"), entryLinks(memoryEntries)),
    (objection || bundledObjection) && /* @__PURE__ */ React.createElement("div", { style: { gridColumn: "1 / -1" } }, objection && /* @__PURE__ */ React.createElement("div", { style: { ...band, background: "var(--coral-1)", color: "var(--coral-4)" } }, /* @__PURE__ */ React.createElement("span", null, objectionLabels.pending ?? "objection", ": ", objection), causeNote), bundledObjection && /* @__PURE__ */ React.createElement("div", { style: { ...band, background: "var(--surface-recessed)", color: "var(--text-muted)" } }, /* @__PURE__ */ React.createElement("span", null, /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", textTransform: "uppercase", letterSpacing: "0.06em", marginRight: 6 } }, objectionLabels.bundled ?? "bundled"), bundledObjection), !objection && causeNote))
  );
}
Object.assign(__ds_scope, { LogEntry });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/LogEntry.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/QueueItem.jsx
try { (() => {
function QueueItem({ position, task = {}, skipped = false, skipReason, heldReason, frontInserted = false, flash = false, isHead = false, draggable = false, onFront, style }) {
  const { id, title, assignee, assigneeIcon } = task;
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      className: "tp-queue-item",
      "data-front": flash ? "" : void 0,
      style: {
        display: "flex",
        flexDirection: "column",
        gap: 2,
        padding: "10px 18px",
        border: skipped ? "1px dashed var(--rock-3)" : "none",
        boxShadow: skipped ? "none" : "var(--shadow-card)",
        borderRadius: "var(--radius-full)",
        opacity: skipped || heldReason ? 0.65 : 1,
        ...style
      }
    },
    /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 12 } }, draggable && /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true", "data-testid": "queue-drag-handle", style: { color: "var(--rock-3)", cursor: "grab", fontSize: 14, lineHeight: 1, letterSpacing: "-2px" } }, "\u283F"), /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)", background: frontInserted ? "var(--surface-card)" : "var(--tide-1)", borderRadius: "var(--radius-full)", padding: "2px 8px", flexShrink: 0 } }, position), /* @__PURE__ */ React.createElement(__ds_scope.IdChip, { id }), /* @__PURE__ */ React.createElement("span", { style: { flex: 1, minWidth: 80, fontSize: "var(--text-sm)", fontWeight: "var(--weight-medium)", color: "var(--text-heading)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" } }, title), task.risk && /* @__PURE__ */ React.createElement(__ds_scope.RiskFlag, null), frontInserted && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--tide-4)" } }, "front-inserted"), /* @__PURE__ */ React.createElement(__ds_scope.AgentChip, { name: assignee, icon: assigneeIcon, size: "sm" }), onFront && // the head row's button is "run now" (tide fill, immediate-poll
    // trigger); every other row is pure reordering — same tide hue so
    // both read as "the queue action," but outlined instead of filled
    // so it never reads as disabled (unlike a neutral/rock treatment,
    // which this design system's own tokens reserve for that)
    /* @__PURE__ */ React.createElement(
      "button",
      {
        className: isHead ? "tp-queue-front-btn" : "tp-queue-promote-btn",
        onClick: onFront,
        title: isHead ? "Run now \u2014 fires an immediate pickup poll" : "Move to front \u2014 reorders only; press again once it is head to run it now",
        style: {
          fontFamily: "var(--font-ui)",
          fontSize: "var(--text-xs)",
          color: "var(--tide-4)",
          background: isHead ? "var(--tide-1)" : "transparent",
          border: isHead ? "none" : "1px solid var(--tide-3)",
          borderRadius: "var(--radius-full)",
          padding: "4px 10px",
          cursor: "pointer",
          flexShrink: 0
        }
      },
      "\u2191"
    )),
    skipped && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--status-skipped-fg)" } }, skipReason ? `skipped \xB7 ${skipReason}` : "skipped"),
    !skipped && heldReason && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--status-skipped-fg)" } }, `held \xB7 ${heldReason}`)
  );
}
Object.assign(__ds_scope, { QueueItem });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/QueueItem.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/RiskFlag.jsx
try { (() => {
function RiskFlag({ style }) {
  return /* @__PURE__ */ React.createElement("span", { style: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-xs)",
    fontWeight: "var(--weight-medium)",
    color: "var(--risk-fg)",
    background: "var(--risk-bg)",
    padding: "2px 8px",
    borderRadius: "var(--radius-xs)",
    whiteSpace: "nowrap",
    ...style
  } }, /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true" }, "\u26A0"), " risk");
}
Object.assign(__ds_scope, { RiskFlag });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/RiskFlag.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/StatusBadge.jsx
try { (() => {
const statusStyles = {
  todo: { color: "var(--status-todo-fg)", background: "var(--status-todo-bg)", boxShadow: "0 2px 8px rgba(29, 106, 102, 0.10)" },
  in_progress: { color: "var(--status-inprogress-fg)", background: "var(--status-inprogress-bg)" },
  blocked: { color: "var(--status-blocked-fg)", background: "var(--status-blocked-bg)" },
  done: { color: "var(--status-done-fg)", background: "var(--status-done-bg)" },
  cancelled: { color: "var(--status-cancelled-fg)", background: "var(--status-cancelled-bg)", textDecoration: "line-through" },
  skipped: { color: "var(--status-skipped-fg)", background: "transparent", border: "1px dashed var(--rock-3)" }
};
function StatusBadge({ status = "todo", style }) {
  return /* @__PURE__ */ React.createElement("span", { style: {
    display: "inline-flex",
    alignItems: "center",
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-xs)",
    fontWeight: "var(--weight-medium)",
    padding: "3px 12px",
    borderRadius: "var(--radius-full)",
    whiteSpace: "nowrap",
    boxSizing: "border-box",
    ...statusStyles[status],
    ...style
  } }, status);
}
Object.assign(__ds_scope, { StatusBadge });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/StatusBadge.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/TaskCard.jsx
try { (() => {
function TaskCard({ task = {}, onClick, style }) {
  const { id, title, status = "todo", type = "work", assignee, assigneeIcon, human = false, risk = false, children: childCount = 0 } = task;
  const [hover, setHover] = React.useState(false);
  const cancelled = status === "cancelled";
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      onClick,
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      style: {
        background: hover ? "var(--surface-hover)" : "var(--surface-card)",
        border: "none",
        borderRadius: "var(--radius-md)",
        boxShadow: "var(--shadow-card)",
        padding: "14px 16px",
        cursor: onClick ? "pointer" : "default",
        transition: "background var(--duration-quick) var(--ease-tidal)",
        ...style
      }
    },
    /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "baseline", gap: 8, marginBottom: 6 } }, /* @__PURE__ */ React.createElement(__ds_scope.IdChip, { id }), /* @__PURE__ */ React.createElement(__ds_scope.TypeBadge, { type, showLabel: false }), risk && /* @__PURE__ */ React.createElement(__ds_scope.RiskFlag, { style: { marginLeft: "auto" } })),
    /* @__PURE__ */ React.createElement("div", { style: {
      fontSize: "var(--text-sm)",
      fontWeight: "var(--weight-medium)",
      color: cancelled ? "var(--text-muted)" : "var(--text-heading)",
      textDecoration: cancelled ? "line-through" : "none",
      marginBottom: 10,
      lineHeight: "var(--leading-tight)"
    } }, title),
    /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", rowGap: 6, minWidth: 0 } }, /* @__PURE__ */ React.createElement(__ds_scope.AgentChip, { name: assignee, icon: assigneeIcon, human, size: "sm" }), /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-secondary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flexShrink: 1 } }, human ? "you" : assignee), childCount > 0 && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--sun-4)", whiteSpace: "nowrap" } }, childCount, " open child", childCount > 1 ? "ren" : ""), /* @__PURE__ */ React.createElement(__ds_scope.StatusBadge, { status, style: { marginLeft: "auto" } }))
  );
}
Object.assign(__ds_scope, { TaskCard });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/TaskCard.jsx", error: String((e && e.message) || e) }); }

// design-system/components/board/TypeBadge.jsx
try { (() => {
const typeStyles = {
  work: { color: "var(--type-work-fg)", symbol: "\u25CF" },
  question: { color: "var(--type-question-fg)", symbol: "?" },
  review: { color: "var(--type-review-fg)", symbol: "\u25CD" },
  memory_repair: { color: "var(--type-work-fg)", symbol: "\u25D0" },
  routing_repair: { color: "var(--type-work-fg)", symbol: "\u25D1" },
  interview: { color: "var(--type-review-fg)", symbol: "\u25C7" }
};
function TypeBadge({ type = "work", showLabel = true, style }) {
  const t = typeStyles[type];
  return /* @__PURE__ */ React.createElement("span", { style: {
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    fontFamily: "var(--font-mono)",
    fontSize: "var(--text-xs)",
    color: t.color,
    whiteSpace: "nowrap",
    ...style
  } }, /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true", style: { fontSize: 10 } }, t.symbol), showLabel && type);
}
Object.assign(__ds_scope, { TypeBadge });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/board/TypeBadge.jsx", error: String((e && e.message) || e) }); }

// design-system/components/forms/Checkbox.jsx
try { (() => {
function Checkbox({ label, checked = false, onChange, disabled = false, style, testId }) {
  return /* @__PURE__ */ React.createElement("label", { "data-testid": testId, style: { position: "relative", display: "inline-flex", alignItems: "center", gap: 9, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.45 : 1, ...style } }, /* @__PURE__ */ React.createElement("span", { style: {
    width: 18,
    height: 18,
    flexShrink: 0,
    boxSizing: "border-box",
    borderRadius: "var(--radius-xs)",
    border: `1.5px solid ${checked ? "var(--tide-4)" : "var(--border-default)"}`,
    background: checked ? "var(--tide-4)" : "var(--surface-card)",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    transition: "background var(--duration-quick) var(--ease-tidal), border-color var(--duration-quick) var(--ease-tidal)"
  } }, checked && /* @__PURE__ */ React.createElement("svg", { width: "11", height: "11", viewBox: "0 0 12 12", fill: "none", "aria-hidden": "true" }, /* @__PURE__ */ React.createElement("path", { d: "M2.5 6.5L5 9L9.5 3.5", stroke: "#fff", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }))), /* @__PURE__ */ React.createElement("input", { type: "checkbox", checked, onChange, disabled, style: { position: "absolute", opacity: 0, width: 1, height: 1 } }), label && /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", color: "var(--text-body)" } }, label));
}
Object.assign(__ds_scope, { Checkbox });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/forms/Checkbox.jsx", error: String((e && e.message) || e) }); }

// design-system/components/forms/FieldRow.jsx
try { (() => {
const rowLabel = {
  display: "block",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--text-2xs)",
  fontWeight: "var(--weight-medium)",
  letterSpacing: "0.08em",
  textTransform: "uppercase",
  color: "var(--text-muted)",
  lineHeight: "19.5px",
  marginBottom: 6
};
function tagColor(value, scheme) {
  if (value === "*") return "sun";
  if (scheme === "skills" && value.charAt(0) === "@") return "grass";
  return "tide";
}
function FieldRow({
  label,
  kind = "text",
  value,
  tags = [],
  agentIcons = {},
  scheme = "plain",
  wildcardHint = "any",
  checked = false,
  onLabel = "yes",
  offLabel = "no",
  unsetLabel = "\u2014",
  style
}) {
  const band = { padding: "9px 0", fontSize: "var(--text-md)", lineHeight: "var(--leading-normal)" };
  let body = null;
  if (kind === "text") {
    body = /* @__PURE__ */ React.createElement("div", { style: { ...band, color: "var(--text-body)", wordBreak: "break-word", whiteSpace: "pre-wrap" } }, value);
  } else if (kind === "mono") {
    body = /* @__PURE__ */ React.createElement("div", { style: { padding: "9px 0", fontFamily: "var(--font-mono)", fontSize: "var(--text-sm)", lineHeight: 1.62, color: "var(--text-body)", overflowWrap: "anywhere" } }, value);
  } else if (kind === "tags") {
    const plain = tags.filter((t) => t !== "*");
    const wild = tags.includes("*");
    body = /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "8px 0", minHeight: 26 } }, plain.map((t) => /* @__PURE__ */ React.createElement("span", { key: t, style: { display: "inline-flex" } }, agentIcons[t] ? /* @__PURE__ */ React.createElement(__ds_scope.AgentChip, { name: t, icon: agentIcons[t] }) : /* @__PURE__ */ React.createElement(__ds_scope.Tag, { color: tagColor(t, scheme), mono: true }, t))), wild && /* @__PURE__ */ React.createElement(__ds_scope.Tag, { color: "sun", mono: true }, `* \u2014 ${wildcardHint}`));
  } else if (kind === "bool") {
    body = /* @__PURE__ */ React.createElement("div", { style: { ...band, display: "flex", alignItems: "center", gap: "var(--space-2)", color: checked ? "var(--text-body)" : "var(--text-muted)" } }, /* @__PURE__ */ React.createElement(
      "svg",
      {
        width: "17",
        height: "17",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: checked ? "var(--tide-4)" : "var(--rock-4)",
        strokeWidth: "2",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        style: { flexShrink: 0 }
      },
      checked ? /* @__PURE__ */ React.createElement("path", { d: "M20 6 9 17l-5-5" }) : /* @__PURE__ */ React.createElement("path", { d: "M18 6 6 18M6 6l12 12" })
    ), /* @__PURE__ */ React.createElement("span", null, checked ? onLabel : offLabel));
  } else {
    body = /* @__PURE__ */ React.createElement("div", { style: { ...band, color: "var(--text-muted)" } }, unsetLabel);
  }
  return /* @__PURE__ */ React.createElement("div", { style: { display: "block", width: "100%", boxSizing: "border-box", ...style } }, /* @__PURE__ */ React.createElement("span", { style: rowLabel }, label), body);
}
Object.assign(__ds_scope, { FieldRow });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/forms/FieldRow.jsx", error: String((e && e.message) || e) }); }

// design-system/components/forms/Input.jsx
try { (() => {
const fieldLabel = {
  display: "block",
  fontSize: "var(--text-sm)",
  fontWeight: "var(--weight-medium)",
  color: "var(--text-body)",
  marginBottom: "6px"
};
function Input({ label, hint, error, multiline = false, mono = false, value, defaultValue, onChange, placeholder, rows = 3, disabled = false, style }) {
  const [focus, setFocus] = React.useState(false);
  const shared = {
    width: "100%",
    boxSizing: "border-box",
    fontFamily: mono ? "var(--font-mono)" : "var(--font-ui)",
    fontSize: "var(--text-md)",
    color: "var(--text-body)",
    background: disabled ? "var(--surface-recessed)" : "var(--surface-card)",
    border: `1px solid ${error ? "var(--coral-3)" : focus ? "var(--border-focus)" : "var(--border-default)"}`,
    borderRadius: "var(--radius-sm)",
    padding: "9px 12px",
    outline: "none",
    boxShadow: focus ? "var(--shadow-focus)" : "none",
    transition: "box-shadow var(--duration-quick) var(--ease-tidal), border-color var(--duration-quick) var(--ease-tidal)",
    resize: multiline ? "vertical" : void 0
  };
  const Tag = multiline ? "textarea" : "input";
  return /* @__PURE__ */ React.createElement("label", { style: { display: "block", ...style } }, label && /* @__PURE__ */ React.createElement("span", { style: fieldLabel }, label), /* @__PURE__ */ React.createElement(
    Tag,
    {
      value,
      defaultValue,
      placeholder,
      disabled,
      rows: multiline ? rows : void 0,
      onChange,
      onFocus: () => setFocus(true),
      onBlur: () => setFocus(false),
      style: shared
    }
  ), error ? /* @__PURE__ */ React.createElement("span", { style: { display: "block", marginTop: 5, fontSize: "var(--text-xs)", color: "var(--coral-4)" } }, error) : hint && /* @__PURE__ */ React.createElement("span", { style: { display: "block", marginTop: 5, fontSize: "var(--text-xs)", color: "var(--text-muted)" } }, hint));
}
Object.assign(__ds_scope, { Input });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/forms/Input.jsx", error: String((e && e.message) || e) }); }

// design-system/components/forms/Select.jsx
try { (() => {
function Select({ label, options = [], value, onChange, disabled = false, style }) {
  const [focus, setFocus] = React.useState(false);
  return /* @__PURE__ */ React.createElement("label", { style: { display: "block", ...style } }, label && /* @__PURE__ */ React.createElement("span", { style: { display: "block", fontSize: "var(--text-sm)", fontWeight: "var(--weight-medium)", color: "var(--text-body)", marginBottom: 6 } }, label), /* @__PURE__ */ React.createElement("div", { style: { position: "relative" } }, /* @__PURE__ */ React.createElement(
    "select",
    {
      value,
      onChange,
      disabled,
      onFocus: () => setFocus(true),
      onBlur: () => setFocus(false),
      style: {
        width: "100%",
        boxSizing: "border-box",
        appearance: "none",
        WebkitAppearance: "none",
        fontFamily: "var(--font-ui)",
        fontSize: "var(--text-md)",
        color: "var(--text-body)",
        background: disabled ? "var(--surface-recessed)" : "var(--surface-card)",
        border: `1px solid ${focus ? "var(--border-focus)" : "var(--border-default)"}`,
        borderRadius: "var(--radius-sm)",
        padding: "9px 32px 9px 12px",
        outline: "none",
        boxShadow: focus ? "var(--shadow-focus)" : "none",
        cursor: "pointer",
        transition: "box-shadow var(--duration-quick) var(--ease-tidal)"
      }
    },
    options.map((o) => {
      const opt = typeof o === "string" ? { value: o, label: o } : o;
      return /* @__PURE__ */ React.createElement("option", { key: opt.value, value: opt.value, disabled: opt.disabled }, opt.label);
    })
  ), /* @__PURE__ */ React.createElement("span", { style: { position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)", pointerEvents: "none", color: "var(--text-muted)", fontSize: 10 } }, "\u25BE")));
}
Object.assign(__ds_scope, { Select });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/forms/Select.jsx", error: String((e && e.message) || e) }); }

// design-system/components/forms/Switch.jsx
try { (() => {
function Switch({ label, checked = false, onChange, disabled = false, style }) {
  return /* @__PURE__ */ React.createElement("label", { style: { display: "inline-flex", alignItems: "center", gap: 10, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.45 : 1, ...style } }, /* @__PURE__ */ React.createElement(
    "span",
    {
      role: "switch",
      "aria-checked": checked,
      onClick: disabled ? void 0 : () => onChange && onChange(!checked),
      style: {
        width: 36,
        height: 21,
        borderRadius: "var(--radius-full)",
        flexShrink: 0,
        background: checked ? "var(--tide-4)" : "var(--rock-3)",
        position: "relative",
        transition: "background var(--duration-quick) var(--ease-tidal)"
      }
    },
    /* @__PURE__ */ React.createElement("span", { style: {
      position: "absolute",
      top: 2.5,
      left: checked ? 18 : 2.5,
      width: 16,
      height: 16,
      borderRadius: "50%",
      background: "#fff",
      boxShadow: "0 1px 2px rgba(23,33,30,0.2)",
      transition: "left var(--duration-quick) var(--ease-tidal)"
    } })
  ), label && /* @__PURE__ */ React.createElement("span", { style: { fontSize: "var(--text-sm)", color: "var(--text-body)" } }, label));
}
Object.assign(__ds_scope, { Switch });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/forms/Switch.jsx", error: String((e && e.message) || e) }); }

// design-system/components/navigation/NavRow.jsx
try { (() => {
function NavRow({
  label,
  summary,
  summaryTone = "muted",
  agentName,
  agentIcon,
  divider = false,
  first = false,
  last = false,
  onClick,
  style,
  testId
}) {
  const [hover, setHover] = React.useState(false);
  const [press, setPress] = React.useState(false);
  const [focus, setFocus] = React.useState(false);
  const go = () => onClick && onClick();
  const corner = (on) => on ? "var(--radius-lg)" : "0";
  return /* @__PURE__ */ React.createElement(React.Fragment, null, divider && /* @__PURE__ */ React.createElement("div", { style: { height: 1, background: "var(--border-hairline)", marginLeft: "var(--space-4)" } }), /* @__PURE__ */ React.createElement(
    "div",
    {
      role: "button",
      tabIndex: 0,
      "data-testid": testId,
      onClick: go,
      onKeyDown: (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          go();
        }
      },
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => {
        setHover(false);
        setPress(false);
      },
      onMouseDown: () => setPress(true),
      onMouseUp: () => setPress(false),
      onFocus: () => setFocus(true),
      onBlur: () => setFocus(false),
      style: {
        display: "flex",
        alignItems: "center",
        gap: "var(--space-3)",
        width: "100%",
        boxSizing: "border-box",
        minHeight: 52,
        padding: "var(--space-3) var(--space-4)",
        background: press ? "var(--tide-1)" : hover ? "var(--surface-hover)" : "var(--surface-card)",
        borderRadius: `${corner(first)} ${corner(first)} ${corner(last)} ${corner(last)}`,
        boxShadow: focus ? "inset 0 0 0 2px var(--tide-4)" : "none",
        cursor: "pointer",
        outline: "none",
        WebkitTapHighlightColor: "transparent",
        transition: "background var(--duration-quick) var(--ease-tidal)",
        ...style
      }
    },
    agentName ? /* @__PURE__ */ React.createElement("span", { style: { flex: "0 0 auto", minWidth: 0 } }, /* @__PURE__ */ React.createElement(__ds_scope.AgentChip, { name: agentName, icon: agentIcon })) : /* @__PURE__ */ React.createElement("span", { style: {
      flex: "0 1 auto",
      minWidth: "5.5em",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      fontSize: "var(--text-md)",
      fontWeight: "var(--weight-medium)",
      color: "var(--text-heading)",
      letterSpacing: "var(--tracking-tight)"
    } }, label),
    /* @__PURE__ */ React.createElement("span", { title: summary || void 0, style: {
      flex: "1 1 auto",
      minWidth: 0,
      textAlign: "right",
      overflow: "hidden",
      textOverflow: "ellipsis",
      whiteSpace: "nowrap",
      direction: "rtl",
      fontFamily: "var(--font-mono)",
      fontSize: "var(--text-sm)",
      color: summaryTone === "alert" ? "var(--sun-4)" : "var(--text-muted)"
    } }, /* @__PURE__ */ React.createElement("span", { style: { direction: "ltr", unicodeBidi: "embed" } }, summary)),
    /* @__PURE__ */ React.createElement(
      "svg",
      {
        width: "18",
        height: "18",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "var(--rock-4)",
        strokeWidth: "1.5",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        style: { flexShrink: 0, marginRight: -2 }
      },
      /* @__PURE__ */ React.createElement("path", { d: "m9 18 6-6-6-6" })
    )
  ));
}
Object.assign(__ds_scope, { NavRow });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/navigation/NavRow.jsx", error: String((e && e.message) || e) }); }

// design-system/components/navigation/ScreenHeader.jsx
try { (() => {
function ScreenHeader({ title, backLabel, meta, onBack, children, style }) {
  const [hover, setHover] = React.useState(false);
  const [press, setPress] = React.useState(false);
  const [focus, setFocus] = React.useState(false);
  return /* @__PURE__ */ React.createElement("div", { style: { display: "flex", flexDirection: "column", gap: "var(--space-1)", width: "100%", boxSizing: "border-box", ...style } }, /* @__PURE__ */ React.createElement(
    "button",
    {
      type: "button",
      onClick: () => onBack && onBack(),
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => {
        setHover(false);
        setPress(false);
      },
      onMouseDown: () => setPress(true),
      onMouseUp: () => setPress(false),
      onFocus: () => setFocus(true),
      onBlur: () => setFocus(false),
      style: {
        display: "inline-flex",
        alignItems: "center",
        gap: 2,
        alignSelf: "flex-start",
        minHeight: 44,
        marginLeft: -10,
        padding: "0 10px",
        border: "none",
        borderRadius: "var(--radius-full)",
        background: press ? "var(--tide-1)" : hover ? "var(--surface-hover)" : "transparent",
        fontFamily: "var(--font-ui)",
        fontSize: "var(--text-sm)",
        fontWeight: "var(--weight-medium)",
        color: hover || press ? "var(--tide-5)" : "var(--tide-4)",
        boxShadow: focus ? "var(--shadow-focus)" : "none",
        cursor: "pointer",
        outline: "none",
        WebkitTapHighlightColor: "transparent",
        transition: "background var(--duration-quick) var(--ease-tidal), color var(--duration-quick) var(--ease-tidal)"
      }
    },
    /* @__PURE__ */ React.createElement(
      "svg",
      {
        width: "18",
        height: "18",
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: "1.5",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true"
      },
      /* @__PURE__ */ React.createElement("path", { d: "m15 18-6-6 6-6" })
    ),
    /* @__PURE__ */ React.createElement("span", null, backLabel)
  ), /* @__PURE__ */ React.createElement("div", { style: { display: "flex", alignItems: "flex-end", gap: "var(--space-3)" } }, /* @__PURE__ */ React.createElement("h1", { style: { margin: 0, fontSize: "var(--text-xl)", overflowWrap: "anywhere" } }, title), children && /* @__PURE__ */ React.createElement("div", { style: { marginLeft: "auto", display: "flex", alignItems: "center", gap: "var(--space-2)", flexShrink: 0 } }, children)), meta && /* @__PURE__ */ React.createElement("span", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)" } }, meta));
}
Object.assign(__ds_scope, { ScreenHeader });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/navigation/ScreenHeader.jsx", error: String((e && e.message) || e) }); }

// design-system/components/surfaces/Card.jsx
try { (() => {
function Card({ children, padding = "var(--space-4)", interactive = false, selected = false, onClick, style }) {
  const [hover, setHover] = React.useState(false);
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      onClick,
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      style: {
        background: interactive && hover ? "var(--surface-hover)" : "var(--surface-card)",
        border: "none",
        boxShadow: selected ? "var(--shadow-focus), var(--shadow-card)" : "var(--shadow-card)",
        borderRadius: "var(--radius-lg)",
        padding,
        cursor: interactive ? "pointer" : "default",
        transition: "background var(--duration-quick) var(--ease-tidal), box-shadow var(--duration-quick) var(--ease-tidal)",
        ...style
      }
    },
    children
  );
}
Object.assign(__ds_scope, { Card });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/surfaces/Card.jsx", error: String((e && e.message) || e) }); }

// design-system/components/surfaces/FadeScroll.jsx
try { (() => {
function FadeScroll({ children, style }) {
  const ref = React.useRef(null);
  const [edges, setEdges] = React.useState({ top: false, bottom: false });
  const update = React.useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const top = el.scrollTop > 2;
    const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setEdges((e) => e.top === top && e.bottom === bottom ? e : { top, bottom });
  }, []);
  React.useEffect(() => {
    update();
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [update, children]);
  const fade = 28;
  const stops = [
    edges.top ? `transparent 0, black ${fade}px` : "black 0",
    edges.bottom ? `black calc(100% - ${fade}px), transparent 100%` : "black 100%"
  ].join(", ");
  const mask = `linear-gradient(to bottom, ${stops})`;
  return /* @__PURE__ */ React.createElement("div", { ref, onScroll: update, className: "tp-scroll", style: { WebkitMaskImage: mask, maskImage: mask, ...style } }, children);
}
Object.assign(__ds_scope, { FadeScroll });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/surfaces/FadeScroll.jsx", error: String((e && e.message) || e) }); }

// design-system/components/surfaces/Dialog.jsx
try { (() => {
function Dialog({ open = true, title, children, footer, onClose, width = 420 }) {
  if (!open) return null;
  return /* @__PURE__ */ React.createElement(
    "div",
    {
      onClick: onClose,
      style: {
        position: "fixed",
        inset: 0,
        zIndex: 100,
        background: "rgba(23, 33, 30, 0.4)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "var(--space-4)"
      }
    },
    /* @__PURE__ */ React.createElement(
      "div",
      {
        role: "dialog",
        "aria-modal": "true",
        onClick: (e) => e.stopPropagation(),
        style: {
          width: "100%",
          maxWidth: width,
          maxHeight: "100%",
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          background: "var(--surface-card)",
          borderRadius: "var(--radius-lg)",
          boxShadow: "var(--shadow-overlay)",
          padding: "var(--space-6)"
        }
      },
      title && /* @__PURE__ */ React.createElement("h2", { style: { flexShrink: 0, margin: "0 0 var(--space-3)", fontSize: "var(--text-lg)", fontWeight: "var(--weight-semibold)", color: "var(--text-heading)" } }, title),
      /* @__PURE__ */ React.createElement(__ds_scope.FadeScroll, { style: { minHeight: 0, overflowY: "auto", fontSize: "var(--text-md)", color: "var(--text-body)" } }, children),
      footer && /* @__PURE__ */ React.createElement("div", { style: { flexShrink: 0, display: "flex", justifyContent: "flex-end", gap: "var(--space-2)", marginTop: "var(--space-6)" } }, footer)
    )
  );
}
Object.assign(__ds_scope, { Dialog });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/surfaces/Dialog.jsx", error: String((e && e.message) || e) }); }

// design-system/components/surfaces/Tag.jsx
try { (() => {
const tagColors = {
  neutral: { color: "var(--rock-5)", background: "var(--rock-1)" },
  tide: { color: "var(--tide-4)", background: "var(--tide-1)" },
  sun: { color: "var(--sun-4)", background: "var(--sun-1)" },
  coral: { color: "var(--coral-4)", background: "var(--coral-1)" },
  grass: { color: "var(--grass-4)", background: "var(--grass-1)" }
};
function Tag({ color = "neutral", mono = false, children, style }) {
  return /* @__PURE__ */ React.createElement("span", { style: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    fontFamily: mono ? "var(--font-mono)" : "var(--font-ui)",
    fontSize: "var(--text-xs)",
    fontWeight: "var(--weight-medium)",
    padding: "3px 10px",
    borderRadius: "var(--radius-full)",
    whiteSpace: "nowrap",
    ...tagColors[color],
    ...style
  } }, children);
}
Object.assign(__ds_scope, { Tag });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/surfaces/Tag.jsx", error: String((e && e.message) || e) }); }

// design-system/components/surfaces/Toast.jsx
try { (() => {
const toastKinds = {
  info: { border: "var(--tide-3)", icon: "var(--tide-4)" },
  success: { border: "var(--grass-2)", icon: "var(--grass-3)" },
  warn: { border: "var(--sun-2)", icon: "var(--sun-3)" },
  danger: { border: "var(--coral-2)", icon: "var(--coral-3)" }
};
function Toast({ kind = "info", children, detail, onDismiss, style }) {
  const k = toastKinds[kind];
  return /* @__PURE__ */ React.createElement("div", { style: {
    display: "flex",
    alignItems: "flex-start",
    gap: 10,
    background: "var(--surface-card)",
    color: "var(--text-heading)",
    borderRadius: "var(--radius-full)",
    boxShadow: "var(--shadow-overlay)",
    padding: "12px 18px",
    maxWidth: 420,
    fontSize: "var(--text-sm)",
    fontWeight: "var(--weight-medium)",
    ...style
  } }, /* @__PURE__ */ React.createElement("span", { "aria-hidden": "true", style: { width: 8, height: 8, borderRadius: "50%", background: k.icon, marginTop: 6, flexShrink: 0 } }), /* @__PURE__ */ React.createElement("div", { style: { flex: 1 } }, /* @__PURE__ */ React.createElement("div", null, children), detail && /* @__PURE__ */ React.createElement("div", { style: { fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)", color: "var(--text-muted)", marginTop: 3, fontWeight: 400 } }, detail)), onDismiss && /* @__PURE__ */ React.createElement("button", { onClick: onDismiss, "aria-label": "Dismiss", style: { background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 14, padding: 0, lineHeight: 1, alignSelf: "center", flexShrink: 0 } }, "\u2715"));
}
Object.assign(__ds_scope, { Toast });
})(); } catch (e) { __ds_ns.__errors.push({ path: "design-system/components/surfaces/Toast.jsx", error: String((e && e.message) || e) }); }

__ds_ns.Button = __ds_scope.Button;

__ds_ns.IconButton = __ds_scope.IconButton;

__ds_ns.AgentChip = __ds_scope.AgentChip;

__ds_ns.IdChip = __ds_scope.IdChip;

__ds_ns.LogEntry = __ds_scope.LogEntry;

__ds_ns.QueueItem = __ds_scope.QueueItem;

__ds_ns.RiskFlag = __ds_scope.RiskFlag;

__ds_ns.StatusBadge = __ds_scope.StatusBadge;

__ds_ns.TaskCard = __ds_scope.TaskCard;

__ds_ns.TypeBadge = __ds_scope.TypeBadge;

__ds_ns.Checkbox = __ds_scope.Checkbox;

__ds_ns.FieldRow = __ds_scope.FieldRow;

__ds_ns.Input = __ds_scope.Input;

__ds_ns.Select = __ds_scope.Select;

__ds_ns.Switch = __ds_scope.Switch;

__ds_ns.NavRow = __ds_scope.NavRow;

__ds_ns.ScreenHeader = __ds_scope.ScreenHeader;

__ds_ns.Card = __ds_scope.Card;

__ds_ns.FadeScroll = __ds_scope.FadeScroll;

__ds_ns.Dialog = __ds_scope.Dialog;

__ds_ns.Tag = __ds_scope.Tag;

__ds_ns.Toast = __ds_scope.Toast;

})();
