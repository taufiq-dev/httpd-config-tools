# Rule fixtures

One file per rule: `<rule-id>.conf`. Each file holds small pieces of Apache
configuration. Some of them the rule must report, the others it must leave
alone. `../fixtures.test.ts` reads the files and runs the rule on every piece.

The file name and the rule belong together, and the suite fails when one is
missing:

- A rule without a fixture fails it.
- A fixture named after no rule fails it too. Such a file would never be run,
  and nobody would notice: that is what a renamed rule or a slip in a file
  name leaves behind. Rename the file with the rule, and write the rule
  before, or together with, its fixture.
- The one way to keep the file of a rule that was removed is to add its id to
  `RETIRED` in `../fixtures.test.ts`. Its snippets are then not run. Keep
  that list short, and take an entry out again when the file is deleted or
  the rule comes back. An entry that names a living rule, or no file, fails
  the suite as well.

"Rule" means every rule that `lint()` runs by default (`defaultRules` in
`../../lint.ts`).

## The format

```apache
# A variable set with SetEnv or PassEnv is read by a directive that runs before SetEnv does.
#== FLAG: Require env cannot see SetEnv (403 for everyone)
SetEnv allow_all 1
<Directory "/srv/www/site">
    Require env allow_all
</Directory>
#== OK: Header runs late enough
SetEnv STAGE test
Header set X-Stage "%{STAGE}e"
#== OK [fragment]: a tagged snippet
SetEnv BACKEND blue
```

This is the start of `env-setenv-too-late.conf`, with a third snippet added
to show where a tag goes.

- **Line 1** is a comment with one sentence that says what the rule finds. It
  ends in a full stop.
- A line that starts with `#== FLAG` or `#== OK` starts a **snippet**. The
  snippet is every line after it, up to the next such line or the end of the
  file.
- `FLAG` means the rule must report at least one finding in the snippet. `OK`
  means the rule must report none. Findings of other rules do not count either
  way.
- The text after the colon says why. It becomes part of the test's name.
- Tags in square brackets, between the keyword and the colon, change how the
  snippet is run. A snippet can have several.
- Every fixture needs at least three snippets of each kind.

Lines inside a snippet are plain configuration. An ordinary comment (`# ...`)
inside a snippet belongs to it. Only `#== FLAG` and `#== OK` at the start of a
line are special.

Two files hold more than meets the eye:

- `byte-order-mark.conf`: each `FLAG` snippet starts with a byte-order mark,
  the character U+FEFF, which is three bytes in the file and which most
  editors do not show. It stands at the start of a snippet, not of the file,
  so editors and Git keep it. Do not "clean" those lines, and check with a
  hex dump after you change the file. The server does not skip the mark, so
  these snippets carry `[t-fails]`.
- `not-apache-config.conf`: its `FLAG` snippets are not Apache configuration
  at all (an nginx config, JSON, a shell script). That is what the rule is
  for. More texts of this kind are in `test/not-apache/`.

## How a snippet is run

Each snippet is passed to `lint()` on its own. Without tags the options are:

| Option                | Value      | Meaning                                                |
| --------------------- | ---------- | ------------------------------------------------------ |
| `fileKind`            | `"server"` | The text is server configuration, not a `.htaccess`    |
| `wholeConfig`         | `true`     | The text is the complete configuration of a server     |
| `assumeModulesLoaded` | `true`     | Every module counts as loaded, whatever the text loads |
| `reportUnusedDisable` | `true`     | A comment that silences nothing is reported            |

So a plain snippet stands for a whole server configuration whose module list is
not shown. Rules that need the whole configuration (a variable that is never
set, a port nobody listens on) are active. Rules about missing modules are not.

The last option is off by default for users. It is on here because the rule
`unused-disable-comment` says nothing without it. That rule looks at what every
other rule reported, and the findings of other rules are not counted here.

Every other option keeps its default. One default matters here: `templates` is
"auto", so a snippet with a template tag in it, such as
`Alias /static/ {{staticRoot}}`, is read as a template.

## Tags

| Tag             | Effect on `lint()`           | Use it when                                                                        |
| --------------- | ---------------------------- | ---------------------------------------------------------------------------------- |
| `[own-modules]` | `assumeModulesLoaded: false` | The snippet's `LoadModule` lines are the complete module list                      |
| `[fragment]`    | `wholeConfig: false`         | The snippet is a piece of a larger configuration, such as an included file         |
| `[htaccess]`    | `fileKind: "htaccess"`       | The snippet is the content of a `.htaccess` file                                   |
| `[t-fails]`     | none                         | The server itself refuses the snippet (`httpd -t` fails). It is a note for readers |

Two tags together:

- `[fragment] [own-modules]` with no `LoadModule` line means: a lone file about
  which nothing is known, neither the rest of the configuration nor the module
  list. A rule that needs either must stay silent.

A tag the harness does not know fails the suite. To add one, add it to
`KNOWN_TAGS` in `../fixtures.test.ts`, map it to a `lint()` option there, and
describe it in this table.

## How the snippets are checked against the server

The verdicts come from the manual, the server's source and experiments with a
running server. On one part of them `httpd -t` has the last word: a snippet without `[t-fails]` must pass `httpd -t`, and
a snippet with it must be refused. The snippets in this folder were run that
way with Apache 2.4.67. Run a snippet again when you add or change it. There
is no script for it in the repository, because it needs a server on the
machine. The steps are below.

`httpd -t` needs a complete configuration, so each snippet is placed after a
small base configuration:

- `ServerRoot`, `ServerName localhost`, one `Listen` on a loopback port, and a
  scratch folder for the process id file, the error log and the mutex.
- Three modules that are always loaded: an MPM (`mpm_prefork`, unless the
  snippet loads an MPM itself), `authz_core` and `unixd`. The server does not
  start without them.
- Without `[own-modules]`: every module that a snippet without that tag
  uses, that is the module of each directive, section, provider, filter and
  handler in it. That is what "every module counts as loaded" stands for in
  the check. The list grows with the fixtures, so it is not written down
  here. The server names what is missing: "Invalid command ..., perhaps
  misspelled or defined by a module not included in the server
  configuration" on a snippet without `[t-fails]` means that the base lacks
  the module of that directive. Add it to the base and run again.
- With `[own-modules]`: only the three always-loaded modules and the snippet's
  own `LoadModule` lines.
- With `[fragment]`: always the full base with all those modules, also when
  the snippet has `[own-modules]` too. A module that the snippet loads as
  well is then loaded twice, which the server accepts. A fragment is valid when it is valid
  inside some complete configuration.
- With `[htaccess]`: the server does not read `.htaccess` files during
  `httpd -t`. The snippet is placed inside `<Directory>` with
  `AllowOverride All`, after the full base. That checks the names and the
  arguments, not whether a line is allowed in a `.htaccess` file.

Four kinds of path are changed before the check, and only for the check, so
that it does not depend on files that are not there:

- `modules/mod_x.so` to the folder where the local server keeps its modules
- `/etc/ssl/site.crt` and `/etc/ssl/site.key` to a test certificate and key
- log files under `"logs/` to the scratch folder
- `DocumentRoot "/srv/www..."` to a folder that exists

No snippet relies on the base beyond that. None reads a variable, a listener or
a host name that only the base sets, so `wholeConfig: true` on the snippet
alone gives the rule the same picture.

Where the check and the tags disagree on purpose:

- The `FLAG [htaccess]` snippets of `directive-not-allowed-here` with a line
  that no `.htaccess` file may hold (`ServerAdmin`, `<Directory>`) are
  refused inside the `<Directory>` stand-in and carry no `[t-fails]`. With
  such a line in a real `.htaccess` file the server starts. It answers the
  requests for that folder with an error instead.

A snippet that passes can still print warnings. These are expected:

- `AH01506`: a `PassEnv` variable is not set in the environment of the check
- `AH00111`: a `${NAME}` that is not defined, in `undefined-config-variable`
- `AH00549`: no name is found for the address in a `<VirtualHost>` tag, in
  `vhost-without-servername`
- `AH00548`: `NameVirtualHost` has no effect, in `deprecated-directive`
- `AH01574`: a module is loaded twice, in `module-not-loaded`

## Changing a fixture

- Keep each snippet as small as it can be while still showing the case.
- Use `example.com`, `/srv/www`, `/var/www` and `/usr/local/apache2` in
  examples.
- Check a new or changed snippet with `httpd -t` as described above. If the
  server and the `[t-fails]` tag disagree, the server is right.
- The server accepting a snippet says nothing about `FLAG` or `OK`. Most
  rules report lines that load and then do the wrong thing. That verdict
  comes from what the server does with the line: the manual, the source, an
  experiment.
