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
4. `node test/phone/grow-and-redraw.mjs <sign-in link> <work dir>/ann-token`

`grow-and-redraw.mjs` prints what it sees and judges nothing, so the same run can be read against an older tree
(`git archive <commit> | tar -x -C <dir>`, then `serve.mjs <dir> ...`) and the current one. `serve-again.mjs` serves
an existing work dir with another tree's code: an open page then meets new code, as it does at a deploy.
`eval.mjs` evaluates one expression in the emulator's tab.

`node test/phone/refs-and-files.mjs <sign-in link> <work dir> <folder for screenshots>` (T53) seeds its own
content on a fresh `serve.mjs` board (a text file, a picture, an ask that reaches him, a note that names the
ticket and the ask) and prints: page width against screen width on four pages, the number chip, the files box
and its button, the links made from names and whether a touch at each one's middle hits it, where a real
finger on an ask's name lands, and any script error. It saves seven screenshots; whether a link makes its line
of text taller is read from `3-note.png`.

## What the run covers

The text boxes had a corner to drag from T38 until he took it off (T44, 2026-11-18): "i think the auto grow will be
enough as is". The run covers what is left.

0. No box has a corner or a wrapper.
1. A finger put down on a box's lower right corner and moved is a plain scroll: the box keeps its height.
2. A box grows as he writes.
3. A board event arrives while his text is in the box: the page does not redraw, and a bar says something changed.
4. With the box emptied and left, the page redraws in place.
5. A page from an older build loads whole at the next board event.
6. The box on a ticket's page grows as he writes, and stops at most of the screen.

## Two things that cost time

- With the keyboard up, Chrome shifts the visual viewport. A touch is placed at
  `(clientY - visualViewport.offsetTop) * devicePixelRatio + the offset of the page on the screen`; without the
  shift the touch lands on the keyboard and the page hears nothing.
- The offset of the page on the screen is learned from one probe touch whose default is prevented.

## The house section, across a redraw (desktop Chrome)

`node test/phone/house-redraw.mjs <repo> <new work dir> <dir for pictures>` serves a throwaway board itself, signs
in, opens two folds on the home page, lets seats write so that new folds appear above them, waits for the page to
redraw itself, and checks that the folds he opened are still open and the new ones closed. It runs headless
desktop Chrome at phone size, so it checks the page's own redraw script and nothing about touch. It does not
replace the emulator run above.

## The house section, on the emulator

`node test/phone/house-phone.mjs <repo> <new work dir> <dir for pictures>` is the same board and the same redraw
on Android Chrome, with every touch sent by the system: a finger on the "to do" line at the top lands on his
to-dos, a finger on each fold opens it, seats write and the page redraws itself, the folds his finger opened are
still open and the new ones closed, and a finger on a ticket's name in the house opens that ticket. It serves the
board itself on 18153 and sets `adb reverse` and `adb forward`; the emulator and Chrome must already be up.
It judges (ok or FAIL lines). It has been seen red: with the reopen step taken out of the page script, and with
folds matched by position instead of by name (2026-11-20).
