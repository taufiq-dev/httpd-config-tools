# Changelog

What changed in each release, newest first. The version numbers follow
[Semantic Versioning](https://semver.org/).

## 0.1.1

- `rewrite-pattern-leading-slash-in-directory` no longer gives wrong
  advice when the pattern starts with the URL of the directory, as
  set by `Alias` or `DocumentRoot`.
- `rewrite-in-non-directory-section` now says to move a rule out of
  `<Location>` to the virtual host only.
- A new icon.

## 0.1.0

The first version.

- **Checker.** Rules for mistakes that `httpd -t` accepts and for mistakes it
  refuses, each with a message that says what the server does and what to
  write instead. Some findings come with a fix. A comment in the file can
  switch a rule off, and a comment that is no longer needed can be reported.
  Every rule is described in [docs/rules.md](docs/rules.md).
- **Formatter.** Indents by nesting depth and tidies blank lines and spaces
  at the end of lines. It changes whitespace only, and changes nothing when
  it is not sure of the nesting. See [docs/formatter.md](docs/formatter.md).
- **Command-line tool.** `httpd-config-tools lint`, `format` and `rules`,
  with reports as text, JSON, GitHub annotations or SARIF. See
  [docs/cli.md](docs/cli.md).
- **Language server.** Findings as you type, quick fixes, formatting, hover,
  completion, outline, folding, go to definition and find references. It
  works in any editor that speaks the Language Server Protocol. See
  [docs/editors.md](docs/editors.md).
- **VS Code extension.** Starts the language server and adds syntax
  highlighting for Apache configuration files and `.htaccess` files.
- **Config templates.** Files with `{{...}}` tags are checked and formatted
  as they are. See [docs/templates.md](docs/templates.md).
- **Settings.** One file, `httpd-config-tools.json`, for the command-line
  tool and the editor. See [docs/configuration.md](docs/configuration.md).
- **Directive data.** Built from Apache HTTP Server 2.4.72.
