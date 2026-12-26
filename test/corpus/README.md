# Corpus

Configuration files that the Apache HTTP Server accepts and that do what
their comments say. The tool must read every one of them without a complaint:
`../corpus.test.ts` checks that the parser reports no problems and that
`lint()` reports no errors and no warnings.

When a rule reports an error or a warning here, find out which side is wrong.
The server accepts many lines that do not work: `httpd -t` passing is not
enough. Check what the server does with the line (the manual, the source, an
experiment). If the line does not do what the file means, the finding is true:
repair the file and keep what it was written to cover. If the line works, the
finding is a false alarm: fix the rule, not the file.

Findings of the two lower levels (information, hint) are allowed. One is
there on purpose: `security-headers.conf` builds its nonce from `UNIQUE_ID`,
which is unique but can be guessed, and the tool says so.

| Folder          | What                                             | License                       |
| --------------- | ------------------------------------------------ | ----------------------------- |
| `httpd-2.4.72/` | The sample configuration the httpd project ships | Apache License 2.0            |
| `handwritten/`  | Files written for this project                   | This repository's own license |
| `templates/`    | Config templates written for this project        | This repository's own license |

Nothing here comes from a distribution package or from a site whose license
was not read.

Git does not touch line endings in this folder (see `.gitattributes`). Some
files are here because of their bytes, so do not run a formatter over the
`.conf` and `.htaccess` files.

## `httpd-2.4.72/`: the server's own sample configuration

- **Source:** the Apache HTTP Server source, <https://github.com/apache/httpd>,
  tag `2.4.72` (commit `bb4b9b7cce0e544989b97bb497025cfeecedd2a2`).
- **License:** Apache License, Version 2.0. `LICENSE` and `NOTICE` in the
  folder are the two files from the root of that source tree, unchanged.
- **Files:**

  | File here           | File in the source tree                               |
  | ------------------- | ----------------------------------------------------- |
  | `httpd.conf`        | `docs/conf/httpd.conf.in`                             |
  | `extra/<name>.conf` | `docs/conf/extra/<name>.conf.in` (all twelve of them) |

The source files are inputs of the build. They hold placeholders that
`make install` fills in. **Each file here was changed in two ways:**

1. Four comment lines were added at the top. They name the source file and the
   license and say that the file was changed.
2. The placeholders were filled in with what the build writes for the default
   installation layout (the one named `Apache` in the source's
   `config.layout`, prefix `/usr/local/apache2`):

   | Placeholder                            | Value                        |
   | -------------------------------------- | ---------------------------- |
   | `@@ServerRoot@@`                       | `/usr/local/apache2`         |
   | `@@Port@@`                             | `80`                         |
   | `@@SSLPort@@`                          | `443`                        |
   | `@rel_sysconfdir@`                     | `conf`                       |
   | `@rel_logfiledir@`, `@rel_runtimedir@` | `logs`                       |
   | `@exp_sysconfdir@`                     | `/usr/local/apache2/conf`    |
   | `@exp_logfiledir@`, `@exp_runtimedir@` | `/usr/local/apache2/logs`    |
   | `@exp_htdocsdir@`                      | `/usr/local/apache2/htdocs`  |
   | `@exp_cgidir@`                         | `/usr/local/apache2/cgi-bin` |
   | `@exp_iconsdir@`                       | `/usr/local/apache2/icons`   |
   | `@exp_errordir@`                       | `/usr/local/apache2/error`   |
   | `@exp_manualdir@`                      | `/usr/local/apache2/manual`  |
   | `@@LoadModule@@`                       | the module list, see below   |

Nothing else was changed. Trailing spaces and tabs are as in the source.

**The module list.** In place of `@@LoadModule@@` the build writes one
`LoadModule` line for every module it built as a loadable file, and comments
the line out unless the module is switched on by default. The 97 lines in
`httpd.conf` (22 active, 75 commented out) are what that gives for
`./configure --enable-mpms-shared=all` with every optional library present.
They were worked out from the module definitions in the source tree (the
`config*.m4` files and `build/config-stubs` for the order), not taken from a
real build. A real build lists fewer modules when a library is missing.

## `handwritten/`: files written for this project

They cover what the sample files do not. A file is a complete main
configuration when it has a `ServerRoot` line. Otherwise it is a fragment, the
kind of file a main configuration pulls in with `Include`. A file that ends in
`.htaccess` holds the content of a `.htaccess` file.

| File                             | What it covers                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `httpd-main.conf`                | A complete main configuration with its own `LoadModule` lines                                                    |
| `vhosts-tls.conf`                | Name-based virtual hosts with TLS, HTTP to HTTPS redirects, client certificates                                  |
| `reverse-proxy.conf`             | Reverse proxy with a balancer, a WebSocket path, a TLS backend, `ProxyPassMatch`                                 |
| `rewrite-heavy.conf`             | Many rewrite rules: maps, conditions, flags, cookies, per-directory rules, a backslash before a space            |
| `php-fpm.conf`                   | Scripts handed to FastCGI through a socket, `<If>` inside `<FilesMatch>`                                         |
| `expressions.conf`               | `<If>`, `<ElseIf>`, `<Else>`, `Require expr`, `expr=` values, `SetEnvIfExpr`, a variable set early for an `<If>` |
| `security-headers.conf`          | Response headers, a Content-Security-Policy nonce from `UNIQUE_ID` put into the page by `mod_include`, CORS      |
| `caching-and-limits.conf`        | `mod_cache`, rate limits, request timeouts, filter chains, status pages                                          |
| `logging-json.conf`              | Log formats, among them JSON with `{{` and `}}` that are not template tags, piped and conditional logs           |
| `mass-virtual-hosts.conf`        | `mod_vhost_alias`, a default host, hosts bound to IPv4 and IPv6 addresses, each kind on ports of its own         |
| `webdav-digest-auth.conf`        | WebDAV, digest and basic logins, DBM user files, `<RequireAny>`, `<Limit>`                                       |
| `ssi-cgi.conf`                   | Server-side includes, CGI, handlers, `Action`, `Script`, languages and character sets                            |
| `define-variables.conf`          | `Define`, `UnDefine`, `${NAME}` in paths, ports, section tags and values, `<IfDefine>`                           |
| `macros.conf`                    | `mod_macro`: `<Macro>`, `Use`, `UndefMacro`, a macro that uses another one                                       |
| `continuation-lines.conf`        | Lines continued with a backslash: in values, in section tags, in a comment, with two backslashes                 |
| `quoting-and-comments.conf`      | Single quotes, escapes, `#` and `>` inside words, `<IfVersion >= 2.4>`, braces, text outside ASCII (UTF-8)       |
| `tabs-and-case.conf`             | Tabs between words and as indentation, directive and section names in upper, lower and mixed case                |
| `crlf-line-endings.conf`         | Every line ends in CR LF                                                                                         |
| `no-final-newline.conf`          | The last line has no line ending                                                                                 |
| `front-controller.htaccess`      | Rewrite rules for an application with one entry script                                                           |
| `static-assets.htaccess`         | Types, compression, expiry times, cache headers, error pages                                                     |
| `protected-area.htaccess`        | Password protection with exceptions, `<RequireAny>`, `<LimitExcept>`, `<If>`                                     |
| `legacy-access-control.htaccess` | `Order`, `Allow`, `Deny` and `Satisfy` from `mod_access_compat` beside `Require`, redirects, directory listings  |

## `templates/`: config templates

Two files with `{{...}}` tags, as a generator would keep them. They are not
valid for the server as they stand: the tags have to be filled in first.

| File                          | Style                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------- |
| `virtual-hosts.template.conf` | Handlebars: `{{#each}}`, `{{#if}}`, `{{else}}`, `{{#unless}}`, `{{{value}}}`, `{{../name}}`, `{{@index}}` |
| `reverse-proxy.template.conf` | Mustache sections: `{{#list}}`, `{{^missing}}`, `{{.}}`. A complete main configuration                    |

`<name>.values.json` beside each template holds sample values. The template
filled in with those values is what was checked with the server. The file names
end in `.conf` and not in `.hbs` on purpose: code formatters take a `.hbs` file
for an HTML template and rewrite it.

## How the files were checked

Every file was checked with `httpd -t` of Apache 2.4.67, and every file passed.
No server was started. This is how each kind was run:

- **A complete main configuration** (`httpd-2.4.72/httpd.conf`,
  `handwritten/httpd-main.conf`, the filled-in `reverse-proxy` template): as it
  is.
- **A fragment** (everything else that ends in `.conf`, among it each file in
  `httpd-2.4.72/extra/`, because the sample `httpd.conf` has its `Include`
  lines commented out): placed after a base configuration. The base has
  `ServerRoot`, an MPM (`mpm_event`), `ServerName`, one `Listen` on a loopback
  port, `TypesConfig`, a `DocumentRoot`, scratch files for the logs, and `LoadModule`
  lines for all modules the fragments need.
- **A `.htaccess` file:** `httpd -t` does not read `.htaccess` files, so the
  content was placed inside `<Directory>` with `AllowOverride All`, after the
  same base. That checks the syntax and the arguments. Whether each directive
  is allowed in a `.htaccess` file was checked against the directive catalog
  of this project, which takes it from the server's own tables.
- **A template:** filled in with its sample values, then checked as one of the
  kinds above. The filled-in text was compared with what the Handlebars
  library gives for the same template and values, and was the same.

For the check, and only for the check, absolute paths were pointed into a
scratch folder: `/usr/local/apache2`, `/srv/www`, `/var/www`, `/etc/ssl`,
`/etc/httpd`, `/var/log/httpd` and `/var/cache/httpd`. That folder had the
server's modules, `mime.types` and `magic` from the same source tree, a
self-signed test certificate in place of every certificate and key file, and
the document roots the files name.

Warnings the server printed while accepting a file:

- `AH00558` for `httpd-2.4.72/httpd.conf`: its `ServerName` line is commented
  out, as in the source.
- `AH00112` for `handwritten/macros.conf`: a document root that a macro builds
  from its arguments did not exist in the scratch folder.

## Adding a file

- Put it in `handwritten/` (or `templates/` with a `.values.json`), and give it
  a first comment that says what it is for.
- Check it with `httpd -t` as described above before adding it.
- Make sure each line also works, not only loads. These mistakes were found in
  earlier versions of files here, and the server accepted every one of them:
  `SetEnv` inside `<If>` for a later `<If>` to read (it runs too late),
  `%{NAME}e` in a `Substitute` pattern (it is not filled in), a module name in
  the wrong case in `<IfModule>` (the block is skipped), and `*:port` hosts
  beside `address:port` hosts on one port (the `*` hosts get no connection to
  that address).
- Use `example.com`, `/srv/www`, `/var/www` and `/usr/local/apache2` in it.
- A file from somewhere else needs its own folder, with the license text and a
  section in this file that names the exact source and every change.
