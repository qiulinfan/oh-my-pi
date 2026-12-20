/**
 * Welcome tips: one line of `tips.txt` per tip, picked once per session.
 *
 * A tip may carry markers and placeholders:
 * - `[NO-TERN] ` (leading): a Tern pitch, left out while a TSP surface is live.
 * - ` [NEW]` (trailing): a fresh affordance, picked 4× as often and tagged.
 * - `{key:ctrl+r}`, `{keys:up,down}`, `{tap:left}`, `{action:<keybinding>}`:
 *   keys, formatted through the symbol preset.
 * - `[label](url)`: a link.
 * - `` `command` ``: inline code, drawn as a `code` span without the backticks.
 */
import { formatKey, formatKeys, formatKeyTwice, type KeyStyle } from "@oh-my-pi/pi-tui/theme/keys";
import type { TspSpan, TspText } from "@oh-my-pi/pi-wire";
import tipsText from "./tips.txt" with { type: "text" };

const NO_TERN = /^\[NO-TERN\]\s*/;
const NEW = /\s*\[NEW\]\s*$/;
/** Pick weight of a `[NEW]` tip; others weigh 1. */
const NEW_WEIGHT = 4;

const LINES: readonly string[] = tipsText
	.split("\n")
	.map(line => line.trim())
	.filter(line => line.length > 0);

/** The session's tip: the nerd-font nag (unicode preset, `nagRoll` < 0.1) or a `tipRoll` pick, `[NEW]` tips weighted up. */
export function welcomeTip(options: {
	readonly nagRoll: number;
	readonly tipRoll: number;
	readonly preset: string;
	readonly tern: boolean;
}): string | undefined {
	if (options.preset === "unicode" && options.nagRoll < 0.1) return "Please use nerdfont 😭.";
	// Tern pitches are dropped under Tern and unmarked otherwise.
	const tips = options.tern ? LINES.filter(line => !NO_TERN.test(line)) : LINES.map(line => line.replace(NO_TERN, ""));
	const weights = tips.map(tip => (NEW.test(tip) ? NEW_WEIGHT : 1));
	let left = options.tipRoll * weights.reduce((sum, weight) => sum + weight, 0);
	for (let i = 0; i < tips.length; i++) {
		left -= weights[i]!;
		if (left < 0) return tips[i];
	}
	return tips.at(-1);
}

/** Whether `tip` ends in the `[NEW]` marker. */
export function isNewTip(tip: string): boolean {
	return NEW.test(tip);
}

/** How tip keys read: the key style, and how `{action:…}` placeholders resolve. */
export interface TipKeyStyle extends KeyStyle {
	/** The key a keybinding action is bound to, already formatted; undefined keeps the placeholder. */
	readonly action?: (action: string) => string | undefined;
}

const MODIFIERS: readonly string[] = ["ctrl", "alt", "shift", "super"];

const PLACEHOLDER = /\{(key|keys|tap|action):([^}]+)\}/g;

function isKeyName(key: string): boolean {
	const parts = key.split("+");
	return parts.every((part, i) => part.length > 0 && (i === parts.length - 1 || MODIFIERS.includes(part)));
}

/** `tip` with its key placeholders formatted; malformed ones stay as written. */
function expandTipKeys(tip: string, style: TipKeyStyle): string {
	return tip.replace(PLACEHOLDER, (placeholder, kind: string, value: string) => {
		if (kind === "action") return style.action?.(value) ?? placeholder;
		const keys = value.split(",");
		if (!keys.every(isKeyName)) return placeholder;
		if (kind === "keys") return formatKeys(keys, style);
		return kind === "key" ? formatKey(keys[0]!, style) : formatKeyTwice(keys[0]!, style);
	});
}

const LINK = /\[([^\]]+)\]\(([^\s)]+)\)/g;
/** Inline code in tips.txt: `` `/force read` ``. */
const CODE = /`([^`]+)`/g;

/** Plain tip text as spans, its backticked commands and keys as `code` spans. */
function textSpans(text: string): TspSpan[] {
	const spans: TspSpan[] = [];
	let cursor = 0;
	for (const match of text.matchAll(CODE)) {
		if (match.index > cursor) spans.push({ t: text.slice(cursor, match.index) });
		spans.push({ t: match[1]!, s: "code" });
		cursor = match.index + match[0].length;
	}
	if (cursor < text.length) spans.push({ t: text.slice(cursor) });
	return spans;
}

/**
 * The tip body (markers dropped, keys formatted) as text: plain when it has
 * no links or inline code, else spans with `link` spans carrying their `href`
 * and `code` spans for backticked commands.
 */
export function tipText(tip: string, style: TipKeyStyle): TspText {
	const body = expandTipKeys(tip.replace(NEW, ""), style);
	const spans: TspSpan[] = [];
	let cursor = 0;
	for (const match of body.matchAll(LINK)) {
		if (match.index > cursor) spans.push(...textSpans(body.slice(cursor, match.index)));
		spans.push({ t: match[1]!, s: "link", href: match[2]! });
		cursor = match.index + match[0].length;
	}
	if (cursor < body.length) spans.push(...textSpans(body.slice(cursor)));
	return spans.some(span => span.s !== undefined) ? spans : body;
}
