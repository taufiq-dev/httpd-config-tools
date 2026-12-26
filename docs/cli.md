# The command-line tool

`httpd-config-tools` checks and formats Apache httpd configuration files in a
terminal and in CI. It runs the same checker and the same formatter as the
editor extension, so the two cannot disagree.

It needs Node.js 22 or later. It never starts or calls `httpd`, and it never
reads a file you did not point it at, apart from its settings file.

```sh
httpd-config-tools lint conf/                 # check every Apache file below conf/
httpd-config-tools format --check conf/       # list the files that are not formatted
httpd-config-tools format --write conf/       # format them
httpd-config-tools rules                      # list every rule
httpd-config-tools help lint                  # the options of one command
httpd-config-tools --version                  # the version of the tool; -V does the same
```

In a checkout of this repository, `pnpm install` and `pnpm build` make the
program: `node dist/cli.cjs` is `httpd-config-tools`.

Contents:

- [Paths: files, folders and patterns](#paths-files-folders-and-patterns)
- [lint](#lint)
  - [Output formats](#output-formats)
  - [A file that is not Apache configuration](#a-file-that-is-not-apache-configuration)
  - [Fixing](#fixing)
  - [Comments that switch rules off](#comments-that-switch-rules-off)
  - [A rule that crashes](#a-rule-that-crashes)
  - [A file the tool fails on](#a-file-the-tool-fails-on)
- [format](#format)
  - [How a file is written](#how-a-file-is-written)
  - [Links that lead out of the folder](#links-that-lead-out-of-the-folder)
  - [A file the formatter refuses](#a-file-the-formatter-refuses)
- [rules](#rules)
- [The settings file](#the-settings-file)
- [Exit codes](#exit-codes)
- [What goes where](#what-goes-where)
- [GitHub Actions](#github-actions)
- [A pre-commit hook](#a-pre-commit-hook)

## Paths: files, folders and patterns

`lint` and `format` take any number of paths. Each one is a file, a folder or
a pattern.

**A file** is taken as it is, whatever its name. When its text is not Apache
configuration at all, `lint` says so in one line: see
[A file that is not Apache configuration](#a-file-that-is-not-apache-configuration).

**A folder** is searched, with every folder below it, for files whose name is
certainly Apache's. A plain `*.conf` is not enough: many programs use that
ending. These are the names, the same ones the editor extension claims.
`httpd-config-tools help files` prints the list of your version.

```text
httpd.conf apache2.conf apache.conf .htaccess htaccess htaccess.txt
*.htaccess *.apacheconf httpd-*.conf .htaccess.* .htaccess-*
**/apache2/*.conf **/apache2/conf/*.conf **/apache2/conf/extra/*.conf
**/apache2/conf.d/*.conf **/apache2/conf.modules.d/*.conf
**/apache2/conf-available/*.conf **/apache2/conf-enabled/*.conf
**/apache2/sites-available/* **/apache2/sites-enabled/*
**/apache2/mods-available/*.conf **/apache2/mods-available/*.load
**/apache2/mods-enabled/*.conf **/apache2/mods-enabled/*.load
**/apache2/extra/*.conf **/apache2/vhosts.d/*.conf
**/apache2/modules.d/*.conf **/apache2/other/*.conf **/apache2/users/*.conf
**/apache24/*.conf **/apache24/conf/*.conf **/apache24/conf/extra/*.conf
**/apache24/extra/*.conf **/apache24/Includes/*.conf **/apache24/modules.d/*.conf
**/httpd/*.conf **/httpd/conf/*.conf **/httpd/conf/extra/*.conf
**/httpd/conf.d/*.conf **/httpd/conf.modules.d/*.conf
**/httpd/conf-available/*.conf **/httpd/conf-enabled/*.conf
**/httpd/sites-available/* **/httpd/sites-enabled/*
**/httpd/mods-available/*.conf **/httpd/mods-available/*.load
**/httpd/mods-enabled/*.conf **/httpd/mods-enabled/*.load
**/httpd/extra/*.conf **/httpd/vhosts.d/*.conf **/httpd/modules.d/*.conf
**/httpd/other/*.conf **/httpd/users/*.conf
```

How a name is compared:

- A name without `/` is compared with the file name. A name with `/` is
  compared with the whole path, so `**/apache2/*.conf` takes
  `/etc/apache2/ports.conf`.
- `*` stands for any text inside one name. `**/` stands for any number of
  folders, also none.
- Upper and lower case are the same.

A folder search never takes:

- backup and swap files: names that end in `~`, `.bak`, `.old`, `.orig`,
  `.rej`, `.save`, `.swp`, `.swo`, `.tmp`, `.dpkg-dist`, `.dpkg-new`,
  `.dpkg-old`, `.rpmnew`, `.rpmorig` or `.rpmsave`, and names that start with
  `#` or `.#`;
- anything in a folder whose name starts with a dot, or in `node_modules`;
- anything behind a link to a folder. A link to a file is followed.

A link can lead to a file outside the folder that is searched. Such a file is
read and reported like any other, under the name of the link. It is never
written to: see [Links that lead out of the folder](#links-that-lead-out-of-the-folder).

Some names in the list end in `/*`: in `sites-available` and `sites-enabled`
every file is taken, because site files often have no ending. A file there
whose name says that it is something else is still left out:

- `README`, `README.md`, `LICENSE`, `LICENCE`, `COPYING`, `CHANGELOG`,
  `Makefile` and `Dockerfile`;
- texts: names that end in `.markdown`, `.txt`, `.rst`, `.html`, `.htm` or
  `.pdf`;
- certificates, keys and password files: `.pem`, `.crt`, `.cer`, `.der`,
  `.key`, `.csr`, `.p12`, `.pfx`, `.jks` and `.htpasswd`;
- settings and data of other programs: `.json`, `.yml`, `.yaml`, `.toml`,
  `.ini`, `.xml` and `.csv`;
- programs: `.bash`, `.php`, `.rb`, `.js` and `.ts`;
- logs, archives and pictures: `.log`, `.gz`, `.bz2`, `.xz`, `.tar`, `.tgz`,
  `.png`, `.jpg`, `.gif`, `.svg` and `.ico`.

Endings that are also the end of a host name, such as `.md`, `.sh`, `.py`,
`.pl` and `.zip`, are not in this list. A site file is often named after its
host (`sites-available/example.pl`), and leaving it out would mean that it is
never checked and nobody is told.

The backup files and these other files are the only names that the editor
extension takes and a folder search does not. An editor opens one file that a
person picked. A folder search takes what it finds, and should not check a
backup or read a private key.

A file that is reached twice is taken once. This matters on Debian and Ubuntu,
where `sites-enabled` holds links to the files in `sites-available`.

A folder in which no such file is found is an error (exit code 2), so a typo
in a path does not pass as "nothing wrong".

**A pattern** is a path with `*`, `?`, `[...]` or `{a,b}` in it, when no file
or folder has exactly that name. It takes every file it matches, whatever the
name, and searches every folder it matches like a folder above.

```sh
httpd-config-tools lint "sites/**/*.conf" "templates/*.conf.tmpl"
```

Put a pattern in quotes, so that your shell passes it on unchanged. `*` and
`**` do not match names that start with a dot: write the dot, as in
`"**/.htaccess"`. A pattern stays out of `node_modules` unless it names it. A
pattern that matches nothing is an error (exit code 2).

The patterns are Node's own. Older releases of Node 22 print a warning that
they are experimental the first time one is used.

**An empty path** is wrong usage (exit code 2). A script that calls
`httpd-config-tools format --write "$FILE"` with `FILE` not set passes an
empty word, and that word never stands for the working folder.

**Standard input** is read when the path is `-` or when `--stdin` is given.
It cannot be mixed with other paths.

```sh
cat site.conf | httpd-config-tools lint -
git show HEAD:www/.htaccess | httpd-config-tools lint --stdin --stdin-filename www/.htaccess
```

`--stdin-filename <name>` gives the text a name. The name is used in the
report, it decides whether the text is checked as a `.htaccess` file, and the
settings file is looked for from its folder. Without it the text is reported
as `<stdin>`, is checked as server configuration, and gets the settings of
the working folder.

**`.htaccess` or server configuration.** The name of a file decides which of
the two it is checked as, because a `.htaccess` file may hold fewer
directives. These names are `.htaccess` files, in upper or lower case:

- `.htaccess`;
- a name that starts with `.htaccess.` or `.htaccess-`, such as
  `.htaccess.dist` or `.htaccess-production`;
- a name that ends in `.htaccess`, such as `shop.htaccess`;
- `htaccess` and `htaccess.txt`.

Every other file is checked as server configuration.

**Encoding.** Files are read as UTF-8. A file that is not valid UTF-8 is not
checked and not formatted. It is reported with the first line that is wrong,
and the exit code is 2:

```text
httpd-config-tools: old.conf: Line 12 is not valid UTF-8 text. Save the file as UTF-8 and run again.
```

Line ends are kept as they are, LF or CRLF, also when a file is written.

**Names in the output.** A file inside the working folder is shown with its
path from there. Any other file is shown with its whole path. `/` is used on
every system.

A file name can hold a line feed or other control characters, and a message
can repeat such a character from a checked file. In everything written for
people (the `stylish` report, the file lists of `format`, standard error)
they are spelt out, as `\n` or `\x1B`, so that a name cannot start a new line
or change the colours of the terminal. The `json` and `sarif` reports hold
the names as they are, in the way JSON writes them.

GitHub Actions reads the log of a job for commands: a line that starts with
`::`, and `##[name]` anywhere in a line. A repository can hold a file whose
name or text is such a command, so the reports never print one:

- A file name that starts with `::` is printed with `./` in front where it
  starts a line: in the `stylish` report and in the file lists of `format`.
- `##[` is printed as `#\x23[` in everything written for people, and as
  `#\u0023[` in the `json` and `sarif` reports, which a JSON reader takes for
  the same three characters.

Two outputs are the text of your file and are printed as they are: the
formatted text of `format` without `--check` or `--write`, and the diff of
`lint --fix-dry-run`. Do not print those into the log of a job for files
that you do not trust.

**Long names.** A message repeats names from the checked file, and a name can
be very long. A word of more than 200 characters is cut after the 200th, and
a run of more than 16 blank characters is left out. The message says how
much is missing each time, as in `... [5242680 more characters]`. The range of the
finding still says where the whole name is. The reasons `format` gives for
leaving a file alone are cut the same way.

## lint

```sh
httpd-config-tools lint [options] <paths...>
httpd-config-tools lint [options] --stdin [--stdin-filename <name>]
```

Checks the files and prints what is wrong. The exit code is 1 when a finding
has the severity error. See [Exit codes](#exit-codes) for the others.

### Options

| Option                                 | What it does                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-f`, `--format <name>`                | How the report is written: `stylish` (default), `json`, `github` or `sarif`. See [Output formats](#output-formats).                                                                                                                                                                                                                                                                                |
| `-q`, `--quiet`                        | Report errors only.                                                                                                                                                                                                                                                                                                                                                                                |
| `--max-warnings <n>`                   | Exit with 1 when there are more than `n` warnings. `--max-warnings 0` fails on any warning. Warnings hidden by `--quiet` still count. Findings of severity information and hint never count.                                                                                                                                                                                                       |
| `--rule <id>=<severity>`               | Set one rule to `off`, `error`, `warning`, `information` or `hint`. May be given many times. `info`, the word the `stylish` report prints, is taken for `information`. An id that does not exist is an error (exit code 2).                                                                                                                                                                        |
| `--templates <on\|off\|auto>`          | Read `{{...}}` as template tags. `auto`, the default, turns this on for a text with tags such as `{{#each hosts}}` or `{{hostname}}`.                                                                                                                                                                                                                                                              |
| `--whole-config`                       | Take every file as a complete server configuration.                                                                                                                                                                                                                                                                                                                                                |
| `--fragment`                           | Take every file as a part of one. Rules that need the whole configuration then stay quiet. Without either option the content decides: a file is complete when it has no `Include` line and has a `ServerRoot` line, or a `Listen` line together with the `LoadModule` line of an MPM. One `Listen` or `LoadModule` line alone is not enough, because `ports.conf` and module files have those too. |
| `--assume-modules-loaded`              | Take every module as loaded, whatever the `LoadModule` lines say.                                                                                                                                                                                                                                                                                                                                  |
| `--known-variable <name>`              | A request environment variable that is set outside the files. May be given many times.                                                                                                                                                                                                                                                                                                             |
| `--known-define <name>`                | A name that is defined with `httpd -D NAME` or in the environment the server starts with. May be given many times.                                                                                                                                                                                                                                                                                 |
| `--static-module <name>`               | A module compiled into the server, such as `log_config_module` or `mod_log_config.c`. May be given many times.                                                                                                                                                                                                                                                                                     |
| `--server-version <x.y.z>`             | The httpd release the files are written for, such as `2.4.58`, or `2.4` when only the release line is known. Rules about newer features and `<IfVersion>` sections go by it. Anything that is not two or three numbers with dots is an error (exit code 2). Without it only the release line, 2.4, is taken as known, and a check that turns on the exact release says nothing.                    |
| `--no-inline-config`                   | Do not read the comments that switch rules off. See [Comments that switch rules off](#comments-that-switch-rules-off).                                                                                                                                                                                                                                                                             |
| `--report-unused-disable`              | Report each comment that switches rules off and silences nothing. See [Comments that switch rules off](#comments-that-switch-rules-off).                                                                                                                                                                                                                                                           |
| `--fix`                                | Apply every fix that is safe and write the files. See [Fixing](#fixing).                                                                                                                                                                                                                                                                                                                           |
| `--fix-dry-run`                        | Print what `--fix` would change as a unified diff, and write nothing. See [Fixing](#fixing).                                                                                                                                                                                                                                                                                                       |
| `--stdin`, `--stdin-filename <name>`   | See [Paths](#paths-files-folders-and-patterns).                                                                                                                                                                                                                                                                                                                                                    |
| `-c`, `--config <file>`, `--no-config` | See [The settings file](#the-settings-file).                                                                                                                                                                                                                                                                                                                                                       |
| `--debug`                              | Say on standard error which settings file the files of each folder get. See [The settings file](#the-settings-file).                                                                                                                                                                                                                                                                               |
| `-h`, `--help`                         | Show the help of the command.                                                                                                                                                                                                                                                                                                                                                                      |

The names given with `--known-variable`, `--known-define` and
`--static-module` are added to the lists of the settings file. Every other
option wins over the settings file.

A value follows its option after a space or after `=`: `--format json` and
`--format=json` are the same. Use `=` when the value starts with a dash. Write
`--` before a path that starts with a dash.

### Output formats

#### stylish

The default, written for people. Findings are grouped by file. Each line has
the line and column, the severity, the message and the rule id. The last line
sums up.

```text
conf/httpd.conf
  1:1   error    <VirtualHost> is never closed. The server refuses to start. Add </VirtualHost> where the section ends.  unclosed-section
  2:16  warning  This quote is never closed. The server takes the rest of the line as one argument. Add the closing quote.  unclosed-quote

1 error and 1 warning in 1 of 2 files.
```

When nothing is found, the report is one line: `No problems in 2 files.`

The severities information and hint are written as `info` and `hint`.
`--rule` and the `rules` setting take `info` for `information` too. When
`--fix` could repair some of the findings, the last line says how many. Only
fixes that `--fix` would apply are counted.

Colour is used when standard output is a terminal, the environment variable
`NO_COLOR` is not set (an empty `NO_COLOR` counts as not set) and `TERM` is
not `dumb`. The other formats never use colour.

#### json

One JSON document, for programs.

```json
{
  "findings": [
    {
      "file": "conf/httpd.conf",
      "range": {
        "start": { "line": 2, "column": 16 },
        "end": { "line": 2, "column": 28 }
      },
      "severity": "warning",
      "rule": "unclosed-quote",
      "message": "This quote is never closed. The server takes the rest of the line as one argument. Add the closing quote.",
      "url": "https://httpd.apache.org/docs/2.4/configuring.html#syntax",
      "fixes": []
    }
  ],
  "unreadable": [],
  "crashed": [],
  "summary": {
    "files": 1,
    "errors": 0,
    "warnings": 1,
    "information": 0,
    "hints": 0
  }
}
```

The shape is stable: keys are not renamed or removed, and every key is always
there. New keys may be added.

| Key                                                  | Meaning                                                                                                                                                                                                                                                                                                                                             |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `findings`                                           | Every finding, file by file in the order the files were given, and in the order of the text inside a file.                                                                                                                                                                                                                                          |
| `findings[].file`                                    | The file, as in the other formats.                                                                                                                                                                                                                                                                                                                  |
| `findings[].range`                                   | Where the finding is. `start` is its first character. `end` is the place just after its last character. Lines and columns start at 1. A column counts UTF-16 code units, as editors do, so a tab is one column.                                                                                                                                     |
| `findings[].severity`                                | `"error"`, `"warning"`, `"information"` or `"hint"`.                                                                                                                                                                                                                                                                                                |
| `findings[].rule`                                    | The id of the rule.                                                                                                                                                                                                                                                                                                                                 |
| `findings[].message`                                 | One or two sentences. A very long name from the file is cut: see [Paths](#paths-files-folders-and-patterns).                                                                                                                                                                                                                                        |
| `findings[].url`                                     | A page that explains the finding, or `null`.                                                                                                                                                                                                                                                                                                        |
| `findings[].fixes`                                   | Ways to repair the finding. Empty when the tool knows none. Each fix has a `title`, an `applicability` and a list of `edits`. `applicability` is `"safe"` for a fix that `--fix` may apply and `"manual"` for one that needs your decision. An edit replaces the text in its `range` with `newText`. Ranges are those of the text that was checked. |
| `unreadable`                                         | Paths that could not be checked, each with `file` and `message`. A broken settings file is listed here too, once for each problem in it, and so is a [file the tool failed on](#a-file-the-tool-fails-on). The same lines are written to standard error.                                                                                            |
| `crashed`                                            | Rules that crashed, each with `file`, `rule` and `message`. The findings of that rule for that file are missing. See [A rule that crashes](#a-rule-that-crashes).                                                                                                                                                                                   |
| `summary.files`                                      | How many files were checked.                                                                                                                                                                                                                                                                                                                        |
| `summary.errors`, `warnings`, `information`, `hints` | How many findings of each severity.                                                                                                                                                                                                                                                                                                                 |

With `--quiet`, `findings` and `summary` hold errors only.

The document is written finding by finding, so a run with very many findings
needs no more memory for its report than for one finding.

The document is written whenever the files were looked at, also when none
could be read and when the settings file is broken: `findings` is then empty
and `unreadable` says why. Only wrong usage (an option that does not exist, no
path at all) prints nothing on standard output. The exit code is 2 in all of
these cases.

#### github

[Workflow commands](https://docs.github.com/en/actions/using-workflows/workflow-commands-for-github-actions)
for GitHub Actions. Printed in a workflow run, each line becomes an annotation
on the file and line it names, so findings show in the pull request.

```text
::error file=conf/httpd.conf,line=1,col=1,endColumn=19,title=unclosed-section::<VirtualHost> is never closed. The server refuses to start. Add </VirtualHost> where the section ends.
::warning file=conf/httpd.conf,line=2,col=16,endColumn=28,title=unclosed-quote::This quote is never closed. The server takes the rest of the line as one argument. Add the closing quote.
```

- Errors become `::error`, warnings `::warning`, information and hints
  `::notice`.
- The title of an annotation is the rule id.
- A finding on one line has `col` and `endColumn`, the column just after its
  last character. A finding over several lines has `line` and `endLine` and no
  columns, because GitHub takes columns for one line only.
- A path that could not be checked becomes an `::error` with only a file. So
  does each problem in a broken settings file, on the settings file.
- A rule that crashed becomes an `::error` on the file it crashed on, with
  the rule id as its title.
- Run the tool from the root of the repository, so that the paths are the
  ones GitHub knows.

#### sarif

A [SARIF 2.1.0](https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html)
log, for GitHub code scanning and other services that read the format.

- `tool.driver.rules` lists every rule with its description, the
  address of its page and its default level.
- Each finding is a result with `ruleId`, `level`, the message and one
  location. Errors are `error`, warnings `warning`, information and hints
  `note`. Columns count UTF-16 code units (`columnKind`).
- Fixes are written as SARIF `fixes`. Each has the property `applicability`,
  `safe` or `manual`.
- A file below the working folder is written with its path from there and the
  base `%SRCROOT%`. Any other file is written as a `file://` address.
- A path that could not be checked becomes a notification of the run, and
  `executionSuccessful` is `false`. The same goes for each problem in a broken
  settings file, and for a rule that crashed. The notification of a crash
  names the rule in `associatedRule`.

### A file that is not Apache configuration

A file given by name is checked whatever it is called, so now and then the
tool is handed something else: an nginx config, a JSON file, a script. Such a
text would get one "unknown directive" finding on every line. The rule
`not-apache-config` runs before all others, and when it reports, nothing else
is said about the file. For this file:

```nginx
worker_processes auto;
events {
    worker_connections 1024;
}
http {
    server {
        listen 80;
        server_name example.com;
        root /srv/www;
        location / {
            try_files $uri $uri/ =404;
        }
    }
}
```

`httpd-config-tools lint nginx.conf` prints one line of information, and the
exit code is 0:

```text
nginx.conf
  1:1  info  This does not look like an Apache configuration file: none of its 14 lines starts with a directive name. No other check was run. If the file is for Apache, switch the rule "not-apache-config" off.  not-apache-config

1 info in 1 of 1 file.
```

- The rule reports a text with eight lines or more (comments and blank lines
  not counted), no section that Apache knows and almost no directive name. A
  template and a shorter file are never judged.
- It cannot tell every format apart. A file whose lines look like directives
  of a module, such as `sshd_config`, is checked as before.
- If it is wrong about a file of yours, switch it off with
  `--rule not-apache-config=off`, in the settings file, or with a comment
  `# httpd-lint: disable not-apache-config` anywhere in the file.
- A folder search does not bring such files in: it goes by the name. See
  [Paths](#paths-files-folders-and-patterns).

### The byte-order mark

Some editors put three bytes that cannot be seen, a byte-order mark, at the
start of a file. httpd on Linux and macOS reads them as part of the first
word of line 1, says `Invalid command`, and does not start. Most editors hide
the mark, so the file looks fine.

The command-line tool reads the bytes of the file, so it sees the mark, and
the rule `byte-order-mark` reports it as an error at line 1, column 1.
`lint --fix` removes it.

### Fixing

`lint --fix` repairs findings and writes the files. The report that follows
shows what is left.

```sh
httpd-config-tools lint --fix conf/
```

**Only safe fixes are applied.** A fix is safe when there is one way only to
read what was written, and the fix does one of two things. It repairs a line
that the server refuses or ignores: a misspelt name with one candidate, a
missing `>`, a byte-order mark. Or it changes nothing the server does, such
as a deprecated name replaced by the new one. Every other fix is one of
several reasonable repairs, or the server does something else after it, even
when that is plainly what the writer meant. Those are offered in the editor only, where you look
at each one and choose. `--fix` never applies them, and the `json` report
marks them with `"applicability": "manual"`.

`lint --fix-dry-run` shows what `--fix` would do and writes nothing. For this
`conf/httpd.conf`:

```apache
ServrName example.com
<VirtualHost *:80
    ServerAlias www.example.com # the short name
    DocumentRoot "/srv/www"
</VirtualHost>
```

`httpd-config-tools lint --fix-dry-run conf/httpd.conf` prints a unified diff
on standard output:

```diff
--- a/conf/httpd.conf
+++ b/conf/httpd.conf
@@ -1,5 +1,5 @@
-ServrName example.com
-<VirtualHost *:80
+ServerName example.com
+<VirtualHost *:80>
     ServerAlias www.example.com # the short name
     DocumentRoot "/srv/www"
 </VirtualHost>
```

The comment at the end of the `ServerAlias` line is reported too, but moving
it is a decision, so the line stays as it is.

- The diff stands in place of the report, so `--format` cannot be given with
  it. One line for each file on standard error says how many findings would
  be fixed. When no finding has a safe fix, nothing is printed on standard
  output and one line on standard error says so.
- The exit code is that of the same run without the option: nothing was
  written, so every finding is still in the files.
- `patch -p1` and `git apply` take the diff when they are run in the working
  folder. The path of a file outside the working folder is written whole,
  without its first slash.
- It works on standard input too. The diff then names the file given with
  `--stdin-filename`, or `<stdin>`.

How `--fix` works:

- A fix is used only when it is the one safe fix of its finding. When a
  finding has two safe fixes, the choice is yours.
- Fixes are applied one at a time. After each one the file is checked again,
  and the next fix comes from that new check. So two fixes for the same fault
  never both run.
- A fix is taken back when it does not work: when its rule reports as many
  findings after it as before, when the file has a new syntax problem after
  it, or when it changes nothing. The tool then reports a bug on standard
  error and leaves the other fixes of that rule alone.
- At most 200 fixes are applied to one file in one run. The tool says so when
  it stops there.
- A file is written only when a fix was applied. Line ends and everything
  else in the file stay as they are. See [How a file is written](#how-a-file-is-written).

One line on standard error says how many findings were fixed in each file.
`--fix` does not work on standard input. Findings of rules that are switched
off are not fixed. A file that a search found through a link, and that lies
outside the folder that was searched, is checked but not fixed: see
[Links that lead out of the folder](#links-that-lead-out-of-the-folder).

### Comments that switch rules off

A comment in the file switches rules off for a part of it. The comment stands
on a line of its own and starts with `httpd-lint:`.

| Comment                                 | What it does                                                                                                     |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `# httpd-lint: disable-next-line <ids>` | Switches the rules off for the next directive or section line, with the lines it continues on after a backslash. |
| `# httpd-lint: disable <ids>`           | Switches the rules off from its own line to the end of the file, or to an `enable` comment for the same rule.    |
| `# httpd-lint: enable <ids>`            | Switches the rules on again from its own line.                                                                   |

`<ids>` is one rule id or several, with spaces or commas between them.
Without an id, every rule is meant. Where two comments disagree, the later
one wins: after a `disable` without ids, `enable unknown-directive` switches
that one rule on again, and `enable` without ids switches every rule on
again.

Blank lines and other comments may stand between a `disable-next-line`
comment and the line it is for.

This file has no finding:

```apache
<VirtualHost *:80>
    ServerName example.com
    # httpd-lint: disable-next-line hash-not-a-comment
    ServerAlias www.example.com # the short name

    # httpd-lint: disable unknown-directive
    MyCompanyTracking on
    MyCompanyTrackingId 1234
    # httpd-lint: enable unknown-directive
</VirtualHost>
```

A finding that is switched off is not reported in any format, does not count
for the exit code, and is not fixed by `--fix`. The settings file and `--rule`
switch a rule off for whole files. [rules.md](rules.md#switching-a-rule-off)
says the same from the side of the rules and explains every rule under its
id. `httpd-config-tools rules` lists the ids.

Two options are for the reader of files that somebody else wrote, where a
comment may hide what you want to see:

- `--no-inline-config` reads none of these comments. Every finding is
  reported, whatever the file says about it. `# httpd-lint: disable` in line
  1 then switches nothing off, and neither does a comment that names the rule
  `not-apache-config`.
- `--report-unused-disable` reports each `disable` and `disable-next-line`
  comment that silences nothing, as the rule `unused-disable-comment` with
  the severity information. Such a comment is left over from a line that was
  repaired, or it names a rule with a slip in the name. A finding of this
  rule cannot be switched off with a comment. To make it fail a run, add
  `--rule unused-disable-comment=error`.

The settings file has the same two as `inlineConfig` and
`reportUnusedDisable`. An option on the command line wins over the file, so a
settings file in the repository cannot bring the comments back.

### A rule that crashes

When a rule fails on a file, that is a bug in the tool and not a problem in
your file. The tool says so on standard error at once, with the id of the
rule, and goes on: the other rules still run and the other files are still
checked.

At the end the run fails with **exit code 2**, whatever else was found. The
findings of that rule are missing, and a CI run must not pass on a report
with a hole in it. The last line on standard error names the rules again:

```text
httpd-config-tools: Bug in httpd-config-tools: the rule "some-rule" crashed on conf/httpd.conf (...). Its findings are missing; the other rules ran. Please report this.
httpd-config-tools: The run fails: a rule crashed (some-rule), so findings are missing.
```

The `stylish` report says in its last line that it is not complete. The
`json`, `github` and `sarif` reports list the crash as well. To get a run
through while the bug is open, switch the rule off with
`--rule <id>=off`.

### A file the tool fails on

A fault outside the rules, for example in the reading of a file, is a bug in
the tool as well. It does not end the run. The file is listed with the paths
that could not be read (`unreadable` in the `json` report), with one line on
standard error:

```text
httpd-config-tools: conf/odd.conf: Bug in httpd-config-tools: this file could not be checked (...). The other files were still worked on. Please report this.
```

The other files are checked and reported as usual, the `json` and `sarif`
reports stay whole documents, and the exit code is 2. `format` does the same
for a file it fails on, and still formats the others. With `--debug` the
place in the program where it failed is printed too, for the bug report.

## format

```sh
httpd-config-tools format [options] <file>            # print the formatted text
httpd-config-tools format --check [options] <paths...>   # list the files that would change
httpd-config-tools format --write [options] <paths...>   # rewrite the files that change
httpd-config-tools format [options] --stdin           # format standard input
```

The formatter changes spaces, tabs and blank lines only, and only where httpd
does not care about them. Each line is indented by how deep it is nested,
spaces at the end of a line go, long runs of blank lines get shorter, and the
last line gets a line end when it has none. Lines that continue after a
backslash are left as they are. [formatter.md](formatter.md) has every detail.

| Option                                 | What it does                                                                                                                                                       |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| (none)                                 | Print the formatted text of one file to standard output. The file is not changed. More than one file is an error (exit code 2).                                    |
| `--check`                              | Change nothing. Print the name of every file that would change, one on a line, and exit with 1 when there is one. Nothing is printed when every file is formatted. |
| `-w`, `--write`                        | Rewrite the files that change, and print their names. Files that are formatted already are not touched.                                                            |
| `--indent <tab\|n>`                    | One level of indentation: `tab`, or a number of spaces from 1 to 16. The default is 4 spaces.                                                                      |
| `--templates <on\|off\|auto>`          | Read `{{...}}` as template tags, as in `lint`.                                                                                                                     |
| `--stdin`, `--stdin-filename <name>`   | Format standard input and print the result. With `--check`, print its name when it would change, and exit with 1. `--write` does not work here.                    |
| `-c`, `--config <file>`, `--no-config` | See [The settings file](#the-settings-file). Its `indent` and `templates` settings are used.                                                                       |
| `--debug`                              | Say on standard error which settings file the files of each folder get.                                                                                            |
| `-h`, `--help`                         | Show the help of the command.                                                                                                                                      |

### How a file is written

`format --write` and `lint --fix` never write into your file. The new text
goes to a new file in the same folder, with a name that starts with
`.httpd-config-tools-` and ends in `.tmp`. When all of it is on the disk, that
file takes the place of yours in one step. If the disk is full or the write
fails for another reason, your file is as it was and the new file is removed.
If the program is killed in the middle, your file is as it was too, and the
new file may be left behind. It can be deleted.

- A link stays a link. The file it points at is the one that is replaced, so
  `sites-enabled/site.conf` still points into `sites-available`.
- The permissions of the file are kept, and so are its owner and group. When
  the tool cannot keep the owner or the group, because the file belongs to
  somebody else and you are not root, it replaces nothing and says so: a
  server that may read the old file might not be allowed to read the new one.
- You need the right to write to the folder, not only to the file. Without it
  nothing is written, and the exit code is 2.
- A file that you may not write is not replaced.
- A file with a second name (a hard link) keeps its old text under the other
  name. Links made with `ln -s` do not have this problem.
- Just before your file is replaced, it is read once more. When it no longer
  holds the text the tool started from, another program or an editor changed
  it in the meantime. The file is then left as it is now, the run reports
  it, and the exit code is 2:

  ```text
  httpd-config-tools: conf/httpd.conf: The formatted text could not be written: The file was changed by something else while it was worked on. It was left as it is now. Run the command again.
  ```

  A change in the instant between that last look and the replacing can still
  be lost. Do not edit a file while the tool rewrites it.

### Links that lead out of the folder

A folder search and a pattern follow a link to a file. On Debian and Ubuntu
that is how `sites-enabled` works. A link can also lead anywhere else on the
disk, and a repository that you did not write can hold such a link, named
like a site file and pointing at a file of yours.

So `format --write` and `lint --fix` do not write through a link that a
search found when the file behind it lies outside the folder that was
searched. For a folder that is the folder you gave. For a pattern it is the
part of the pattern in front of the first `*`, `?`, `[` or `{`: `conf` for
`"conf/**/*.conf"`, the working folder for `"*.conf"`. The file is still
read, so `lint` and `format --check` report it. When it would have to be
written, the run says so and ends with exit code 2:

```text
httpd-config-tools: sites-enabled/shop.conf: Not changed. This is a link to sites-available/shop.conf, a file outside sites-enabled, the folder that was searched. To change that file, give it by name.
```

A file that is formatted already, or has nothing to fix, raises no such
line. To write the file, give it by name, or search a folder that holds both
the link and the file, or both folders in one run: `httpd-config-tools format --write /etc/apache2`
formats `sites-available` and is content with the links in `sites-enabled`.

### A file the formatter refuses

The formatter leaves a file alone when it cannot be sure how the file nests,
for example when a section is never closed. It says why on standard error:

```text
httpd-config-tools: conf/httpd.conf: not formatted. Line 1: <VirtualHost> was not closed. The nesting is not certain, so nothing was changed.
```

Such a file counts as a failure: the exit code is 1 with `--check`, with
`--write` and when printing. Nothing is printed for it on standard output, and
with `--write` the other files are still written. Run `lint` on the file to
see what is wrong with it.

The formatter also leaves a text alone that is not Apache configuration at
all, such as a YAML or JSON file that a pattern brought in. Formatted as
Apache configuration, such a file would lose its layout. The test is the one
of the rule `not-apache-config`: see
[A file that is not Apache configuration](#a-file-that-is-not-apache-configuration).

```text
httpd-config-tools: deploy/compose.yml: not formatted. It does not look like an Apache configuration file, and formatting it as one would spoil its layout. If the file is for Apache, switch the rule "not-apache-config" off, in the settings file or with a comment in the file.
```

If the formatter is wrong about a file of yours, set
`"rules": { "not-apache-config": "off" }` in the settings file, or put the
comment `# httpd-lint: disable not-apache-config` anywhere in the file.

## rules

```sh
httpd-config-tools rules [--format <stylish|json>]
```

Lists every rule in the order of the ids. Each line has the id, the default
severity and one sentence that says what the rule finds. Three of the lines:

```text
byte-order-mark                                   error        The file starts with a byte-order mark.
listen-overlap                                    error        Two Listen lines open the same address and port.
vhost-without-servername                          warning      A <VirtualHost> has no ServerName.
```

The id is what `--rule`, the `rules` setting and the
[comments that switch rules off](#comments-that-switch-rules-off) take. The
list is the list `lint` runs: a rule that is not printed here never reports.
[rules.md](rules.md) explains each rule.

`--format json` prints the same list as JSON, with the address of the page
that explains each rule:

```json
{
  "rules": [
    {
      "id": "listen-overlap",
      "severity": "error",
      "description": "Two Listen lines open the same address and port.",
      "url": "https://httpd.apache.org/docs/2.4/mod/mpm_common.html#listen"
    }
  ]
}
```

## The settings file

Settings live in a file named `httpd-config-tools.json`. The editor extension
reads the same file.

```json
{
  "rules": { "vhost-without-servername": "off", "unclosed-quote": "error" },
  "indent": "tab",
  "templates": "auto",
  "knownVariables": ["APP_ENV"],
  "knownDefines": ["SSL"],
  "staticModules": ["log_config_module"],
  "serverVersion": "2.4.58"
}
```

| Key                     | Value                                                                                                                                            | Same as                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `rules`                 | An object: rule id to `"off"`, `"error"`, `"warning"`, `"information"` or `"hint"`.                                                              | `--rule`                       |
| `indent`                | `"tab"`, or a number of spaces from 1 to 16.                                                                                                     | `format --indent`              |
| `templates`             | `true`, `false` or `"auto"`.                                                                                                                     | `--templates`                  |
| `wholeConfig`           | `true` for complete configurations, `false` for parts. Left out, the content of each file decides.                                               | `--whole-config`, `--fragment` |
| `assumeModulesLoaded`   | `true` or `false`.                                                                                                                               | `--assume-modules-loaded`      |
| `knownVariables`        | A list of names.                                                                                                                                 | `--known-variable`             |
| `knownVariablePrefixes` | A list of prefixes of variables that modules from outside the distribution set, such as `"GEOIP_"`. It replaces the built-in list.               |                                |
| `knownDefines`          | A list of names.                                                                                                                                 | `--known-define`               |
| `staticModules`         | A list of module names.                                                                                                                          | `--static-module`              |
| `serverVersion`         | The httpd release the files are for, as a string: `"2.4.58"` or `"2.4"`. A number without quotes is refused, because JSON reads `2.40` as `2.4`. | `--server-version`             |
| `inlineConfig`          | `false` to read no comment that switches rules off. The default is `true`.                                                                       | `--no-inline-config`           |
| `reportUnusedDisable`   | `true` to report each comment that switches rules off and silences nothing. The default is `false`.                                              | `--report-unused-disable`      |

The editor settings write some of these values in another way, and the file
takes those too, so that a value can be copied from one place to the other:

- `templates` and `wholeConfig` take `"on"` for `true` and `"off"` for
  `false`. `wholeConfig` also takes `"auto"`, which means the same as leaving
  the key out.
- In `rules`, `"info"` is taken for `"information"`.

### Which file is used

- By default each file gets the nearest `httpd-config-tools.json`: the one in
  its own folder, or else in the closest folder above it. Two files in
  different folders can so have different settings. The search starts at the
  file, not at the working folder.
- The search ends at the top folder of a repository, which is the first
  folder on the way up that holds a `.git` entry (a folder, or the file that a
  worktree or a submodule has). That folder itself is still looked in. A
  settings file further up belongs to something else, for example a stray one
  in your home folder, and does not apply.
- Outside a repository the search goes up to the root of the disk.
- `--config <file>` uses that file for every path, wherever it lies.
- `--no-config` reads no settings file.

`--debug` shows what was decided, on standard error, with one line for the
files of each folder:

```text
httpd-config-tools: Settings for the files in conf: conf/httpd-config-tools.json.
httpd-config-tools: Settings for the files in sites: none. No httpd-config-tools.json up to the working folder, which holds a .git entry: the top of a repository.
```

When no settings file is found, the line names the folder where the search
ended. Nothing else changes with `--debug`: the report and the exit code are
the same.

What wins: options on the command line win over the settings file, and the
settings file wins over the defaults. `--rule` is laid over the `rules`
setting rule by rule. `--known-variable`, `--known-define` and
`--static-module` add to the lists of the file.

The file is JSON without comments. A byte-order mark at its start, which
some editors add, is accepted.

Only a plain file of at most 1 MB is read as a settings file, also when it is
given with `--config`. A folder, a device or a pipe is refused with
`Cannot read the file: This is not a file.`, and so is a link to one of
them.

### A settings file with a problem

A broken settings file stops the run before any file is checked or written,
with exit code 2. Broken means: it cannot be read, it is not valid JSON, it
has a key the tool does not know, or a key has a wrong value. Each problem is
named on standard error with the file it is in. For a file that is not valid
JSON the message gives the line, the column and what is wrong there, such as
`Not valid JSON: line 3, column 1. A key in double quotes belongs here.` It
never repeats a piece of the file: a settings file can be a link to any file
on the disk, and the text of that file does not belong in a report. When the file was found by
the search, one more line says which checked file brought it in, so that a
settings file you did not know of does not stay a riddle:

```text
httpd-config-tools: conf/httpd-config-tools.json: Unknown setting "rule".
httpd-config-tools: conf/httpd-config-tools.json is the nearest settings file for conf/apache2.conf and 1 more file. "--no-config" reads none.
httpd-config-tools: The settings file must be right before anything is checked.
```

With `--format json`, `github` or `sarif`, `lint` also writes a report that
names the settings file and holds no findings, so that a program reading the
report sees what happened.

One thing is only a warning: an entry in `rules` for a rule that does not
exist. The editor and the command-line tool may be of different versions, and
a rule that one of them does not know yet should not stop the other.

## Exit codes

| Code | Meaning                                                                                                                                                                    |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Nothing to report. Warnings alone do not fail, unless `--max-warnings` is given. Findings of severity information and hint never fail.                                     |
| 1    | `lint`: at least one finding of severity error, or more warnings than `--max-warnings` allows. `format`: a file would change (`--check`), or the formatter refused a file. |
| 2    | The run could not do all of its work: wrong usage, a path that cannot be read, a file that cannot be written, a broken settings file, or a rule that crashed.              |

Code 2 wins over code 1. When a run has findings and also a path that cannot
be read or a rule that crashed, the exit code is 2. The files that could be
read are still checked and reported, so one run shows everything.

A path cannot be read when it does not exist, when you may not open it, when
it is not valid UTF-8, when a pattern matches nothing, or when a folder holds
no Apache file. A [file the tool fails on](#a-file-the-tool-fails-on) counts
the same way.

A file cannot be written when you may not write it or its folder, when it was
changed while the tool worked on it, or when a search found it through a
[link that leads out of the folder](#links-that-lead-out-of-the-folder).

`lint --fix` gives the exit code for what is left after the fixes.
`lint --fix-dry-run` gives the one for the files as they are.

## What goes where

- Standard output has the result: the report of `lint`, the text or the file
  names of `format`, the list of `rules`, the help.
- Standard error has everything else: wrong usage, paths that cannot be read,
  problems in a settings file, bugs of the tool, the lines of `--debug`, and
  the line that says how many findings `--fix` repaired or `--fix-dry-run`
  would repair. Each message starts with `httpd-config-tools:`. A hint on a
  second line, such as the one after wrong usage, does not.
- The diff of `lint --fix-dry-run` is the result of that run, so it is on
  standard output, where the report would be.

So `httpd-config-tools lint --format json conf/ > findings.json` gives a
clean JSON file whenever the command line itself is right. With wrong usage
the file is empty and the exit code is 2.

## GitHub Actions

This workflow checks the configuration on every pull request. Findings show
as annotations on the changed files.

```yaml
name: Apache configuration
on:
  pull_request:
    paths:
      - "conf/**"

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22

      # Make the httpd-config-tools command available here, the way your
      # project installs it.

      - name: Check
        run: httpd-config-tools lint --format github --max-warnings 0 conf/

      - name: Formatting
        run: httpd-config-tools format --check conf/
```

To send the findings to GitHub code scanning instead, write a SARIF file and
upload it. The job needs the permission `security-events: write`.

```yaml
- name: Check
  run: httpd-config-tools lint --format sarif conf/ > apache.sarif
  continue-on-error: true

- uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: apache.sarif
```

## A pre-commit hook

A plain Git hook. Save it as `.git/hooks/pre-commit` and make it executable.
It checks the Apache files that are part of the commit, as they are on disk.

```sh
#!/bin/sh
# Stop the commit when a changed Apache file has an error, a warning,
# or is not formatted.
files=$(git diff --cached --name-only --diff-filter=ACM -- '*.conf' '*.htaccess')
[ -z "$files" ] && exit 0

echo "$files" | tr '\n' '\0' | xargs -0 httpd-config-tools lint --max-warnings 0 || exit 1
echo "$files" | tr '\n' '\0' | xargs -0 httpd-config-tools format --check || exit 1
```

Files given by name are checked whatever they are called, so narrow the two
patterns after `--` to where your Apache files live, for example
`'apache/*.conf'`.

With the [pre-commit](https://pre-commit.com) framework, the same in
`.pre-commit-config.yaml`:

```yaml
repos:
  - repo: local
    hooks:
      - id: httpd-config-lint
        name: Check Apache configuration
        entry: httpd-config-tools lint --max-warnings 0
        language: system
        files: '(\.conf|\.htaccess)$'
      - id: httpd-config-format
        name: Check Apache formatting
        entry: httpd-config-tools format --check
        language: system
        files: '(\.conf|\.htaccess)$'
```
