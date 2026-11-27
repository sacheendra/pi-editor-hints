#!/usr/bin/env python3
"""
End-to-end check for editor-hints.ts.

Runs real pi in a pty (no session, no other extensions, offline, throwaway
PI_CODING_AGENT_DIR), types a scripted sequence of keys, captures the raw
output and replays it through the pyte VT emulator. For every OSC 7502 hint it
checks, at the end of every frame where the hint is still on screen:

  - the emulator cursor when the OSC was parsed (tracked through scrolling)
    equals the hardware cursor pi set for that frame, and that cell is pi's
    reverse-video fake cursor,
  - row/rows/col/width/lrow match the editor borders and text on screen,
  - pre+post is the logical line on screen (and equals the scripted line at
    the end of each step), keys equals the number of keys sent, ac matches.

Each configuration also runs with PI_EDITOR_HINTS=0; the screens at the end of
each step must be identical (text, attributes, cursor) and contain no OSC 7502.

Never presses Enter on a prompt, so no model is called.
"""

from __future__ import annotations

import argparse
import base64
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import sys
import tempfile
import termios
import time
from dataclasses import dataclass, field

import pyte
from wcwidth import wcswidth

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COLS, LINES = 60, 24
BORDER = "─"

HINT_RE = re.compile(r"\x1b\]7502;([^\x07\x1b]*)\x1b\\")
TOKEN_RE = re.compile(r"\x1b\]7502;([^\x07\x1b]*)\x1b\\|\x1b\[\?2026h")


# --------------------------------------------------------------------------- script


@dataclass
class Step:
    name: str
    data: str  # bytes to send (as str, UTF-8 encoded on write)
    keys: int  # input events the editor should count for this step
    pre: str | None = None  # expected logical line before cursor at step end
    post: str | None = None  # expected logical line after cursor at step end
    line: str | None = None  # expected pre+post when the split is not asserted
    focused: bool = True  # editor expected to own the cursor at step end
    ac: int | None = None  # expected autocomplete flag at step end
    lrow_negative: bool = False  # expect the logical line start scrolled off


def paste(text: str) -> str:
    return f"\x1b[200~{text}\x1b[201~"


def text_keys(text: str) -> int:
    return len(text)  # Python str = code points


LEFT, RIGHT, UP, BS = "\x1b[D", "\x1b[C", "\x1b[A", "\x7f"
CTRL_J, CTRL_C, CTRL_E, ESC, ENTER = "\n", "\x03", "\x05", "\x1b", "\r"

FOX = " the quick brown fox jumps over the lazy dog"
BIG_PASTE = "\n".join(f"pasted line {i}" for i in range(12))
SCROLL_TEXT = " ".join(f"word{i}" for i in range(90))


def build_script() -> list[Step]:
    s: list[Step] = []
    s.append(Step("ascii", "hello", 5, pre="hello", post=""))
    t = " wörld 你好 😀"
    s.append(Step("wide chars and emoji", t, text_keys(t), pre="hello wörld 你好 😀", post=""))
    s.append(Step("left x3", LEFT * 3, 3, pre="hello wörld 你", post="好 😀"))
    s.append(Step("backspace wide", BS, 1, pre="hello wörld ", post="好 😀"))
    s.append(Step("right", RIGHT, 1, pre="hello wörld 好", post=" 😀"))
    s.append(Step("end", CTRL_E, 1, pre="hello wörld 好 😀", post=""))
    s.append(Step("wrap words", FOX * 2, text_keys(FOX * 2), pre="hello wörld 好 😀" + FOX * 2, post=""))
    line1 = "hello wörld 好 😀" + FOX * 2
    s.append(Step("left across wrap", LEFT * 50, 50, pre=line1[:-50], post=line1[-50:]))
    s.append(Step("end again", CTRL_E, 1, pre=line1, post=""))
    long_word = "x" * 75
    s.append(Step("wrap long word", " " + long_word, 76, pre=line1 + " " + long_word, post=""))
    line1 += " " + long_word
    s.append(Step("newline (ctrl+j)", CTRL_J, 1, pre="", post=""))
    s.append(Step("second line", "second line", 11, pre="second line", post=""))
    s.append(Step("paste multi-line", paste("alpha\nbeta"), 1, pre="beta", post=""))
    s.append(Step("paste large (marker)", paste(BIG_PASTE), 1, pre="beta[paste #1 +12 lines]", post=""))
    s.append(Step("backspace marker", BS, 1, pre="beta", post=""))
    s.append(Step("up", UP, 1, line="second linealpha"))
    s.append(Step("up into wrapped line", UP, 1, line=line1))
    s.append(Step("ctrl+c clears", CTRL_C, 1, pre="", post=""))
    s.append(Step("scrolling line", SCROLL_TEXT, text_keys(SCROLL_TEXT), pre=SCROLL_TEXT, post="", lrow_negative=True))
    s.append(Step("ctrl+c clears again", CTRL_C, 1, pre="", post=""))
    s.append(Step("slash opens autocomplete", "/", 1, pre="/", post="", ac=1))
    s.append(Step("filter autocomplete", "set", 3, pre="/set", post="", ac=1))
    s.append(Step("escape closes autocomplete", ESC, 1, pre="/set", post="", ac=0))
    s.append(Step("type /settings", "tings", 5, pre="/settings", post=""))
    # Enter on a slash command opens the settings dialog; it is not a model prompt.
    s.append(Step("open settings dialog", ENTER, 1, focused=False))
    s.append(Step("keys while dialog open", "\x1b[B", 0, focused=False))
    s.append(Step("close dialog", ESC, 0, pre="", post=""))
    s.append(Step("type after dialog", "ok", 2, pre="ok", post=""))
    return s


# --------------------------------------------------------------------------- emulator


@dataclass
class Hint:
    fields: dict[str, str]
    y: int
    x: int
    valid: bool = True
    raw: str = ""

    def i(self, k: str) -> int:
        return int(self.fields[k])

    def b64(self, k: str) -> str:
        return base64.b64decode(self.fields.get(k, "")).decode("utf-8")


class TrackingScreen(pyte.Screen):
    """pyte screen that keeps the current hint anchored to its line."""

    def __init__(self, cols: int, lines: int):
        super().__init__(cols, lines)
        self.hint: Hint | None = None

    def index(self):
        top, bottom = self.margins or pyte.screens.Margins(0, self.lines - 1)
        if self.cursor.y == bottom and self.hint is not None:
            if top <= self.hint.y <= bottom:
                self.hint.y -= 1
                if self.hint.y < top:
                    self.hint.valid = False
        super().index()

    def reverse_index(self):
        top, bottom = self.margins or pyte.screens.Margins(0, self.lines - 1)
        if self.cursor.y == top and self.hint is not None and top <= self.hint.y <= bottom:
            self.hint.y += 1
            if self.hint.y > bottom:
                self.hint.valid = False
        super().reverse_index()

    def erase_in_line(self, how=0, private=False):
        if self.hint is not None and self.hint.y == self.cursor.y:
            self.hint.valid = False
        super().erase_in_line(how, private)

    def erase_in_display(self, how=0, *args, **kwargs):
        h = self.hint
        if h is not None:
            y = self.cursor.y
            if how in (2, 3) or (how == 0 and h.y >= y) or (how == 1 and h.y <= y):
                h.valid = False
        super().erase_in_display(how, *args, **kwargs)

    def insert_lines(self, count=None):
        if self.hint is not None:
            self.hint.valid = False
        super().insert_lines(count)

    def delete_lines(self, count=None):
        if self.hint is not None:
            self.hint.valid = False
        super().delete_lines(count)


def row_text(screen: pyte.Screen, y: int, x0: int = 0, x1: int | None = None) -> str:
    x1 = screen.columns if x1 is None else x1
    line = screen.buffer[y]
    return "".join(line[x].data for x in range(x0, x1))


def snapshot(screen: pyte.Screen):
    rows = []
    for y in range(screen.lines):
        line = screen.buffer[y]
        rows.append(tuple(tuple(line[x]) for x in range(screen.columns)))
    return (tuple(rows), screen.cursor.x, screen.cursor.y)


def nows(s: str) -> str:
    return re.sub(r"\s+", "", s)


# --------------------------------------------------------------------------- checks


class Failures:
    def __init__(self, label: str):
        self.label = label
        self.items: list[str] = []

    def add(self, where: str, msg: str):
        self.items.append(f"[{self.label}] {where}: {msg}")


def check_hint_on_screen(screen: TrackingScreen, h: Hint, pad: int, where: str, fail: Failures) -> None:
    def bad(msg):
        fail.add(where, f"{msg} | hint={h.raw}")

    cx, cy = screen.cursor.x, screen.cursor.y
    if (h.y, h.x) != (cy, cx):
        bad(f"hint parsed at (y={h.y},x={h.x}) but pi's cursor is at (y={cy},x={cx})")
        return
    cell = screen.buffer[cy][cx]
    if not cell.reverse:
        bad(f"cell at cursor ({cy},{cx}) {cell.data!r} is not the reverse-video fake cursor")

    row, rows, col, width, lrow = (h.i(k) for k in ("row", "rows", "col", "width", "lrow"))
    top = cy - row - 1
    bottom = top + rows + 1
    if not (0 <= top < bottom < screen.lines):
        bad(f"borders out of screen top={top} bottom={bottom}")
        return
    for y, name in ((top, "top"), (bottom, "bottom")):
        t = row_text(screen, y)
        if not t.startswith(BORDER):
            bad(f"{name} border row {y} is not a border: {t!r}")
    for y in range(top + 1, bottom):
        if row_text(screen, y).startswith(BORDER * 3):
            bad(f"content row {y} looks like a border; rows={rows} is wrong")
    if not (0 <= row < rows):
        bad(f"row {row} outside 0..{rows - 1}")
    if cx - col != pad:
        bad(f"content starts at x={cx - col}, expected paddingX={pad}")
    want_width = COLS - 2 * pad - (0 if pad else 1)
    if width != want_width:
        bad(f"width={width}, expected {want_width}")
    for y in range(top + 1, bottom):
        t = row_text(screen, y, pad).rstrip()
        if wcswidth(t) > width + 1:
            bad(f"row {y} wider than width: {t!r}")

    ac = h.i("ac")
    if h.fields.get("trunc") == "1":
        return
    pre, post = h.b64("pre"), h.b64("post")
    # Text left of the cursor on the cursor row is the tail of pre; right of it starts post.
    left = row_text(screen, cy, pad, cx)
    right = row_text(screen, cy, cx).rstrip()
    if not nows(pre).endswith(nows(left)):
        bad(f"screen left of cursor {left!r} is not the end of pre {pre!r}")
    if right and not nows(post).startswith(nows(right)):
        bad(f"screen right of cursor {right!r} is not the start of post {post!r}")
    if lrow > row:
        bad(f"lrow {lrow} > row {row}")
    # Rows lrow..row (left of cursor on the cursor row) show pre, wrapped.
    first = max(lrow, 0)
    shown = "".join(row_text(screen, top + 1 + r, pad) for r in range(first, row)) + left
    if lrow >= 0:
        if nows(shown) != nows(pre):
            bad(f"rows {lrow}..{row} show {shown!r}, pre is {pre!r}")
    elif not nows(pre).endswith(nows(shown)):
        bad(f"rows 0..{row} show {shown!r}, not a suffix of pre {pre!r}")
    if ac not in (0, 1):
        bad(f"ac={ac}")


# --------------------------------------------------------------------------- pi runner


class Pi:
    def __init__(self, mode: str, extra_env: dict[str, str], agent_dir: str):
        env = dict(os.environ)
        for k in list(env):
            if k.startswith("PI_") or k.startswith("HC_"):
                env.pop(k)
        env.update(extra_env)
        env.update(
            PI_CODING_AGENT_DIR=agent_dir,
            PI_OFFLINE="1",
            TERM="xterm-256color",
            COLUMNS=str(COLS),
            LINES=str(LINES),
        )
        env.pop("TMUX", None)
        cmd = [
            os.environ.get("PI_BIN", "pi"),
            "--no-session",
            "--no-extensions",
            "--offline",
            "--tui-mode",
            mode,
            "-e",
            os.environ.get("EDITOR_HINTS_EXT", os.path.join(REPO, "editor-hints.ts")),
        ]
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir(REPO)
            try:
                os.execvpe(cmd[0], cmd, env)
            finally:
                os._exit(127)
        fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", LINES, COLS, 0, 0))
        self.pid, self.fd = pid, fd
        self.out = bytearray()

    def pump(self, quiet: float, maximum: float) -> None:
        end = time.time() + maximum
        last = time.time()
        while time.time() < end:
            r, _, _ = select.select([self.fd], [], [], 0.02)
            if r:
                try:
                    chunk = os.read(self.fd, 65536)
                except OSError:
                    return
                if not chunk:
                    return
                self.out += chunk
                last = time.time()
            elif time.time() - last >= quiet:
                return

    def send(self, data: str) -> None:
        os.write(self.fd, data.encode("utf-8"))

    def close(self) -> None:
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except OSError:
            pass
        os.close(self.fd)


def make_agent_dir(pad: int) -> str:
    agent_dir = tempfile.mkdtemp(prefix="pi-editor-hints-agent-")
    with open(os.path.join(agent_dir, "settings.json"), "w") as f:
        json.dump({"editorPaddingX": pad, "quietStartup": True}, f)
    return agent_dir


def run_session(mode: str, hints: bool, pad: int, script: list[Step], log_dir: str | None):
    """Returns (raw output bytes, step end offsets)."""
    agent_dir = make_agent_dir(pad)
    pi = Pi(mode, {"PI_EDITOR_HINTS": "1" if hints else "0"}, agent_dir)
    offsets = []
    try:
        pi.pump(quiet=1.5, maximum=20)
        offsets.append(len(pi.out))
        for step in script:
            pi.send(step.data)
            pi.pump(quiet=0.4, maximum=8)
            offsets.append(len(pi.out))
    finally:
        pi.close()
        shutil.rmtree(agent_dir, ignore_errors=True)
    raw = bytes(pi.out)
    if log_dir:
        name = f"{mode}-pad{pad}-{'on' if hints else 'off'}.bin"
        with open(os.path.join(log_dir, name), "wb") as f:
            f.write(raw)
    return raw, offsets


def replay(raw: bytes, offsets: list[int], script: list[Step], pad: int, hints: bool, fail: Failures):
    """Feed output through pyte; check hints. Returns screen snapshots at each step end."""
    screen = TrackingScreen(COLS, LINES)
    stream = pyte.Stream(screen)
    snaps = []
    keys_sent = 0
    hint_count = 0
    prev = 0
    for idx, end in enumerate(offsets):
        step = script[idx - 1] if idx > 0 else None
        where_step = f"step {idx} '{step.name}'" if step else "startup"
        if step:
            keys_sent += step.keys
        text = raw[prev:end].decode("utf-8", errors="strict")
        prev = end
        pos = 0
        frame = 0
        for m in TOKEN_RE.finditer(text):
            stream.feed(text[pos : m.start()])
            pos = m.end()
            if m.group(0).startswith("\x1b[?2026h"):
                # End of the previous frame (pi positions the cursor after 2026l).
                if screen.hint is not None and screen.hint.valid:
                    check_hint_on_screen(screen, screen.hint, pad, f"{where_step} frame {frame}", fail)
                frame += 1
                stream.feed(m.group(0))
                continue
            hint_count += 1
            if not hints:
                fail.add(where_step, "OSC 7502 emitted with PI_EDITOR_HINTS=0")
            fields = dict(kv.split("=", 1) for kv in m.group(1).split(":"))
            screen.hint = Hint(fields, screen.cursor.y, screen.cursor.x, raw=m.group(1))
            if fields.get("v") != "1":
                fail.add(where_step, f"bad version: {m.group(1)}")
        stream.feed(text[pos:])
        if "\x1b_pi:" in text:
            fail.add(where_step, "pi-tui marker (APC) leaked to the terminal")
        snaps.append(snapshot(screen))

        if not hints:
            continue
        h = screen.hint if screen.hint is not None and screen.hint.valid else None
        if step is None or step.focused:
            if h is None:
                fail.add(where_step, "editor focused but no valid hint on screen at step end")
                continue
            check_hint_on_screen(screen, h, pad, f"{where_step} end", fail)
            if h.i("keys") != keys_sent:
                fail.add(where_step, f"keys={h.i('keys')} expected {keys_sent}")
            if step is None:
                continue
            pre, post = h.b64("pre"), h.b64("post")
            if step.pre is not None and pre != step.pre:
                fail.add(where_step, f"pre={pre!r} expected {step.pre!r}")
            if step.post is not None and post != step.post:
                fail.add(where_step, f"post={post!r} expected {step.post!r}")
            if step.line is not None and pre + post != step.line:
                fail.add(where_step, f"pre+post={pre + post!r} expected {step.line!r}")
            if step.ac is not None and h.i("ac") != step.ac:
                fail.add(where_step, f"ac={h.i('ac')} expected {step.ac}")
            if step.lrow_negative and h.i("lrow") >= 0:
                fail.add(where_step, f"expected lrow < 0 (line start scrolled off), got {h.i('lrow')}")
        else:
            if h is not None:
                fail.add(where_step, f"editor not focused but a hint is still valid: {h.raw}")
    if hints and hint_count == 0:
        fail.add("all", "no hints at all")
    return snaps, hint_count


def compare(on, off, script, fail: Failures):
    for idx, (a, b) in enumerate(zip(on, off)):
        where = f"step {idx} '{script[idx - 1].name}'" if idx else "startup"
        if a == b:
            continue
        rows_a, xa, ya = a
        rows_b, xb, yb = b
        if (xa, ya) != (xb, yb):
            fail.add(where, f"cursor differs with/without hints: ({ya},{xa}) vs ({yb},{xb})")
        for y, (ra, rb) in enumerate(zip(rows_a, rows_b)):
            if ra != rb:
                ta = "".join(c[0] for c in ra)
                tb = "".join(c[0] for c in rb)
                fail.add(where, f"screen row {y} differs with/without hints:\n    on : {ta!r}\n    off: {tb!r}")


def check_gating() -> list[str]:
    """HC_TERMINAL_ID enables hints; PI_EDITOR_HINTS=0/1 overrides it."""
    cases = [
        ({}, False),
        ({"HC_TERMINAL_ID": "test"}, True),
        ({"HC_TERMINAL_ID": "test", "PI_EDITOR_HINTS": "0"}, False),
        ({"PI_EDITOR_HINTS": "1"}, True),
    ]
    errors = []
    for env, want in cases:
        agent_dir = make_agent_dir(0)
        pi = Pi("regular", env, agent_dir)
        try:
            pi.pump(quiet=1.5, maximum=20)
            pi.send("a")
            pi.pump(quiet=0.4, maximum=8)
        finally:
            pi.close()
            shutil.rmtree(agent_dir, ignore_errors=True)
        got = b"\x1b]7502;" in pi.out
        if got != want:
            errors.append(f"env {env}: hints {'emitted' if got else 'missing'}, expected {'on' if want else 'off'}")
    return errors


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["regular", "fullscreen"], action="append")
    ap.add_argument("--pad", type=int, action="append")
    ap.add_argument("--log-dir", help="write raw pty output here")
    ap.add_argument("--skip-gating", action="store_true", help="skip the env var gating check")
    args = ap.parse_args()
    modes = args.mode or ["regular", "fullscreen"]
    pads = args.pad or [0, 2]
    if args.log_dir:
        os.makedirs(args.log_dir, exist_ok=True)
    script = build_script()
    total_fail = 0
    if not args.skip_gating:
        errors = check_gating()
        print(f"{'PASS' if not errors else 'FAIL'} env gating (HC_TERMINAL_ID, PI_EDITOR_HINTS)")
        for e in errors:
            print("  " + e)
        total_fail += len(errors)
    for mode in modes:
        for pad in pads:
            label = f"{mode} paddingX={pad}"
            fail = Failures(label)
            raw_on, off_on = run_session(mode, True, pad, script, args.log_dir)
            raw_off, off_off = run_session(mode, False, pad, script, args.log_dir)
            snaps_on, n = replay(raw_on, off_on, script, pad, True, fail)
            snaps_off, _ = replay(raw_off, off_off, script, pad, False, fail)
            compare(snaps_on, snaps_off, script, fail)
            status = "PASS" if not fail.items else "FAIL"
            print(f"{status} {label}: {len(script)} steps, {n} hints checked, {len(fail.items)} failures")
            for item in fail.items[:40]:
                print("  " + item)
            if len(fail.items) > 40:
                print(f"  ... {len(fail.items) - 40} more")
            total_fail += len(fail.items)
    return 1 if total_fail else 0


if __name__ == "__main__":
    sys.exit(main())
