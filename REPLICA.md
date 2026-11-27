# Editor replica

The terminal runs pi's own `Editor` code locally as a replica, feeds it the keys
it sends to pi, and draws the replica's rows before pi's echo arrives. pi's real
editor stays authoritative: every hint carries the full editor state, and the
terminal resyncs from it.

Two parts:

- `editor-hints.ts` (in pi) adds `pi`, `ext`, `kb` and `st` to each OSC 7502 hint.
- `replica.mjs` (next to the terminal) loads `st` into pi-tui's `Editor` and
  applies keys. It talks JSON lines on stdin/stdout.

## Hint fields

These fields are additive and `v` stays `1`. They are left out if the pi-tui
version cannot be found or building them fails (the rest of the hint still
goes out).

| Key | Meaning |
|---|---|
| `pi` | pi-tui version, from the `package.json` of the pi-tui installed next to pi-coding-agent. |
| `ext` | pi-editor-hints version (`EXT_VERSION`, same as `package.json`). |
| `kb` | 8 hex chars: FNV-1a 32-bit of the UTF-8 JSON `[[id, [keys sorted]], ...]` sorted by id, from `getKeybindings().getResolvedBindings()`. pi's manager includes the `app.*` bindings and `keybindings.json`. |
| `st` | base64 of UTF-8 JSON, the editor state below. Left out when the JSON is over 6144 bytes (`trunc` keeps its meaning). |

## State (`st`)

Field names match pi-tui's `Editor` fields (pi 1.5.0).

| Field | Source in pi |
|---|---|
| `lines`, `cursorLine`, `cursorCol` | `state` |
| `scrollOffset` | `scrollOffset` after this render |
| `preferredVisualCol` | sticky column for up/down |
| `snappedFromCursorCol` | cursor column before snapping to a paste marker |
| `lastAction` | `null`, `"type-word"`, `"kill"`, `"yank"` |
| `jumpMode` | `null`, `"forward"`, `"backward"` (after ctrl+] / ctrl+alt+]) |
| `killRing` | `killRing.ring`, oldest first |
| `pasteCounter`, `pasteIds` | `pasteCounter`, keys of `pastes` (paste text is not sent) |
| `historyIndex` | `-1` unless browsing history (history itself is not sent) |
| `width` | the `render(width)` argument |
| `paddingX` | `getPaddingX()` |
| `termRows` | `tui.terminal.rows` (limits visible lines) |
| `autocompleteMaxVisible` | `getAutocompleteMaxVisible()` |
| `autocomplete` | `isShowingAutocomplete()` |
| `autocompleteTriggerCharacters` | trigger characters of the autocomplete provider |
| `disableSubmit` | `disableSubmit` |
| `kitty` | `isKittyProtocolActive()`; pi-tui's key matching depends on it |
| `hardwareCursor` | `tui.getShowHardwareCursor()` |
| `xkeys` | key ids that extension shortcuts consumed so far in this pi (see limits) |

## replica.mjs

```sh
node replica.mjs [--pi-tui DIR] [--agent-dir DIR]
```

Without `--pi-tui` it uses the pi-tui of the `pi` on `PATH` (or `PI_BIN`);
keybindings come from `--agent-dir`, `PI_CODING_AGENT_DIR` or `~/.pi/agent`.
If loading fails, every request gets `{"id":n,"error":"..."}`.

### Requests

One JSON object per line; each reply echoes `id`. `term` (a string) names the
replica, so several terminals can share one helper. Errors never crash the
helper: the reply is `{"id":n,"error":"..."}`.

```
{"id":1,"op":"hello"}
-> {"id":1,"pi":"1.5.0","ext":"0.2.0","kb":"85d929f5"}

{"id":2,"op":"load","term":"t1","state":{...st...}}
-> {"id":2,"ok":true}            or {"id":2,"ok":false,"error":"..."}

{"id":3,"op":"keys","term":"t1","keys":["a","\u001b[D"],"batch":false}
-> {"id":3,"handled":2,"counted":2,"rows":[...],"cursor":{"row":1,"col":0},
    "state":{...},"submitted":false}
   plus "refused":{"key":2,"reason":"..."} when it stopped early

{"id":4,"op":"state","term":"t1"}
-> {"id":4,"rows":[...],"cursor":{...},"state":{...}}

{"id":5,"op":"drop","term":"t1"}
-> {"id":5,"ok":true}
```

`keys`:

- Each element is one key event as the terminal encodes it for pi (legacy bytes,
  or kitty CSI u with event types, e.g. ctrl+w `ESC[119;5u`, left `ESC[1;1:1D`,
  held left `ESC[1;1:2D`). The replica splits each element with pi-tui's
  `StdinBuffer` and matches it with pi's keybindings manager, as pi does.
- Applies keys in order and stops at the first it cannot predict exactly. A
  refused key changes nothing. `handled` is the number of elements applied.
- `counted` is how much pi's `keys` counter will grow for the handled elements:
  one per sequence, except key releases (pi-tui drops them before the editor)
  and the high half of a surrogate pair (one per code point).
- Releases (`ESC[...:3u` etc.) are applied as no-ops.
- Enter that submits is applied (the editor clears), `submitted` is `true`, and
  the keys after it are not applied.
- `batch: true` renders once at the end instead of after each key. pi renders
  once per input chunk; this only matters for `scrollOffset` when the cursor
  moves out of view and back within one chunk.
- `rows`: the editor's lines as pi-tui's TUI puts them on screen for a focused
  editor: fake cursor resolved to `ESC[7m`/`ESC[27m` (dropped when
  `hardwareCursor`), cursor marker removed. Border rows are included, without
  colors and without pi's working status; the autocomplete menu is never drawn.
- Use the content rows (`rows[1..-2]`).
- `cursor`: row index into `rows` and visible column of the cursor marker.
- `state`: same shape as `st`, to compare with the next hint's `st`.

### What is refused

The replica only applies keys whose effect it can compute exactly:

- App keys: anything bound to an `app.*` action that the editor routes to the
  app (escape, ctrl+c, ctrl+d on an empty editor, ctrl+p, ctrl+l, ctrl+g,
  shift+tab, ctrl+v, alt+enter, ...). Selector-only actions (`app.tree.*`,
  `app.models.*`, session list keys) do not count, so alt+left etc. still move
  by word.
- Fullscreen viewport keys (`tui.altScreen.*`
  page/line/prompt/top/bottom/search), the debug key (shift+ctrl+d), keys in
  `xkeys`.
- History (up/down that would browse, dedicated history bindings), undo, tab
  completion, page up/down, bracketed paste, copy.
- While the autocomplete menu is or may be open: Esc, Up/Down, PageUp/PageDown,
  Tab, Enter (and ctrl+j, which pi-tui also reads as Enter). Text, backspace,
  delete and left/right still apply: pi edits the line and refreshes the menu.
  The replica has no autocomplete provider; a key that would query it marks
  the menu as possibly open (`state.autocomplete: true`), and a key that
  closes the menu clears it.
- Keys the editor ignores (unbound keys) and incomplete escape sequences.

Everything else runs through pi-tui's own `Editor.handleInput`: typing,
left/right, word moves, home/end, up/down inside the text, backspace/delete,
ctrl+w/u/k, alt+d, yank and yank-pop, newline (shift+enter, ctrl+j), jump to
character (ctrl+] then a character), submit.

## How the terminal uses it

1. `hello` once; use the replica only for hints whose `pi`, `ext` and `kb` match.
2. On a hint with `st`: `load` it, then send the keys sent to pi since that hint
   with `keys`, and draw the content rows.
3. On the next hint, with `d` = its `keys` minus the loaded hint's `keys`: the
   replica state after the keys whose `counted` adds up to `d` must equal the
   new `st` (compare parsed JSON, ignoring `autocomplete`). Then `load` the new
   `st` and replay the keys not yet covered. On a mismatch, drop the prediction
   and wait for the next hint.

## Limits

- Extension shortcuts are invisible until one is used: the first use of each
  may be mispredicted (the next hint corrects it), later ones are refused via
  `xkeys`. Keys consumed by extension terminal input listeners are not seen at
  all.
- pi can change the editor on its own (after submit, `setText` from commands
  or extensions, history restore); the next hint's `st` will not match and the
  terminal drops the prediction.
- `kb` differs when `keybindings.json` differs between the pi machine and the
  terminal machine; then the replica is not used.
- Hints are only sent while the editor has focus; no hint means no replica.
