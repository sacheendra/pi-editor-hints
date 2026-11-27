// Drives replica.mjs over stdin/stdout. Needs pi on PATH (or PI_BIN), like the harness.
// Run: node --test test/replica.test.mjs

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const REV = "\x1b[7m";
const UNREV = "\x1b[27m";

// Keys as pi receives them: legacy bytes, and kitty (flags 7) CSI u / event types.
const K = {
	left: "\x1b[D",
	right: "\x1b[C",
	up: "\x1b[A",
	down: "\x1b[B",
	kLeft: "\x1b[1;1:1D",
	kLeftRepeat: "\x1b[1;1:2D",
	kLeftRelease: "\x1b[1;1:3D",
	kRightRepeat: "\x1b[1;1:2C",
	home: "\x1b[H",
	end: "\x1b[F",
	ctrlA: "\x01",
	ctrlE: "\x05",
	kCtrlA: "\x1b[97;5u",
	kCtrlE: "\x1b[101;5u",
	altB: "\x1bb",
	altF: "\x1bf",
	kAltB: "\x1b[98;3u",
	kAltF: "\x1b[102;3u",
	ctrlLeft: "\x1b[1;5D",
	ctrlW: "\x17",
	kCtrlW: "\x1b[119;5u",
	kCtrlWRepeat: "\x1b[119;5:2u",
	ctrlU: "\x15",
	kCtrlU: "\x1b[117;5u",
	ctrlK: "\x0b",
	kCtrlK: "\x1b[107;5u",
	ctrlY: "\x19",
	kCtrlY: "\x1b[121;5u",
	altY: "\x1by",
	bs: "\x7f",
	kBs: "\x1b[127u",
	kBsRepeat: "\x1b[127;1:2u",
	del: "\x1b[3~",
	enter: "\r",
	kEnter: "\x1b[13u",
	kShiftEnter: "\x1b[13;2u",
	ctrlJ: "\n",
	tab: "\t",
	esc: "\x1b",
	kEsc: "\x1b[27u",
	ctrlC: "\x03",
	kCtrlC: "\x1b[99;5u",
	ctrlD: "\x04",
	ctrlP: "\x10",
	ctrlL: "\x0c",
	ctrlG: "\x07",
	kCtrlG: "\x1b[103;5u",
	ctrlV: "\x16",
	shiftTab: "\x1b[Z",
	altEnter: "\x1b\r",
	undo: "\x1f",
	kUndo: "\x1b[45;5u",
	pageUp: "\x1b[5~",
	f5: "\x1b[15~",
	ctrlBracket: "\x1d",
	kCtrlBracket: "\x1b[93;5u",
	paste: "\x1b[200~pasted\x1b[201~",
};

class Helper {
	constructor(args) {
		this.proc = spawn(process.execPath, [join(REPO, "replica.mjs"), ...args], { stdio: ["pipe", "pipe", "inherit"] });
		this.waiting = [];
		this.nextId = 1;
		createInterface({ input: this.proc.stdout }).on("line", (line) => this.waiting.shift()?.(JSON.parse(line)));
	}
	raw(line) {
		return new Promise((res) => {
			this.waiting.push(res);
			this.proc.stdin.write(`${line}\n`);
		});
	}
	async req(obj) {
		const id = this.nextId++;
		const reply = await this.raw(JSON.stringify({ id, ...obj }));
		assert.equal(reply.id, id);
		return reply;
	}
	close() {
		this.proc.stdin.end();
		this.proc.kill();
	}
}

const BASE = { lines: [""], cursorLine: 0, cursorCol: 0, width: 40, termRows: 24 };
let h;
let agentDir;
let term = 0;

before(() => {
	// Throwaway agent dir: default keybindings, like the pty harness.
	agentDir = mkdtempSync(join(tmpdir(), "replica-test-agent-"));
	h = new Helper(["--agent-dir", agentDir]);
});
after(() => {
	h.close();
	rmSync(agentDir, { recursive: true, force: true });
});

/** New replica; returns a function that sends keys to it. */
async function fresh(state = {}) {
	const t = `t${term++}`;
	const r = await h.req({ op: "load", term: t, state: { ...BASE, ...state } });
	assert.equal(r.ok, true, r.error);
	const send = (keys, extra = {}) => h.req({ op: "keys", term: t, keys, ...extra });
	send.term = t;
	return send;
}

const text = (r) => r.state.lines.join("\n");
const pre = (r) => r.state.lines[r.state.cursorLine].slice(0, r.state.cursorCol);
const post = (r) => r.state.lines[r.state.cursorLine].slice(r.state.cursorCol);
function allHandled(r, n) {
	assert.equal(r.refused, undefined, JSON.stringify(r.refused));
	assert.equal(r.handled, n);
}

describe("protocol", () => {
	test("hello reports versions and keybindings hash", async () => {
		const r = await h.req({ op: "hello" });
		const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
		const ext = readFileSync(join(REPO, "editor-hints.ts"), "utf8").match(/EXT_VERSION = "([^"]+)"/)[1];
		assert.equal(r.ext, pkg.version);
		assert.equal(r.ext, ext);
		assert.match(r.pi, /^\d+\.\d+\.\d+/);
		assert.match(r.kb, /^[0-9a-f]{8}$/);
	});

	test("bad input never crashes the helper", async () => {
		assert.match((await h.raw("not json")).error, /invalid JSON/);
		assert.match((await h.req({ op: "nope" })).error, /unknown op/);
		assert.match((await h.req({ op: "keys", term: "missing", keys: ["a"] })).error, /no replica/);
		const bad = await h.req({ op: "load", term: "bad", state: { lines: "x" } });
		assert.equal(bad.ok, false);
		assert.ok(bad.error);
		assert.equal((await h.req({ op: "drop", term: "bad" })).ok, true);
		assert.ok((await h.req({ op: "hello" })).kb);
	});

	test("load and state round trip", async () => {
		const st = { ...BASE, lines: ["ab", "cd"], cursorLine: 1, cursorCol: 1, killRing: ["x"], lastAction: "kill" };
		const send = await fresh(st);
		const r = await h.req({ op: "state", term: send.term });
		for (const [k, v] of Object.entries(st)) assert.deepEqual(r.state[k], v, k);
		const r2 = await send([]);
		allHandled(r2, 0);
		assert.deepEqual(r2.state, r.state);
	});
});

describe("editing", () => {
	test("typing renders rows with the fake cursor", async () => {
		const send = await fresh();
		const r = await send([..."hello"]);
		allHandled(r, 5);
		assert.equal(r.counted, 5);
		assert.equal(text(r), "hello");
		assert.equal(r.rows.length, 3);
		assert.equal(r.rows[0], "─".repeat(40));
		assert.equal(r.rows[1], `hello${REV} ${UNREV}${" ".repeat(34)}`);
		assert.deepEqual(r.cursor, { row: 1, col: 5 });
		assert.equal(r.state.lastAction, "type-word");
		assert.equal(r.submitted, false);
	});

	test("emoji counts as one key, as pi counts it", async () => {
		const send = await fresh();
		const r = await send(["😀", "é"]);
		allHandled(r, 2);
		assert.equal(r.counted, 2);
		assert.equal(text(r), "😀é");
	});

	test("left/right: legacy, kitty, repeats; releases are ignored", async () => {
		const send = await fresh({ lines: ["abcdef"], cursorCol: 6 });
		let r = await send([K.left, K.kLeft, K.kLeftRepeat, K.kLeftRepeat, K.kLeftRelease]);
		allHandled(r, 5);
		assert.equal(r.counted, 4);
		assert.equal(pre(r), "ab");
		assert.equal(r.rows[1].slice(0, 2 + REV.length + 1), `ab${REV}c`);
		r = await send([K.right, K.kRightRepeat]);
		assert.equal(pre(r), "abcd");
	});

	test("word moves", async () => {
		const send = await fresh({ lines: ["one two three"], cursorCol: 13 });
		let r = await send([K.altB]);
		assert.equal(pre(r), "one two ");
		r = await send([K.kAltB, K.ctrlLeft]);
		allHandled(r, 2);
		assert.equal(pre(r), "");
		r = await send([K.altF, K.kAltF]);
		assert.equal(pre(r), "one two");
	});

	test("home/end", async () => {
		const send = await fresh({ lines: ["abc"], cursorCol: 1 });
		assert.equal(pre(await send([K.home])), "");
		assert.equal(pre(await send([K.end])), "abc");
		assert.equal(pre(await send([K.kCtrlA])), "");
		assert.equal(pre(await send([K.kCtrlE])), "abc");
		assert.equal(pre(await send([K.ctrlA])), "");
		assert.equal(pre(await send([K.ctrlE])), "abc");
	});

	test("ctrl+w/u/k and yank, legacy and CSI u", async () => {
		const send = await fresh({ lines: ["alpha beta gamma"], cursorCol: 16 });
		let r = await send([K.ctrlW]);
		assert.equal(text(r), "alpha beta ");
		assert.deepEqual(r.state.killRing, ["gamma"]);
		r = await send([K.kCtrlW]);
		assert.equal(text(r), "alpha ");
		assert.deepEqual(r.state.killRing, ["beta gamma"], "consecutive kills accumulate");
		r = await send([K.kCtrlY]);
		assert.equal(text(r), "alpha beta gamma");
		assert.equal(r.state.lastAction, "yank");
		r = await send([K.ctrlA, K.right, K.kCtrlK]);
		allHandled(r, 3);
		assert.equal(text(r), "a");
		assert.deepEqual(r.state.killRing, ["beta gamma", "lpha beta gamma"]);
		r = await send([K.ctrlE, K.ctrlU]);
		assert.equal(text(r), "");
		r = await send([K.ctrlY, K.altY]);
		allHandled(r, 2);
		assert.equal(text(r), "lpha beta gamma", "yank-pop replaces the yank with the previous entry");
		r = await send([K.kCtrlU, K.ctrlY]);
		assert.equal(text(r), "lpha beta gamma");
		r = await send([K.kCtrlWRepeat, K.kCtrlWRepeat]);
		allHandled(r, 2);
		assert.equal(text(r), "lpha ");
		r = await send([K.ctrlA, K.ctrlK]);
		allHandled(r, 2);
		assert.equal(text(r), "");
	});

	test("backspace and delete", async () => {
		const send = await fresh({ lines: ["abcd", "ef"], cursorLine: 1, cursorCol: 0 });
		let r = await send([K.bs]);
		assert.deepEqual(r.state.lines, ["abcdef"]);
		assert.equal(pre(r), "abcd");
		r = await send([K.kBs, K.kBsRepeat]);
		assert.equal(text(r), "abef");
		r = await send([K.del]);
		assert.equal(text(r), "abf");
		r = await send([K.ctrlD]);
		allHandled(r, 1);
		assert.equal(text(r), "ab", "ctrl+d deletes forward when the editor is not empty");
	});

	test("backspace removes a whole paste marker", async () => {
		const send = await fresh({ lines: ["a[paste #1 +12 lines]"], cursorCol: 21, pasteCounter: 1, pasteIds: [1] });
		const r = await send([K.bs]);
		assert.equal(text(r), "a");
		assert.deepEqual(r.state.pasteIds, []);
		assert.equal(r.state.pasteCounter, 0);
	});

	test("shift+enter and ctrl+j insert a newline", async () => {
		const send = await fresh({ lines: ["ab"], cursorCol: 1, kitty: true });
		let r = await send([K.kShiftEnter]);
		allHandled(r, 1);
		assert.deepEqual(r.state.lines, ["a", "b"]);
		assert.equal(r.rows.length, 4);
		assert.deepEqual(r.cursor, { row: 2, col: 0 });
		r = await send([K.ctrlJ]);
		assert.deepEqual(r.state.lines, ["a", "", "b"]);
	});

	test("word wrap across rows", async () => {
		const send = await fresh({ width: 20 });
		let r = await send([..."the quick brown fox jumps over"]);
		assert.deepEqual(r.rows, [
			"─".repeat(20),
			`the quick brown ${" ".repeat(4)}`,
			`fox jumps over${REV} ${UNREV}${" ".repeat(5)}`,
			"─".repeat(20),
		]);
		assert.deepEqual(r.cursor, { row: 2, col: 14 });
		r = await send(Array(15).fill(K.left));
		assert.deepEqual(r.cursor, { row: 1, col: 15 });
		r = await send([K.down]);
		allHandled(r, 1);
		assert.equal(r.cursor.row, 2);
		r = await send([K.up]);
		allHandled(r, 1);
		assert.equal(r.cursor.row, 1, "up inside a wrapped line moves the cursor, not history");
	});

	test("padding", async () => {
		const send = await fresh({ paddingX: 2, width: 20 });
		const r = await send([..."hi"]);
		assert.equal(r.rows[1], `  hi${REV} ${UNREV}${" ".repeat(15)}`);
		assert.deepEqual(r.cursor, { row: 1, col: 4 });
	});

	test("hardware cursor shown: no reverse video at the cursor", async () => {
		const send = await fresh({ hardwareCursor: true });
		const r = await send(["x"]);
		assert.equal(r.rows[1], `x ${" ".repeat(38)}`);
		assert.deepEqual(r.cursor, { row: 1, col: 1 });
	});

	test("jump mode is in the state and handled", async () => {
		const send = await fresh({ lines: ["foo bar baz"], cursorCol: 0 });
		let r = await send([K.ctrlBracket]);
		allHandled(r, 1);
		assert.equal(r.state.jumpMode, "forward");
		r = await send(["b"]);
		assert.equal(r.state.jumpMode, null);
		assert.equal(pre(r), "foo ");
		r = await send([K.kCtrlBracket, "z"]);
		allHandled(r, 2);
		assert.equal(pre(r), "foo bar ba");
		r = await send([K.ctrlBracket, K.ctrlBracket]);
		assert.equal(r.state.jumpMode, null, "pressing the hotkey again cancels");
		const loaded = await fresh({ lines: ["foo bar baz"], cursorCol: 0, jumpMode: "forward" });
		r = await loaded(["a"]);
		assert.equal(pre(r), "foo b");
	});

	test("submit clears the editor and stops", async () => {
		const send = await fresh({ lines: ["hello"], cursorCol: 5 });
		const r = await send([K.enter, "x"]);
		assert.equal(r.handled, 1);
		assert.equal(r.submitted, true);
		assert.deepEqual(r.state.lines, [""]);
		const send2 = await fresh({ lines: ["hi"], cursorCol: 2, kitty: true });
		const r2 = await send2([K.kEnter]);
		assert.equal(r2.submitted, true);
	});

	test("enter after a backslash inserts a newline", async () => {
		const send = await fresh({ lines: ["a\\"], cursorCol: 2 });
		const r = await send([K.enter]);
		assert.equal(r.submitted, false);
		assert.deepEqual(r.state.lines, ["a", ""]);
	});

	test("up on the first line with text moves to line start", async () => {
		const send = await fresh({ lines: ["abc"], cursorCol: 2 });
		const r = await send([K.up]);
		allHandled(r, 1);
		assert.equal(pre(r), "");
	});

	test("batch renders once at the end", async () => {
		// 7 of 10 lines visible (termRows 24). Moving out of view and back in one
		// chunk scrolls only when rendering after each key.
		const st = { lines: Array.from({ length: 10 }, (_, i) => `l${i}`), cursorLine: 9, cursorCol: 2, scrollOffset: 3 };
		const keys = [...Array(7).fill(K.up), K.down];
		const each = await (await fresh(st))(keys);
		const batch = await (await fresh(st))(keys, { batch: true });
		allHandled(each, 8);
		allHandled(batch, 8);
		assert.equal(each.state.cursorLine, 3);
		assert.equal(batch.state.cursorLine, 3);
		assert.equal(each.state.scrollOffset, 2);
		assert.equal(batch.state.scrollOffset, 3);
	});
});

describe("refusals", () => {
	async function refuses(state, keys, reason) {
		const send = await fresh(state);
		const before = await h.req({ op: "state", term: send.term });
		const r = await send([...keys, "x"]);
		assert.equal(r.handled, 0, `${JSON.stringify(keys)} should be refused`);
		assert.ok(r.refused, JSON.stringify(r));
		assert.equal(r.refused.key, 0);
		if (reason) assert.match(r.refused.reason, reason);
		assert.deepEqual(r.state, before.state, "a refused key leaves the state alone");
		assert.deepEqual(r.rows, before.rows);
	}
	const some = { lines: ["some text"], cursorCol: 9 };

	test("history (up on the first line, down while browsing)", async () => {
		await refuses({}, [K.up], /History/);
		await refuses({ lines: ["abc"], cursorCol: 0 }, [K.up], /History/);
		await refuses({ lines: ["abc"], cursorCol: 3, historyIndex: 0 }, [K.down], /History/);
	});

	test("undo", async () => {
		await refuses(some, [K.undo], /undo/);
		await refuses(some, [K.kUndo], /undo/);
	});

	test("app keys", async () => {
		for (const k of [K.ctrlC, K.kCtrlC, K.esc, K.kEsc, K.ctrlP, K.ctrlL, K.ctrlG, K.kCtrlG, K.ctrlV, K.shiftTab, K.altEnter]) {
			await refuses(some, [k], /app key/);
		}
		await refuses({}, [K.ctrlD], /app\.exit/);
	});

	test("tab, paste, page keys and unknown keys", async () => {
		await refuses(some, [K.tab], /tab|Completion/i);
		await refuses(some, [K.paste], /paste/);
		await refuses(some, [K.pageUp], /viewport|page/);
		await refuses(some, [K.f5], /not an editor key/);
		await refuses(some, ["\x1b[1"], /incomplete/);
	});

	test("extension shortcuts seen by pi", async () => {
		await refuses({ ...some, xkeys: ["alt+q"] }, ["\x1bq"], /extension shortcut/);
	});

	test("autocomplete: menu may open on / and @", async () => {
		const send = await fresh();
		let r = await send(["/"]);
		allHandled(r, 1);
		assert.equal(r.state.autocomplete, true, "typing / at the start may open the menu");
		r = await send(["m", "o", K.bs, K.left, K.right]);
		allHandled(r, 5);
		assert.equal(text(r), "/m");
		const at = await fresh({ lines: ["see "], cursorCol: 4 });
		r = await at(["@"]);
		allHandled(r, 1);
		assert.equal(r.state.autocomplete, true);
		const plain = await fresh({ lines: ["hi"], cursorCol: 2 });
		r = await plain([" ", "x"]);
		assert.equal(r.state.autocomplete, false);
		assert.equal((await plain([K.enter])).submitted, true);
	});

	test("autocomplete: menu keys refused while open", async () => {
		const send = await fresh({ lines: ["/m"], cursorCol: 2, autocomplete: true });
		for (const k of [K.enter, K.up, K.down, K.tab, K.esc, K.pageUp]) {
			assert.equal((await send([k])).handled, 0, JSON.stringify(k));
		}
		// ctrl+j is "\n", which pi-tui also reads as enter (select.confirm) while the menu is open.
		assert.equal((await send([K.ctrlJ])).handled, 0);
		const open = await fresh({ lines: ["/mo"], cursorCol: 3, autocomplete: true });
		allHandled(await open(["d"]), 1);
		assert.equal((await open([K.enter])).handled, 0);
		const at = await fresh({ lines: ["see "], cursorCol: 4 });
		allHandled(await at(["@"]), 1);
		assert.equal((await at([K.enter])).handled, 0);
	});

	test("autocomplete: a newline closes the menu", async () => {
		const send = await fresh();
		allHandled(await send(["/", "m"]), 2);
		let r = await send([K.kShiftEnter]);
		allHandled(r, 1);
		assert.equal(r.state.autocomplete, false);
		r = await send([K.enter]);
		assert.equal(r.submitted, true);
	});

	test("stops at the first unpredictable key", async () => {
		const send = await fresh();
		const r = await send(["a", "b", K.ctrlC, "c"]);
		assert.equal(r.handled, 2);
		assert.equal(r.refused.key, 2);
		assert.equal(text(r), "ab");
	});
});
