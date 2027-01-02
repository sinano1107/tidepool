// What the board asks the browser directly, because agent-browser 0.45.1 does not do it or says it was done when it was not
// (docs/board-sandbox-version-bump.md). The board sandbox cannot read the board's checkout, so this text is handed to `node -e`. The engine finds
// each element and says why it cannot be reached; this watches where the engine put the mouse or the focus, over the browser's own protocol, and
// answers in the engine's form of a reply: `can` is false when what was asked cannot be done or did nothing.
const { execFile } = require("node:child_process");

/** The browser's own address, the tab, the engine's command line up to its command, and what is asked. */
const [address, targetId, engine, asked] = JSON.parse(process.argv[1]);
/** The script world the page cannot see or change. */
const WORLD = "tidepool";
const STEPS = 15;
/** How far a finger moves before the browser starts to scroll. */
const TOUCH_SLOP = 15;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Answers and ends; what waits for it goes no further. */
const end = (line) => new Promise(() => process.stdout.write(`${line}\n`, () => process.exit()));
const reply = (can) => end(JSON.stringify({ success: true, data: { can } }));
const fail = (error) => end(JSON.stringify({ success: false, error }));
const runEngine = (...words) => new Promise((resolve) => execFile(engine[0], [...engine.slice(1), ...words], (_, stdout) => resolve(stdout.trim())));

const waiting = new Map();
let last = 0;
let main;
/** The watched frames: the id of each one's world → its session. */
const frames = new Map();
let onSeen = () => {};
const socket = new WebSocket(address);
const ask = (sessionId, method, params) =>
  new Promise((resolve, reject) => {
    waiting.set(++last, { resolve, reject });
    socket.send(JSON.stringify({ id: last, sessionId, method, params }));
  });

/** Runs in WORLD of every frame. Only what the browser itself sent counts: a page can send events of its own. */
function inFrame() {
  const say = (what) => globalThis.tidepoolSaw(JSON.stringify(what));
  const hear = (on, type, act) => on.addEventListener(type, (event) => event.isTrusted && act(event), true);
  const scrolled = ({ target }) => (target === document || !globalThis.touched || target.contains(globalThis.touched)) && say({ scrolled: true });
  hear(globalThis, "mousemove", (event) => {
    [globalThis.under] = event.composedPath();
    say({ mouse: [event.screenX, event.screenY] });
  });
  hear(globalThis, "touchstart", (event) => {
    [globalThis.touched] = event.composedPath();
    // a scroll inside a shadow tree is not heard outside it
    for (const node of event.composedPath()) if (node instanceof ShadowRoot) hear(node, "scroll", scrolled);
  });
  hear(globalThis, "touchcancel", () => say({ cancelled: true }));
  hear(globalThis, "pointercancel", () => say({ cancelled: true }));
  hear(globalThis, "scroll", scrolled);
}
/** Watches every frame that shares `sessionId`; a frame from another site gets a session of its own. */
const watch = (sessionId) =>
  Promise.all([
    ask(sessionId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }),
    ask(sessionId, "Runtime.enable"),
    ask(sessionId, "Runtime.addBinding", { name: "tidepoolSaw", executionContextName: WORLD }),
    ask(sessionId, "Page.addScriptToEvaluateOnNewDocument", { source: `(${inFrame})()`, worldName: WORLD, runImmediately: true }),
  ]);
socket.onmessage = ({ data }) => {
  const { id, sessionId, result, error, method, params } = JSON.parse(data);
  if (method === "Runtime.executionContextCreated" && params.context.name === WORLD) frames.set(params.context.uniqueId, { sessionId, contextId: params.context.id });
  if (method === "Runtime.bindingCalled") onSeen({ ...JSON.parse(params.payload), frame: { sessionId, contextId: params.executionContextId } });
  if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") watch(params.sessionId).catch(() => {}); // it may be gone already
  // the page closed its own tab on the way
  if (method === "Target.detachedFromTarget" && params.sessionId === main) reply(true);
  const call = waiting.get(id);
  waiting.delete(id);
  if (error) call?.reject(new Error(error.message));
  else call?.resolve(result);
};
/** `fn` in a frame's WORLD. Its arguments travel as data, never as script. */
const inWorld = async ({ sessionId, contextId }, fn, ...args) => {
  const { result } = await ask(sessionId, "Runtime.callFunctionOn", { functionDeclaration: String(fn), executionContextId: contextId, arguments: args.map((value) => ({ value })), returnByValue: true });
  return result.value;
};

/** Where the mouse arrives when `move` moves it, and in which frame. */
let place;
async function arrival(move) {
  let seen;
  onSeen = ({ mouse, frame }) => {
    if (mouse) seen = { mouse, frame };
  };
  await move();
  // the page can hear of the place before this one once more, and late: when it scrolls, the browser repeats the mouse's last move
  for (let waited = 0; (!seen || String(seen.mouse) === String(place?.mouse)) && waited < 300; waited += 10) await sleep(10);
  onSeen = () => {};
  if (!seen) return fail("the page does not let the mouse's moves be seen, so the place of the element is not known");
  return (place = seen);
}
/** Where the engine puts the mouse for `ref`, after bringing it into view. */
const placeOf = (ref) =>
  arrival(async () => {
    const said = await runEngine("hover", ref);
    if (!JSON.parse(said).success) await end(said);
  });

/** The element that has the focus, as `look` sees it, in the frame that has it. */
async function focused(look, ...args) {
  for (const frame of frames.values()) {
    const seen = await inWorld(frame, `function (...args) {
      let active = document.hasFocus() ? document.activeElement : null;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return active && !/^I?FRAME$/.test(active.tagName) && active !== document.body ? (${look})(active, ...args) : null;
    }`, ...args).catch(() => null);
    if (seen !== null) return seen;
  }
  return true; // what cannot be seen is left to the engine
}
/** A closed shadow tree shows only its host, a custom element. */
const takesText = (element) => element.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName) || element.tagName.includes("-");
const offers = (element, option) => {
  if (element.tagName !== "SELECT") return true;
  const plain = (text) => text.replace(/\s+/g, " ").trim();
  const named = [...element.options].filter(({ value, label }) => value === option || plain(label) === plain(option));
  return named.length === 0 || named.some((one) => !one.matches(":disabled"));
};

/** Waits for a touch to be answered. While the page's script runs it is not, and while a dialog is open it never is. */
async function untilAnswered(touch) {
  let over = false;
  const answered = touch.finally(() => {
    over = true;
  });
  while (!over) {
    await Promise.race([answered, sleep(1_000)]);
    if (!over && JSON.parse(await runEngine("dialog", "status")).data?.hasDialog) await reply(true);
  }
  return answered;
}
const picture = async () => (await ask(main, "Page.captureScreenshot", { format: "jpeg", quality: 30 })).data;

/** Touches `from`, moves by `by`, and lifts. Answers what the page's frames heard meanwhile. */
async function touch(from, [dx, dy]) {
  const heard = {};
  onSeen = (what) => Object.assign(heard, what);
  const send = (type, ...touchPoints) => untilAnswered(ask(main, "Input.dispatchTouchEvent", { type, touchPoints }));
  const [x, y] = from;
  await send("touchStart", { x, y });
  for (let step = 1; (dx || dy) && step <= STEPS; step++) {
    await send("touchMove", { x: x + (dx * step) / STEPS, y: y + (dy * step) / STEPS });
    await sleep(16);
  }
  // held still before it is lifted, so that the page does not keep sliding
  await sleep(dx || dy ? 100 : 0);
  await send("touchEnd");
  await sleep(50); // what the frames heard arrives on its own
  return heard;
}

const requests = {
  async back() {
    const { currentIndex, entries } = await ask(main, "Page.getNavigationHistory");
    // the browser's first tab starts on an empty page
    return currentIndex > 0 && entries[currentIndex - 1].url !== "about:blank";
  },
  async type({ ref }) {
    return !JSON.parse(await runEngine("focus", ref)).success || focused(takesText);
  },
  async select({ ref, option }) {
    return !JSON.parse(await runEngine("focus", ref)).success || focused(offers, option);
  },
  async press({ ref }) {
    const { scale } = await screen();
    const { mouse } = await placeOf(ref);
    const { cancelled } = await touch(mouse.map((at) => at / scale), [0, 0]);
    return cancelled ? fail("the browser took the touch back before it was a press: the page took too long to answer it") : true;
  },
  async drag({ ref, to, touch: byTouch }) {
    const { scale } = await screen();
    await placeOf(ref);
    await placeOf(to);
    // bringing one into view can take the other out of it
    const start = await placeOf(ref);
    await inWorld(start.frame, () => {
      globalThis.source = globalThis.under;
    });
    const goal = await placeOf(to);
    const [x, y] = start.mouse.map((at) => at / scale);
    const back = await arrival(() => ask(main, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y }));
    const same = back.frame.sessionId === start.frame.sessionId && back.frame.contextId === start.frame.contextId && (await inWorld(back.frame, () => globalThis.under === globalThis.source || !globalThis.source.isConnected));
    if (!same) return false;
    if (byTouch) await touch([x, y], goal.mouse.map((at, i) => at / scale - [x, y][i]));
    return true;
  },
  async scroll({ ref, way, pixels }) {
    const { scale, middle } = await screen();
    const from = ref === undefined ? middle : (await placeOf(ref)).mouse;
    const before = await picture();
    const { scrolled, cancelled } = await touch(from.map((at) => at / scale), way.map((one) => one * (pixels + TOUCH_SLOP)));
    // a page can move by its own script; then the browser leaves the touch to it, and nothing scrolls
    return scrolled || (!cancelled && (await picture()) !== before);
  },
};
/** A page wider than the phone is shown smaller, and touches are given in the page's own pixels. */
async function screen() {
  const { frameTree } = await ask(main, "Page.getFrameTree");
  const { executionContextId } = await ask(main, "Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: `${WORLD}-screen` });
  return inWorld({ sessionId: main, contextId: executionContextId }, () => ({ scale: visualViewport.scale, middle: [window.screen.width / 2, window.screen.height / 2] }));
}

socket.onerror = ({ message }) => fail(`the browser did not take the connection: ${message}`);
socket.onopen = async () => {
  try {
    main = (await ask(undefined, "Target.attachToTarget", { targetId, flatten: true })).sessionId;
    if (asked.what !== "back") {
      await watch(main);
      await sleep(50); // the frames from other sites attach on their own
    }
    await reply(await requests[asked.what](asked));
  } catch (err) {
    await fail(err.message);
  }
};
