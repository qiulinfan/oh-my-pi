/**
 * The one-line text a folded transcript row carries in its head under the
 * Compact work-detail mode: a command's first line, a failure's first line,
 * a live thought's latest paragraph. Everything is sanitized to one line and
 * capped, so a hostile or huge value never widens the head.
 */
import { sanitizeStatusText } from "../../modes/view-model/chrome/shared";

/** Longest line a folded row carries in its head: a command summary or a failure's first line (code points). */
export const FOLDED_LINE_MAX = 200;

/**
 * A command's folded one-line summary: its first non-blank line, sanitized and capped at
 * {@link FOLDED_LINE_MAX}, with an ellipsis when more lines follow. Undefined while the command is still blank.
 */
export function commandSummary(command: string): string | undefined {
	const lines = command.split("\n");
	const at = lines.findIndex(line => sanitizeStatusText(line) !== "");
	if (at < 0) return undefined;
	const points = [...sanitizeStatusText(lines[at]!)];
	const more = lines.slice(at + 1).some(line => line.trim() !== "");
	if (points.length > FOLDED_LINE_MAX) return `${points.slice(0, FOLDED_LINE_MAX - 1).join("")}…`;
	return more ? `${points.join("")} …` : points.join("");
}

/** The first non-blank line of a failure's text, sanitized to one line and capped; undefined when blank. */
export function firstErrorLine(output: string): string | undefined {
	for (const line of output.split("\n")) {
		const clean = sanitizeStatusText(line.replace(/^Error:\s*/, ""));
		if (!clean) continue;
		const points = [...clean];
		return points.length > FOLDED_LINE_MAX ? `${points.slice(0, FOLDED_LINE_MAX - 1).join("")}…` : clean;
	}
	return undefined;
}

/** Longest live-thought preview sent in a folded thinking head (code points); the host ellipsizes to fit. */
const LIVE_THOUGHT_PREVIEW_MAX = 200;

/** The last paragraph break (a newline, optional spaces or tabs, a newline) ending at or before `end`. */
function lastParagraphBreak(source: string, end: number): { start: number; end: number } | undefined {
	let newline = end > 0 ? source.lastIndexOf("\n", end - 1) : -1;
	while (newline > 0) {
		let before = newline - 1;
		while (before >= 0 && (source[before] === " " || source[before] === "\t")) before--;
		if (before < 0) return undefined;
		if (source[before] === "\n") return { start: before, end: newline + 1 };
		newline = source.lastIndexOf("\n", before);
	}
	return undefined;
}

/**
 * The one-line preview a folded live thought shows beside "Thinking…": the
 * first line of the latest finished (blank-line ended) paragraph, so it changes
 * per paragraph rather than per token; before any paragraph finishes, the
 * current paragraph's first line once that line has ended. `**` emphasis is
 * dropped and the line sanitized and capped. `""` when nothing has finished yet.
 */
export function liveThoughtPreview(source: string): string {
	// Scans back from the end, so a frame costs the tail paragraphs, not the whole thought.
	const last = lastParagraphBreak(source, source.length);
	let line: string | undefined;
	for (let cursor = last; cursor !== undefined && line === undefined;) {
		const previous = lastParagraphBreak(source, cursor.start);
		const paragraph = source.slice(previous?.end ?? 0, cursor.start);
		line = paragraph.split("\n").find(candidate => candidate.trim().length > 0);
		cursor = previous;
	}
	if (line === undefined) {
		const current = source.slice(last?.end ?? 0).replace(/^\s*\n/, "");
		const end = current.indexOf("\n");
		if (end > 0) line = current.slice(0, end);
	}
	if (line === undefined) return "";
	const clean = sanitizeStatusText(line.replaceAll("**", ""));
	const points = [...clean];
	return points.length > LIVE_THOUGHT_PREVIEW_MAX
		? `${points.slice(0, LIVE_THOUGHT_PREVIEW_MAX - 1).join("")}…`
		: clean;
}
