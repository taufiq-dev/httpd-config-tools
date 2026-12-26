# Using the language server in an editor

The VS Code extension starts the language server for you. Any other editor
that speaks the Language Server Protocol can use the same server. This page
says how to start it and how to give it settings.

## Start the server

The server is one file, `dist/server.cjs`. It needs Node.js 20 or later and
nothing else. Build it with `pnpm build`, or take it out of the `.vsix` file
(a `.vsix` is a zip archive; the file is at `extension/dist/server.cjs`).
The file `ThirdPartyNotices.txt` beside it holds the licenses of the packages
that are built into it. Keep the two together when you pass the server on.

The `.vsix` holds the extension and the server, and not the command-line
tool. That one is built from a checkout of the repository for now; see
[cli.md](cli.md).

Start it with:

```sh
node /path/to/dist/server.cjs --stdio
```

The server then reads requests from standard input and writes answers to
standard output. It also accepts `--node-ipc` and `--socket=<port>`.
Started with none of these, it prints a short note and stops.

Tell your editor to use the server for Apache config files. The language id
the VS Code extension uses is `httpd-config`. The server does not look at the
language id, so any id works.

### Neovim (0.11 or later)

```lua
vim.lsp.config("apache_config_tools", {
  cmd = { "node", "/path/to/dist/server.cjs", "--stdio" },
  filetypes = { "apache" },
  root_markers = { "httpd-config-tools.json", ".git" },
  settings = {
    httpdConfig = {
      lint = { run = "onType" },
      rules = { ["vhost-without-servername"] = "off" },
    },
  },
})
vim.lsp.enable("apache_config_tools")
```

### Helix

```toml
[language-server.httpd-config-tools]
command = "node"
args = ["/path/to/dist/server.cjs", "--stdio"]

[language-server.httpd-config-tools.config.httpdConfig]
templates = "auto"
serverVersion = "2.4.58"

[[language]]
name = "apache"
scope = "source.httpd-config"
file-types = [{ glob = "httpd.conf" }, { glob = ".htaccess" }]
language-servers = ["httpd-config-tools"]
```

Other editors need the same three facts: the command, the file types, and
the settings.

## What the server does

- Reports problems when a file is opened and as you type. Each problem has
  the id of its rule as its code, and a link to the page of the Apache
  manual that explains it.
- Formats a whole file or a selection. The indentation comes from the
  editor with each request (`tabSize` and `insertSpaces`). When the formatter
  is not sure it can keep the meaning of the file, it changes nothing and
  shows the reason once.
- Hover on a directive, a section, a module name, a `${NAME}` or a
  `%{NAME}` of mod_rewrite.
- Completion of directive and section names that may stand at the cursor,
  closing tags, `On` and `Off`, module names, `${` names, and the comments
  that switch rules off. See [Completion](#completion).
- Quick fixes: the fixes a rule offers, a comment that switches the rule off
  for one line, and a link to the Apache manual. They are offered for
  the problems the server reported for the text as it is now. Right after an
  edit, until the file is checked again, the list is empty.
- **Fix all safe problems**, one action for the whole file. See
  [Fixes](#fixes).
- Outline, folding, expand selection, go to definition and find references
  for `Define` names and `LogFormat` nicknames.
- Links on `Include` lines that name an existing file by its full path, when
  the file is inside a workspace folder. The server does not look for a file
  anywhere else, so a path outside the workspace gets no link.

## Completion

The names offered are the ones httpd accepts at the cursor: the rule that
reports a directive in a wrong place and the completion ask the same
question. A removed directive is never offered.

The list is sorted, so the likely names come first:

1. names that may stand here;
2. names that may stand here only if the file is included in the right
   place. This group exists at the top level of a file that is a piece of a
   configuration: the server cannot see where the file is included, so it
   does not hide a directive that is right inside a `<Directory>` section;
3. names of a module the file does not load.

When `serverVersion` is set, a name that the release does not take at the
cursor is left out.

## Fixes

A rule says of each fix whether it is safe. A safe fix is offered when there
is one way only to read what was written. It repairs a line that the server
refuses or ignores, or it changes nothing the server does. Any other fix is a
choice a person has to make.

- A safe fix is marked as the preferred quick fix, so the editor's "auto
  fix" key applies it. When a problem has two safe fixes, none is preferred.
- **Fix all safe problems** applies the safe fix of every problem in the
  file in one step. Where two fixes change the same text, the first one is
  applied and the other waits for the next run. Fixes that need a choice are
  never applied this way.

The action has the kind `source.fixAll.httpdConfig`. The server returns it
only when the request asks for it by kind, so it does not show up in the
list of quick fixes. Ask for it in one of these ways.

VS Code, on every save:

```json
{
  "[httpd-config]": {
    "editor.codeActionsOnSave": { "source.fixAll.httpdConfig": "explicit" }
  }
}
```

Or run it once: open the Command Palette and pick **Fix All**.

Neovim:

```lua
vim.lsp.buf.code_action({
  context = { only = { "source.fixAll.httpdConfig" }, diagnostics = {} },
  apply = true,
})
```

The action is worked out for the text as it is at that moment, also right
after an edit. It is not offered while `lint.enable` is off.

## A file that is not Apache configuration

Some `.conf` files are for another program. When a file does not look like
Apache configuration, the checker reports one problem on line 1, with the
code `not-apache-config`, and nothing else. The server then stays out of the
way:

- Completion offers no directive names. It still completes the comments
  that switch rules off.
- Format Document and Format Selection change nothing, and the reason is
  shown once. Indenting such a file as Apache configuration would spoil its
  layout.
- Hover, outline and folding stay as they are. They change nothing in the
  file.

When the checker is wrong about a file, tell it so in one of two ways. The
quick fix **Disable not-apache-config for this file** writes this comment at
the top of the file:

```apache
# httpd-lint: disable not-apache-config
```

Or switch the rule off in the settings:
`"rules": { "not-apache-config": "off" }`. The comment for one line
(`disable-next-line`) does not switch this rule off, because the rule speaks
about the whole file.

This holds also while `lint.enable` is off: the server still looks at the
file to decide whether to complete and format it.

## Settings

All settings are under `httpdConfig`.

| Setting                    | Values                                                                | Default    |
| -------------------------- | --------------------------------------------------------------------- | ---------- |
| `lint.enable`              | `true`, `false`                                                       | `true`     |
| `lint.run`                 | `"onType"`, `"onSave"`                                                | `"onType"` |
| `lint.reportUnusedDisable` | `true`, `false`                                                       | `false`    |
| `rules`                    | rule id to `"off"`, `"error"`, `"warning"`, `"information"`, `"hint"` | `{}`       |
| `templates`                | `"auto"`, `"on"`, `"off"`                                             | `"auto"`   |
| `wholeConfig`              | `"auto"`, `"on"`, `"off"`                                             | `"auto"`   |
| `serverVersion`            | a release number in quotes, `"2.4.58"` or `"2.4"`                     | not set    |
| `assumeModulesLoaded`      | `true`, `false`                                                       | `false`    |
| `knownVariables`           | list of names                                                         | `[]`       |
| `knownVariablePrefixes`    | list of prefixes                                                      | built-in   |
| `knownDefines`             | list of names                                                         | `[]`       |
| `staticModules`            | list of module names                                                  | `[]`       |
| `format.enable`            | `true`, `false`                                                       | `true`     |

For `templates` and `wholeConfig` the server also takes `true` for `"on"`
and `false` for `"off"`, the values the settings file uses.

`serverVersion` is the httpd release the files are written for. An empty
text means "not set". What the settings mean is in
[configuration.md](configuration.md).

`lint.reportUnusedDisable` is the key `reportUnusedDisable` of the settings
file: a comment that switches a rule off is reported when it silences
nothing. The settings file has one more key for these comments,
`inlineConfig`. With `false` there, no such comment is read, and the server
offers none.

`trace.server` is a setting of the VS Code extension only. It logs the
messages between the editor and the server.

The server takes settings in three ways, and an editor needs only one:

1. It asks for them with `workspace/configuration`, section `httpdConfig`,
   once per file. This is used when the editor says it supports it.
2. It reads them from `workspace/didChangeConfiguration`, either as
   `{ "httpdConfig": { ... } }` or as the bare object.
3. It reads them from `initializationOptions`, in the same two shapes.

After `workspace/didChangeConfiguration` the server checks every open file
again.

A setting with a wrong value is ignored and named in the server's log. The
other settings still count.

## The settings file

A project can keep its settings in a file named `httpd-config-tools.json`.
The command-line tool reads the same file.

```json
{
  "rules": { "vhost-without-servername": "off" },
  "templates": true,
  "knownDefines": ["SSL"]
}
```

For each file it checks, the server looks for the settings file in the
folder of that file, then in each folder above it. The nearest file is used.
The search stops at the workspace folder, or at the first folder with a
`.git` entry, the top of a repository. For a file outside every workspace
folder and every repository the search goes up to the root of the disk. An
unsaved document has no folder, so no settings file applies to it.

**A setting made in the editor wins over the same setting in the file.**
`rules` are combined rule by rule: the editor's value wins for a rule both
name, and the other rules of the file stay.

For this to work, the editor must send only the settings the user has made.
The VS Code extension does that: a setting that still has its default value
is not sent, so it does not hide the value in the file. In another editor,
put in the editor's settings only what should win over the file.

Three details:

- `indent` in the file is for the command-line tool. In an editor the
  indentation comes with each formatting request.
- `wholeConfig` set to `"auto"` in the editor means "decide from each file",
  also when the settings file says `true` or `false`.
- For `templates` and `wholeConfig` the settings file has `true` and `false`.
  It also takes `"on"` and `"off"`, so a value can be copied from the editor.

A change to the settings file is picked up without a restart. An editor that
watches files tells the server at once. In any other editor the server
notices the change the next time it checks a file.

Problems in the settings file, such as a misspelt key or text that is not
JSON, are shown as warnings on the settings file itself and written to the
log. The rest of the file still counts.

A settings file that starts with a byte-order mark is read like any other.

## Byte-order mark

httpd refuses a config file that starts with a byte-order mark (BOM). An
editor removes the mark from the text before the server sees it, so the
server looks at the first bytes of the saved file instead, when the file is
opened and when it is saved. A file with the mark gets an error on line 1
with the code `byte-order-mark`. To get rid of it, save the file as UTF-8
without a byte-order mark. To switch the check off, use the settings:
`"rules": { "byte-order-mark": "off" }`. A comment cannot switch it off,
because no comment can stand before the first character of the file.

This check needs a file on the local disk. The command-line tool reads the
bytes itself and reports the mark there too.

## Positions and line endings

The server takes positions as the protocol defines them: lines and
characters count from zero, and a character is one UTF-16 code unit. A
position that does not exist is moved to the nearest one that does: past the
end of a line to the end of the line, past the last line to the end of the
text, and from the middle of a character that takes two code units to the
start of that character. A request without a usable position gets an empty
answer, not an error.

For the protocol a line ends at a line feed, at a carriage return followed
by a line feed, and at a carriage return alone. httpd ends a line at a line
feed only and reads a carriage return alone as a space. The server checks
the text as httpd reads it, and reports every place in the lines of the
editor.

## Large files

The server is one process with one thread. It still answers while it checks
a large file:

- A file is read once for each version of its text. The check, hover,
  completion, the outline and all other features share that reading.
- A check runs in short steps, one or more rules at a time, and lets other
  requests in between two steps. Hover and completion do not wait for the
  check to end.
- When the text changes during a check, the check of the old text stops. The
  new text is checked after the usual short pause.
- A save without a change sends the problems again and runs no rule.

Most files are checked in a few milliseconds. A file of several megabytes
takes about a second. A request that comes in during a check waits for the
step that is running, and the first request after a change waits until the new
text is read. On such a large file both can be felt.

## Limits

- The server works on one file at a time. It does not follow `Include`
  lines, so a name defined in another file is not known. Use
  `knownDefines`, `knownVariables` and `staticModules` for those.
- Go to definition and find references stay inside the file.
- Files that are not on the local disk get no settings file and no
  byte-order mark check.
