/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * An `editor-context` notice: the file and caret the user's editor reported with their prompt, one line,
 * the file relative to the project when inside it. The excerpt the message carries is for the model.
 */
import * as path from "node:path";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import { formatCount, getProjectDir } from "@oh-my-pi/pi-utils";
import type { TspEditorContext, TspSpan } from "@oh-my-pi/pi-wire";
import { shortenPath } from "../../../utils/render-utils";
import { Notice } from "./notices";

export function EditorContextNotice(props: {
	readonly details: Partial<TspEditorContext> | undefined;
	readonly cwd?: string;
}): JSXNode {
	const context = props.details;
	const file = context?.path ?? "unknown";
	const relative = path.relative(props.cwd ?? getProjectDir(), file);
	const shown = relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative : shortenPath(file);
	const where = `${shown}:${context?.line ?? "?"}:${context?.col ?? "?"}`;
	const selected = context?.selection ? `${formatCount("character", context.selection.length)} selected` : undefined;
	const spans: TspSpan[] = [{ t: "Editor " }, { t: where, s: "path" }];
	if (selected) spans.push({ t: " · ", s: "dim" }, { t: selected, s: "dim" });
	return <Notice tone="info" icon="read" message={spans} />;
}
