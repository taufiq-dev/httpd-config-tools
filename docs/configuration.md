# Settings

The tool works without any settings. Add some when it reports things that are
fine on your server, or misses the picture because it sees one file only.

There are two places for settings, and they take the same keys:

- a file named `httpd-config-tools.json`, read by the command-line tool and
  by the editor;
- the settings of your editor, under `httpdConfig`.

```json
{
  "rules": {
    "vhost-without-servername": "off",
    "undefined-config-variable": "error"
  },
  "knownVariables": ["APP_ENV"],
  "knownDefines": ["TLS"],
  "staticModules": ["log_config_module"],
  "serverVersion": "2.4.58",
  "indent": "tab"
}
```

## The settings file

**Where it is looked for.** Each checked file gets the nearest
`httpd-config-tools.json`: the one in its own folder, or else in the closest
folder above it. Files in different folders can so have different settings.

The search does not go up without end. It stops at the first folder that:

- holds the settings file;
- is the top folder of a repository, which is a folder with a `.git` entry.
  A settings file further up belongs to something else, for example a stray
  one in your home folder, and does not apply;
- is open as the workspace, in the editor;
- is the root of the disk.

Each of these folders is still looked in itself. In the editor, a file
outside every workspace folder is searched for like on the command line, and
a document that is not saved yet has no folder, so no settings file applies
to it.

The command-line tool can be given one file for everything, or none; see
[cli.md](cli.md#the-settings-file).

**What it may hold.** One JSON object with the keys below. Every key is
optional. Comments are not allowed. A `$schema` key is accepted and ignored.
The file must be a plain file of at most 1 MB.

**When it is wrong.** A key the tool does not know, or a key with a wrong
value, is a problem, so a typing mistake does not go unseen. The command-line
tool names each problem and stops with exit code 2 before it checks anything.
The editor shows the problems as warnings on the settings file and uses the
keys that are right.

## Every key

| Key                     | Value                                                                 | Default                     |
| ----------------------- | --------------------------------------------------------------------- | --------------------------- |
| `rules`                 | rule id to `"off"`, `"error"`, `"warning"`, `"information"`, `"hint"` | every rule at its own level |
| `wholeConfig`           | `true`, `false`                                                       | decided for each file       |
| `assumeModulesLoaded`   | `true`, `false`                                                       | `false`                     |
| `staticModules`         | list of module names                                                  | none                        |
| `knownVariables`        | list of names                                                         | none                        |
| `knownVariablePrefixes` | list of prefixes                                                      | a built-in list             |
| `knownDefines`          | list of names                                                         | none                        |
| `serverVersion`         | a release number in quotes, `"2.4.58"` or `"2.4"`                     | the 2.4 line                |
| `templates`             | `true`, `false`, `"auto"`                                             | `"auto"`                    |
| `indent`                | `"tab"`, or a number of spaces from 1 to 16                           | 4 spaces                    |
| `inlineConfig`          | `true`, `false`                                                       | `true`                      |
| `reportUnusedDisable`   | `true`, `false`                                                       | `false`                     |

### `rules`

Switches a rule off, or changes how serious all of its findings are. The key
is the rule id that is shown with every finding. [rules.md](rules.md) lists
them.

```json
{ "rules": { "allowoverride-unset": "off", "unknown-directive": "error" } }
```

A rule can also be switched off for one line or one part of a file with a
comment; see [rules.md](rules.md#switching-a-rule-off).

The command-line report prints `info` for the level `"information"`. `"info"`
is accepted here as well and means the same.

### `wholeConfig`

Says whether a file is the complete configuration of a server. Some rules can
only speak about a complete configuration: "nothing sets this variable", "no
`Listen` line opens this port". For a file that is only a part, they stay
quiet or report one level lower.

Without this key each file is judged by its content. It is taken as complete
when all of this holds:

- it is not a `.htaccess` file;
- it has no `Include` or `IncludeOptional` line, because included files are
  not read;
- it has a `ServerRoot` line, or both a `Listen` line and a `LoadModule` line
  for an MPM such as `mpm_event_module`.

Set `true` when your one file is complete and the tool does not see it, for
example because the server has a built-in MPM and no `ServerRoot` line. Set
`false` to treat every file as a part.

In the editor the three choices are `"on"`, `"off"` and `"auto"`. `"auto"`
there means "judge each file by its content", whatever the settings file
says. In the settings file `"auto"` is the same as leaving the key out.

### `assumeModulesLoaded`

`true` takes every module as loaded, whatever the `LoadModule` lines say. Use
it when the modules are loaded in a file the tool does not see. The rules
about missing modules then stay quiet.

With `false`, the default, the tool believes the `LoadModule` lines, but only
in a complete configuration that has some.

### `staticModules`

Modules that are compiled into the server and so have no `LoadModule` line.
`httpd -l` prints them for your server. Both names of a module are accepted:
`log_config_module` and `mod_log_config.c`.

```json
{ "staticModules": ["log_config_module", "mod_version.c"] }
```

### `knownVariables`

Request environment variables that something outside the file sets: another
configuration file, the application, a module from outside the Apache
distribution. A read of one of these names is never reported as unset.

### `knownVariablePrefixes`

The same for whole families of names. A list given here **replaces** the
built-in one, so repeat the entries you still need. The built-in list is:

```text
GEOIP_  MM_  OIDC_  MELLON_  Shib-  JK_  MODSEC_  PHP_  PERL_  WSGI_  AJP_
```

### `knownDefines`

Names that are defined outside the file: with `httpd -D NAME`, or in the
environment the server starts with. For such a name `<IfDefine NAME>` is
true, `<IfDefine !NAME>` is skipped, and `${NAME}` counts as defined.

Without it, the tool does not know whether an `<IfDefine>` section is read, and
checks it as if it may be.

### `serverVersion`

The httpd release the files are written for. It decides which `<IfVersion>`
sections are read, and a few checks depend on it. Without it the tool knows only
that the server is some 2.4 release, and leaves open what turns on the exact
one.

Write it in quotes. `2.4` without quotes is a number in JSON and is refused.
So is anything that is not two or three numbers with dots between them, such
as `"2"`, `"2.4.x"` or `"v2.4.58"`.

In the settings page of the editor it is a text field. Leave the field empty
when the release is not known. An empty field counts as "not set", so a
`serverVersion` in the settings file still holds.

### `templates`

Whether `{{...}}` is read as a template tag. `true` reads every file as a
template and `false` reads none as one. `"auto"` decides from the text of
each file. See [templates.md](templates.md).
A file without `{{` is never read as a template, whatever this says.

In the editor the three choices are `"on"`, `"off"` and `"auto"`.

### `indent`

One level of indentation for `httpd-config-tools format`. The editor does
not use this key: it formats with the indentation of the editor. See
[formatter.md](formatter.md).

### `inlineConfig`

Whether the comments that switch rules off are read: `# httpd-lint: disable`,
`enable` and `disable-next-line`. With `false` every such comment is plain
text, and every finding is reported. This is useful when you check files from
someone else.

### `reportUnusedDisable`

With `true`, a comment that switches a rule off is reported when it silences
nothing. Such a comment is left over from a line that was repaired, or it
names a rule with a typing mistake. The finding has the rule id
[unused-disable-comment](rules.md#unused-disable-comment) and the level
`"information"`. Set another level under `rules`.

A comment about a rule that the settings switch off is not reported, because
that rule did not run. With `inlineConfig` at `false` no comment is read, so
none is reported.

## `.htaccess` files

There is no setting for this. A file is checked as a `.htaccess` file, where
fewer directives are allowed, when its name says so:

- `.htaccess`, `htaccess` or `htaccess.txt`;
- a name that starts with `.htaccess.` or `.htaccess-`, such as
  `.htaccess.dist`;
- a name that ends in `.htaccess`, such as `site.htaccess`.

Upper and lower case are the same. Any other file is server configuration.

## Editor settings

All of them are under `httpdConfig`. The first table holds the keys the
editor shares with the settings file. They mean the same in both places.

| Setting                                | Value                                                                 | Default  |
| -------------------------------------- | --------------------------------------------------------------------- | -------- |
| `httpdConfig.rules`                    | rule id to `"off"`, `"error"`, `"warning"`, `"information"`, `"hint"` | `{}`     |
| `httpdConfig.wholeConfig`              | `"auto"`, `"on"`, `"off"`                                             | `"auto"` |
| `httpdConfig.assumeModulesLoaded`      | `true`, `false`                                                       | `false`  |
| `httpdConfig.staticModules`            | list of module names                                                  | `[]`     |
| `httpdConfig.knownVariables`           | list of names                                                         | `[]`     |
| `httpdConfig.knownVariablePrefixes`    | list of prefixes, or `null` for the built-in list                     | `null`   |
| `httpdConfig.knownDefines`             | list of names                                                         | `[]`     |
| `httpdConfig.serverVersion`            | a release number, `"2.4.58"` or `"2.4"`                               | empty    |
| `httpdConfig.templates`                | `"auto"`, `"on"`, `"off"`                                             | `"auto"` |
| `httpdConfig.lint.reportUnusedDisable` | `true`, `false`                                                       | `false`  |

These are written differently in the editor:

- **`wholeConfig` and `templates`** take `"on"` and `"off"` where the
  settings file takes `true` and `false`. The settings page shows each as a
  list of three choices. `true` and `false` still work in the editor and mean
  `"on"` and `"off"`. The settings file in turn accepts `"on"` and `"off"`,
  so a value can be copied from one place to the other.
- **`"auto"` for `wholeConfig`**, chosen by hand in the editor, means "judge
  each file by its content", also when the settings file says `true` or
  `false`.
- **`serverVersion`** is a text field. Empty means "not set".
- **`reportUnusedDisable`** stands under `lint` in the editor.

`inlineConfig` is not in the settings page. To set it for the editor, put it in
the settings file.

These settings exist in the editor only:

| Setting                     | Value                     | Default      | What it does                                                                                                                      |
| --------------------------- | ------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `httpdConfig.lint.enable`   | `true`, `false`           | `true`       | Checks files and lists the findings. Off keeps highlighting, completion and formatting.                                           |
| `httpdConfig.lint.run`      | `"onType"`, `"onSave"`    | `"onType"`   | When a file is checked: when it is opened and after every edit, or when it is opened and when it is saved.                        |
| `httpdConfig.format.enable` | `true`, `false`           | `true`       | Offers Format Document and Format Selection.                                                                                      |
| `httpdConfig.trace.server`  | `"messages"`, `"verbose"` | `"messages"` | VS Code only. How much of the traffic between editor and server is logged, once the output channel is set to the log level Trace. |

There is no `httpdConfig.indent`. The formatter uses the indentation the
editor sends with each request (`editor.tabSize` and `editor.insertSpaces` in
VS Code).

Example for VS Code's `settings.json`:

```json
{
  "httpdConfig.lint.run": "onSave",
  "httpdConfig.rules": { "vhost-without-servername": "off" },
  "httpdConfig.knownVariables": ["APP_ENV"]
}
```

## Which setting wins

In the editor, both places count. The settings file gives the settings of
the project, and a setting made in the editor wins over the same key of the
file. `rules` are combined rule by rule: a rule set in the editor wins, the
other rules of the file stay.

Only a setting you have made wins. One that still has its default value, as
in the tables above, leaves the settings file alone. The VS Code extension
sees to that. For another editor see [editors.md](editors.md#the-settings-file).

On the command line, an option wins over the settings file. See
[cli.md](cli.md#the-settings-file) for the options.

How other editors pass `httpdConfig` to the language server is in
[editors.md](editors.md#settings).
