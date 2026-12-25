# Minimal Tool View

## Introduction

`@caeloren/pi-minimal-tool-view` provides compact collapsed views for Pi Agent tool calls while preserving Pi's downstream, normally native, expanded views.

Version: **0.5.19**  
Requires **Pi Agent 1.11.0 or later**.

Every tool call is minimized: Pi's built-in tools, tools from other extensions and MCP servers, and calls of tools Pi cannot find. These tool names have previews of their own fields:

```text
read
bash
powershell
write
edit
find
grep
ls
codemode
tool_search
list_mcp_resources
list_mcp_resource_templates
read_mcp_resource
```

Other tools have a generic preview of their supplied arguments.

The extension changes rendering only. It does not execute or replace tools, modify tool arguments or results, alter prompts or sessions, access files or the network, or persist package-owned user data.

## Usage

### Install

```bash
pi install git:github.com/caeloren/pi-minimal-tool-view
pi list
```

If Pi is already running, use `/reload` or restart Pi after installation.

> **Important:** Do not load this package together with the official `minimal-mode.ts`, another copy of Minimal Tool View, or any other extension that changes how tool calls it does not provide are displayed, for example through `registerToolRenderer`. Remove overlapping extensions and run `/reload`.

### Enable optional tools

Pi enables `read`, `bash`, `edit`, and `write` by default. Select `grep`, `find`, `ls`, `codemode`, `tool_search`, or `powershell` when needed; this extension does not enable tools. Pi's MCP extension may enable `codemode` or `tool_search` when a connected server needs them. Merge additions into your existing `defaultTools` without removing unrelated entries.

Pi makes the three MCP resource tools available according to connected, enabled resource servers and their exposure settings. This extension does not connect servers or register, activate, or execute those tools.

For example, add search tools, Codemode, and tool discovery:

```json
{
  "defaultTools": ["+grep", "+find", "+ls", "+codemode", "+tool_search"]
}
```

Use PowerShell instead of Bash:

```json
{
  "defaultTools": ["-bash", "+powershell"]
}
```

### Display

Examples below show the collapsed format. Counts and durations are illustrative.

```text
$ git diff
→ completed · 97ms

$ node <<'NODE' ...
→ completed · 384ms

PS> Get-ChildItem
→ completed · 97ms

read src/index.ts:10-14
→ completed · 12ms

write src/index.ts (24 lines)
→ completed · 8ms

edit src/index.ts
→ completed · 21ms

codemode
→ completed · 4 calls · 1 failed · 1 cancelled · 1.8s

tool_search github issues
→ completed · 3 tools loaded · 97ms

list_mcp_resources server="docs"
→ completed · 97ms

list_mcp_resource_templates server="docs" cursor="page-2"
→ completed · 97ms

read_mcp_resource server="docs" uri="docs://guide"
→ completed · 97ms

mcp__docs__search query="install" limit=5
→ completed · 97ms
```

Previews of the tools listed above show each tool's selected fields as Pi supplies them: commands, shell timeouts, paths, patterns, queries, read ranges, write line counts, and supported glob and limit options. They do not display every tool argument. Missing, null, or blank fields stay empty; only the tool name or shell prompt remains when no preview fields are available. No placeholders or inferred paths are added, including `.` for an omitted directory. A literal `.` supplied as a path is still shown. A number or boolean given for a text argument is treated as the text Pi converts it to before running the tool, for example `$ true` or `read 5`. As in Pi's own views, a command, path, pattern, or Codemode source of another type, such as an object, shows `[invalid arg]`, `write` content of another type shows `[invalid content arg - expected string]`, and a `grep` glob of another type is omitted. Saved calls without a result retain their saved preview without indicating completion or restarting execution.

Bash and PowerShell previews show the first meaningful line, followed by a supplied nonzero numeric timeout in Pi's `(timeout 120s)` format. Generated `...` only indicates omitted content: insufficient display width, or additional nonblank command lines. It never indicates missing input or streaming progress. Other text fields are compacted to one line and truncated only when needed. In text shown in previews, complete terminal control sequences, such as colors and cursor movements, are removed without any of the text around them; other control characters, except tabs and line breaks, are shown as U+FFFD. Values shown as JSON, such as objects and arrays, keep their control sequences in JSON's visible form, such as `\u001b[31m`, as in Pi's generic view. Nonblank `grep`/`find` patterns and `find`/`grep`/`ls` limits retain their leading and trailing whitespace after control-sequence cleanup. Codemode source and edit bodies remain hidden until expanded.

Before Pi supplies a result, only the call preview is shown. Partial results show `running`; successful final results show `completed`; error results show `failed`. Final durations are included when Pi supplies valid values. In live sessions, Bash, PowerShell, and Codemode initialize their downstream timing at execution start, so delayed expansion does not restart the native clock.

Paths follow Pi's own views: `read`, `write`, and `edit` use `file_path` unless it is missing or null, in which case they use `path`. Pi's tools run only `path`, so a `file_path` that is not a string, even a number, shows `[invalid arg]`. An absolute path inside the home directory is shown starting with `~`. `read`, `write`, `edit`, and `ls` path previews are clickable when Pi detects terminal hyperlink support. Links target the full path even when the visible label is shortened or truncated; opening behavior and click gestures depend on the terminal. Other environments keep plain text. `write` line counts are derived from the supplied content. Read ranges match Pi's native format; a malformed offset or limit omits the range.

`find`, `grep`, and `ls` show compact argument previews but do not guess result totals. A supplied limit is shown as in Pi's own views, even a value Pi does not accept, for example `ls src (limit abc)`. Codemode call counts are shown only when Pi supplies complete, valid structured call data. `tool_search` shows a single-line query preview and its limit; a query of another type, such as an object, and a limit that is not a number are shown as JSON, as in Pi's generic view, for example `(limit "abc")`. It counts tools from valid result data in successful final results. Zero matches is a successful `0 tools loaded`; missing, malformed, or duplicate data omits the count. Searching and loading tools remain entirely Pi's responsibility.

MCP resource previews show supplied, nonblank arguments as `key="value"` pairs: `server` and `cursor` for the list tools, and `server` and `uri` for the read tool. Values are cleaned into one line; missing fields are omitted. As with other text arguments, a number or boolean is shown as the text Pi runs, for example `server="5"`; a value of another type, such as an object, is shown as JSON, as in Pi's generic view. Cursors are not decoded, and URIs are not treated as local paths or made clickable. Results show only the outer call status and valid final duration, not resource counts; aggregate listing errors remain in the detailed output. Saved resource calls remain displayable when their tools are not registered, without connecting or re-executing.

Other tools show their name as called, for example `mcp__docs__search` rather than Pi's `docs/search` label, followed by each supplied argument in order as `key=value`. Text is cleaned into one line and quoted; numbers, booleans, objects, and arrays are shown as JSON, as in Pi's generic view. Missing, null, and blank values are omitted, and the line is truncated with `...` when it does not fit. The same preview is used for tools with or without views of their own, MCP tools, and calls of tools Pi cannot find, such as tools of removed extensions in saved sessions or tool names that do not exist.

Use Pi's normal expand action, **Control + O** by default, to view details through the downstream renderer, subject to Pi's normal display and truncation limits. In the interactive terminal, the expanded row is what Pi shows without this extension, within the limits under Notes and limitations: the tool's own view, Pi's generic view of the supplied arguments and available result content where a tool has no view of its own, such as `tool_search` and the three MCP resource tools, or, for a call of a tool Pi cannot find, Pi's block with the tool name, the arguments, and the output, which Pi alone does not collapse.

### Update and remove

Update this package:

```bash
pi update --extension git:github.com/caeloren/pi-minimal-tool-view
```

Update all configured Pi packages:

```bash
pi update --extensions
```

Remove this package:

```bash
pi uninstall git:github.com/caeloren/pi-minimal-tool-view
```

`pi remove <source>` is equivalent to `pi uninstall <source>`. Bare `pi update` updates Pi itself, not this package. If Pi is running, use `/reload` or restart it after updating or removal.

## Notes and limitations

- Every tool name is minimized, regardless of how the tool is discovered, including tools loaded by `tool_search`. A third-party tool using one of the thirteen names above gets that name's preview. An extension that Pi loads before this package and that draws a tool's calls itself, without passing them on to later extensions, keeps its own view for that tool.
- An extension that Pi loads before this package and that gives Pi its own frame setting for a tool, while passing this package's call and result views on to Pi, keeps that frame, but this package cannot see that setting in the terminal: collapsed rows then follow the tool's own frame setting, as the tool's own views do, so their frames are the same as without this package while the value this package uses is the tool's current setting. A tool that draws its own frame, given Pi's default frame by such an extension, therefore shows two frames, as without this package. For such rows, this package reads the tool's frame setting each time it draws a collapsed line, which Pi does not do without this package, unless that setting was already read through this package's renderers for that row, by such an extension or by another one loaded between it and this package: this package then keeps using the value read last until the next such read, so a frame setting that changes in the meantime is not followed, unlike without this package. If this package's own read fails, the line has no frame of its own. If such an extension reads this package's frame setting before replacing it, for example by copying the renderers with `{ ...renderers }`, collapsed rows therefore use the setting as that extension read it. If it calls this package's views as methods of this package's renderers, this package reads the tool's frame setting for each collapsed line and exported part it draws, HTML exports use that setting, and a setting that fails when read makes Pi show its fallback view. When a tool defines its frame setting or views on a class, copying leaves them out without this package but copies this package's, so such a tool's expanded rows can differ, and a frame setting that fails when read fails when the renderers are copied.
- With `-e builtin:mcp`, Pi loads its MCP extension before installed packages such as this one. MCP calls that have no tool definition, such as calls in saved sessions whose server is not connected, are then shown as calls of a tool Pi cannot find: collapsed rows are unchanged, while expanded rows show Pi's block with the tool name, the arguments, and the output instead of Pi's MCP view, and HTML exports show them as they show such calls. By default, and when this package is also loaded with `-e` instead of being installed, Pi loads its MCP extension after this package, and the MCP view is kept.
- Tool calls made inside Codemode are not separate rows; they appear only in Codemode's expanded view.
- User-entered `!command` and `!!command`, ordinary dollar-prefixed text, code blocks, and thinking content are not Bash tool calls and are not modified.
- Collapsed rows deliberately omit live elapsed displays and do not start periodic timers. Expanded timing and any associated redraw timer belong to the downstream renderer; final minimal summaries use Pi's recorded duration. Pi also does not expose a distinct top-level cancellation flag, so a cancellation reported as an error appears as `failed`.
- Collapsed rows run the tool's own view only to start Bash, PowerShell, and Codemode timing and, once the row has been expanded or its timing started, to pass it the final result, as Pi does, so a view given only after the row was expanded still has its own component for the final result when the row is expanded again. The view misses the other updates made while its row is collapsed, and a theme change or other refresh made then reaches the component it returned last, except while Pi shows its own view in place of a failed preview of this package; without this package, Pi refreshes the component the view returns for the collapsed row. A third-party view that depends on those updates, or keeps a separate component for collapsed rows, may differ when expanded, and work a view does while collapsed starts at expansion instead: for example, the diff preview of an `edit` call without a successful result can appear a moment after expanding. Pi's own `write` view keeps the code it has colored while the content is still arriving and in saved sessions: after a theme change made while its row is collapsed, the expanded code has the new theme's colors with this package and the old theme's without it.
- Pi picks the frame of a row when it creates the row. If a tool stops drawing its own frame after that, Pi's row stays as it was last drawn; with this package, that is the collapsed row, even after expanding it.
- If a tool's renderer throws an error when Pi reads it, rather than when Pi runs it, Pi handles the error as it does without this package: in the terminal, Pi exits with its crash report. The report then also lists this package as possibly involved, because Pi reads that renderer through it.
- Inline images and HTML exports are handled partly by Pi. HTML exports made inside Pi use this package, whether by `/export`, by `/share` to a GitHub gist, or by the RPC command `export_html`; `pi --export` does not load extensions, so its pages are the same as without this package. HTML expansion does not regenerate pre-rendered call headings, so multiline PowerShell commands, Codemode source, and long previews such as `tool_search` queries, MCP URIs, or other tools' arguments may be hidden or shortened in the displayed heading. Rows that draw their own frame in the terminal, such as calls of tools Pi cannot find, keep that frame in their exported heading and collapsed result, with Pi's color for a running call in the heading, as Pi exports every heading as running. Pi reads no frame setting in exports, so for each part this package draws there, it reads the frame setting of the renderers through which its view is called: its own, which give the tool's setting, or those that an extension Pi loads before this package gives Pi instead. When such an extension calls this package's views as plain functions, this package uses the tool's own setting: the value last read through this package's renderers for that part, if that extension or another one read it there, or else the setting as this package reads it when it draws the part. The exported heading of a tool that draws its own frame therefore keeps that frame even if the extension gives Pi the default frame, and a frame setting that changes after it was read for that part is not followed. If this package's own read fails, the exported part has no frame of its own. A tool without renderers of its own still gets this package's heading and result in exports, so this package reads that tool's renderer settings each time Pi reads its own, which is more often than Pi reads them without this package; rows whose renderer settings change between those reads, or fail when this package reads them, may be exported differently. The original arguments remain in the HTML's embedded session data. Native export timing may measure rendering rather than the original execution; a near-zero `Took` is not a reliable historical duration.
- In an HTML export, Pi renders tool views at 100 columns before the browser opens the page. The browser keeps the spaces and line breaks. If the sidebar leaves less room, a frame background or a long preview can extend past the tool box. This package draws frames for additional calls, so you may see this on more rows than in Pi alone. Widen the page, reduce the sidebar width, or scroll horizontally to see the end of a long preview.
- Minimal previews are not secret redaction. Visible command prefixes, paths, patterns, and other tools' argument values may contain sensitive information, and the full underlying content remains in Pi's normal runtime and session data.
- In the terminal, rows are minimized even when their tool is not enabled or not available, such as PowerShell calls or calls of removed tools in saved sessions; Pi remains responsible for enabling tools, shell availability, and execution.
- Tested on Linux only, in an emulated terminal and in xterm. macOS and Windows were checked by code analysis, including their path rules; this package has not been run there or in terminal applications such as iTerm2 and Windows Terminal.
- Licensed under the Sustainable Use License 1.0 (`SUL-1.0`). See [LICENSE](LICENSE).


https://github.com/user-attachments/assets/fbb53402-d647-460a-84fb-13a82c2caedc

