/**
 * Transcript sync (OSC 7503) in fullscreen mode: pi's rendered transcript and
 * its scroll position, so the terminal can draw a wheel scroll before pi
 * answers it. Protocol and limits: TRANSCRIPT.md.
 */

import { deflateRawSync } from "node:zlib";

const OSC_ID = 7503;
/** What the terminal sends (as input) to ask for everything again. */
export const SYNC_REQUEST = "\x1b_herdr-transcript;sync\x1b\\";
/** Base64 per message; the terminal keeps up to 32 KiB of an unknown OSC. */
export const MAX_DATA = 24 * 1024;
/** Lines are compressed in groups of about this many bytes. */
const GROUP_BYTES = 96 * 1024;
/** At most this much queued output is written at once, then again after FLUSH_MS. */
const SEND_BUDGET = 16 * 1024;
const FLUSH_MS = 40;
const IMAGE = /\x1b_G|\x1b\]1337;File=/;
const EMPTY_DATA = deflateRawSync(Buffer.alloc(0)).toString("base64");
// pi drops these from fullscreen frames before writing them.
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;
const SGR_WHEEL = /^\x1b\[<(\d+);\d+;\d+[Mm]$/;

/** Replace `del` lines at `at` with `lines`. */
export interface Splice {
	at: number;
	del: number;
	lines: string[];
}

/** The smallest splice that turns `prev` into `next`, or undefined when they are equal. */
export function diff(prev: readonly string[], next: readonly string[]): Splice | undefined {
	const min = Math.min(prev.length, next.length);
	let start = 0;
	while (start < min && prev[start] === next[start]) start++;
	if (start === prev.length && start === next.length) return undefined;
	let end = 0;
	while (end < min - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++;
	return { at: start, del: prev.length - start - end, lines: next.slice(start, next.length - end) };
}

function osc(body: string): string {
	return `\x1b]${OSC_ID};${body}\x1b\\`;
}

export function resetMessage(gen: number, seq: number, width: number): string {
	return osc(`t=r:g=${gen}:s=${seq}:w=${width}`);
}

/**
 * A splice as messages of at most MAX_DATA base64 each, one sequence number
 * each (from `nextSeq`). The first removes `del` lines; each inserts its part.
 * A line that can't be sent (an image, or too big alone) goes as empty and is
 * listed in `x`, so the terminal never draws it.
 */
export function spliceMessages(splice: Splice, gen: number, nextSeq: () => number): string[] {
	const groups: string[][] = [];
	let group: string[] = [];
	let bytes = 0;
	for (const line of splice.lines) {
		const size = Buffer.byteLength(line);
		if (group.length > 0 && bytes + size > GROUP_BYTES) {
			groups.push(group);
			group = [];
			bytes = 0;
		}
		group.push(line);
		bytes += size;
	}
	if (group.length > 0 || groups.length === 0) groups.push(group);

	const out: string[] = [];
	let at = splice.at;
	let del = splice.del;
	const emit = (lines: string[]) => {
		let unknown: number[] = [];
		const sent = lines.map((line, i) => {
			if (IMAGE.test(line)) {
				unknown.push(i);
				return "";
			}
			return line;
		});
		let data = sent.length ? deflateRawSync(Buffer.from(sent.join("\n"), "utf8")).toString("base64") : "";
		if (data.length > MAX_DATA) {
			if (lines.length > 1) {
				const half = Math.ceil(lines.length / 2);
				emit(lines.slice(0, half));
				emit(lines.slice(half));
				return;
			}
			unknown = [0];
			data = EMPTY_DATA;
		}
		const x = unknown.length ? `:x=${unknown.join(",")}` : "";
		out.push(osc(`t=l:g=${gen}:s=${nextSeq()}:at=${at}:del=${del}:n=${lines.length}${x}:d=${data}`));
		at += lines.length;
		del = 0;
	};
	for (const g of groups) emit(g);
	return out;
}

/** A `t=v` message's fields (TRANSCRIPT.md). */
export interface View {
	gen: number;
	q: number;
	top: number;
	n: number;
	x: number;
	y: number;
	w: number;
	h: number;
	cw: number;
	sw: number;
	sh: number;
	wh: number;
	wl: number;
	ok: boolean;
	fe: boolean;
	ind?: { text: string; col: number };
	sb?: { mode: string; visible: boolean; track: string; thumb: string };
}

export function viewMessage(v: View): string {
	const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
	let body = `t=v:g=${v.gen}:q=${v.q}:top=${v.top}:n=${v.n}:x=${v.x}:y=${v.y}:w=${v.w}:h=${v.h}:cw=${v.cw}:sw=${v.sw}:sh=${v.sh}:wh=${v.wh}:wl=${v.wl}:ok=${v.ok ? 1 : 0}:fe=${v.fe ? 1 : 0}`;
	if (v.ind) body += `:ind=${b64(v.ind.text)}:ic=${v.ind.col}`;
	if (v.sb) body += `:sb=${v.sb.mode}:sbv=${v.sb.visible ? 1 : 0}:sbt=${b64(v.sb.track)}:sbh=${b64(v.sb.thumb)}`;
	return osc(body);
}

/** A vertical wheel event as pi-tui reads it (SGR mouse, button bit 64, direction 0 or 1). */
export function isWheel(data: string): boolean {
	const m = SGR_WHEEL.exec(data);
	if (m) {
		const button = Number.parseInt(m[1]!, 10);
		return (button & 64) !== 0 && (button & 3) < 2;
	}
	if (data.length === 6 && data.startsWith("\x1b[M")) {
		const button = data.charCodeAt(3) - 32;
		return (button & 64) !== 0 && (button & 3) < 2;
	}
	return false;
}

interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

interface Box {
	rect: Rect;
	clip: Rect;
	children?: Box[];
	scrollView?: ScrollViewInternals;
	scrollContentLines?: string[];
}

interface ScrollViewInternals {
	scrollTop: number;
	followEnd?: boolean;
	isFollowingEnd?: boolean;
	scrollbar?: string;
	isScrollbarVisible?: boolean;
	scrollbarTrackStyle?: (text: string) => string;
	scrollbarThumbStyle?: (text: string) => string;
	getContentWidth(width: number): number;
}

/** TuiAltScreen fields read here; private in the .d.ts, plain at runtime. */
interface AltScreenInternals {
	mode?: string;
	stopped?: boolean;
	beforeTerminalStart(): void;
	altScreenActive?: boolean;
	currentLayout?: { root: Box; width: number; height: number; primaryScrollView?: ScrollViewInternals };
	terminal: { write(data: string): void };
	doRender(): void;
	handleTerminalInput(data: string): void;
	requestRender(): void;
	hasOverlay?(): boolean;
	shouldDeferViewportInput?(): boolean;
	activeSearch?: unknown;
	selectionAnchor?: unknown;
	scrollbarDrag?: unknown;
	mouseEnabled?: boolean;
	wheelScroll?: { lines: number | "auto" };
	setWheelScrollLines?(lines: number | "auto"): void;
	scrollToEndIndicator?: () => string;
	__herdrTranscript?: boolean;
}

/** pi-tui's text functions, passed in so the tests run without pi installed. */
export interface TextHelpers {
	visibleWidth(text: string): number;
	truncateToWidth(text: string, width: number, ellipsis?: string): string;
}

function scrollBoxes(box: Box | undefined, out: Box[] = []): Box[] {
	if (!box) return out;
	if (box.scrollView) out.push(box);
	for (const child of box.children ?? []) scrollBoxes(child, out);
	return out;
}

/**
 * A line as pi writes it: without OSC 133 zone marks, tabs as three spaces
 * and Thai/Lao AM decomposed (pi-tui's paintBox and normalizeTerminalOutput).
 */
function asDrawn(line: string): string {
	if (line.startsWith("\x1b]133;")) line = line.replace(OSC133_ZONE_PREFIX, "");
	if (line.includes("\t")) line = line.replaceAll("\t", "   ");
	if (/[\u0e33\u0eb3]/.test(line)) line = line.replaceAll("\u0e33", "\u0e4d\u0e32").replaceAll("\u0eb3", "\u0ecd\u0eb2");
	return line;
}

// A random start, so a new pi in the same terminal doesn't reuse an old pi's generations.
let gen = Math.floor(Math.random() * 2 ** 31);
let seq = 0;

/** Starts sending the transcript of a fullscreen TUI. Does nothing for regular mode. */
export function attachTranscript(tui: unknown, text: TextHelpers): void {
	const t = tui as AltScreenInternals;
	if (t.__herdrTranscript || t.mode !== "fullscreen") return;
	if (typeof t.doRender !== "function" || typeof t.handleTerminalInput !== "function" || typeof t.beforeTerminalStart !== "function") return;
	t.__herdrTranscript = true;

	let sent: string[] = [];
	let width = -1;
	let wheels = 0;
	let lastView = "";
	let lastQueued = 0;
	let queue: string[] = [];
	let timer: NodeJS.Timeout | undefined;
	let needReset = true;

	const flush = () => {
		if (timer || queue.length === 0) return;
		let out = "";
		while (queue.length > 0 && (out.length === 0 || out.length + queue[0]!.length <= SEND_BUDGET)) out += queue.shift();
		t.terminal.write(out);
		if (queue.length > 0) {
			timer = setTimeout(() => {
				timer = undefined;
				if (t.stopped || !t.altScreenActive) queue = [];
				else flush();
			}, FLUSH_MS);
			timer.unref?.();
		}
	};

	const reset = (w: number) => {
		gen++;
		width = w;
		sent = [];
		queue = [];
		clearTimeout(timer);
		timer = undefined;
		lastQueued = ++seq;
		queue.push(resetMessage(gen, lastQueued, w));
		lastView = "";
	};

	// Back from an external editor or a suspend: the terminal may have missed messages.
	const start = t.beforeTerminalStart.bind(t);
	t.beforeTerminalStart = () => {
		needReset = true;
		start();
	};

	const input = t.handleTerminalInput.bind(t);
	t.handleTerminalInput = (data: string) => {
		if (data === SYNC_REQUEST) {
			needReset = true;
			t.requestRender();
			return;
		}
		if (isWheel(data)) wheels++;
		input(data);
	};

	const render = t.doRender.bind(t);
	t.doRender = () => {
		render();
		try {
			if (t.stopped || !t.altScreenActive) return;
			const layout = t.currentLayout;
			const boxes = scrollBoxes(layout?.root);
			const primary = layout?.primaryScrollView;
			const box = boxes.find((b) => b.scrollView === primary);
			if (!layout || !box?.scrollView || !box.scrollContentLines) return;
			const sv = box.scrollView;
			const cw = sv.getContentWidth(box.rect.width);
			if (needReset || cw !== width) {
				needReset = false;
				reset(cw);
			}
			const lines = box.scrollContentLines.map(asDrawn);
			const splice = diff(sent, lines);
			if (splice) {
				for (const m of spliceMessages(splice, gen, () => ++seq)) queue.push(m);
				lastQueued = seq;
				sent = lines;
			}
			flush();

			if (t.wheelScroll?.lines === "auto") t.setWheelScrollLines?.(1);
			const wl = t.wheelScroll?.lines;
			const ok =
				boxes.length === 1 &&
				t.mouseEnabled !== false &&
				typeof wl === "number" &&
				!t.hasOverlay?.() &&
				!t.shouldDeferViewportInput?.() &&
				t.activeSearch === undefined &&
				t.selectionAnchor === undefined &&
				t.scrollbarDrag === undefined;
			const view: View = {
				gen,
				q: lastQueued,
				top: sv.scrollTop,
				n: lines.length,
				x: box.rect.x,
				y: box.rect.y,
				w: box.rect.width,
				h: box.rect.height,
				cw,
				sw: layout.width,
				sh: layout.height,
				wh: wheels,
				wl: typeof wl === "number" && Number.isFinite(wl) ? Math.max(1, Math.floor(wl)) : 1,
				ok,
				fe: sv.isFollowingEnd ?? false,
			};
			if (sv.scrollbar && sv.scrollbarTrackStyle && sv.scrollbarThumbStyle) {
				view.sb = { mode: sv.scrollbar, visible: sv.isScrollbarVisible ?? false, track: sv.scrollbarTrackStyle("│"), thumb: sv.scrollbarThumbStyle("┃") };
			}
			const label = sv.followEnd && t.scrollToEndIndicator ? t.scrollToEndIndicator() : "";
			if (label && box.clip.width > 0) {
				const fit = text.truncateToWidth(label, box.clip.width, "");
				const col = box.clip.x + Math.floor((box.clip.width - text.visibleWidth(fit)) / 2);
				view.ind = { text: text.truncateToWidth(fit, box.clip.x + box.clip.width - col, ""), col };
			}
			const message = viewMessage(view);
			if (message !== lastView) {
				lastView = message;
				t.terminal.write(message);
			}
		} catch {
			// Never break pi's rendering because of the transcript; start over next frame.
			needReset = true;
		}
	};
}
