/**
 * pi editor hints (OSC 7502)
 *
 * Replaces pi's input editor with a CustomEditor subclass that, on every render
 * where the editor is focused, inserts an OSC 7502 sequence immediately before
 * pi-tui's CURSOR_MARKER. When the terminal parses the OSC, its cursor is on the
 * editor's cursor cell, so the hint needs no absolute coordinates.
 *
 * Enabled when HC_TERMINAL_ID is set (the terminal sets it, e.g. Herdr).
 * PI_EDITOR_HINTS=1 forces it on, PI_EDITOR_HINTS=0 forces it off.
 *
 * In fullscreen mode it also sends the transcript (OSC 7503, transcript.ts) unless
 * PI_EDITOR_HINTS_TRANSCRIPT=0.
 *
 * Wire format: ESC ] 7502 ; k=v:... ESC \ — fields in README.md, replica
 * fields in REPLICA.md.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { CustomEditor, type ExtensionAPI, getPackageDir } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, getKeybindings, isKittyProtocolActive, parseKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { attachTranscript } from "./transcript.ts";

const OSC_ID = 7502;
/** Version of this extension; replica.mjs must report the same. Keep in sync with package.json. */
const EXT_VERSION = "0.2.0";
const MAX_LINE_BYTES = 2048;
const MAX_STATE_BYTES = 6144;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function isHighSurrogate(data: string): boolean {
	if (data.length !== 1) return false;
	const c = data.charCodeAt(0);
	return c >= 0xd800 && c <= 0xdbff;
}

function hintsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const force = env.PI_EDITOR_HINTS;
	if (force === "0") return false;
	if (force === "1") return true;
	return !!env.HC_TERMINAL_ID;
}

// Counters live at module level so they keep increasing when pi recreates the
// editor (new session, /reload, another setEditorComponent call).
let seqCounter = 0;
let keyCounter = 0;

/** Internal Editor fields read by the hint. They are private in the .d.ts but plain fields at runtime. */
interface EditorInternals {
	lastWidth?: number;
	renderedVisibleLineCount?: number;
	buildVisualLineMap?: (width: number) => { logicalLine: number; startCol: number; length: number }[];
	// replica state
	scrollOffset: number;
	preferredVisualCol: number | null;
	snappedFromCursorCol: number | null;
	lastAction: string | null;
	jumpMode: string | null;
	killRing: { ring: string[] };
	pasteCounter: number;
	pastes: Map<number, string>;
	historyIndex: number;
	autocompleteTriggerCharacters: string[];
	tui: { terminal: { rows: number }; getShowHardwareCursor?: () => boolean };
}

/**
 * FNV-1a (32 bit) of the effective keybindings, as 8 hex chars: JSON of
 * [[id, [keys sorted]], ...] sorted by id. replica.mjs has the
 * same function; both must give the same hash for the same bindings.
 */
function keybindingsHash(resolved: Record<string, string | string[]>): string {
	const entries = Object.keys(resolved)
		.sort()
		.map((id) => [id, ([] as string[]).concat(resolved[id] ?? []).sort()]);
	let h = 0x811c9dc5;
	for (const b of Buffer.from(JSON.stringify(entries), "utf8")) {
		h ^= b;
		h = Math.imul(h, 0x01000193) >>> 0;
	}
	return h.toString(16).padStart(8, "0");
}

let piTuiVersion: string | null | undefined;
/** Version of the installed pi-tui package next to pi-coding-agent; null if not found. */
function getPiTuiVersion(): string | null {
	if (piTuiVersion !== undefined) return piTuiVersion;
	piTuiVersion = null;
	try {
		const pkgDir = getPackageDir();
		let file: string;
		try {
			file = createRequire(join(pkgDir, "package.json")).resolve("@earendil-works/pi-tui/package.json");
		} catch {
			file = join(pkgDir, "..", "pi-tui", "package.json");
		}
		const v = JSON.parse(readFileSync(file, "utf8")).version;
		if (typeof v === "string" && v) piTuiVersion = v;
	} catch {
		// stays null
	}
	return piTuiVersion;
}

// Keys that an extension shortcut consumed in this process. The replica cannot see
// extension shortcuts, so they are sent in st once they have been used.
const extensionShortcutKeys = new Set<string>();

class EditorHintsEditor extends CustomEditor {
	private inPaste = false;
	private lastBody: string | undefined;
	private lastSeq = 0;

	handleInput(data: string): void {
		// Count input events; a bracketed paste counts as one even if it arrives in pieces.
		// pi-tui's stdin buffer splits a non-BMP character (e.g. emoji) into two UTF-16
		// halves; count only the low half so one code point = one key.
		if (this.inPaste) {
			if (data.includes(PASTE_END)) this.inPaste = false;
		} else if (!isHighSurrogate(data)) {
			keyCounter++;
			const start = data.indexOf(PASTE_START);
			if (start !== -1 && !data.includes(PASTE_END, start)) this.inPaste = true;
		}
		const shortcut = this.onExtensionShortcut;
		if (shortcut) {
			// Record keys consumed by extension shortcuts (for st.xkeys).
			this.onExtensionShortcut = (d: string) => {
				const used = shortcut(d);
				const id = used ? parseKey(d) : undefined;
				if (id) extensionShortcutKeys.add(id);
				return used;
			};
		}
		try {
			super.handleInput(data);
		} finally {
			if (shortcut) this.onExtensionShortcut = shortcut;
		}
	}

	render(width: number): string[] {
		const lines = super.render(width);
		let markerLine = -1;
		let markerIndex = -1;
		for (let i = 0; i < lines.length; i++) {
			const idx = lines[i]!.indexOf(CURSOR_MARKER);
			if (idx !== -1) {
				markerLine = i;
				markerIndex = idx;
				break;
			}
		}
		if (markerLine === -1) return lines; // not focused: no hint, terminal must not predict

		try {
			const hint = this.buildHint(width, lines, markerLine, markerIndex);
			const line = lines[markerLine]!;
			lines[markerLine] = line.slice(0, markerIndex) + hint + line.slice(markerIndex);
		} catch {
			// Never break the editor because of a hint.
		}
		return lines;
	}

	private buildHint(width: number, lines: string[], markerLine: number, markerIndex: number): string {
		const internals = this as unknown as EditorInternals;
		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const paddingX = Math.min(this.getPaddingX(), maxPadding);
		const contentWidth = Math.max(1, width - paddingX * 2);
		const layoutWidth = internals.lastWidth ?? Math.max(1, contentWidth - (paddingX ? 0 : 1));

		const row = markerLine - 1; // line 0 is the top border
		const col = visibleWidth(lines[markerLine]!.slice(0, markerIndex)) - paddingX;
		const rows = internals.renderedVisibleLineCount ?? Math.max(0, lines.length - 2);

		const cursor = this.getCursor();
		const text = this.getLines()[cursor.line] ?? "";
		const lrow = row - this.cursorChunkIndex(cursor.line, text, cursor.col, layoutWidth);

		const fields: [string, string | number][] = [
			["keys", keyCounter],
			["row", row],
			["rows", rows],
			["col", col],
			["width", layoutWidth],
			["lrow", lrow],
			["ac", this.isShowingAutocomplete() ? 1 : 0],
		];
		if (Buffer.byteLength(text, "utf8") > MAX_LINE_BYTES) {
			fields.push(["trunc", 1]);
		} else {
			fields.push(["pre", Buffer.from(text.slice(0, cursor.col), "utf8").toString("base64")]);
			fields.push(["post", Buffer.from(text.slice(cursor.col), "utf8").toString("base64")]);
		}
		try {
			fields.push(...this.buildReplicaFields(width));
		} catch {
			// Replica fields are optional; the hint still goes out without them.
		}
		const body = fields.map(([k, v]) => `${k}=${v}`).join(":");
		// seq changes only when the hint content changes, so an unchanged editor line
		// stays byte-identical and pi-tui's differential renderer does not rewrite it.
		if (body !== this.lastBody) {
			this.lastBody = body;
			this.lastSeq = ++seqCounter;
		}
		return `\x1b]${OSC_ID};v=1:seq=${this.lastSeq}:${body}\x1b\\`;
	}

	/**
	 * Replica fields: pi, ext, kb and st (st left out when the state JSON is over
	 * MAX_STATE_BYTES). None without a pi-tui version.
	 */
	private buildReplicaFields(width: number): [string, string | number][] {
		const pi = getPiTuiVersion();
		if (!pi) return [];
		const fields: [string, string | number][] = [
			["pi", pi],
			["ext", EXT_VERSION],
			["kb", keybindingsHash(getKeybindings().getResolvedBindings())],
		];
		const json = JSON.stringify(this.replicaState(width));
		if (Buffer.byteLength(json, "utf8") <= MAX_STATE_BYTES) {
			fields.push(["st", Buffer.from(json, "utf8").toString("base64")]);
		}
		return fields;
	}

	/** Editor state for the replica (see REPLICA.md). Field names match pi-tui's Editor fields. */
	private replicaState(width: number): Record<string, unknown> {
		const e = this as unknown as EditorInternals;
		const cursor = this.getCursor();
		const ring = e.killRing?.ring;
		if (!Array.isArray(ring) || !(e.pastes instanceof Map)) throw new Error("Editor internals changed");
		return {
			lines: this.getLines(),
			cursorLine: cursor.line,
			cursorCol: cursor.col,
			scrollOffset: e.scrollOffset,
			preferredVisualCol: e.preferredVisualCol,
			snappedFromCursorCol: e.snappedFromCursorCol,
			lastAction: e.lastAction,
			jumpMode: e.jumpMode,
			killRing: [...ring],
			pasteCounter: e.pasteCounter,
			pasteIds: [...e.pastes.keys()],
			historyIndex: e.historyIndex,
			width,
			paddingX: this.getPaddingX(),
			termRows: e.tui.terminal.rows,
			autocompleteMaxVisible: this.getAutocompleteMaxVisible(),
			autocomplete: this.isShowingAutocomplete(),
			autocompleteTriggerCharacters: [...e.autocompleteTriggerCharacters],
			disableSubmit: this.disableSubmit,
			kitty: isKittyProtocolActive(),
			hardwareCursor: e.tui.getShowHardwareCursor?.() ?? false,
			xkeys: [...extensionShortcutKeys],
		};
	}

	/**
	 * Index of the wrapped chunk (visual row within the logical line) holding the cursor.
	 * Uses the editor's own visual line map (same word wrap as rendering) and the
	 * chunk selection rule of Editor.layoutText.
	 */
	private cursorChunkIndex(lineIndex: number, text: string, cursorCol: number, layoutWidth: number): number {
		if (visibleWidth(text) <= layoutWidth) return 0;
		const map = (this as unknown as EditorInternals).buildVisualLineMap?.call(this, layoutWidth);
		if (!map) throw new Error("Editor.buildVisualLineMap not available");
		const chunks = map.filter((v) => v.logicalLine === lineIndex);
		for (let i = 0; i < chunks.length; i++) {
			const start = chunks[i]!.startCol;
			const end = start + chunks[i]!.length;
			const last = i === chunks.length - 1;
			if (last ? cursorCol >= start : cursorCol >= start && cursorCol < end) return i;
		}
		return 0;
	}
}

export default function (pi: ExtensionAPI) {
	if (!hintsEnabled()) return;
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		// embedWorkingStatus matches pi's default editor so the screen looks the same.
		ctx.ui.setEditorComponent((tui, theme, kb) => {
			if (process.env.PI_EDITOR_HINTS_TRANSCRIPT !== "0") attachTranscript(tui, { visibleWidth, truncateToWidth });
			return new EditorHintsEditor(tui, theme, kb, { embedWorkingStatus: true });
		});
	});
}
