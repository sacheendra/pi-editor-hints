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
 * Wire format (v1): ESC ] 7502 ; k=v:k=v:... ESC \
 * See README.md for the field list.
 */

import { CustomEditor, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, visibleWidth } from "@earendil-works/pi-tui";

export const OSC_ID = 7502;
const MAX_LINE_BYTES = 2048;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

function isHighSurrogate(data: string): boolean {
	if (data.length !== 1) return false;
	const c = data.charCodeAt(0);
	return c >= 0xd800 && c <= 0xdbff;
}

export function hintsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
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
}

export class EditorHintsEditor extends CustomEditor {
	private inPaste = false;
	private lastPayload: string | undefined;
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
		super.handleInput(data);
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
			["v", 1],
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
		const payload = fields.map(([k, v]) => `${k}=${v}`).join(":");
		// seq changes only when the hint content changes, so an unchanged editor line
		// stays byte-identical and pi-tui's differential renderer does not rewrite it.
		if (payload !== this.lastPayload) {
			this.lastPayload = payload;
			this.lastSeq = ++seqCounter;
		}
		const [v, ...rest] = payload.split(":");
		return `\x1b]${OSC_ID};${[v, `seq=${this.lastSeq}`, ...rest].join(":")}\x1b\\`;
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
		ctx.ui.setEditorComponent((tui, theme, kb) => new EditorHintsEditor(tui, theme, kb, { embedWorkingStatus: true }));
	});
}
