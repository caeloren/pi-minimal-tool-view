// SPDX-License-Identifier: SUL-1.0
// Copyright (c) 2026 caeloren

import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { type ExtensionAPI, formatReadLineRange, ToolExecutionComponent, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { type Component, getCapabilities, hyperlink, stripTerminalSequences, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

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
const NATIVE_RENDERER_TOUCHED = Symbol("minimal-tool-view.native-renderer-touched");
const NATIVE_TIMING_PRIMED = Symbol("minimal-tool-view.native-timing-primed");
const NATIVE_CALL_COMPONENT = Symbol("minimal-tool-view.native-call-component");
const NATIVE_RESULT_COMPONENT = Symbol("minimal-tool-view.native-result-component");
const FRAMED_CALL_COMPONENT = Symbol("minimal-tool-view.framed-call-component");

type RenderCall = NonNullable<ToolRenderers["renderCall"]>;
type RenderResult = NonNullable<ToolRenderers["renderResult"]>;
type Theme = Parameters<RenderCall>[1];
type RenderContext = Parameters<RenderCall>[2];
type ToolResult = Parameters<RenderResult>[0];
type ToolResultOptions = Parameters<RenderResult>[1];
type TailoredToolName = Parameters<typeof TAILORED_TOOL_NAMES.has>[0];
type CodemodeStatus = Parameters<typeof CODEMODE_STATUSES.has>[0];

// A collapsed line stands where Pi would show the tool's own component without this extension. Pi invalidates what it
// shows, for example after a theme change; the line passes that on to the tool's component it stands in for, if any, so
// the component gets the invalidations it would get without this extension. Nothing drawn or counted is kept.
abstract class CollapsedLineComponent implements Component {
	private standIn: Component | undefined;

	standFor(component: Component | undefined): void {
		this.standIn = component;
	}

	invalidate(): void {
		this.standIn?.invalidate();
	}

	abstract render(width: number): string[];
}

// A collapsed line holds only the text it shows and draws it again at every render.
class MinimalLineComponent extends CollapsedLineComponent {
	private text = "";

	setText(text: string): void {
		this.text = text;
	}

	render(width: number): string[] {
		return renderSingleLine(this.text, width);
	}
}

// Keep distinct identities for Pi's call and result component slots.
class MinimalCallComponent extends MinimalLineComponent {}
class MinimalResultComponent extends MinimalLineComponent {}

type BackgroundFn = (text: string) => string;

// A collapsed row in its own frame holds only what it shows (its text, padding and status background) and draws it
// again at every render.
class MinimalSelfShellLineComponent extends CollapsedLineComponent {
	private text = "";
	private paddingX = 0;
	private bgFn: BackgroundFn = (text) => text;

	constructor(
		private readonly paddingTop: number,
		private paddingBottom: number,
	) {
		super();
	}

	setBottomPadding(padding: 0 | 1): void {
		this.paddingBottom = padding;
	}

	setContent(text: string, outputPad: number, bgFn: BackgroundFn): void {
		this.text = text;
		this.paddingX = Number.isFinite(outputPad) ? Math.max(0, Math.floor(outputPad)) : 0;
		this.bgFn = bgFn;
	}

	render(width: number): string[] {
		if (!this.text || !Number.isFinite(width) || width <= 0) return [];
		const safeWidth = Math.floor(width);
		const blankLine = " ".repeat(safeWidth);
		// Frame the line as Pi's Box frames other rows: the left padding stays, the content keeps at least one column,
		// and the line is filled to the width. Where the padding and one column do not fit, Pi's own rows are wider than
		// the width and Pi's full-screen view cuts them to their padding; draw only that padding, within the width.
		const contentWidth = Math.max(1, safeWidth - this.paddingX * 2);
		let fullLine = blankLine;
		if (this.paddingX < safeWidth) {
			const content = renderSingleLine(this.text, contentWidth)[0] ?? " ".repeat(contentWidth);
			fullLine = `${" ".repeat(this.paddingX)}${content}${" ".repeat(safeWidth - this.paddingX - contentWidth)}`;
		}
		return [
			...Array.from({ length: this.paddingTop }, () => this.bgFn(blankLine)),
			this.bgFn(fullLine),
			...Array.from({ length: this.paddingBottom }, () => this.bgFn(blankLine)),
		];
	}
}

class MinimalSelfShellCallComponent extends MinimalSelfShellLineComponent {
	constructor() {
		super(1, 1);
	}
}

class MinimalSelfShellResultComponent extends MinimalSelfShellLineComponent {
	constructor() {
		super(0, 1);
	}
}

function renderSingleLine(text: string, width: number): string[] {
	if (!text || !Number.isFinite(width) || width <= 0) return [];
	const safeWidth = Math.floor(width);
	const normalized = text.replace(/\t/g, "   ");
	let displayed = truncateToWidth(normalized, safeWidth, "...");

	if (displayed !== normalized) {
		// Pi wraps its generated ellipsis in full SGR resets, which would also end the outer tool-row background.
		// Rewrite only that final wrapper: the ellipsis is drawn in the normal text color, not bold, and the row
		// background continues. Preserve any earlier resets that belong to independently styled call segments.
		displayed = displayed.replace(/\x1b\[0m(\.{1,3})\x1b\[0m$/, "\x1b[22;39m$1");
	}

	const padding = Math.max(0, safeWidth - visibleWidth(displayed));
	return [`${displayed}${" ".repeat(padding)}`];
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

// Control and bidirectional-control characters and unpaired surrogates become U+FFFD. Pi measures an unpaired
// surrogate as zero columns, but the terminal receives U+FFFD for it, so a fitted line would overflow.
function sanitizeDisplayText(value: string): string {
	return stripTerminalSequences(value)
		.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uD800-\uDFFF]/gu, "\uFFFD");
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
	const last = value.charCodeAt(value.length - 1);
	let lines = last === 10 || last === 13 ? 0 : 1;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		// An LF right after a CR belongs to the same line ending.
		if (code === 13 || (code === 10 && (i === 0 || value.charCodeAt(i - 1) !== 13))) lines++;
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
	// Clean the whole command before taking its first meaningful line: terminal sequences may remove
	// text, and VT/FF become visible replacements rather than whitespace.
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
// that JSON form.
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
// null and blank limits stay empty.
function genericLimitText(args: unknown): string {
	const limit = argValue(args, "limit");
	if (limit == null || (typeof limit === "string" && !compactOneLine(limit))) return "";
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

function statusBackground(theme: Theme, isPartial: boolean, isError: boolean): BackgroundFn {
	const token = isPartial ? "toolPendingBg" : isError ? "toolErrorBg" : "toolSuccessBg";
	return (text: string) => theme.bg(token, text);
}

// Keep plugin-owned fields isolated in Pi's per-row state; never replace downstream state.
interface MinimalRendererState {
	[NATIVE_RENDERER_TOUCHED]?: boolean;
	[NATIVE_TIMING_PRIMED]?: boolean;
	[NATIVE_CALL_COMPONENT]?: Component;
	[NATIVE_RESULT_COMPONENT]?: Component;
	// The call component drawn in the row's own frame: this extension's collapsed call line, or, while expanded, Pi's view
	// of a call that no tool defines. A row never needs both at once, so one field holds either.
	[FRAMED_CALL_COMPONENT]?: MinimalSelfShellCallComponent | GenericFallbackComponent;
}

type NativeSlot = typeof NATIVE_CALL_COMPONENT | typeof NATIVE_RESULT_COMPONENT;

function rendererState(context: RenderContext): MinimalRendererState | undefined {
	return isRecord(context.state) ? (context.state as MinimalRendererState) : undefined;
}

function nativeRendererWasTouched(context: RenderContext): boolean {
	return rendererState(context)?.[NATIVE_RENDERER_TOUCHED] === true;
}

function setNativeRendererTouched(context: RenderContext, touched: boolean): void {
	const state = rendererState(context);
	if (state) state[NATIVE_RENDERER_TOUCHED] = touched;
}

// Run a slot's downstream renderer as Pi would without this extension. Pi keeps, for each slot, the component that the
// slot's renderer returned last and hands it back at its next call: none before the renderer has returned one, none
// after it threw, and the same one after Pi showed its own view while the tool had no renderer for the slot. Pi keeps
// what this extension returns instead, so the row state keeps the downstream renderer's component, and only a call of
// that renderer changes it. The component is handed back as it is: while this extension's collapsed line stood in for
// it, it got the invalidations Pi gave the line, as it would without this extension. While Pi shows its own view in place
// of a failed preview of this extension, nothing passes Pi's invalidations on to it.
function renderNative(context: RenderContext, slot: NativeSlot, render: (context: RenderContext) => Component): Component {
	const state = rendererState(context);
	const kept = state?.[slot];
	if (state) delete state[slot];
	const component = render(context.lastComponent === kept ? context : { ...context, lastComponent: kept });
	if (state) state[slot] = component;
	return component;
}

const EMPTY_COMPONENT: Component = { render: () => [], invalidate() {} };

// Pi's own views where no tool renderer exists. Compose Pi's public component to reuse Pi's generic argument/result
// formatting instead of copying private fallback helpers. "call" and "result" are Pi's view of a slot that the tool's
// definition leaves out; "row" is Pi's view of a call that no tool defines: one framed block with the name, the
// arguments and the output.
class GenericFallbackComponent implements Component {
	private readonly view: ToolExecutionComponent;
	private outputPad: number;

	constructor(
		readonly toolName: string,
		readonly slot: "call" | "result" | "row",
		args: unknown,
		context: RenderContext,
	) {
		let renderers: ToolRenderers | undefined;
		if (slot !== "row") {
			renderers = { renderShell: "self" };
			if (slot === "result") renderers.renderCall = () => EMPTY_COMPONENT;
		}
		// Pi frames a call without a definition itself, with the row's padding.
		this.outputPad = slot === "row" ? context.outputPad : 0;
		// The public tool component uses this UI argument only to request renders; never start another TUI
		// or access its internals. This display-only copy has no images or timers of its own and changes only
		// while its owning row updates or draws it, so the row's own redraw always shows it. Its requests are
		// therefore ignored: forwarding them (Pi 1.10.0 makes one from updateArgs) would make the row redraw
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

function genericFallback(
	toolName: string,
	slot: "call" | "result" | "row",
	args: unknown,
	context: RenderContext,
): GenericFallbackComponent {
	const previous = context.lastComponent;
	if (previous instanceof GenericFallbackComponent && previous.toolName === toolName && previous.slot === slot) {
		// Only the call and row views display arguments. Updating a result slot's arguments would redraw its
		// old result immediately before updateResult draws the new one.
		if (slot !== "result") previous.updateArgs(args);
		if (slot === "row") previous.setOutputPad(context.outputPad);
		return previous;
	}
	// The native constructor already initializes the arguments; do not update them a second time.
	return new GenericFallbackComponent(toolName, slot, args, context);
}

// The frame setting of these renderers: the downstream renderers' own setting, read when Pi reads these renderers'
// setting, as Pi reads it without this extension, and when a collapsed line or an exported part needs it and is drawn
// through these renderers, or without a receiver where no read through these renderers gave it. A call that no tool
// defines (no definition and no renderer from another extension) gets Pi's view of such a call, which carries its own
// frame, so the row draws its own frame as well, without reading anything.
function renderShellOf(native: ToolRenderers | undefined): "default" | "self" {
	return native === undefined ? "self" : (native.renderShell ?? "default");
}

// The expanded view, as Pi shows it without this extension. The downstream renderer, read when Pi read these renderers,
// is called through Reflect.apply with the receiver Pi gives; Reflect.apply reads no property of the renderer itself,
// such as its own `call`. A slot that the tool has no renderer for gets Pi's generic view, and the tool's component
// waits, as in Pi; a call that no tool defines gets Pi's view of such a call: one framed block that also shows the
// output once it arrives.
function renderDownstreamCall(
	toolName: string,
	native: ToolRenderers | undefined,
	renderCall: RenderCall | undefined,
	receiver: unknown,
	args: unknown,
	theme: Theme,
	context: RenderContext,
): Component {
	if (native === undefined) {
		return renderNative(context, NATIVE_CALL_COMPONENT, (rowContext) => {
			const component = genericFallback(toolName, "row", args, rowContext);
			const state = rendererState(rowContext);
			if (state) state[FRAMED_CALL_COMPONENT] = component;
			return component;
		});
	}
	if (!renderCall) return genericFallback(toolName, "call", args, context);
	return renderNative(context, NATIVE_CALL_COMPONENT, (toolContext) =>
		Reflect.apply(renderCall, receiver, [args, theme, toolContext]),
	);
}

function renderDownstreamResult(
	toolName: string,
	native: ToolRenderers | undefined,
	renderResult: RenderResult | undefined,
	receiver: unknown,
	result: ToolResult,
	options: ToolResultOptions,
	theme: Theme,
	context: RenderContext,
): Component {
	if (native === undefined) {
		return renderNative(context, NATIVE_RESULT_COMPONENT, (rowContext) => {
			// Pi shows the output in the same block as the call.
			const row = rendererState(rowContext)?.[FRAMED_CALL_COMPONENT];
			if (row instanceof GenericFallbackComponent) {
				row.updateResult(result, options, rowContext);
				return EMPTY_COMPONENT;
			}
			// Without an expanded call, as in HTML export: Pi's generic result view.
			return genericResult(toolName, result, options, rowContext);
		});
	}
	if (!renderResult) return genericResult(toolName, result, options, context);
	return renderNative(context, NATIVE_RESULT_COMPONENT, (toolContext) =>
		Reflect.apply(renderResult, receiver, [result, options, theme, toolContext]),
	);
}

function genericResult(
	toolName: string,
	result: ToolResult,
	options: ToolResultOptions,
	context: RenderContext,
): GenericFallbackComponent {
	const component = genericFallback(toolName, "result", context.args, context);
	component.updateResult(result, options, context);
	return component;
}

export function createMinimalToolViewRenderers(toolName: string, native: ToolRenderers | undefined): ToolRenderers {
	const preserveNativeTiming =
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
	const frameOfThisDraw = (receiver: unknown): "default" | "self" => {
		if (receiver === renderers) return renderShellOf(native);
		if ((typeof receiver === "object" && receiver !== null) || typeof receiver === "function") {
			return (receiver as ToolRenderers).renderShell === "self" ? "self" : "default";
		}
		if (frame !== undefined) return frame;
		try {
			return renderShellOf(native);
		} catch {
			return "default";
		}
	};
	const renderers: ToolRenderers = {
		get renderShell() {
			frame = renderShellOf(native);
			return frame;
		},
		// Pi reads a row's renderers each time it draws the row, before calling them, and HTML export reads them before
		// each call. Read the downstream renderer at that moment, as Pi reads it without this extension, so a renderer that
		// comes and goes, or fails when read, does so at the same moment and outside Pi's handling of renderer errors.
		get renderCall(): RenderCall {
			const downstream = native?.renderCall;
			return function (this: unknown, args, theme, context) {
				return callView(downstream, this, args, theme, context);
			};
		},
		get renderResult(): RenderResult {
			const downstream = native?.renderResult;
			return function (this: unknown, result, options, theme, context) {
				return resultView(downstream, this, result, options, theme, context);
			};
		},
	};

	function callView(
		downstream: RenderCall | undefined,
		self: unknown,
		args: unknown,
		theme: Theme,
		context: RenderContext,
	): Component {
		// Pass on the receiver Pi gives: none from a terminal row, and these renderers from HTML export, where Pi
		// would give the downstream renderers it resolved without this extension.
		const receiver = self === renderers ? native : self;
		const state = rendererState(context);
		const renderNativeCall = () => renderDownstreamCall(toolName, native, downstream, receiver, args, theme, context);
		if (preserveNativeTiming && state && context.executionStarted && context.isPartial && !state[NATIVE_TIMING_PRIMED]) {
			// Initialize the native clock once, not at first expansion. The call callback records
			// timing without starting a periodic redraw; never send hidden partial-result updates.
			// The flag is row state, not part of the call component, because it must survive the
			// switch to the native component while the row is expanded and back.
			state[NATIVE_TIMING_PRIMED] = true;
			setNativeRendererTouched(context, true);
			if (!context.expanded) {
				try {
					renderNativeCall();
				} catch {
					// An off-screen renderer failure must not hide the call. Retain the cleanup flag
					// in case the native callback created state before throwing.
				}
			}
		}
		// Release the framed call component of an earlier render first. An expanded row creates Pi's view of a call
		// that no tool defines again; a collapsed row keeps its own line only once the line is ready, so a preview
		// that throws leaves nothing behind, as Pi leaves the row without a call component.
		if (state) delete state[FRAMED_CALL_COMPONENT];
		if (context.expanded) {
			// Record the use first, so a renderer that throws after creating state still gets the final result.
			setNativeRendererTouched(context, true);
			return renderNativeCall();
		}
		const text = formatCall(toolName, args, theme, context);
		// The tool's own call component, which Pi would show in this line's place while the tool has a call renderer.
		const standIn = downstream === undefined ? undefined : state?.[NATIVE_CALL_COMPONENT];
		if (frameOfThisDraw(self) === "self") {
			const component =
				context.lastComponent instanceof MinimalSelfShellCallComponent
					? context.lastComponent
					: new MinimalSelfShellCallComponent();
			// Keep both margins until Pi supplies a result. Its call/result callbacks share row state;
			// renderResult transfers the bottom margin before the components are drawn.
			component.setBottomPadding(1);
			component.setContent(text, context.outputPad, statusBackground(theme, context.isPartial, context.isError));
			component.standFor(standIn);
			if (state) state[FRAMED_CALL_COMPONENT] = component;
			return component;
		}

		const component =
			context.lastComponent instanceof MinimalCallComponent ? context.lastComponent : new MinimalCallComponent();
		component.setText(text);
		component.standFor(standIn);
		return component;
	}

	function resultView(
		downstream: RenderResult | undefined,
		self: unknown,
		result: ToolResult,
		options: ToolResultOptions,
		theme: Theme,
		context: RenderContext,
	): Component {
		const receiver = self === renderers ? native : self;
		const renderNativeResult = () =>
			renderDownstreamResult(toolName, native, downstream, receiver, result, options, theme, context);
		if (options.expanded) {
			// Record first, so a renderer that throws on a partial result still gets the final one.
			setNativeRendererTouched(context, options.isPartial && !context.isError);
			return renderNativeResult();
		}

		// Some native renderers keep transient state while expanded (for example, a live shell timer).
		// If the row is collapsed before the final result arrives, forward that final result off-screen,
		// with the result component the renderer returned last, so it can release its own transient resources.
		if (!options.isPartial && nativeRendererWasTouched(context)) {
			try {
				renderNativeResult();
			} catch {
				// Cleanup delegation must never replace the minimal result with a renderer failure.
			} finally {
				setNativeRendererTouched(context, false);
			}
		}

		const resultText = formatResult(toolName, result, options, theme, context);
		const state = rendererState(context);
		// The tool's own result component, which Pi would show in this line's place while the tool has a result renderer.
		const standIn = downstream === undefined ? undefined : state?.[NATIVE_RESULT_COMPONENT];
		if (frameOfThisDraw(self) === "self") {
			if (state) {
				const call = state[FRAMED_CALL_COMPONENT];
				if (call instanceof MinimalSelfShellCallComponent) call.setBottomPadding(0);
				delete state[FRAMED_CALL_COMPONENT];
			}
			const component =
				context.lastComponent instanceof MinimalSelfShellResultComponent
					? context.lastComponent
					: new MinimalSelfShellResultComponent();
			component.setContent(
				resultText,
				context.outputPad,
				statusBackground(theme, options.isPartial, context.isError),
			);
			component.standFor(standIn);
			return component;
		}

		const component =
			context.lastComponent instanceof MinimalResultComponent ? context.lastComponent : new MinimalResultComponent();
		component.setText(resultText);
		component.standFor(standIn);
		return component;
	}

	return renderers;
}

export default function minimalToolView(pi: ExtensionAPI): void {
	// Every tool name, including calls of tools that are not registered, such as calls in saved sessions.
	pi.registerToolRenderer((toolName, next) => createMinimalToolViewRenderers(toolName, next()));
}
