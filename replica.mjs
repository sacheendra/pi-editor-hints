#!/usr/bin/env node
/**
 * Local replica of pi's input editor (see REPLICA.md).
 *
 * Runs pi-tui's own Editor code from the pi installed on this machine, loads the
 * editor state that editor-hints.ts sends in the OSC 7502 `st` field, applies the
 * keys the terminal sent, and returns the rows pi will draw. Keys it cannot
 * predict exactly are refused.
 *
 *   node replica.mjs [--pi-tui DIR] [--agent-dir DIR]
 *
 * stdin/stdout: one JSON object per line.
 */

import { accessSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/** Must equal EXT_VERSION in editor-hints.ts and the version in package.json. */
const EXT_VERSION = "0.2.0";

const FAKE_CURSOR_START = "\x1b_pi:fc\x07";
const FAKE_CURSOR_END = "\x1b_pi:/fc\x07";
// Same pattern as pi-tui's tui.js (FOCUSED_FAKE_CURSOR): marker + fake cursor.
const FOCUSED_FAKE_CURSOR = /(\x1b_pi:c\x07)\x1b_pi:fc\x07(.*?)(?:\x1b_pi:\/fc\x07|$)/s;

// App actions that only apply in selectors (tree, session list, model list), not in
// the editor. Every other app.* binding is refused: CustomEditor routes it to the app.
const SELECTOR_ONLY_APP_ACTIONS = new Set([
	"app.session.toggleNamedFilter",
	"app.session.togglePath",
	"app.session.toggleSort",
	"app.session.rename",
	"app.session.delete",
	"app.session.deleteNoninvasive",
]);
const SELECTOR_ONLY_APP_PREFIXES = ["app.tree.", "app.models."];
// Fullscreen mode consumes these before the editor sees them. The search keys
// (searchNext/searchPrevious/searchClose) only apply while search has focus.
const VIEWPORT_ACTIONS = [
	"tui.altScreen.pageUp",
	"tui.altScreen.pageDown",
	"tui.altScreen.halfPageUp",
	"tui.altScreen.halfPageDown",
	"tui.altScreen.lineUp",
	"tui.altScreen.lineDown",
	"tui.altScreen.previousPrompt",
	"tui.altScreen.nextPrompt",
	"tui.altScreen.top",
	"tui.altScreen.bottom",
	"tui.altScreen.search",
];
// Editor methods a predictable key may run.
const ALLOWED_METHODS = [
	"moveCursor",
	"moveToLineStart",
	"moveToLineEnd",
	"moveWordBackwards",
	"moveWordForwards",
	"deleteToEndOfLine",
	"deleteToStartOfLine",
	"deleteWordBackwards",
	"deleteWordForward",
	"handleBackspace",
	"handleForwardDelete",
	"yank",
	"yankPop",
	"addNewLine",
	"insertCharacter",
	"jumpToChar",
	"submitValue",
];
// Editor methods that need state the replica does not have (undo stack, history,
// autocomplete provider, paste text) or that depend on the viewport.
const FORBIDDEN_METHODS = [
	"undo",
	"navigateHistory",
	"handleTabCompletion",
	"handlePaste",
	"pageScroll",
	"insertTextAtCursor",
	"setText",
];

/** Same as keybindingsHash in editor-hints.ts. */
function keybindingsHash(resolved) {
	const entries = Object.keys(resolved)
		.sort()
		.map((id) => [id, [].concat(resolved[id] ?? []).sort()]);
	let h = 0x811c9dc5;
	for (const b of Buffer.from(JSON.stringify(entries), "utf8")) {
		h ^= b;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

function isExecutable(file) {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Find the pi-tui package dir of the pi on PATH (or PI_BIN). */
function findPiTui(env = process.env) {
	const name = env.PI_BIN || "pi";
	let bin = name.includes(sep) ? name : undefined;
	if (!bin) {
		for (const dir of (env.PATH ?? "").split(delimiter)) {
			if (!dir) continue;
			const candidate = join(dir, name);
			if (isExecutable(candidate)) {
				bin = candidate;
				break;
			}
		}
	}
	if (!bin) throw new Error("pi not found on PATH (use --pi-tui DIR)");
	const real = realpathSync(bin);
	const head = readFileSync(real, "utf8").slice(0, 4096);
	if (head.startsWith("#!/bin/sh") && head.includes("install/current-version")) {
		// Managed launcher (~/.pi/agent/bin/pi): <agent>/install/releases/<version>/node_modules
		const agentDir = dirname(dirname(real));
		const version = readFileSync(join(agentDir, "install", "current-version"), "utf8").split("\n")[0].trim();
		const dir = join(agentDir, "install", "releases", version, "node_modules", "@earendil-works", "pi-tui");
		if (existsSync(join(dir, "package.json"))) return dir;
		throw new Error(`pi-tui not found in ${dir}`);
	}
	// npm-style install: the bin points into node_modules/@earendil-works/pi-coding-agent.
	let d = dirname(real);
	while (d !== dirname(d)) {
		if (d.endsWith(`${sep}@earendil-works${sep}pi-coding-agent`)) {
			for (const c of [join(d, "node_modules", "@earendil-works", "pi-tui"), join(d, "..", "pi-tui")]) {
				if (existsSync(join(c, "package.json"))) return resolve(c);
			}
		}
		d = dirname(d);
	}
	throw new Error(`cannot find pi-tui for ${real} (use --pi-tui DIR)`);
}

/** Load pi-tui and pi's keybindings (pi-coding-agent next to pi-tui). */
async function loadRuntime({ piTuiDir, agentDir } = {}) {
	const dir = resolve(piTuiDir ?? findPiTui());
	const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const tui = await import(pathToFileURL(join(dir, "dist", "index.js")).href);
	const agentPkg = [join(dir, "..", "pi-coding-agent"), join(dir, "..", "..", "..")].find((d) =>
		existsSync(join(d, "dist", "core", "keybindings.js")),
	);
	if (!agentPkg) throw new Error(`pi-coding-agent not found next to ${dir}`);
	const agentKb = await import(pathToFileURL(join(agentPkg, "dist", "core", "keybindings.js")).href);
	const configDir = agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
	const kb = agentKb.KeybindingsManager.create(configDir.replace(/^~(?=$|\/)/, homedir()));
	// pi sets its keybindings manager as pi-tui's global one; the Editor reads it.
	tui.setKeybindings(kb);
	const kbHash = keybindingsHash(kb.getResolvedBindings());
	return { tui, kb, version: pkg.version, kbHash, appActions: appActionIds(kb) };
}

const identity = (s) => s;
const THEME = {
	borderColor: identity,
	selectList: new Proxy({}, { get: () => identity }),
};

function isHighSurrogate(s) {
	if (s.length !== 1) return false;
	const c = s.charCodeAt(0);
	return c >= 0xd800 && c <= 0xdbff;
}

class Refused extends Error {}

/** One replica (one terminal). */
class Replica {
	constructor(rt, state) {
		this.rt = rt;
		this.load(state);
	}

	load(st) {
		if (!st || typeof st !== "object") throw new Error("state must be an object");
		for (const k of ["lines", "cursorLine", "cursorCol", "width", "termRows"]) {
			if (!(k in st)) throw new Error(`state.${k} missing`);
		}
		if (!Array.isArray(st.lines) || st.lines.length === 0 || !st.lines.every((l) => typeof l === "string")) {
			throw new Error("state.lines must be a non-empty array of strings");
		}
		const { tui } = this.rt;
		this.width = st.width;
		this.kitty = !!st.kitty;
		this.hardwareCursor = !!st.hardwareCursor;
		this.xkeys = Array.isArray(st.xkeys) ? [...st.xkeys] : [];
		const fakeTui = { terminal: { rows: st.termRows, columns: st.width }, requestRender() {} };
		const e = new tui.Editor(fakeTui, THEME, {
			paddingX: st.paddingX ?? 0,
			autocompleteMaxVisible: st.autocompleteMaxVisible ?? 5,
		});
		e.focused = true;
		e.state = { lines: [...st.lines], cursorLine: st.cursorLine, cursorCol: st.cursorCol };
		e.scrollOffset = st.scrollOffset ?? 0;
		e.preferredVisualCol = st.preferredVisualCol ?? null;
		e.snappedFromCursorCol = st.snappedFromCursorCol ?? null;
		e.lastAction = st.lastAction ?? null;
		e.jumpMode = st.jumpMode ?? null;
		e.killRing.ring = [...(st.killRing ?? [])];
		e.pasteCounter = st.pasteCounter ?? 0;
		// Paste text is not sent; only the ids matter for editing (markers are atomic).
		e.pastes = new Map((st.pasteIds ?? []).map((id) => [id, ""]));
		e.historyIndex = st.historyIndex ?? -1;
		e.disableSubmit = !!st.disableSubmit;
		if (Array.isArray(st.autocompleteTriggerCharacters)) e.setAutocompleteTriggerCharacters(st.autocompleteTriggerCharacters);
		// No real autocomplete provider: requests only mark the menu as possibly open.
		e.autocompleteProvider = {};
		e.autocompleteState = st.autocomplete ? "regular" : null;
		this.acMaybe = false;
		const self = this;
		e.requestAutocomplete = () => {
			self.acMaybe = true;
		};
		const proto = Object.getPrototypeOf(e);
		e.cancelAutocomplete = function () {
			proto.cancelAutocomplete.call(this);
			self.acMaybe = false;
		};
		this.calls = new Set();
		this.forbidden = null;
		for (const name of ALLOWED_METHODS) {
			const orig = proto[name];
			if (typeof orig !== "function") throw new Error(`pi-tui Editor.${name} not found`);
			e[name] = function (...args) {
				self.calls.add(name);
				return orig.apply(this, args);
			};
		}
		for (const name of FORBIDDEN_METHODS) {
			e[name] = () => {
				self.forbidden ??= name;
			};
		}
		this.editor = e;
		this.render(); // sets lastWidth, as pi's last render did
	}

	menuOpen() {
		return this.editor.autocompleteState !== null || this.acMaybe;
	}

	state() {
		const e = this.editor;
		return {
			lines: [...e.state.lines],
			cursorLine: e.state.cursorLine,
			cursorCol: e.state.cursorCol,
			scrollOffset: e.scrollOffset,
			preferredVisualCol: e.preferredVisualCol,
			snappedFromCursorCol: e.snappedFromCursorCol,
			lastAction: e.lastAction,
			jumpMode: e.jumpMode,
			killRing: [...e.killRing.ring],
			pasteCounter: e.pasteCounter,
			pasteIds: [...e.pastes.keys()],
			historyIndex: e.historyIndex,
			width: this.width,
			paddingX: e.getPaddingX(),
			termRows: e.tui.terminal.rows,
			autocompleteMaxVisible: e.getAutocompleteMaxVisible(),
			autocomplete: this.menuOpen(),
			autocompleteTriggerCharacters: [...e.autocompleteTriggerCharacters],
			disableSubmit: e.disableSubmit,
			kitty: this.kitty,
			hardwareCursor: this.hardwareCursor,
			xkeys: [...this.xkeys],
		};
	}

	/** Rendered rows as pi-tui's TUI puts them on screen, and the cursor position. */
	render() {
		const { tui } = this.rt;
		const lines = this.editor.render(this.width).map((line) => {
			if (!line.includes(FAKE_CURSOR_START)) return line;
			const resolved = this.hardwareCursor ? line.replace(FOCUSED_FAKE_CURSOR, "$1$2") : line;
			return resolved.replaceAll(FAKE_CURSOR_START, "\x1b[7m").replaceAll(FAKE_CURSOR_END, "\x1b[27m");
		});
		let cursor = null;
		for (let row = lines.length - 1; row >= 0; row--) {
			const i = lines[row].indexOf(tui.CURSOR_MARKER);
			if (i !== -1) {
				cursor = { row, col: tui.visibleWidth(lines[row].slice(0, i)) };
				lines[row] = lines[row].slice(0, i) + lines[row].slice(i + tui.CURSOR_MARKER.length);
				break;
			}
		}
		return { rows: lines, cursor };
	}

	/** Split one key as pi-tui's StdinBuffer does; null if it is not complete input. */
	split(key) {
		const { tui } = this.rt;
		const buf = new tui.StdinBuffer();
		const seqs = [];
		let paste = false;
		buf.on("data", (s) => seqs.push(s));
		buf.on("paste", () => {
			paste = true;
		});
		buf.process(key);
		const rest = buf.flush();
		buf.destroy();
		if (paste) throw new Refused("paste");
		// pi flushes what is left after a timeout: a lone ESC is a key, a partial sequence is not.
		for (const s of rest) {
			if (s.length > 1 && s.startsWith("\x1b")) throw new Refused("incomplete escape sequence");
			seqs.push(s);
		}
		return seqs;
	}

	/** Refusals that depend on who handles the key before the Editor does. */
	classify(seq) {
		const { tui, kb } = this.rt;
		const m = (id) => kb.matches(seq, id);
		const e = this.editor;
		// TUI: debug key, fullscreen viewport keys
		if (tui.matchesKey(seq, "shift+ctrl+d")) return "debug key";
		for (const id of VIEWPORT_ACTIONS) if (m(id)) return `viewport key (${id})`;
		for (const k of this.xkeys) if (tui.matchesKey(seq, k)) return "extension shortcut";
		// CustomEditor
		const menu = this.menuOpen();
		if (m("app.exit") && e.getText().length === 0) return "app key (app.exit)";
		if (m("tui.editor.historyPrevious") || m("tui.editor.historyNext")) return "history";
		for (const id of this.rt.appActions) if (m(id)) return `app key (${id})`;
		// Editor: keys whose meaning needs state the replica lacks
		if (m("tui.input.copy")) return "copy";
		if (menu) {
			for (const id of [
				"tui.select.cancel",
				"tui.select.up",
				"tui.select.down",
				"tui.select.pageUp",
				"tui.select.pageDown",
				"tui.input.tab",
				"tui.select.confirm",
			]) {
				if (m(id)) return "autocomplete menu key";
			}
		}
		return null;
	}

	/** Apply one sequence; throws Refused. Returns true if it submitted. */
	applySeq(seq) {
		const { tui } = this.rt;
		if (tui.isKeyRelease(seq)) return false; // pi-tui drops releases before the editor
		const reason = this.classify(seq);
		if (reason) throw new Refused(reason);
		const e = this.editor;
		this.calls.clear();
		this.forbidden = null;
		const jumpBefore = e.jumpMode;
		e.handleInput(seq);
		if (this.forbidden) throw new Refused(`needs ${this.forbidden}`);
		if (this.calls.size === 0 && e.jumpMode === jumpBefore) throw new Refused("not an editor key");
		return this.calls.has("submitValue");
	}

	/**
	 * Apply keys in order until one cannot be predicted.
	 * batch: render only once at the end (pi renders once per input chunk).
	 */
	keys(keys, { batch = false } = {}) {
		const { tui } = this.rt;
		tui.setKittyProtocolActive(this.kitty);
		let handled = 0;
		let counted = 0;
		let submitted = false;
		let refused;
		for (const key of keys) {
			if (typeof key !== "string") {
				refused = { key: handled, reason: "key must be a string" };
				break;
			}
			const snapshot = { state: this.state(), acMaybe: this.acMaybe };
			try {
				const seqs = this.split(key);
				if (seqs.length === 0) throw new Refused("empty key");
				for (const seq of seqs) {
					if (this.applySeq(seq)) submitted = true;
					if (submitted) break;
				}
				counted += seqs.filter((s) => !tui.isKeyRelease(s) && !isHighSurrogate(s)).length;
			} catch (err) {
				if (!(err instanceof Refused)) throw err;
				this.load(snapshot.state);
				this.acMaybe = snapshot.acMaybe;
				refused = { key: handled, reason: err.message };
				break;
			}
			handled++;
			if (!batch) this.render();
			if (submitted) break;
		}
		const { rows, cursor } = this.render();
		const reply = { handled, counted, rows, cursor, state: this.state(), submitted };
		if (refused) reply.refused = refused;
		return reply;
	}
}

function appActionIds(kb) {
	return Object.keys(kb.getResolvedBindings()).filter(
		(id) =>
			id.startsWith("app.") &&
			!SELECTOR_ONLY_APP_ACTIONS.has(id) &&
			!SELECTOR_ONLY_APP_PREFIXES.some((p) => id.startsWith(p)) &&
			id !== "app.exit",
	);
}

/** Protocol handler: request object in, reply object out. */
function createServer(rt) {
	const replicas = new Map();
	return (req) => {
		const id = req?.id;
		try {
			if (!req || typeof req !== "object") throw new Error("request must be an object");
			switch (req.op) {
				case "hello":
					return { id, pi: rt.version, ext: EXT_VERSION, kb: rt.kbHash };
				case "load": {
					const term = String(req.term ?? "");
					try {
						replicas.set(term, new Replica(rt, req.state));
					} catch (err) {
						replicas.delete(term);
						return { id, ok: false, error: String(err?.message ?? err) };
					}
					return { id, ok: true };
				}
				case "keys": {
					const r = replicas.get(String(req.term ?? ""));
					if (!r) throw new Error(`no replica for term ${req.term}`);
					if (!Array.isArray(req.keys)) throw new Error("keys must be an array");
					return { id, ...r.keys(req.keys, { batch: !!req.batch }) };
				}
				case "state": {
					const r = replicas.get(String(req.term ?? ""));
					if (!r) throw new Error(`no replica for term ${req.term}`);
					return { id, ...r.render(), state: r.state() };
				}
				case "drop":
					replicas.delete(String(req.term ?? ""));
					return { id, ok: true };
				default:
					throw new Error(`unknown op ${req.op}`);
			}
		} catch (err) {
			return { id, error: String(err?.message ?? err) };
		}
	};
}

function parseArgs(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--pi-tui") out.piTuiDir = argv[++i];
		else if (a === "--agent-dir") out.agentDir = argv[++i];
		else if (a === "-h" || a === "--help") out.help = true;
		else throw new Error(`unknown argument ${a}`);
	}
	return out;
}

async function main() {
	let handler;
	let initError;
	try {
		const args = parseArgs(process.argv.slice(2));
		if (args.help) {
			process.stdout.write("usage: node replica.mjs [--pi-tui DIR] [--agent-dir DIR]\n");
			return;
		}
		handler = createServer(await loadRuntime(args));
	} catch (err) {
		initError = String(err?.message ?? err);
		process.stderr.write(`replica: ${initError}\n`);
	}
	const write = (reply) => process.stdout.write(`${JSON.stringify(reply)}\n`);
	const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
	for await (const line of rl) {
		if (!line.trim()) continue;
		let req;
		try {
			req = JSON.parse(line);
		} catch {
			write({ id: null, error: "invalid JSON" });
			continue;
		}
		write(initError ? { id: req?.id ?? null, error: initError } : handler(req));
	}
}

main().catch((err) => {
	process.stderr.write(`replica: ${err?.stack ?? err}\n`);
	process.exit(1);
});
