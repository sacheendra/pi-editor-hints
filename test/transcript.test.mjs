// Transcript sync (transcript.ts): splices, messages, and a fake fullscreen TUI.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { attachTranscript, diff, isWheel, MAX_DATA, SYNC_REQUEST, spliceMessages } from "../transcript.ts";

/** Fields of each OSC 7503 in `out`. */
function messages(out) {
	return [...out.matchAll(/\x1b\]7503;([^\x1b]*)\x1b\\/g)].map((m) =>
		Object.fromEntries(m[1].split(":").map((f) => f.split(/=(.*)/s).slice(0, 2))),
	);
}

/** Applies line messages as the terminal does; returns the lines (null = unknown). */
function apply(lines, msgs) {
	for (const m of msgs.filter((m) => m.t === "l")) {
		const n = Number(m.n);
		const text = n ? inflateRawSync(Buffer.from(m.d, "base64")).toString("utf8").split("\n") : [];
		assert.equal(text.length, n);
		const unknown = new Set((m.x ?? "").split(",").filter(Boolean).map(Number));
		lines.splice(Number(m.at), Number(m.del), ...text.map((l, i) => (unknown.has(i) ? null : l)));
	}
	return lines;
}

test("diff is the smallest splice", () => {
	assert.equal(diff(["a", "b"], ["a", "b"]), undefined);
	assert.deepEqual(diff(["a", "b"], ["a", "b", "c"]), { at: 2, del: 0, lines: ["c"] });
	assert.deepEqual(diff(["a", "b", "c"], ["a", "x", "c"]), { at: 1, del: 1, lines: ["x"] });
	assert.deepEqual(diff(["a", "b", "c"], ["c"]), { at: 0, del: 2, lines: [] });
	assert.deepEqual(diff(["a", "a"], ["a", "a", "a"]), { at: 2, del: 0, lines: ["a"] });
});

test("big splices go in several messages that apply in order", () => {
	const old = ["keep", "drop1", "drop2", "tail"];
	// Random text barely compresses: several messages.
	const lines = Array.from({ length: 400 }, (_, i) => `${i} ${randomBytes(90).toString("hex")}`);
	let seq = 10;
	const out = spliceMessages({ at: 1, del: 2, lines }, 3, () => ++seq).join("");
	const msgs = messages(out);
	assert.ok(msgs.length > 2, `${msgs.length} messages`);
	assert.ok(msgs.every((m) => m.g === "3" && m.d.length <= MAX_DATA));
	assert.deepEqual(msgs.map((m) => Number(m.s)), msgs.map((_, i) => 11 + i));
	assert.deepEqual(apply([...old], msgs), ["keep", ...lines, "tail"]);
});

test("images and lines too big for a message are sent as unknown", () => {
	const image = "\x1b_Ga=T,f=100;AAAA\x1b\\";
	const huge = randomBytes(MAX_DATA).toString("base64");
	const msgs = messages(spliceMessages({ at: 0, del: 0, lines: ["a", image, huge, "b"] }, 1, () => 1).join(""));
	assert.deepEqual(apply([], msgs), ["a", null, null, "b"]);
});

test("a deletion alone is one message", () => {
	const msgs = messages(spliceMessages({ at: 1, del: 3, lines: [] }, 1, () => 5).join(""));
	assert.equal(msgs.length, 1);
	assert.deepEqual(apply(["a", "b", "c", "d", "e"], msgs), ["a", "e"]);
});

test("isWheel matches pi's vertical wheel events only", () => {
	assert.ok(isWheel("\x1b[<64;10;5M"));
	assert.ok(isWheel("\x1b[<65;1;1M"));
	assert.ok(isWheel("\x1b[<72;1;1M"), "alt+wheel");
	assert.ok(!isWheel("\x1b[<66;1;1M"), "sideways");
	assert.ok(!isWheel("\x1b[<0;1;1M"), "click");
	assert.ok(!isWheel("a"));
});

/** A TuiAltScreen stand-in: a transcript scroll view at rows 0..h, an editor below. */
function fakeTui(lines, { width = 40, height = 10, h = 6 } = {}) {
	const sv = {
		scrollTop: 0,
		followEnd: true,
		isFollowingEnd: true,
		scrollbar: "auto",
		isScrollbarVisible: false,
		scrollbarTrackStyle: (t) => `<${t}>`,
		scrollbarThumbStyle: (t) => `[${t}]`,
		getContentWidth: (w) => w - 1,
	};
	let out = "";
	const tui = {
		mode: "fullscreen",
		altScreenActive: true,
		stopped: false,
		terminal: { write: (s) => (out += s) },
		wheelScroll: { lines: "auto" },
		setWheelScrollLines(l) {
			this.wheelScroll.lines = l;
		},
		scrollToEndIndicator: () => "↓ end",
		hasOverlay: () => false,
		inputs: [],
		beforeTerminalStart() {},
		handleTerminalInput(d) {
			this.inputs.push(d);
		},
		renders: 0,
		requestRender() {
			this.renders++;
		},
		doRender() {
			const rect = { x: 0, y: 0, width, height: h };
			const scroll = { rect, clip: rect, scrollView: sv, scrollContentLines: [...tui.lines], children: [] };
			this.currentLayout = { width, height, primaryScrollView: sv, root: { rect, clip: rect, children: [scroll] } };
		},
		lines,
	};
	return { tui, sv, take: () => [out, (out = "")][0] };
}

test("a fullscreen TUI sends its transcript, then changes, then where it is", () => {
	const { tui, sv, take } = fakeTui(["one", "two", "three"]);
	attachTranscript(tui, { visibleWidth: (s) => [...s].length, truncateToWidth: (s, w) => [...s].slice(0, w).join("") });
	tui.doRender();
	let msgs = messages(take());
	assert.deepEqual(msgs.map((m) => m.t), ["r", "l", "v"]);
	assert.equal(msgs[0].w, "39");
	const store = apply([], msgs);
	assert.deepEqual(store, ["one", "two", "three"]);
	const v = msgs[2];
	assert.deepEqual(
		{ q: v.q, top: v.top, n: v.n, h: v.h, cw: v.cw, sw: v.sw, sh: v.sh, wh: v.wh, wl: v.wl, ok: v.ok, fe: v.fe, ic: v.ic, sb: v.sb, sbv: v.sbv },
		{ q: msgs[1].s, top: "0", n: "3", h: "6", cw: "39", sw: "40", sh: "10", wh: "0", wl: "1", ok: "1", fe: "1", ic: "17", sb: "auto", sbv: "0" },
	);
	const text = (b) => Buffer.from(b, "base64").toString();
	assert.deepEqual([text(v.ind), text(v.sbt), text(v.sbh)], ["↓ end", "<│>", "[┃]"]);
	assert.equal(tui.wheelScroll.lines, 1, "auto becomes one line per event");

	// Nothing changed: nothing sent.
	tui.doRender();
	assert.equal(take(), "");

	// A line streams in and the view scrolls: one splice and a new view.
	tui.lines = ["one", "two", "three!", "four"];
	tui.handleTerminalInput("\x1b[<65;1;1M");
	sv.scrollTop = 1;
	tui.doRender();
	msgs = messages(take());
	assert.deepEqual(msgs.map((m) => m.t), ["l", "v"]);
	assert.deepEqual([msgs[0].at, msgs[0].del], ["2", "1"]);
	assert.deepEqual(apply(store, msgs), tui.lines);
	assert.deepEqual([msgs[1].top, msgs[1].wh, msgs[1].q], ["1", "1", msgs[0].s]);
	assert.deepEqual(tui.inputs, ["\x1b[<65;1;1M"], "the wheel event still reaches pi");

	// An overlay: wheels no longer only scroll the transcript.
	tui.hasOverlay = () => true;
	tui.doRender();
	assert.equal(messages(take())[0].ok, "0");
	tui.hasOverlay = () => false;

	// The terminal asks again: a new generation with everything.
	tui.handleTerminalInput(SYNC_REQUEST);
	assert.equal(tui.inputs.length, 1, "the request doesn't reach pi");
	assert.equal(tui.renders, 1);
	tui.doRender();
	msgs = messages(take());
	assert.deepEqual(msgs.map((m) => m.t), ["r", "l", "v"]);
	assert.ok(Number(msgs[0].g) > Number(v.g));
	assert.deepEqual(apply([], msgs), tui.lines);
});

test("a fresh start goes out before its view, even while a big send is paced", () => {
	const lines = Array.from({ length: 400 }, (_, i) => `${i} ${randomBytes(90).toString("hex")}`);
	const { tui, take } = fakeTui(lines);
	attachTranscript(tui, { visibleWidth: (s) => s.length, truncateToWidth: (s) => s });
	tui.doRender();
	const first = messages(take());
	assert.ok(first.at(-1).t === "v" && first.some((m) => m.t === "l"), "part of the lines, then the view");
	assert.ok(Number(first.at(-1).q) > Math.max(...first.filter((m) => m.t === "l").map((m) => Number(m.s))), "more are queued");

	tui.handleTerminalInput(SYNC_REQUEST);
	tui.doRender();
	const again = messages(take());
	assert.equal(again[0].t, "r", "the queued rest of the old generation is dropped");
	assert.equal(again.at(-1).t, "v");
	assert.equal(again.at(-1).g, again[0].g);
});

test("tabs are sent as pi draws them", () => {
	const { tui, take } = fakeTui(["a\tb"]);
	attachTranscript(tui, { visibleWidth: (s) => s.length, truncateToWidth: (s) => s });
	tui.doRender();
	assert.deepEqual(apply([], messages(take())), ["a   b"]);
});

test("regular mode is left alone", () => {
	const { tui, take } = fakeTui(["a"]);
	tui.mode = "regular";
	attachTranscript(tui, { visibleWidth: (s) => s.length, truncateToWidth: (s) => s });
	tui.doRender();
	assert.equal(take(), "");
});
