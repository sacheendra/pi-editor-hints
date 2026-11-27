# pi-editor-hints

A pi extension that tells the terminal where pi's input editor cursor is and
what the current line contains, so the terminal can predict typing locally
(mosh-style) without guessing.

On every render where the editor has focus, the extension puts an OSC 7502
sequence directly before pi-tui's cursor marker in the editor line. When the
terminal parses the OSC, its own cursor is on the editor's cursor cell, so the
hint carries no absolute screen coordinates. When the editor does not have
focus (a dialog or selector is open), no hint is written.

The OSC is zero-width for pi-tui and does not change what is drawn. The tests
check this in regular and fullscreen mode.

This package is the pi side only. Prediction in the terminal is not part of it.

## Install

```sh
pi install git:github.com/<user>/pi-editor-hints
```

Or for a single run:

```sh
pi -e ./editor-hints.ts
```

Or symlink `editor-hints.ts` into `~/.pi/agent/extensions/`.

## Configuration

| Variable | Effect |
|---|---|
| `HC_TERMINAL_ID` | If set (the terminal sets it, e.g. Herdr), hints are on. |
| `PI_EDITOR_HINTS=1` | Force on. |
| `PI_EDITOR_HINTS=0` | Force off. pi's default editor is left in place. |

## Wire format (v1)

```
ESC ] 7502 ; k=v:k=v:... ESC \
```

Example: `ESC]7502;v=1:seq=4:keys=4:row=0:rows=1:col=4:width=79:lrow=0:ac=0:pre=aGnwn5iA:post=ESC\`

| Key | Meaning |
|---|---|
| `v` | `1` |
| `seq` | Increments whenever the hint content changes. The same hint can be sent again (same `seq`) when pi redraws the line. |
| `keys` | Number of input events the editor's `handleInput` has received since the extension loaded. One per code point of typed text, one per key escape sequence, one per bracketed paste. |
| `row` | Cursor's visual row in the content area, 0-based (the top border is row -1). |
| `rows` | Number of visible content rows between the top and bottom border. |
| `col` | Cursor's visual column in the content area, 0-based (after `paddingX`). |
| `width` | Wrap width in columns used by the editor's word wrap. |
| `lrow` | Visual row (same coordinates as `row`) where the current logical line starts. Negative if scrolled off. |
| `ac` | `1` if the autocomplete menu is showing, else `0`. |
| `pre` | base64 (UTF-8) of the current logical line before the cursor. |
| `post` | base64 (UTF-8) of the current logical line after the cursor. |
| `trunc` | `1` if `pre`/`post` were left out because the line is over 2048 bytes. |

### Notes for the terminal side

- Anchor the hint to the cell where it was parsed and move it with scrolling.
  In regular mode pi can write lines below the editor after the hint, which may
  scroll the screen.
- Drop the hint when its line is erased (EL, ED) or the screen is cleared. pi
  always erases a line before rewriting it, and writes a new hint into the line
  if the editor is still there. When a dialog replaces the editor, the line is
  rewritten without a hint, so the hint is gone. pi sends no separate "off"
  message.
- Treat every received hint as a position update, even with an unchanged `seq`.
- Safe to predict: printable characters, backspace, left/right within the
  current visual line. Re-wrap only if you re-implement pi's `wordWrapLine`;
  otherwise stop predicting when the line would overflow `width`.
- Backspace right after a paste marker such as `[paste #1 +12 lines]` deletes
  the whole marker. `pre`/`post` contain the marker text, not the pasted text.
- Any other key (Enter, Tab, Esc, Up/Down, ctrl/alt combinations) means stop
  predicting until a hint arrives with `keys` >= the number you sent.
- `keys` counts code points: a character made of several code points (for
  example an emoji with a skin tone modifier) counts more than once. Keys that
  pi consumes before the editor (while a dialog has focus, extension input
  listeners) are not counted. Compare deltas from the hint you started
  predicting at, not absolute values.

## Tests

Requirements: `pi` on `PATH` (or set `PI_BIN`), `python3` with `venv`.

```sh
npm test          # or: sh test/run.sh
```

The first run creates `test/.venv` and installs `pyte` and `wcwidth` from
`test/requirements.txt`. A full run takes about two minutes.

`test/harness.py` starts pi in a pty with
`pi --no-session --no-extensions --offline --tui-mode <mode> -e ./editor-hints.ts`
and a throwaway `PI_CODING_AGENT_DIR`, so it does not read or change your pi
settings. It never presses Enter on a prompt, so no model is called. It types
ASCII, wide characters and emoji, lines that word-wrap and char-wrap, a line
long enough to scroll the editor, newlines (ctrl+j), small and large
bracketed pastes, backspace, left/right/up, autocomplete, and opens and closes
the `/settings` dialog. The output is replayed through the `pyte` VT emulator.
At the end of every frame where a hint is on screen it checks that:

- the cursor position when the OSC was parsed (tracked through scrolling) is
  the cursor pi set, and that cell is pi's reverse-video cursor,
- `row`, `rows`, `col`, `width`, `lrow` match the borders and text on screen,
- `pre`/`post` match the screen and the typed text, `keys` matches the keys
  sent, `ac` matches,
- no hint is on screen while the dialog has focus.

Each configuration also runs with `PI_EDITOR_HINTS=0`, and the screen (text,
attributes, cursor) after each step must be identical. It runs regular and
fullscreen mode, each with `editorPaddingX` 0 and 2, plus a check of the
environment variables.

Options: `--mode regular|fullscreen`, `--pad N` (both repeatable),
`--log-dir DIR` to keep the raw pty output, `--skip-gating`.
`EDITOR_HINTS_EXT=path` tests another copy of the extension.

## Limitations

- Replaces the editor with `setEditorComponent`. Another extension that also
  replaces the editor will win or lose depending on load order.
- Reads a few private `Editor` fields (`lastWidth`, `renderedVisibleLineCount`,
  `buildVisualLineMap`). Tested with pi 1.5.0. If they change, the hint can be
  wrong or missing (errors while building the hint drop the hint, never the
  frame).
- Not tested: terminal resize, `showHardwareCursor: true`, overlays drawn over
  the editor line, Kitty keyboard protocol input.
- Text pasted by other extensions with `pasteToEditor` counts as a key.
