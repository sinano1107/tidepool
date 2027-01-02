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
