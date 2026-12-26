# httpd Config Tools

A checker and a formatter for Apache httpd configuration files and
`.htaccess` files. They run in your editor as you type and on the command
line, and they find mistakes that `httpd -t` accepts.

## What it catches

`httpd -t` tests whether the server can read a file. It says `Syntax OK` for
a file that loads and then does the wrong thing. This tool knows what the
server does with each line, and reports things like these:

- a variable that is read before it is set, or never set at all;
- a module, filter, handler or proxy scheme that is used but not loaded;
- a rewrite rule that can never match, or that never runs;
- a virtual host that never gets a request, and a section that never applies;
- text the server drops without a word: after a section tag, after a `#` in
  the middle of a line, inside `<IfModule mod_headers>`;
- access rules that leave more open than they seem to.

It also reports what `httpd -t` does refuse, such as a section that is never
closed or a misspelt directive, so you see it while you type.

Three examples. All three are in the file that is checked
[further down](#one-minute-on-the-command-line), and `httpd -t` answers
`Syntax OK` for it.

**A variable that is read too early.** `SetEnv` runs late in a request, after
access control. Everyone gets a 403.

```apache
SetEnv SITE_OPEN 1

<Directory "/srv/www/site">
    Require env SITE_OPEN
</Directory>
```

```text
Require env is evaluated before SetEnv runs, so SITE_OPEN is still unset
here. Set it with SetEnvIf instead, which runs early.
```

Right:

```apache
SetEnvIf Request_URI "^" SITE_OPEN=1
```

**A module that is not loaded.** mod_proxy is there, mod_proxy_fcgi is not.
The server does not fail. It sends the PHP files as they are.

```apache
LoadModule proxy_module modules/mod_proxy.so

<FilesMatch "\.php$">
    SetHandler "proxy:fcgi://127.0.0.1:9000"
</FilesMatch>
```

```text
The "fcgi" scheme needs mod_proxy_fcgi, which this configuration does not
load, so the server does not pass these requests on and sends the file
itself, source code included. Load it with "LoadModule proxy_fcgi_module
modules/mod_proxy_fcgi.so".
```

Right:

```apache
LoadModule proxy_module modules/mod_proxy.so
LoadModule proxy_fcgi_module modules/mod_proxy_fcgi.so
```

**A rewrite pattern that can never match.** In `<Directory>` and in a
`.htaccess` file the path that is tested never starts with a slash.

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^/old\.html$ new.html [L]
</Directory>
```

```text
In <Directory> the server removes the directory path, slash included,
before it tests the pattern, so "^/old\.html$" never matches. Write
"^old\.html$".
```

Right:

```apache
    RewriteRule ^old\.html$ new.html [L]
```

Every rule is described in [docs/rules.md](docs/rules.md), with what the
server does, a wrong and a right example, and how to switch the rule off.

## In the editor

- Findings as you type, each with the id of its rule and a link to the page
  of the Apache manual about it. The rule itself is described under its id
  in [docs/rules.md](docs/rules.md).
- Quick fixes: the repair a rule offers, or a comment that switches the rule
  off for one line.
- Format Document and Format Selection. Whitespace only, and nothing at all
  when the nesting of the file is not certain.
- Hover on a directive, a section, a module name, a `${NAME}` or a
  mod_rewrite `%{NAME}` says what it is, with a link to the Apache manual.
- Completion of the directive and section names that may stand at the
  cursor, closing tags, `On` and `Off`, module names and `${` names.
- Outline, folding, go to definition and find references for `Define` names
  and `LogFormat` nicknames.
- Syntax highlighting.

**Which files.** The VS Code extension takes a file as Apache configuration
by its name: `httpd.conf`, `apache2.conf`, `apache.conf`, `httpd-*.conf`,
`.htaccess`, and the configuration files in the usual folders below
`apache2/`, `apache24/` and `httpd/`, such as `conf.d/` and `sites-available/`.
[docs/cli.md](docs/cli.md#paths-files-folders-and-patterns) has the whole
list. A plain `*.conf` is not on it, because many programs use that ending.
For any other file, such as `site.conf` in a project folder, pick **Apache
httpd Config** with "Change Language Mode", or name your files in the
`files.associations` setting:

```json
{ "files.associations": { "**/vhosts/*.conf": "httpd-config" } }
```

The same language server works in other editors. See
[docs/editors.md](docs/editors.md).

## Install

**VS Code.** Search for "httpd Config Tools" in the Extensions view, or run:

```sh
code --install-extension taufiq-dev.httpd-config-tools
```

To build the `.vsix` file yourself, you need Node.js 24 and pnpm 11:

```sh
git clone https://github.com/taufiq-dev/httpd-config-tools
cd httpd-config-tools
pnpm install
pnpm package
code --install-extension httpd-config-tools-0.1.1.vsix
```

**Command line.** The extension does not hold the command-line tool, and there
is no npm package yet. Build it in a checkout and run the one file it makes.
It needs Node.js 22 or later.

```sh
pnpm install
pnpm build
node dist/cli.cjs lint /path/to/conf
```

## One minute on the command line

Below, `httpd-config-tools` stands for `node dist/cli.cjs`.

```sh
httpd-config-tools lint conf/httpd.conf
```

```text
conf/httpd.conf
  19:17  error    Require env is evaluated before SetEnv runs, so SITE_OPEN is still unset here. Set it with SetEnvIf instead, which runs early.  env-setenv-too-late
  22:17  warning  In <Directory> the server removes the directory path, slash included, before it tests the pattern, so "^/old\.html$" never matches. Write "^old\.html$".  rewrite-pattern-leading-slash-in-directory
  25:27  error    The "fcgi" scheme needs mod_proxy_fcgi, which this configuration does not load, so the server does not pass these requests on and sends the file itself, source code included. Load it with "LoadModule proxy_fcgi_module modules/mod_proxy_fcgi.so".  handler-module-not-loaded

2 errors and 1 warning in 1 of 1 file.
```

The exit code is 1, because there are errors. When `--fix` can repair some of
the findings, the last line also says how many. Here a person has to decide:
each repair changes what the server does.

<details>
<summary>The file that was checked, <code>conf/httpd.conf</code></summary>

```apache
ServerRoot "/usr/local/apache2"
Listen 80

LoadModule mpm_event_module modules/mod_mpm_event.so
LoadModule authz_core_module modules/mod_authz_core.so
LoadModule unixd_module modules/mod_unixd.so
LoadModule env_module modules/mod_env.so
LoadModule mime_module modules/mod_mime.so
LoadModule rewrite_module modules/mod_rewrite.so
LoadModule proxy_module modules/mod_proxy.so

ServerName www.example.com
DocumentRoot "/srv/www/site"

SetEnv SITE_OPEN 1

<Directory "/srv/www/site">
    AllowOverride None
    Require env SITE_OPEN

    RewriteEngine On
    RewriteRule ^/old\.html$ new.html [L]

    <FilesMatch "\.php$">
        SetHandler "proxy:fcgi://127.0.0.1:9000"
    </FilesMatch>
</Directory>
```

</details>

More commands:

```sh
httpd-config-tools lint conf/              # every Apache file below a folder
httpd-config-tools lint --fix conf/        # apply the safe fixes
httpd-config-tools format --check conf/    # list the files that are not formatted
httpd-config-tools format --write conf/    # format them
httpd-config-tools rules                   # list every rule
```

Reports can also be written as JSON, as GitHub annotations or as SARIF.
[docs/cli.md](docs/cli.md) has every option, the exit codes and examples for
CI.

## Settings

The tool works without settings. When it needs to know more about your
server, put a file named `httpd-config-tools.json` next to your
configuration, or above it. The editor and the command line both read it.

```json
{
  "rules": { "vhost-without-servername": "off" },
  "knownVariables": ["APP_ENV"],
  "staticModules": ["log_config_module"]
}
```

A rule can also be switched off in the file itself:

```apache
# httpd-lint: disable-next-line vhost-without-servername
<VirtualHost 192.0.2.10:80>
```

Every key and every editor setting is in
[docs/configuration.md](docs/configuration.md).

## Templates

A configuration template with `{{...}}` tags, as Handlebars and Mustache
write them, is checked and formatted as it is. The tool reads around the
tags and stays quiet about everything that depends on the text they will
become. See [docs/templates.md](docs/templates.md).

## What it does not do

- **It reads one file at a time.** `Include` lines are not followed. For a
  file that is only a part of a configuration, rules that need the whole
  picture stay quiet or speak one level lower.
- **It does not run the server.** It never starts or calls `httpd`, and it
  cannot know what your server was built with. `httpd -t` is still worth
  running.
- **It knows the modules that come with Apache httpd, and no others.** A
  directive of a module from outside the distribution is unknown to it. It
  treats such names gently: a directive it does not know is a warning or a
  note, because it may be real, and well-known outside names are left alone.
- **It does not report every line that httpd refuses.** Where it cannot be sure
  it stays quiet. See [Known limits](docs/rules.md#known-limits).

## How it stays correct

A checker that is wrong gets switched off. So the claims it makes are tested
against the server, not against the manual.

- **The parser** is tested on about 400 inputs that were given to a real
  httpd, each recorded with what the server answered.
- **Every rule** has examples it must report and examples it must leave
  alone. Each one was run through `httpd -t`.
- **A set of configurations that work**, among them the sample configuration
  that httpd ships, must pass without an error or a warning from any rule.

The recorded answers and the `httpd -t` runs come from httpd 2.4.67.

## Directive data

What the tool knows about directives, sections and modules is built from the
manual and the source of **Apache HTTP Server 2.4.72**. The file is built by
a script and never edited by hand. A few facts about earlier releases come
from a short list in the script; see [data/README.md](data/README.md).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md), and
[docs/how-it-works.md](docs/how-it-works.md) for the design on one page.

## License

The code is under the [MIT License](LICENSE).

The directive data in `data/` and the sample configuration files in
`test/corpus/httpd-2.4.72/` come from the Apache HTTP Server and are under
the Apache License 2.0. See [NOTICE](NOTICE).

This project is not affiliated with or endorsed by the Apache Software
Foundation. Apache and Apache HTTP Server are trademarks of the Apache
Software Foundation.
