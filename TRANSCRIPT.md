# Transcript sync (OSC 7503)

In fullscreen mode pi keeps the transcript itself and the terminal has no
history, so every wheel event is a round trip to pi. `transcript.ts` sends the
terminal pi's rendered transcript lines as they change and, after each frame,
where the transcript area is and how far it is scrolled. A terminal can then
draw a wheel scroll at once from its copy and let pi's frame confirm it.

On whenever the hints are (see README) and pi is in fullscreen mode.
`PI_EDITOR_HINTS_TRANSCRIPT=0` turns only this part off. Regular mode sends
nothing: there the terminal's own scrollback has the transcript.

## Messages

`ESC ] 7503 ; k=v:k=v:... ESC \`, sent between pi's frames, never inside one.
Values never contain `:`.

### `t=r`: start over

`t=r:g=<generation>:s=<seq>:w=<content width>`

The copy is now empty. Line messages of this generation follow, numbered
from `s+1`. Sent when the extension starts, when the transcript's width
changes, when pi takes the terminal back (after an external editor or a
suspend), and when the terminal asks (below).

### `t=l`: lines

`t=l:g=<generation>:s=<seq>:at=<index>:del=<count>:n=<count>[:x=<i,...>]:d=<data>`

Remove `del` lines at `at` and insert `n` lines there. `d` is base64 of raw
DEFLATE (node's `deflateRawSync`) of the lines joined with `\n`; empty when
`n` is 0. Lines are pi-tui's rendered lines at the content width, with ANSI
styling, as pi writes them (no OSC 133 zone marks, tabs as three spaces). `x`
lists lines, by position in this message, that were sent empty and must not
be drawn: images, and lines too big for one message.

`s` goes up by one per message (all generations share the counter). Apply a
message only when `g` is the current generation and `s` is the next number.
Anything else means the copy is out of date: drop it and ask for a fresh one.

A big change is split into several messages of at most 24 KiB of base64; the
first removes the old lines, each inserts its part in order. Queued messages
go out at most 16 KiB at a time, 40 ms apart, so typing isn't held up.

### `t=v`: the view

`t=v:g:q:top:n:x:y:w:h:cw:sw:sh:wh:wl:ok:fe[:ind:ic][:sb:sbv:sbt:sbh]`

Sent after a frame when any of it changed.

| Key | Meaning |
|---|---|
| `g` | Generation. |
| `q` | Sequence number of the last message queued. The copy is complete once that one has been applied. |
| `top` | First transcript line shown. |
| `n` | Lines in the transcript. |
| `x`, `y`, `w`, `h` | The transcript area on screen, in cells (0-based). |
| `cw` | Content width: the lines' width. |
| `sw`, `sh` | Screen size the frame was drawn for. |
| `wh` | Vertical wheel events pi has read since the extension loaded. |
| `wl` | Lines one wheel event scrolls (Alt: five times as far). |
| `ok` | `1`: a wheel over the area scrolls the transcript and nothing else (no overlay, transcript search, selection, scrollbar drag or nested scroll view). |
| `fe` | `1`: pi follows new output (scrolled to the end). With `sbv`, only needed to check a copy against pi's frames. |
| `ind`, `ic` | base64 of the "scroll to end" label pi shows on the area's last row while scrolled up, and its column. |
| `sb` | The scrollbar setting: `always`, `auto` (shows while scrolling) or `hidden`. |
| `sbv` | `1`: the scrollbar shows in this frame. |
| `sbt`, `sbh` | base64 of one track cell and one thumb cell, styled. The scrollbar is the area's last column; pi-tui's `getScrollbarGeometry` places the thumb. |

The extension sets pi's wheel to one line per event when it is `"auto"`
(`fullscreenWheelScrollLines`): pi's `"auto"` speeds up fast spins over SSH,
which the terminal can't predict, and the terminal already turns a gesture
into lines. A number set by the user stays.

## Asking for everything

The terminal writes `ESC _ herdr-transcript;sync ESC \` as input. The
extension takes it out before pi sees it, and starts over (`t=r`, then all
lines). Ask only after seeing a 7503 message from the program, and not more
than every couple of seconds.

## Predicting a wheel scroll

Count the vertical wheel events sent over the area, and the lines each will
scroll (`wl`; unknown with Alt). A view with a higher `wh` says pi has read
that many more of them. While some are unread and the copy is complete
(`q` applied, `n` lines, same `cw`, `ok`, screen size `sw`×`sh`), the area
shows lines from `top` moved by each unread event's lines in turn, clamped
to `0..n-h` after each (as pi scrolls), with the label while short of the
end and the scrollbar when `sb` is `always`, or `auto` with more lines than
rows. Stop on any other input, when pi doesn't answer, and when the program
leaves the alternate screen (the copy belongs to it).

## Limits

- Reads private TuiAltScreen fields (`currentLayout` and its boxes,
  `doRender`, `handleTerminalInput`, `wheelScroll`, `activeSearch`,
  `selectionAnchor`, `scrollbarDrag`). Tested with pi 1.5.0. An error drops
  that frame's messages and starts over on the next.
- The wheel count includes events that pi routes elsewhere (a component under
  the pointer that takes the wheel). `ok` covers overlays and nested scroll
  views, not components.
- Attaches only to the TUI pi starts with: after switching to regular mode
  and back at runtime, nothing is sent.
- A drawn scroll differs from pi's in small ways: the thumb is never the
  hovered `█`, scrollbar cells don't keep the line's background, and pi's
  flashes over the transcript don't show.
