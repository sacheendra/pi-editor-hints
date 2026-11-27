#!/usr/bin/env python3
"""
End-to-end check for editor-hints.ts.

Runs real pi in a pty (no session, offline, throwaway PI_CODING_AGENT_DIR),
types a scripted sequence of keys and feeds the output live into the pyte VT
emulator. Every OSC 7502 hint still on screen at the end of a frame must match
pi's cursor, the editor borders and the text on screen.

A second pi with PI_EDITOR_HINTS=0 gets the same keys, must never emit OSC 7502,
and its screen must be identical after each step (the harness waits for a
settled state, no fixed sleeps).

Before each step the current hint's st is loaded into replica.mjs and the step's
keys are replayed: the replica must either match pi's rows, cursor, next st and
keys delta, or refuse as the step says.

Never presses Enter on a prompt, so no model is called.
"""

from __future__ import annotations

import argparse
import base64
import codecs
import fcntl
import json
import os
import pty
import re
import select
import shutil
import signal
import struct
import subprocess
import sys
import tempfile
import termios
import time
from dataclasses import dataclass

import pyte
from wcwidth import wcswidth

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COLS, LINES = 60, 24
BORDER = "─"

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
    trunc: bool = False  # expect trunc=1 (line over 2048 bytes)
    no_st: bool = False  # expect st left out (state over 6144 bytes)
    # "full": must predict all keys; a regex: must refuse with a matching reason; None: not checked
    replica: str | None = "full"


def paste(text: str) -> str:
    return f"\x1b[200~{text}\x1b[201~"


LEFT, RIGHT, UP, BS = "\x1b[D", "\x1b[C", "\x1b[A", "\x7f"
CTRL_J, CTRL_C, CTRL_E, ESC, ENTER = "\n", "\x03", "\x05", "\x1b", "\r"
CTRL_A, CTRL_K, CTRL_U, CTRL_W, CTRL_Y, CTRL_RBRACKET = "\x01", "\x0b", "\x15", "\x17", "\x19", "\x1d"
ALT_B, ALT_F, ALT_Q, ALT_Y = "\x1bb", "\x1bf", "\x1bq", "\x1by"

FOX = " the quick brown fox jumps over the lazy dog"
BIG_PASTE = "\n".join(f"pasted line {i}" for i in range(12))
SCROLL_TEXT = " ".join(f"word{i}" for i in range(90))


def build_script() -> list[Step]:
    # Typed text counts one key per code point, which is len() of a Python str.
    s: list[Step] = []
    s.append(Step("ascii", "hello", 5, pre="hello", post=""))
    t = " wörld 你好 😀"
    s.append(Step("wide chars and emoji", t, len(t), pre="hello wörld 你好 😀", post=""))
    s.append(Step("left x3", LEFT * 3, 3, pre="hello wörld 你", post="好 😀"))
    s.append(Step("backspace wide", BS, 1, pre="hello wörld ", post="好 😀"))
    s.append(Step("right", RIGHT, 1, pre="hello wörld 好", post=" 😀"))
    s.append(Step("end", CTRL_E, 1, pre="hello wörld 好 😀", post=""))
    s.append(Step("wrap words", FOX * 2, len(FOX * 2), pre="hello wörld 好 😀" + FOX * 2, post=""))
    line1 = "hello wörld 好 😀" + FOX * 2
    s.append(Step("left across wrap", LEFT * 50, 50, pre=line1[:-50], post=line1[-50:]))
    s.append(Step("end again", CTRL_E, 1, pre=line1, post=""))
    long_word = "x" * 75
    s.append(Step("wrap long word", " " + long_word, 76, pre=line1 + " " + long_word, post=""))
    line1 += " " + long_word
    s.append(Step("newline (ctrl+j)", CTRL_J, 1, pre="", post=""))
    s.append(Step("second line", "second line", 11, pre="second line", post=""))
    s.append(Step("paste multi-line", paste("alpha\nbeta"), 1, pre="beta", post="", replica="paste"))
    s.append(Step("paste large (marker)", paste(BIG_PASTE), 1, pre="beta[paste #1 +12 lines]", post="", replica="paste"))
    s.append(Step("backspace marker", BS, 1, pre="beta", post=""))
    s.append(Step("up", UP, 1, line="second linealpha"))
    s.append(Step("up into wrapped line", UP, 1, line=line1))
    s.append(Step("ctrl+c clears", CTRL_C, 1, pre="", post="", replica="app key"))
    s.append(Step("scrolling line", SCROLL_TEXT, len(SCROLL_TEXT), pre=SCROLL_TEXT, post="", lrow_negative=True))
    s.append(Step("ctrl+c clears again", CTRL_C, 1, pre="", post="", replica="app key"))
    # test/shortcut-ext.ts binds alt+q. Its first use is invisible to the replica;
    # after that st.xkeys has it and the replica refuses it.
    s.append(Step("extension shortcut", ALT_Q, 1, pre="", post="", replica="not an editor key"))
    s.append(Step("extension shortcut again", ALT_Q, 1, pre="", post="", replica="extension shortcut"))
    wide = "你" * 700  # 2100 bytes
    s.append(Step("long line (trunc)", wide, len(wide), trunc=True))
    # Line 6300 bytes plus 2100 in the kill ring: st is left out.
    s.append(Step("kill and yank x3 (no st)", CTRL_U + CTRL_Y * 3, 4, trunc=True, no_st=True, replica=None))
    s.append(Step("ctrl+c clears long line", CTRL_C, 1, pre="", post="", replica=None))
    s.append(Step("slash opens autocomplete", "/", 1, pre="/", post="", ac=1))
    s.append(Step("filter autocomplete", "set", 3, pre="/set", post="", ac=1))
    s.append(Step("escape closes autocomplete", ESC, 1, pre="/set", post="", ac=0, replica="app key|menu"))
    s.append(Step("type /settings", "tings", 5, pre="/settings", post=""))
    # Enter on a slash command opens the settings dialog; it is not a model prompt.
    s.append(Step("open settings dialog", ENTER, 1, focused=False, replica="menu"))
    s.append(Step("keys while dialog open", "\x1b[B", 0, focused=False, replica=None))
    s.append(Step("close dialog", ESC, 0, pre="", post="", replica=None))
    s.append(Step("type after dialog", "ok", 2, pre="ok", post=""))
    s.append(Step("more words", " more words here", 16, pre="ok more words here", post=""))
    s.append(Step("word left (alt+b)", ALT_B, 1, pre="ok more words ", post="here"))
    s.append(Step("ctrl+w", CTRL_W, 1, pre="ok more ", post="here"))
    s.append(Step("yank (ctrl+y)", CTRL_Y, 1, pre="ok more words ", post="here"))
    s.append(Step("home (ctrl+a)", CTRL_A, 1, pre="", post="ok more words here"))
    s.append(Step("ctrl+k", CTRL_K, 1, pre="", post=""))
    s.append(Step("yank again", CTRL_Y, 1, pre="ok more words here", post=""))
    s.append(Step("yank pop (alt+y)", ALT_Y, 1, pre="words ", post=""))
    s.append(Step("jump to char (ctrl+] s)", CTRL_A + CTRL_RBRACKET + "s", 3, pre="word", post="s "))
    s.append(Step("ctrl+u", CTRL_U, 1, pre="", post="s "))
    s.append(Step("word right (alt+f)", ALT_F, 1, pre="s", post=" "))
    s.append(Step("up on first line goes to line start", UP, 1, pre="", post="s "))
    s.append(Step("up at line start is history", UP, 1, replica="History"))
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


def strip_ws(s: str) -> str:
    return re.sub(r"\s+", "", s)


# --------------------------------------------------------------------------- checks


class Failures:
    def __init__(self, label: str):
        self.label = label
        self.items: list[str] = []
        self.replica_steps = 0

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
    if ac not in (0, 1):
        bad(f"ac={ac}")
    if h.fields.get("trunc") == "1":
        return
    pre, post = h.b64("pre"), h.b64("post")
    # Text left of the cursor on the cursor row is the tail of pre; right of it starts post.
    left = row_text(screen, cy, pad, cx)
    right = row_text(screen, cy, cx).rstrip()
    if not strip_ws(pre).endswith(strip_ws(left)):
        bad(f"screen left of cursor {left!r} is not the end of pre {pre!r}")
    if right and not strip_ws(post).startswith(strip_ws(right)):
        bad(f"screen right of cursor {right!r} is not the start of post {post!r}")
    if lrow > row:
        bad(f"lrow {lrow} > row {row}")
    # Rows lrow..row (left of cursor on the cursor row) show pre, wrapped.
    first = max(lrow, 0)
    shown = "".join(row_text(screen, top + 1 + r, pad) for r in range(first, row)) + left
    if lrow >= 0:
        if strip_ws(shown) != strip_ws(pre):
            bad(f"rows {lrow}..{row} show {shown!r}, pre is {pre!r}")
    elif not strip_ws(pre).endswith(strip_ws(shown)):
        bad(f"rows 0..{row} show {shown!r}, not a suffix of pre {pre!r}")


# --------------------------------------------------------------------------- replica


KEY_RE = re.compile(r"\x1b\[200~.*?\x1b\[201~|\x1b\[[0-9;:?<>=]*[ -/]*[@-~]|\x1bO.|\x1b.|.", re.S)


def split_keys(data: str) -> list[str]:
    """Split step data into key events, one per element, as the terminal would send them."""
    return KEY_RE.findall(data)


class ReplicaClient:
    """replica.mjs as a subprocess, using the same agent dir (keybindings) as pi."""

    def __init__(self, agent_dir: str):
        self.proc = subprocess.Popen(
            ["node", os.path.join(REPO, "replica.mjs"), "--agent-dir", agent_dir],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
            encoding="utf-8",
        )
        self.next_id = 1

    def req(self, **obj) -> dict:
        obj["id"] = self.next_id
        self.next_id += 1
        assert self.proc.stdin and self.proc.stdout
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()
        r, _, _ = select.select([self.proc.stdout], [], [], STEP_TIMEOUT)
        if not r:
            raise RuntimeError(f"replica.mjs did not answer {obj['op']} within {STEP_TIMEOUT}s")
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("replica.mjs exited")
        reply = json.loads(line)
        if reply.get("id") != obj["id"]:
            raise RuntimeError(f"replica reply id mismatch: {reply}")
        return reply

    def close(self) -> None:
        try:
            self.proc.kill()
            self.proc.wait()
        except OSError:
            pass


def decode_state(h: Hint) -> dict | None:
    st = h.fields.get("st")
    return json.loads(base64.b64decode(st).decode("utf-8")) if st else None


def row_cells(screen: pyte.Screen, y: int) -> list[tuple[str, bool]]:
    line = screen.buffer[y]
    return [(line[x].data, bool(line[x].reverse)) for x in range(screen.columns)]


def replica_row_cells(row: str) -> list[tuple[str, bool]]:
    scr = pyte.Screen(COLS, 1)
    pyte.Stream(scr).feed(row)
    return row_cells(scr, 0)


def without_ac(st: dict) -> dict:
    return {k: v for k, v in st.items() if k != "autocomplete"}


def check_replica(on: "Pi", rep: ReplicaClient, hello: dict, h0: Hint, step: Step, where: str, fail: Failures) -> None:
    """Replay the step's keys into the replica loaded from h0's st and compare with pi's next frame."""
    st0 = decode_state(h0)
    if st0 is None:
        fail.add(where, f"hint before the step has no st: {h0.raw[:200]}")
        return
    for k in ("pi", "ext", "kb"):
        if h0.fields.get(k) != hello.get(k):
            fail.add(where, f"hint {k}={h0.fields.get(k)!r} but replica hello {k}={hello.get(k)!r}")
            return
    r = rep.req(op="load", term="pty", state=st0)
    if not r.get("ok"):
        fail.add(where, f"replica load failed: {r}")
        return
    keys = split_keys(step.data)
    r = rep.req(op="keys", term="pty", keys=keys, batch=True)
    if "error" in r:
        fail.add(where, f"replica error: {r['error']}")
        return
    full = r["handled"] == len(keys)
    if step.replica == "full":
        if not full:
            fail.add(where, f"replica refused key {r['handled']} {keys[r['handled']]!r}: {r.get('refused')}")
            return
    else:
        reason = (r.get("refused") or {}).get("reason", "")
        if full or not re.search(step.replica or "", reason):
            fail.add(where, f"replica should refuse /{step.replica}/, got handled={r['handled']}/{len(keys)} {r.get('refused')}")
        return
    h1 = on.valid_hint()
    st1 = decode_state(h1) if h1 else None
    if h1 is None or st1 is None:
        fail.add(where, "no hint with st after the step")
        return
    if r["counted"] != h1.i("keys") - h0.i("keys"):
        fail.add(where, f"replica counted {r['counted']} keys, hint keys delta {h1.i('keys') - h0.i('keys')}")
    if without_ac(r["state"]) != without_ac(st1):
        diff = {k: (r["state"].get(k), st1.get(k)) for k in st1 if r["state"].get(k) != st1.get(k)}
        fail.add(where, f"replica state differs from the next hint's st (replica, pi): {diff}")
    # Content rows: between the borders.
    rows = r["rows"][1:-1]
    if len(rows) != h1.i("rows"):
        fail.add(where, f"replica has {len(rows)} content rows, pi {h1.i('rows')}")
        return
    top = on.screen.cursor.y - h1.i("row") - 1
    for i, row in enumerate(rows):
        want = row_cells(on.screen, top + 1 + i)
        got = replica_row_cells(row)
        if got != want:
            fail.add(
                where,
                f"content row {i} differs:\n    pi     : {''.join(c for c, _ in want)!r} rev@{[x for x, (_, rv) in enumerate(want) if rv]}"
                f"\n    replica: {''.join(c for c, _ in got)!r} rev@{[x for x, (_, rv) in enumerate(got) if rv]}",
            )
    cur = r["cursor"]
    if (cur["row"] - 1, cur["col"]) != (h1.i("row"), h1.i("col") + on.pad):
        fail.add(where, f"replica cursor {cur} vs hint row={h1.i('row')} col={h1.i('col')} pad={on.pad}")


# --------------------------------------------------------------------------- pi runner


def make_agent_dir(pad: int) -> str:
    agent_dir = tempfile.mkdtemp(prefix="pi-editor-hints-agent-")
    with open(os.path.join(agent_dir, "settings.json"), "w") as f:
        json.dump({"editorPaddingX": pad, "quietStartup": True}, f)
    return agent_dir


class Pi:
    """pi in a pty whose output is fed live into a pyte screen."""

    def __init__(self, mode: str, extra_env: dict[str, str], pad: int, label: str, check: bool):
        self.pad = pad
        self.check = check  # run hint checks (hints-on session)
        self.fail = Failures(label)
        self.agent_dir = make_agent_dir(pad)
        env = dict(os.environ)
        for k in list(env):
            if k.startswith("PI_") or k.startswith("HC_"):
                env.pop(k)
        env.pop("TMUX", None)
        env.update(extra_env)
        env.update(PI_CODING_AGENT_DIR=self.agent_dir, PI_OFFLINE="1", TERM="xterm-256color")
        env.update(COLUMNS=str(COLS), LINES=str(LINES))
        cmd = [
            os.environ.get("PI_BIN", "pi"),
            "--no-session",
            "--no-extensions",
            "--offline",
            "--tui-mode",
            mode,
            "-e",
            os.environ.get("EDITOR_HINTS_EXT", os.path.join(REPO, "editor-hints.ts")),
            "-e",
            os.path.join(REPO, "test", "shortcut-ext.ts"),
        ]
        # Set the window size before pi starts so it never sees another size.
        master, slave = pty.openpty()
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", LINES, COLS, 0, 0))
        pid = os.fork()
        if pid == 0:
            try:
                os.close(master)
                os.setsid()
                fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
                for fd in (0, 1, 2):
                    os.dup2(slave, fd)
                if slave > 2:
                    os.close(slave)
                os.chdir(REPO)
                os.execvpe(cmd[0], cmd, env)
            finally:
                os._exit(127)
        os.close(slave)
        os.set_blocking(master, False)
        self.pid, self.fd = pid, master
        self.out = bytearray()
        self.last_output = time.time()
        self.closed = False
        # live emulator state
        self.screen = TrackingScreen(COLS, LINES)
        self.stream = pyte.Stream(self.screen)
        self.decoder = codecs.getincrementaldecoder("utf-8")()
        self.pending = ""
        self.where = "startup"
        self.step_frame = 0
        self.hint_count = 0
        self.frames = 0

    # -- output handling

    def read_available(self, timeout: float) -> None:
        if self.closed:
            return
        r, _, _ = select.select([self.fd], [], [], timeout)
        if not r:
            return
        try:
            chunk = os.read(self.fd, 65536)
        except BlockingIOError:
            return
        except OSError:
            chunk = b""
        if not chunk:
            self.closed = True
            return
        self.out += chunk
        self.last_output = time.time()
        self.feed(self.decoder.decode(chunk))

    def feed(self, text: str) -> None:
        text = self.pending + text
        # Hold back a trailing escape sequence that could be an incomplete token.
        cut = len(text)
        esc = text.rfind("\x1b")
        if esc != -1:
            tail = text[esc:]
            for tok in ("\x1b]7502;", "\x1b[?2026h"):
                if tok.startswith(tail) and tail != tok:
                    cut = esc
            # ST of a hint: "...ESC" then "\" in the next chunk
            start = text.rfind("\x1b]7502;")
            if start != -1 and "\x1b\\" not in text[start:]:
                cut = min(cut, start)
        self.pending = text[cut:]
        text = text[:cut]
        pos = 0
        for m in TOKEN_RE.finditer(text):
            self.stream.feed(text[pos : m.start()])
            pos = m.end()
            if m.group(0).startswith("\x1b[?2026h"):
                # The previous frame is complete (pi positions the cursor after 2026l).
                self.frames += 1
                h = self.screen.hint
                if self.check and h is not None and h.valid:
                    check_hint_on_screen(self.screen, h, self.pad, f"{self.where} frame {self.step_frame}", self.fail)
                self.step_frame += 1
                self.stream.feed(m.group(0))
                continue
            self.hint_count += 1
            if not self.check:
                self.fail.add(self.where, "OSC 7502 emitted with PI_EDITOR_HINTS=0")
            fields = dict(kv.split("=", 1) for kv in m.group(1).split(":"))
            if fields.get("v") != "1":
                self.fail.add(self.where, f"bad version: {m.group(1)}")
            self.screen.hint = Hint(fields, self.screen.cursor.y, self.screen.cursor.x, raw=m.group(1))
        self.stream.feed(text[pos:])
        if "\x1b_pi:" in text:
            self.fail.add(self.where, "pi-tui marker (APC) leaked to the terminal")

    def valid_hint(self) -> Hint | None:
        h = self.screen.hint
        return h if h is not None and h.valid else None

    def quiet_for(self) -> float:
        return time.time() - self.last_output

    def send(self, data: str) -> None:
        # Write without blocking and keep reading, or a large write can deadlock
        # with pi blocked on its own output.
        buf = data.encode("utf-8")
        deadline = time.time() + STEP_TIMEOUT
        while buf:
            if self.closed or time.time() > deadline:
                raise RuntimeError(f"{self.where}: could not write input to pi")
            _, w, _ = select.select([], [self.fd], [], 0.05)
            if w:
                try:
                    buf = buf[os.write(self.fd, buf[:1024]) :]
                except BlockingIOError:
                    pass
            self.read_available(0)

    def close(self) -> None:
        try:
            os.kill(self.pid, signal.SIGKILL)
            os.waitpid(self.pid, 0)
        except OSError:
            pass
        os.close(self.fd)
        shutil.rmtree(self.agent_dir, ignore_errors=True)


def pump_all(pis: list[Pi], timeout: float) -> None:
    fds = {p.fd: p for p in pis if not p.closed}
    if not fds:
        time.sleep(timeout)
        return
    r, _, _ = select.select(list(fds), [], [], timeout)
    for fd in r:
        fds[fd].read_available(0)


# --------------------------------------------------------------------------- waiting


QUIET = 0.4  # seconds without output before a state counts as settled
STARTUP_QUIET = 1.0
STEP_TIMEOUT = 20.0
STARTUP_TIMEOUT = 60.0


def step_mismatches(h: Hint, step: Step) -> list[str]:
    """What the hint gets wrong against the step's expectations at step end."""
    out = []
    pre, post = h.b64("pre"), h.b64("post")
    if step.pre is not None and pre != step.pre:
        out.append(f"pre={pre!r} expected {step.pre!r}")
    if step.post is not None and post != step.post:
        out.append(f"post={post!r} expected {step.post!r}")
    if step.line is not None and pre + post != step.line:
        out.append(f"pre+post={pre + post!r} expected {step.line!r}")
    if step.ac is not None and h.i("ac") != step.ac:
        out.append(f"ac={h.i('ac')} expected {step.ac}")
    if step.lrow_negative and h.i("lrow") >= 0:
        out.append(f"expected lrow < 0 (line start scrolled off), got {h.i('lrow')}")
    if (h.fields.get("trunc") == "1") != step.trunc:
        out.append(f"trunc={h.fields.get('trunc')} expected {int(step.trunc)}")
    if ("st" in h.fields) == step.no_st:
        out.append(f"st {'present' if step.no_st else 'missing'}")
    return out


def hint_matches(h: Hint | None, step: Step | None, keys_sent: int) -> bool:
    """True when the hint on screen reflects everything this step expects."""
    if step is not None and not step.focused:
        return h is None
    if h is None or h.i("keys") != keys_sent:
        return False
    return step is None or not step_mismatches(h, step)


def wait_settled(on: Pi, off: Pi, step: Step | None, keys_sent: int) -> bool:
    """
    Wait until both sessions are quiet, the hints-on session shows the hint the
    step expects, and both screens are identical. Waiting on state instead of a
    fixed delay makes slow startups and async notices harmless. Returns False on
    timeout; the checks that follow then report what is wrong.
    """
    quiet = STARTUP_QUIET if step is None else QUIET
    deadline = time.time() + (STARTUP_TIMEOUT if step is None else STEP_TIMEOUT)
    while time.time() < deadline:
        pump_all([on, off], 0.05)
        if on.closed or off.closed:
            return False
        if on.frames == 0 or off.frames == 0:
            continue
        if min(on.quiet_for(), off.quiet_for()) < quiet:
            continue
        if not hint_matches(on.valid_hint(), step, keys_sent):
            continue
        if snapshot(on.screen) != snapshot(off.screen):
            continue
        return True
    return False


# --------------------------------------------------------------------------- run


def step_end_checks(on: Pi, step: Step | None, keys_sent: int, where: str) -> None:
    fail = on.fail
    h = on.valid_hint()
    if step is not None and not step.focused:
        if h is not None:
            fail.add(where, f"editor not focused but a hint is still valid: {h.raw}")
        return
    if h is None:
        fail.add(where, "editor focused but no valid hint on screen at step end")
        return
    check_hint_on_screen(on.screen, h, on.pad, f"{where} end", fail)
    if h.i("keys") != keys_sent:
        fail.add(where, f"keys={h.i('keys')} expected {keys_sent}")
    if step is not None:
        for msg in step_mismatches(h, step):
            fail.add(where, msg)


def compare(on: Pi, off: Pi, where: str, fail: Failures) -> None:
    rows_a, xa, ya = snapshot(on.screen)
    rows_b, xb, yb = snapshot(off.screen)
    if (xa, ya) != (xb, yb):
        fail.add(where, f"cursor differs with/without hints: ({ya},{xa}) vs ({yb},{xb})")
    for y, (ra, rb) in enumerate(zip(rows_a, rows_b)):
        if ra != rb:
            ta = "".join(c[0] for c in ra)
            tb = "".join(c[0] for c in rb)
            fail.add(where, f"screen row {y} differs with/without hints:\n    on : {ta!r}\n    off: {tb!r}")


def run_config(mode: str, pad: int, script: list[Step], log_dir: str | None) -> tuple[Failures, int]:
    """Run the hints-on and hints-off sessions side by side, step by step."""
    label = f"{mode} paddingX={pad}"
    on = Pi(mode, {"PI_EDITOR_HINTS": "1"}, pad, label, check=True)
    off = Pi(mode, {"PI_EDITOR_HINTS": "0"}, pad, label, check=False)
    fail = Failures(label)
    rep = ReplicaClient(on.agent_dir)
    hello = rep.req(op="hello")
    if "error" in hello:
        fail.add("replica", f"hello failed: {hello['error']}")
    keys_sent = 0
    try:
        for idx in range(len(script) + 1):
            step = script[idx - 1] if idx else None
            where = f"step {idx} '{step.name}'" if step else "startup"
            on.where = off.where = where
            on.step_frame = off.step_frame = 0
            h0 = on.valid_hint()
            try:
                if step is not None:
                    keys_sent += step.keys
                    on.send(step.data)
                    off.send(step.data)
                if not wait_settled(on, off, step, keys_sent):
                    fail.add(where, "timed out waiting for a settled, identical screen")
                step_end_checks(on, step, keys_sent, where)
                compare(on, off, where, fail)
                if step is not None and step.replica is not None and "error" not in hello:
                    if h0 is None:
                        fail.add(where, "replica check needs a hint before the step")
                    else:
                        check_replica(on, rep, hello, h0, step, f"{where} replica", fail)
                        fail.replica_steps += 1
            except RuntimeError as e:
                fail.add(where, str(e))
            if on.fail.items or off.fail.items or fail.items:
                # Later steps depend on this one; stop at the first broken step.
                break
    finally:
        rep.close()
        on.close()
        off.close()
        if log_dir:
            for p, name in ((on, "on"), (off, "off")):
                with open(os.path.join(log_dir, f"{mode}-pad{pad}-{name}.bin"), "wb") as f:
                    f.write(bytes(p.out))
    fail.items[:0] = on.fail.items + off.fail.items
    if on.hint_count == 0:
        fail.add("all", "no hints at all")
    return fail, on.hint_count


def check_gating() -> list[str]:
    """HC_TERMINAL_ID enables hints; PI_EDITOR_HINTS=0/1 overrides it."""
    cases = [
        ({}, False),
        ({"HC_TERMINAL_ID": "test"}, True),
        ({"HC_TERMINAL_ID": "test", "PI_EDITOR_HINTS": "0"}, False),
        ({"PI_EDITOR_HINTS": "1"}, True),
    ]
    pis = [Pi("regular", env, 0, f"gating {env}", check=want) for env, want in cases]
    errors = []
    try:
        # Ready: every session drew the editor with the typed "a" and went quiet.
        sent = [False] * len(pis)
        deadline = time.time() + STARTUP_TIMEOUT
        while time.time() < deadline:
            pump_all(pis, 0.05)
            done = True
            for i, p in enumerate(pis):
                if p.frames == 0 or p.quiet_for() < STARTUP_QUIET:
                    done = False
                    continue
                if not sent[i]:
                    p.send("a")
                    sent[i] = True
                    done = False
                    continue
                if not any(row_text(p.screen, y).startswith("a ") for y in range(LINES)):
                    done = False
            if done:
                break
        for (env, want), p in zip(cases, pis):
            if not any(row_text(p.screen, y).startswith("a ") for y in range(LINES)):
                errors.append(f"env {env}: pi did not show the typed key (startup timed out)")
                continue
            got = p.hint_count > 0
            if got != want:
                errors.append(f"env {env}: hints {'emitted' if got else 'missing'}, expected {'on' if want else 'off'}")
            elif want and (p.valid_hint() is None or p.valid_hint().i("keys") != 1):
                errors.append(f"env {env}: no valid hint with keys=1 after typing")
    finally:
        for p in pis:
            p.close()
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
            fail, n = run_config(mode, pad, script, args.log_dir)
            status = "PASS" if not fail.items else "FAIL"
            print(f"{status} {fail.label}: {len(script)} steps ({fail.replica_steps} replayed in replica.mjs), {n} hints, {len(fail.items)} failures", flush=True)
            for item in fail.items[:40]:
                print("  " + item)
            if len(fail.items) > 40:
                print(f"  ... {len(fail.items) - 40} more")
            total_fail += len(fail.items)
    return 1 if total_fail else 0


if __name__ == "__main__":
    sys.exit(main())
