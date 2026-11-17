# The phone check

The pages are for a phone, so a change to them is checked in a phone's browser: Chrome on an Android emulator,
with touches sent by the system (`adb shell input`), not by the browser's own touch emulation. A desktop browser
acting as a phone passed a drag that failed in his hand (T38, 2026-11-17); the fault was not the gesture but what
the live page did after it, and only a run that lets the board change under the page sees that.

These are not part of `npm test`. They need an emulator and are run by hand.

## Run it

1. Start an emulator with Chrome (any recent Android image) and wait for `sys.boot_completed`.
2. Start a throwaway board: `node test/phone/serve.mjs <repo> <work dir>`. It listens on 127.0.0.1:18153, opens one
   ticket claimed by `ann`, writes `ann-token` and `lead-token` into the work dir, and prints a one-time sign-in
   link. Mark the ticket done as ann so the short list has a card:
   `POST /api/tickets/T1/done {"evidence":"..."}` with ann's token.
3. Wire the emulator: `adb reverse tcp:18153 tcp:18153`, start Chrome on the board's address, then
   `adb forward tcp:9333 localabstract:chrome_devtools_remote`. Dismiss Chrome's first-run and notification sheets.
4. `node test/phone/drag-and-redraw.mjs <sign-in link> <work dir>/ann-token`

`drag-and-redraw.mjs` prints what it sees and judges nothing, so the same run can be read against an older tree
(`git archive <commit> | tar -x -C <dir>`, then `serve.mjs <dir> ...`) and the current one. `serve-again.mjs` serves
an existing work dir with another tree's code: an open page then meets new code, as it does at a deploy.
`eval.mjs` evaluates one expression in the emulator's tab.

## What the run covers

1. A finger on the corner drags the box, and the page does not scroll under it.
2. A board event arrives while the box is empty: the page redraws in place and the size stays.
3. Typing into a sized box does not change its size.
4. A box dragged smaller with text in it stays smaller at the next keystroke.
5. A page from an older build loads whole at the next board event.
6. A box he has not dragged still grows as he writes.

## Two things that cost time

- With the keyboard up, Chrome shifts the visual viewport. A touch is placed at
  `(clientY - visualViewport.offsetTop) * devicePixelRatio + the offset of the page on the screen`; without the
  shift the touch lands on the keyboard and the page hears nothing.
- The offset of the page on the screen is learned from one probe touch whose default is prevented.
