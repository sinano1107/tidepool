// What agent-browser 0.45.1 does not do with the pointer (docs/board-sandbox-version-bump.md): drag by touch, scroll an element by touch, and come
// back soon from a tap that opens a dialog. And its drag between elements that do not fit on the screen together starts beside the first one.
// The sandbox cannot read the board's checkout, so this text is handed to `node -e`. The engine finds each element and says why it cannot be
// reached; this asks it to move the mouse there, sees where the mouse went, and touches that place over the browser's own protocol. It answers in
// the engine's form of a reply.
const { execFile } = require("node:child_process");

/** The browser's own address, the tab, the engine's command line up to its command, and the gesture: from the element `from` (the middle of the
 *  screen without it) to the element `to` or by `by` pixels. Without `touch` it only looks whether both elements fit on the screen. */
const [address, targetId, engine, { from, to, by, touch }] = JSON.parse(process.argv[1]);
const WORLD = "tidepool";
/** How long one touch may take to come back. While a dialog is open, or a script runs on, it does not. */
const TOUCH_LIMIT_MS = 3_000;
const STEPS = 15;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Answers and ends; what waits for it goes no further. */
const answer = (line) => new Promise(() => process.stdout.write(line, () => process.exit()));
const reply = (fits) => answer(`${JSON.stringify({ success: true, data: { fits } })}\n`);

const waiting = new Map();
let last = 0;
/** Where the page saw the mouse last, in pixels of the screen. */
let seen;
const socket = new WebSocket(address);
const ask = (sessionId, method, params) =>
  new Promise((resolve, reject) => {
    waiting.set(++last, { resolve, reject });
    socket.send(JSON.stringify({ id: last, sessionId, method, params }));
  });
/** Reports the mouse from every frame that shares `sessionId`; a frame from another site gets a session of its own. The page does not see the listener. */
const watch = (sessionId) =>
  Promise.all([
    ask(sessionId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }),
    ask(sessionId, "Runtime.enable"),
    ask(sessionId, "Runtime.addBinding", { name: "tidepoolSaw", executionContextName: WORLD }),
    ask(sessionId, "Page.addScriptToEvaluateOnNewDocument", {
      source: 'addEventListener("mousemove", ({ screenX, screenY }) => tidepoolSaw(JSON.stringify([screenX, screenY])), true)',
      worldName: WORLD,
      runImmediately: true,
    }),
  ]);
socket.onmessage = ({ data }) => {
  const { id, result, error, method, params } = JSON.parse(data);
  if (method === "Runtime.bindingCalled") seen = JSON.parse(params.payload);
  if (method === "Target.attachedToTarget" && params.targetInfo.type === "iframe") watch(params.sessionId).catch(() => {}); // it may be gone already
  const call = waiting.get(id);
  waiting.delete(id);
  if (error) call?.reject(new Error(error.message));
  else call?.resolve(result);
};
socket.onerror = ({ message }) => {
  throw new Error(`the browser did not take the connection: ${message}`);
};

/** Where the engine put the mouse last. */
let place;
/** Where the engine puts the mouse for `ref`, after bringing it into view. */
async function placeOf(ref) {
  seen = undefined;
  const said = await new Promise((resolve) => execFile(engine[0], [...engine.slice(1), "hover", ref], (_, stdout) => resolve(stdout)));
  if (!JSON.parse(said).success) return answer(said);
  // the page can hear of the place before this one once more, and late: when it scrolls, the browser repeats the mouse's last move
  for (let waited = 0; (!seen || String(seen) === String(place)) && waited < 300; waited += 10) await sleep(10);
  place = seen ?? place;
  if (!place) throw new Error("the page did not see the mouse");
  return place;
}

socket.onopen = async () => {
  const { sessionId } = await ask(undefined, "Target.attachToTarget", { targetId, flatten: true });
  await watch(sessionId);
  await sleep(50); // the frames from other sites attach on their own
  let start = from && (await placeOf(from));
  const end = to === from ? start : to && (await placeOf(to));
  if (from && to && from !== to) {
    // bringing one into view can take the other out of it
    start = await placeOf(from);
    if (String(await placeOf(to)) !== String(end)) return reply(false);
  }
  if (!touch) return reply(true);

  // a page wider than the phone is shown smaller, and touches are given in the page's own pixels
  const { result } = await ask(sessionId, "Runtime.evaluate", { expression: "[visualViewport.scale, screen.width / 2, screen.height / 2]", returnByValue: true });
  const [scale, ...middle] = result.value;
  const [x, y] = (start ?? middle).map((at) => at / scale);
  const [dx, dy] = by ?? end.map((at, i) => at / scale - [x, y][i]);
  const send = (type, ...touchPoints) =>
    Promise.race([ask(sessionId, "Input.dispatchTouchEvent", { type, touchPoints }), sleep(TOUCH_LIMIT_MS).then(() => reply(true))]);
  await send("touchStart", { x, y });
  for (let step = 1; (dx || dy) && step <= STEPS; step++) {
    await send("touchMove", { x: x + (dx * step) / STEPS, y: y + (dy * step) / STEPS });
    await sleep(16);
  }
  // held still before it is lifted, so that the page does not keep sliding
  await sleep(dx || dy ? 100 : 0);
  await send("touchEnd");
  reply(true);
};
