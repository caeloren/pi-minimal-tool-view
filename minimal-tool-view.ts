// SPDX-License-Identifier: SUL-1.0
// Copyright (c) 2026 caeloren

import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ExtensionAPI, formatReadLineRange, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import {
	Box,
	type Component,
	getCapabilities,
	hyperlink,
	Spacer,
	truncateToWidth,
} from "@earendil-works/pi-tui";

// Tools whose previews show their own selected fields. Every other tool name gets the generic preview.
const TAILORED_TOOL_NAMES = new Set([
	"read",
	"bash",
	"powershell",
	"write",
	"edit",
	"find",
	"grep",
	"ls",
	"codemode",
	"tool_search",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
] as const);

const CODEMODE_STATUSES = new Set(["running", "ok", "error", "cancelled"] as const);

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type Theme = Parameters<RenderCall>[1];
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];
type ToolResultOptions = Parameters<RenderResult>[1];
type TailoredToolName = Parameters<typeof TAILORED_TOOL_NAMES.has>[0];
type CodemodeStatus = Parameters<typeof CODEMODE_STATUSES.has>[0];
type Background = (text: string) => string;

// One line of a collapsed row. It holds the text it shows; Pi's own Box draws it, as it draws Pi's own rows, and asks for
// the line to be cut again only when the text or the width changed or Pi invalidates it. Nothing drawn or counted is kept
// here.
//
// The line stands where Pi would show the tool's own component without this extension. Pi invalidates what it shows, for
// example after a theme change; the line passes that on to the tool's component it stands in for, if any, so the
// component gets the invalidations it would get without this extension.
class CollapsedLine extends Box {
	private text: readonly string[] = [];
	private standIn: Component | undefined;

	constructor() {
		super(0, 0);
		// The width of the drawing in progress: Box gives it to its child, but not to the function that finishes a line.
		let width = 0;
		this.addChild({
			render: (available) => {
				width = available;
				return this.text;
			},
			invalidate: () => this.standIn?.invalidate(),
		});
		this.setBgFn((line) => cutToWidth(line, width));
	}

	update(text: string, standIn: Component | undefined): void {
		// A preview with nothing to show draws no line.
		this.text = text ? [text.replaceAll("\t", "   ")] : [];
		this.standIn = standIn;
	}
}

// A collapsed line in a frame of its own, for rows that Pi does not frame: Pi's own Box again, so the row looks the same
// as the rows that Pi frames wherever Pi's frame fits the width.
class CollapsedFrame extends Box {
	private readonly line = new CollapsedLine();
	private readonly above = new Spacer(0);
	private readonly below = new Spacer(0);
	// What the frame is drawn with, for the widths at which Pi's Box cannot draw it (see render).
	private outputPad = 0;
	private background: Background = (text) => text;

	constructor() {
		super(0, 0);
		this.addChild(this.above);
		this.addChild(this.line);
		this.addChild(this.below);
	}

	// `marginAbove`: the blank line above a call; a result line follows its call directly.
	update(
		text: string,
		standIn: Component | undefined,
		marginAbove: 0 | 1,
		outputPad: number,
		background: Background,
	): void {
		this.line.update(text, standIn);
		// A preview with nothing to show has no frame either.
		this.above.setLines(text ? marginAbove : 0);
		this.below.setLines(text ? 1 : 0);
		this.outputPad = outputPad;
		this.background = background;
		this.setPaddingX(outputPad);
		this.setBgFn(background);
	}

	// The result line follows directly and brings the blank line below it.
	joinResult(): void {
		this.below.setLines(0);
	}

	// Where not even the padding fits the width, Pi's Box still gives the content a column, so its lines run past the
	// width, as those of Pi's own rows do. Draw what a terminal that narrow shows of them: the padding.
	override render(width: number): readonly string[] {
		const lines = super.render(width);
		if (width > this.outputPad) return lines;
		return lines.map(() => this.background(" ".repeat(Math.max(0, width))));
	}
}

// Pi's truncation wraps the dots it adds in full resets, which would also end the background of the row. Rewrite only
// that last wrapper: the dots are drawn in the normal text color, not bold, and the background continues. Resets that
// belong to earlier parts of the line stay.
function cutToWidth(line: string, width: number): string {
	return truncateToWidth(line, width, "...", true).replace(/\x1b\[0m(\.{1,3})\x1b\[0m( *)$/, "\x1b[22;39m$1$2");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function argValue(args: unknown, name: string): unknown {
	return isRecord(args) ? args[name] : undefined;
}

// Read a text argument as Pi runs it: a string as supplied, and a number or boolean as the text that Pi's argument
// validation converts it to before the tool runs. Missing or null is "" (not supplied). A value of any other type, such
// as an object or array, is null: Pi rejects it, and its own renderers mark it as invalid.
function textValue(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	return value == null ? "" : null;
}

// read, write and edit show file_path unless it is missing or null, and then path, as Pi's own renderers do. Pi's tools
// run only path, so a file_path that is not a string is never converted and stays invalid, as in Pi's own views.
function filePathArg(args: unknown): string | null {
	const filePath = argValue(args, "file_path");
	if (filePath == null) return textValue(argValue(args, "path"));
	return typeof filePath === "string" ? filePath : null;
}

// Pi's own marker for a text argument that Pi rejects.
function invalidArgText(theme: Theme): string {
	return theme.fg("error", "[invalid arg]");
}

function numberArg(args: unknown, name: string): number | undefined {
	if (!isRecord(args)) return undefined;
	let value = args[name];
	if (typeof value === "string" && value.trim() !== "") value = Number(value);
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

// Remove complete terminal control sequences, and nothing of the text around them: ESC [ with parameters, at most one
// intermediate character and a final character, such as a color or a cursor movement, and ESC with ], P, X, ^ or _ up to
// BEL or ST, such as a title or a link, unless CAN, SUB or another ESC breaks it off. No known sequence has two
// intermediate characters, but the text after ESC [ in a command such as grep "<ESC>[" file would read as one. Pi's
// public stripTerminalSequences ends the first kind only at m, G, K, H or J: with any other final character it removes the
// text up to the next of these as well, or leaves the sequence as it is.
//
// Every other ESC becomes U+FFFD and the text after it stays, also after a short sequence such as ESC c, which cannot be
// told from an ESC followed by text. Other control characters (except tab, CR and LF), bidirectional controls and
// unpaired surrogates become U+FFFD too. Pi measures an unpaired surrogate as zero columns, but the terminal receives
// U+FFFD for it, so a fitted line would overflow.
//
// One pass over the supplied text decides both: two surrogates that a sequence separates are unpaired, and removing the
// sequence first would join them into a character that nobody supplied.
function sanitizeDisplayText(value: string): string {
	return value.replace(
		/\x1b(?:\[[0-?]*[ -/]?[@-~]|[\]PX^_][^\x07\x18\x1a\x1b\x9c]*(?:[\x07\x9c]|\x1b\\))|[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/gu,
		(match) => (match.length > 1 ? "" : "\uFFFD"),
	);
}

function toSingleLine(value: string): string {
	// Visit each whitespace run once; only runs containing CR/LF are collapsed.
	return sanitizeDisplayText(value)
		.replace(/\s+/g, (whitespace) => (/[\r\n]/.test(whitespace) ? " " : whitespace));
}

function compactOneLine(value: string): string {
	return toSingleLine(value).trim();
}

// Edge whitespace is kept where Pi's own views show it: search patterns and limits. Test for blankness only after
// safe-text cleanup.
function compactKeepingEdges(value: string): string {
	const text = toSingleLine(value);
	return text.trim() ? text : "";
}

// Count the lines of the whole content at every update: CR, LF and CRLF each end a line, and text after the last line
// ending is a line too.
function countTextLines(value: string): number {
	if (!value) return 0;
	let lines = value.endsWith("\n") || value.endsWith("\r") ? 0 : 1;
	for (let at = value.indexOf("\n"); at !== -1; at = value.indexOf("\n", at + 1)) lines++;
	for (let at = value.indexOf("\r"); at !== -1; at = value.indexOf("\r", at + 1)) {
		// A CR right before an LF belongs to the same line ending.
		if (value[at + 1] !== "\n") lines++;
	}
	return lines;
}

// Match Pi's native link-path normalization without probing the filesystem or importing private helpers.
function normalizeLinkPath(value: string): string {
	if (sep === "\\" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
		const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
		if (drive?.[1]) value = `${drive[1].toUpperCase()}:\\${(drive[2] ?? "").replaceAll("/", "\\")}`;
	}
	if (value === "~") return homedir();
	if (value.startsWith("~/") || (sep === "\\" && value.startsWith("~\\"))) return join(homedir(), value.slice(2));
	return value.startsWith("file://") ? fileURLToPath(value) : value;
}

// Show an absolute path inside the home directory with `~` in its place, as Pi's own views do: the same resolved
// comparison (case-insensitive on Windows) without probing the filesystem. Other paths are shown as supplied.
function shortenHomePath(path: string): string {
	try {
		const home = homedir();
		if (!home || !isAbsolute(path)) return path;
		const key = (value: string) => (sep === "\\" ? resolve(value).toLowerCase() : resolve(value));
		const homeKey = key(home);
		const pathKey = key(path);
		if (pathKey !== homeKey && !pathKey.startsWith(homeKey.endsWith(sep) ? homeKey : `${homeKey}${sep}`)) return path;
		const rest = relative(home, path);
		return rest ? `~${sep}${rest}` : "~";
	} catch {
		// An unavailable home directory must not prevent the call from being displayed.
		return path;
	}
}

// Callers pass the path argument Pi's own renderers read: filePathArg for read, write and edit, and only path for
// ls, which ignores file_path. A path that Pi rejects shows Pi's invalid marker. The label may be shortened with
// `~`; the link always targets the supplied path.
function formatLinkedPath(raw: string | null, theme: Theme, context: RenderContext): string {
	if (raw === null) return invalidArgText(theme);
	const label = compactOneLine(shortenHomePath(raw));
	if (!label) return "";
	const text = theme.fg("accent", label);
	if (!getCapabilities().hyperlinks || raw.trim() === "") return text;
	try {
		const path = normalizeLinkPath(raw);
		const absolute = isAbsolute(path) ? resolve(path) : resolve(normalizeLinkPath(context.cwd), path);
		return hyperlink(text, pathToFileURL(absolute).href);
	} catch {
		// Invalid path/URL input must not prevent the call or its error result from being displayed.
		return text;
	}
}

function plural(count: number, singular: string): string {
	return count === 1 ? singular : `${singular}s`;
}

// Below a second in milliseconds; from a second on, exactly as Pi's own views write a duration (`Took 1.8s`), whose
// formatter is not public.
function formatDuration(durationMs: number | undefined): string | undefined {
	if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
	if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
	if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`;
	const totalSeconds = Math.floor(durationMs / 1000);
	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds % 60;
	if (minutes < 60) return `${minutes}m ${seconds}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${seconds}s`;
}

function shellCommandPreview(command: string): string {
	// Clean the whole command before taking its first meaningful line: a terminal sequence, such as a
	// title, may span lines, and VT/FF become visible replacements rather than whitespace.
	const normalized = sanitizeDisplayText(command).replace(/\r\n?/g, "\n").trimStart();
	const newline = normalized.indexOf("\n");
	const firstLine = (newline === -1 ? normalized : normalized.slice(0, newline)).trimEnd();
	const hasAdditionalContent = newline !== -1 && /\S/.test(normalized.slice(newline + 1));
	return firstLine ? ` ${firstLine}${hasAdditionalContent ? " ..." : ""}` : "";
}

function formatShellCall(args: unknown, prompt: "$" | "PS>", theme: Theme): string {
	const command = textValue(argValue(args, "command"));
	// Pi's own call line shows its invalid marker after the prompt for a command that Pi rejects.
	const preview = command === null ? ` ${invalidArgText(theme)}` : shellCommandPreview(command);
	// Append a supplied timeout as Pi's own call line does; the whole line is then fitted to the width.
	const timeout = numberArg(args, "timeout");
	const timeoutText = timeout ? theme.fg("muted", ` (timeout ${timeout}s)`) : "";
	return `${theme.fg("toolTitle", theme.bold(`${prompt}${preview}`))}${timeoutText}`;
}

// Pi's generic view, for tools without a renderer of their own such as tool_search and the MCP resource tools, shows
// supplied arguments as JSON. Strings are cleaned into one line (quoted when requested); other supplied values keep
// that JSON form, in which a control sequence is already visible text, such as \u001b[31m.
function genericArgText(value: unknown, quoteString: boolean): string {
	if (typeof value === "string") {
		const text = compactOneLine(value);
		return text && quoteString ? JSON.stringify(text) : text;
	}
	return value == null ? "" : compactOneLine(JSON.stringify(value) ?? String(value));
}

// A text argument of tool_search or an MCP resource tool is shown as Pi runs it (see textValue); a value that Pi
// rejects keeps the generic view's JSON form.
function genericTextArg(args: unknown, name: string, quoteString: boolean): string {
	const value = argValue(args, name);
	return genericArgText(textValue(value) ?? value, quoteString);
}

// tool_search shows a supplied limit as Pi's generic view does: as the JSON of the value, whatever its type. Missing,
// null and blank limits stay empty; text with nothing but control sequences is not blank, as JSON shows them.
function genericLimitText(args: unknown): string {
	const limit = argValue(args, "limit");
	if (limit == null || (typeof limit === "string" && !limit.trim())) return "";
	return compactOneLine(JSON.stringify(limit) ?? String(limit));
}

// find and grep: Pi's invalid marker for a pattern or path that Pi rejects; otherwise the cleaned pattern, styled by
// the caller, and the search path with the home directory shown as `~`.
function searchPattern(args: unknown, theme: Theme, style: (pattern: string) => string): string {
	const raw = textValue(argValue(args, "pattern"));
	if (raw === null) return invalidArgText(theme);
	const pattern = compactKeepingEdges(raw);
	return pattern ? style(pattern) : "";
}

function searchPath(args: unknown, theme: Theme): string {
	const raw = textValue(argValue(args, "path"));
	return raw === null ? invalidArgText(theme) : compactOneLine(shortenHomePath(raw));
}

// find, grep and ls show a supplied limit as Pi's own views do: as text, whatever its type, edge spaces included.
// Converting it as Pi does also keeps Pi's handling of a value that cannot become text: the renderer throws, and Pi
// shows its fallback view. Missing, null and blank limits stay empty.
function limitText(args: unknown): string {
	const limit = argValue(args, "limit");
	return limit == null ? "" : compactKeepingEdges(String(limit));
}

function isTailoredToolName(toolName: string): toolName is TailoredToolName {
	return TAILORED_TOOL_NAMES.has(toolName as TailoredToolName);
}

// Every other tool, as the one-line form of Pi's generic view: the tool name as called, then each supplied argument
// in order as `key=value`. Missing, null and blank values are omitted.
function formatGenericCall(toolName: string, args: unknown, theme: Theme): string {
	const name = compactOneLine(toolName);
	const entries = args == null ? [] : isRecord(args) ? Object.entries(args) : [["args", args] as const];
	const fields = entries.flatMap(([key, value]) => {
		const text = genericArgText(value, true);
		return text ? [`${compactOneLine(key)}=${text}`] : [];
	});
	const parts = [name ? theme.fg("toolTitle", theme.bold(name)) : "", fields.length ? theme.fg("muted", fields.join(" ")) : ""];
	return parts.filter(Boolean).join(" ");
}

// Show only supplied preview fields. Missing fields have no placeholder or inferred path; text arguments are read by
// textValue, and values that Pi rejects follow Pi's own call lines.
function formatCall(
	toolName: string,
	args: unknown,
	theme: Theme,
	context: RenderContext,
): string {
	if (!isTailoredToolName(toolName)) return formatGenericCall(toolName, args, theme);
	if (toolName === "bash") return formatShellCall(args, "$", theme);
	if (toolName === "powershell") return formatShellCall(args, "PS>", theme);
	const title = theme.fg("toolTitle", theme.bold(toolName));
	switch (toolName) {
		case "codemode":
			// The source stays hidden; only a value that Pi rejects shows Pi's invalid marker.
			return textValue(argValue(args, "code")) === null ? `${title} ${invalidArgText(theme)}` : title;
		case "list_mcp_resources":
		case "list_mcp_resource_templates":
		case "read_mcp_resource": {
			const keys = toolName === "read_mcp_resource" ? ["server", "uri"] : ["server", "cursor"];
			const fields = keys.flatMap((key) => {
				const value = genericTextArg(args, key, true);
				return value ? [`${key}=${value}`] : [];
			});
			return `${title}${fields.length ? ` ${theme.fg("muted", fields.join(" "))}` : ""}`;
		}
		case "tool_search": {
			// Muted, like the arguments in Pi's generic view; the limit is shown as that view shows it.
			const query = genericTextArg(args, "query", false);
			const limit = genericLimitText(args);
			const suffix = limit ? theme.fg("muted", ` (limit ${limit})`) : "";
			return `${title}${query ? ` ${theme.fg("muted", query)}` : ""}${suffix}`;
		}
		case "read": {
			const path = formatLinkedPath(filePathArg(args), theme, context);
			// Preserve omitted versus malformed values for Pi's public range formatter.
			const lineRange = isRecord(args) ? formatReadLineRange(args.offset, args.limit) : "";
			const range = lineRange ? theme.fg("warning", lineRange) : "";
			return `${title}${path || range ? ` ${path}${range}` : ""}`;
		}
		case "write": {
			const path = formatLinkedPath(filePathArg(args), theme, context);
			const content = textValue(argValue(args, "content"));
			const lineCount = countTextLines(content ?? "");
			let lineInfo = lineCount > 0 ? theme.fg("muted", ` (${lineCount} ${plural(lineCount, "line")})`) : "";
			// Content that Pi rejects shows Pi's own marker in place of the line count.
			if (content === null) lineInfo = ` ${theme.fg("error", "[invalid content arg - expected string]")}`;
			return `${title}${path ? ` ${path}` : ""}${lineInfo}`;
		}
		case "edit": {
			const path = formatLinkedPath(filePathArg(args), theme, context);
			return `${title}${path ? ` ${path}` : ""}`;
		}
		case "find": {
			const pattern = searchPattern(args, theme, (value) => theme.fg("accent", value));
			const path = searchPath(args, theme);
			const limit = limitText(args);
			const suffix = limit ? theme.fg("toolOutput", ` (limit ${limit})`) : "";
			return `${title}${pattern ? ` ${pattern}` : ""}${path ? theme.fg("toolOutput", ` in ${path}`) : ""}${suffix}`;
		}
		case "grep": {
			const pattern = searchPattern(args, theme, (value) => theme.fg("accent", `/${value}/`));
			const path = searchPath(args, theme);
			// A glob that Pi rejects is omitted, as in Pi's own view.
			const glob = compactOneLine(textValue(argValue(args, "glob")) ?? "");
			const limit = limitText(args);
			let suffix = glob ? theme.fg("toolOutput", ` (${glob})`) : "";
			if (limit) suffix += theme.fg("toolOutput", ` limit ${limit}`);
			return `${title}${pattern ? ` ${pattern}` : ""}${path ? theme.fg("toolOutput", ` in ${path}`) : ""}${suffix}`;
		}
		case "ls": {
			const path = formatLinkedPath(textValue(argValue(args, "path")), theme, context);
			const limit = limitText(args);
			const suffix = limit ? theme.fg("toolOutput", ` (limit ${limit})`) : "";
			return `${title}${path ? ` ${path}` : ""}${suffix}`;
		}
	}
}

interface CodemodeSummary {
	total: number;
	failed: number;
	cancelled: number;
}

function codemodeSummary(details: unknown, allowRunning: boolean): CodemodeSummary | undefined {
	if (!isRecord(details) || !Array.isArray(details.calls)) return undefined;

	let failed = 0;
	let cancelled = 0;
	for (const call of details.calls) {
		// Every call record that Pi writes has these fields. Ids are not unique: calls that have not finished share a
		// temporary id, so every record counts.
		if (!isRecord(call) || typeof call.id !== "string" || typeof call.name !== "string" || typeof call.args !== "string") {
			return undefined;
		}
		const status = call.status;
		if (typeof status !== "string" || !CODEMODE_STATUSES.has(status as CodemodeStatus)) return undefined;
		if (status === "running" && !allowRunning) return undefined;
		if (status === "error") failed += 1;
		else if (status === "cancelled") cancelled += 1;
	}

	return { total: details.calls.length, failed, cancelled };
}

function loadedToolCount(details: unknown): number | undefined {
	if (!isRecord(details) || !Array.isArray(details.loaded)) return undefined;
	const names = new Set<string>();
	for (const name of details.loaded) {
		if (typeof name !== "string" || !name.trim() || names.has(name)) return undefined;
		names.add(name);
	}
	return names.size;
}

function styleStatus(options: ToolResultOptions, context: RenderContext, theme: Theme): string {
	if (options.isPartial) return theme.fg("warning", "running");
	if (context.isError) return theme.fg("error", "failed");
	return theme.fg("success", "completed");
}

function formatResult(
	toolName: string,
	result: ToolResult,
	options: ToolResultOptions,
	theme: Theme,
	context: RenderContext,
): string {
	const status = styleStatus(options, context, theme);
	let text = `${theme.fg("muted", "→ ")}${status}`;

	if (toolName === "codemode") {
		const summary = codemodeSummary(result.details, options.isPartial);
		if (summary) {
			text += theme.fg("muted", ` · ${summary.total} ${plural(summary.total, "call")}`);
			if (summary.failed > 0) text += theme.fg("error", ` · ${summary.failed} failed`);
			if (summary.cancelled > 0) text += theme.fg("muted", ` · ${summary.cancelled} cancelled`);
		}
	}

	if (toolName === "tool_search" && !options.isPartial && !context.isError) {
		const count = loadedToolCount(result.details);
		if (count !== undefined) text += theme.fg("muted", ` · ${count} ${plural(count, "tool")} loaded`);
	}

	const duration = options.isPartial ? undefined : formatDuration(context.durationMs);
	// Muted, as Pi's own views show a duration.
	if (duration) text += theme.fg("muted", ` · ${duration}`);
	return text;
}

function statusBackground(theme: Theme, isPartial: boolean, isError: boolean): Background {
	const token = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
	return (text) => theme.bg(token, text);
}

// What this extension keeps for a row, under a key of its own in the state object that Pi gives the views of the row.
interface RowState {
	// The component each view of the tool returned last.
	call?: Component | undefined;
	result?: Component | undefined;
	// The call drawn in the row's own frame: the collapsed line or, while expanded, Pi's view of a call no tool defines.
	framedCall?: CollapsedFrame | GenericView | undefined;
	// The tool's clock was started.
	timed?: boolean;
	// A view of the tool ran since the tool last got a final result, so it still has to get the next one.
	used?: boolean;
}

const ROW_STATE = Symbol("minimal-tool-view");

function rowState(context: RenderContext): RowState {
	return (context.state[ROW_STATE] ??= {});
}

// Run a view of the tool as Pi would without this extension. Pi keeps, for each slot, the component that the slot's
// renderer returned last and hands it back at its next call: none before the renderer has returned one, none after it
// threw, and the same one after Pi showed its own view while the tool had no renderer for the slot. Pi keeps what this
// extension returns instead, so the row state keeps the component of the tool, and only a call of that renderer changes
// it. The component is handed back as it is: while a collapsed line stood in for it, it got the invalidations Pi gave
// the line, as it would without this extension. While Pi shows its own view in place of a failed preview of this
// extension, nothing passes Pi's invalidations on to it.
function renderNative(
	context: RenderContext,
	slot: "call" | "result",
	render: (context: RenderContext) => Component,
): Component {
	const row = rowState(context);
	const kept = row[slot];
	row[slot] = undefined;
	const component = render(context.lastComponent === kept ? context : { ...context, lastComponent: kept });
	row[slot] = component;
	return component;
}

const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

// Pi's own views where no tool renderer exists. Compose Pi's public component to reuse Pi's generic argument/result
// formatting instead of copying private fallback helpers. "call" and "result" are Pi's view of a slot that the tool's
// definition leaves out; "row" is Pi's view of a call that no tool defines: one framed block with the name, the
// arguments and the output.
class GenericView implements Component {
	private readonly view: ToolExecutionComponent;
	private outputPad: number;

	constructor(
		toolName: string,
		slot: "call" | "result" | "row",
		args: unknown,
		context: RenderContext,
	) {
		let renderers: ToolRenderers | undefined;
		if (slot !== "row") {
			renderers = { renderShell: "self" };
			if (slot === "result") renderers.renderCall = () => EMPTY_COMPONENT;
		}
		// Pi frames a call without a definition itself, with the row's padding; the row frames the other views.
		this.outputPad = slot === "row" ? context.outputPad : 0;
		// The public tool component uses this UI argument only to request renders; never start another TUI
		// or access its internals. This display-only copy has no images or timers of its own and changes only
		// while its owning row updates or draws it, so the row's own redraw always shows it. Its requests are
		// therefore ignored: forwarding them (Pi 1.11.0 makes one from updateArgs) would make the row redraw
		// itself from inside its own update.
		const ui = { requestRender() {} } as ConstructorParameters<typeof ToolExecutionComponent>[5];
		this.view = new ToolExecutionComponent(toolName, context.toolCallId, args, {
			showImages: false,
			outputPad: this.outputPad,
		}, renderers, ui, context.cwd);
		this.view.setExpanded(true);
	}

	updateArgs(args: unknown): void {
		this.view.updateArgs(args);
	}

	setOutputPad(outputPad: number): void {
		if (this.outputPad === outputPad) return;
		this.outputPad = outputPad;
		this.view.setOutputPad(outputPad);
	}

	updateResult(result: ToolResult, options: ToolResultOptions, context: RenderContext): void {
		// The outer Pi row already owns inline images. Exclude them only from this display-only copy
		// when they are shown inline; otherwise let Pi's generic fallback show its image indicators.
		const content = context.showImages && getCapabilities().images
			? result.content.filter((block) => block.type !== "image")
			: result.content;
		this.view.updateResult({ content, details: result.details, isError: context.isError }, options.isPartial);
	}

	invalidate(): void {
		this.view.invalidate();
	}

	render(width: number): readonly string[] {
		const lines = this.view.render(width);
		// The outer row supplies the tool-to-tool separator. Remove only an empty first line from
		// the public component output; never trim the argument or result content itself.
		return lines[0] === "" ? lines.slice(1) : lines;
	}
}

function genericCall(toolName: string, slot: "call" | "row", args: unknown, context: RenderContext): GenericView {
	const view = context.lastComponent;
	// The constructor already shows the arguments; do not update them a second time.
	if (!(view instanceof GenericView)) return new GenericView(toolName, slot, args, context);
	view.updateArgs(args);
	if (slot === "row") view.setOutputPad(context.outputPad);
	return view;
}

function genericResult(
	toolName: string,
	result: ToolResult,
	options: ToolResultOptions,
	context: RenderContext,
): GenericView {
	const view =
		context.lastComponent instanceof GenericView
			? context.lastComponent
			: new GenericView(toolName, "result", context.args, context);
	view.updateResult(result, options, context);
	return view;
}

// The renderers of a call that no tool defines (no definition and no renderer from another extension): Pi's view of
// such a call, which carries its own frame and also shows the output once it arrives.
function unknownToolRenderers(toolName: string): ToolRenderers {
	return {
		renderShell: "self",
		renderCall(args, _theme, context) {
			const view = genericCall(toolName, "row", args, context);
			rowState(context).framedCall = view;
			return view;
		},
		renderResult(result, options, _theme, context) {
			const call = rowState(context).framedCall;
			// Without an expanded call, as in an HTML export: Pi's generic result view.
			if (!(call instanceof GenericView)) return genericResult(toolName, result, options, context);
			call.updateResult(result, options, context);
			return EMPTY_COMPONENT;
		},
	};
}

// The renderers Pi gets for a tool name: the collapsed views of this extension and, for expanded rows, the views of the
// tool as Pi would find them without this extension (`native`).
function createRenderers(toolName: string, native: ToolRenderers | undefined): ToolRenderers {
	const tool = native ?? unknownToolRenderers(toolName);
	const hasClock =
		native !== undefined && (toolName === "bash" || toolName === "powershell" || toolName === "codemode");

	// The frame of a collapsed line. HTML export reads no frame and calls the renderers it looks up for each part as
	// methods: the line takes the frame setting of the renderers it is called through, read for that part; these
	// renderers give the tool's own setting, another extension's renderers give theirs. Pi's terminal reads a row's
	// renderShell before it calls the row's renderers, and calls them as functions, without a receiver: the line takes
	// the frame last read through these renderers. Where nothing read it, as when an extension that Pi loads before this
	// one gives Pi its own frame setting, or calls these views as functions in an export, this extension cannot see the
	// setting Pi was given, so the line takes the tool's own setting, as the tool's own views do, and the row looks as it
	// does without this extension. That read is this extension's own, where Pi does not read: if it fails, the line draws
	// no frame of its own. An extension that calls these views as methods of these renderers gets the tool's own setting,
	// read for each line; one that read this setting before replacing it gets the value read then, which these renderers
	// keep until the next read through them (see the README).
	let frame: "default" | "self" | undefined;
	const readFrame = () => tool.renderShell ?? "default";
	const drawsOwnFrame = (receiver: unknown): boolean => {
		if (receiver === renderers) return readFrame() === "self";
		if ((typeof receiver === "object" && receiver !== null) || typeof receiver === "function") {
			return (receiver as ToolRenderers).renderShell === "self";
		}
		if (frame !== undefined) return frame === "self";
		try {
			return readFrame() === "self";
		} catch {
			return false;
		}
	};
	const renderers: ToolRenderers = {
		// Read when Pi reads it, as Pi reads it without this extension.
		get renderShell() {
			frame = readFrame();
			return frame;
		},
		// Pi reads a row's renderers each time it updates the row, before calling them, and HTML export reads them before
		// each call. Read the tool's renderer at that moment, as Pi reads it without this extension, so a renderer that
		// comes and goes, or fails when read, does so at the same moment and outside Pi's handling of renderer errors.
		get renderCall(): RenderCall {
			const renderCall = tool.renderCall;
			return function (this: unknown, args, theme, context) {
				return callView(renderCall, this, args, theme, context);
			};
		},
		get renderResult(): RenderResult {
			const renderResult = tool.renderResult;
			return function (this: unknown, result, options, theme, context) {
				return resultView(renderResult, this, result, options, theme, context);
			};
		},
	};

	// Pass on the receiver Pi gives: none from a terminal row, and these renderers from HTML export, where Pi would give
	// the renderers it found without this extension. Reflect.apply reads no property of the tool's renderer itself, such
	// as its own `call`.
	const receiverFor = (receiver: unknown) => (receiver === renderers ? tool : receiver);

	function callView(
		renderCall: RenderCall | undefined,
		receiver: unknown,
		args: unknown,
		theme: Theme,
		context: RenderContext,
	): Component {
		const row = rowState(context);
		const renderToolCall = () =>
			renderCall
				? renderNative(context, "call", (toolContext) =>
						Reflect.apply(renderCall, receiverFor(receiver), [args, theme, toolContext]),
					)
				: genericCall(toolName, "call", args, context);
		if (hasClock && context.executionStarted && context.isPartial && !row.timed) {
			// Initialize the native clock once, not at first expansion. The call callback records
			// timing without starting a periodic redraw; never send hidden partial-result updates.
			row.timed = true;
			row.used = true;
			if (renderCall && !context.expanded) {
				try {
					renderToolCall();
				} catch {
					// An off-screen renderer failure must not hide the call. The final result is still handed
					// over, in case the native callback created state before throwing.
				}
			}
		}
		// Release the framed call of an earlier render first. An expanded row creates Pi's view of a call that no tool
		// defines again; a collapsed row keeps its own line only once the line is ready, so a preview that throws
		// leaves nothing behind, as Pi leaves the row without a call component.
		row.framedCall = undefined;
		if (context.expanded) {
			// Record the use first, so a renderer that throws after creating state still gets the final result.
			row.used = true;
			return renderToolCall();
		}
		const line = formatCall(toolName, args, theme, context);
		// The tool's own call component, which Pi would show in this line's place while the tool has a call renderer.
		const standIn = renderCall && row.call;
		if (!drawsOwnFrame(receiver)) return collapsedLine(line, standIn, context);
		const background = statusBackground(theme, context.isPartial, context.isError);
		row.framedCall = collapsedFrame(1, line, standIn, background, context);
		return row.framedCall;
	}

	function resultView(
		renderResult: RenderResult | undefined,
		receiver: unknown,
		result: ToolResult,
		options: ToolResultOptions,
		theme: Theme,
		context: RenderContext,
	): Component {
		const row = rowState(context);
		const renderToolResult = () =>
			renderResult
				? renderNative(context, "result", (toolContext) =>
						Reflect.apply(renderResult, receiverFor(receiver), [result, options, theme, toolContext]),
					)
				: genericResult(toolName, result, options, context);
		if (options.expanded) {
			// Record first, so a renderer that throws on a partial result still gets the final one.
			row.used = options.isPartial && !context.isError;
			return renderToolResult();
		}

		// Some native renderers keep transient state while expanded (for example, a live shell timer).
		// If the row is collapsed before the final result arrives, forward that final result off-screen,
		// with the result component the renderer returned last, so it can release its own transient resources.
		// Pi's generic views have none.
		if (!options.isPartial && row.used) {
			row.used = false;
			if (native && renderResult) {
				try {
					renderToolResult();
				} catch {
					// Cleanup delegation must never replace the minimal result with a renderer failure.
				}
			}
		}

		const line = formatResult(toolName, result, options, theme, context);
		// The tool's own result component, which Pi would show in this line's place while the tool has a result renderer.
		const standIn = renderResult && row.result;
		if (!drawsOwnFrame(receiver)) return collapsedLine(line, standIn, context);
		// The call keeps both margins until Pi supplies a result.
		if (row.framedCall instanceof CollapsedFrame) row.framedCall.joinResult();
		row.framedCall = undefined;
		return collapsedFrame(0, line, standIn, statusBackground(theme, options.isPartial, context.isError), context);
	}

	return renderers;
}

function collapsedLine(line: string, standIn: Component | undefined, context: RenderContext): CollapsedLine {
	const component = context.lastComponent instanceof CollapsedLine ? context.lastComponent : new CollapsedLine();
	component.update(line, standIn);
	return component;
}

function collapsedFrame(
	marginAbove: 0 | 1,
	line: string,
	standIn: Component | undefined,
	background: Background,
	context: RenderContext,
): CollapsedFrame {
	const component = context.lastComponent instanceof CollapsedFrame ? context.lastComponent : new CollapsedFrame();
	component.update(line, standIn, marginAbove, context.outputPad, background);
	return component;
}

export default function minimalToolView(pi: ExtensionAPI): void {
	// Every tool name, including calls of tools that are not registered, such as calls in saved sessions.
	pi.registerToolRenderer((toolName, next) => createRenderers(toolName, next()));
}
