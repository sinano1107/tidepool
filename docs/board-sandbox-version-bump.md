# Raising the versions in the board sandbox

`package-lock.json` pins all three (ADR 0556 決定8): sandbox-runtime, which makes the board sandbox; agent-browser, the
engine behind the browser verbs; and Playwright, whose Chromium is the browser. `scripts/install-board-sandbox-tools.sh`
installs the last two on the host at the pinned versions, and the next
[update of the VM](mac-first-boot.md#update-tidepool) runs it.

The check to run after raising any of them is the one at the top of `scripts/board-sandbox-conformance.ts`, in the Lima VM.

## Why Chromium runs with `--no-sandbox`

Chromium's own sandbox needs a user namespace. sandbox-runtime forbids making one whenever unix sockets are allowed, and
the browser needs those, so without the flag Chromium stops with `No usable sandbox!`.

Do not turn on sandbox-runtime's `allowNestedUserNamespaces` to drop the flag. Chromium does start with it, but
sandbox-runtime says the setting "gives up the write denies against a hostile command", and the board sandbox relies on
those: programs the worker starts run beside the browser, and the settings files in the checkout stay refused to them
only through the write denies ([measured in #5842](https://github.com/sinano1107/tidepool/issues/5841#issuecomment-8286693084)).
What holds a page in is the board sandbox itself: its network limit, its range of files, and its own memory and process
limits.

When you raise sandbox-runtime, read its description of `allowNestedUserNamespaces` again. If it no longer weakens the
write denies, the flag can go.

## How the board learns what was refused

`src/board-sandbox-helper.mjs` passes sandbox-runtime a callback. sandbox-runtime calls it for a destination that no rule matches, and
that call is how the board learns of each refused destination. The callback always refuses, and repeats the reason sandbox-runtime
gives when there is no callback, because programs in the sandbox read that reason.

When you raise sandbox-runtime, read both again in `filterNetworkRequest` (`dist/sandbox/sandbox-manager.js`): that the callback is
still called for every such destination and nothing but a yes allows one, and that the reason is still the same.

## What the board does around agent-browser

Each of these works around agent-browser 0.45.1 ([#5847](https://github.com/sinano1107/tidepool/issues/5847) has the measurements).
When you raise it, try the same thing without the workaround; if it works, the workaround can go.

- **The engine reaches the board sandbox's proxy through a relay that adds the password** (`relayProxy` in
  `src/board-sandbox-runner.cjs`). When the engine has a proxy password to answer itself, a tab without an opener, such as the one
  any `target="_blank"` link opens, fails after 10 seconds with `Failed to install browser network controls`, and the whole
  browser is lost with its cookies.
- **The board touches the phone view itself** (`src/browser-direct.cjs`). After `set device` the engine's `drag` still sends mouse
  events, its `swipe` starts only from the middle of the screen, and its `tap` does touch but takes 30 seconds to come back when it
  opens a dialog.
- **The board asks the browser itself before some commands** (the same file), because the engine answers that they were done: a
  `drag` between elements that are never on the screen together starts beside the first one, `fill` writes nothing into a link,
  `select` chooses a disabled option, and `back` stays where it is or goes to the browser's first empty page.
- **Leaving the phone view closes the browser**. `set viewport` brings back the size and turns touch off, but the phone's user agent
  stays until the browser starts again.
- **The board reads the page itself to wait for text**. The engine's `wait --text` takes a text such as `--json` as its own flag.
