<!--
The hand-written part of docs/rules.md. scripts/build-rule-docs.ts reads this
file and adds what the rules say about themselves.

- A line that starts with "# " starts a group. The groups and the rules are
  printed in the order they have here.
- A line that starts with "## " and a rule id starts the text for that rule:
  one or two short paragraphs on what the server does and why it matters.
- An optional mark on a line of its own picks an example by a piece of its
  text. Without a mark the first FLAG and the first OK snippet of the rule's
  fixture are shown.
    wrong: text    the FLAG snippet whose title or body holds this text
    right: text    the same for the OK snippet
    off: sentence  replaces the sentence on the comment that switches the
                   rule off, for a rule where a comment works differently
  A mark is written as an HTML comment, as in the entries below.

scripts/build-rule-docs.test.ts fails when a rule has no text here, when a
text has no rule, or when a mark fits no snippet.
-->

# Syntax and structure

## unclosed-section

The server reads a section up to its closing tag. When the file ends first, it
stops with an error and does not start. In a `.htaccess` file the same mistake
makes every request for that folder fail with a 500.

The usual cause is a closing tag that was deleted with the lines above it, or
an inner section that was closed while the outer one was forgotten.

## stray-closing-tag

A closing tag needs an open section of the same name. Without one the server
stops with an error. Most often a section was closed twice, or its opening tag
was removed and the closing tag stayed.

## mismatched-closing-tag

Sections are closed in the reverse order of opening, and the closing tag must
name the section that is open. `</Location>` after `<Directory>` stops the
server. Upper and lower case do not matter, the name does.

<!-- right: each tag closes its own section -->

## missing-closing-bracket

An opening tag with arguments must end in `>` on its own line, and a closing
tag must be exactly `</Name>`. Without the `>` the server refuses to start.

One case looks wrong and is fine: a tag that takes no argument, such as
`<RequireAll`, may lack its `>`. The server accepts it, and so does this rule.

## empty-section-name

The section name must follow the `<` at once. With a space in between, as in
`< Directory "/srv/www">`, the server finds no name and refuses to start.

## conditional-section-end

The server handles the body of `<IfModule>`, `<IfDefine>` and the other
conditional sections in one of two ways. When the test is true it reads the
lines as configuration. When the test is false it skips them and only looks
for the closing tag. The two ways do not agree on what a valid ending is.

So a file can start on one machine and fail on the next, where a module is
missing or a `-D` name is not given. A section that is never closed passes
only while its body is read. A closing tag in quotes, or with text after it,
passes only while the body is skipped. This rule reports an ending that works
in one of the two cases only.

## text-after-tag

The server reads an opening tag up to the last `>` on its line and drops the
rest without a message. In `<Directory "/srv/www"> Options None` the `Options`
part is never read. Text after a closing tag is dropped in the same way.

There is one place where it is not dropped. At the end of a conditional
section whose body the server reads, the closing tag must be alone on its
line. With text after it the server does not see the end of the section and
refuses to start.

## name-trailing-bracket

The server removes a `>` from the end of the first word of a line. So
`ServerAdmin> webmaster@example.com` works, by accident. The `>` is a slip,
often left over from editing a section tag, and the line no longer says what
the server does with it.

## unclosed-quote

A quote that is never closed runs to the end of the line. The server takes
everything after it as one argument, with no word about the quote. The
arguments that were meant to follow are now part of that one value.

A backslash before the last quote has the same effect, as in `"D:\www\"`: the
quote becomes part of the path.

## hash-not-a-comment

`#` starts a comment only as the first character of a line. After a directive
it is an ordinary word, and so is everything behind it.

What happens depends on the directive. One that counts its arguments finds too
many and stops the server. One that takes a list, such as `ServerAlias`, takes
the words of the comment as values. One that reads only its first word ignores
the rest, and the comment is harmless by luck.

<!-- wrong: the words of the comment become aliases -->

## comment-continuation

A backslash at the end of a line joins the next line to it. That holds for
comment lines too. A comment that ends in a backslash takes the directive
below it into the comment, and the server never reads that directive.

It happens with Windows paths in comments, and when the first line of a
continued directive is commented out and the rest is not.

## backslash-before-whitespace

Only a backslash right before the line end joins the next line. With a space
or a tab after it the backslash is plain text, and the next line is a
statement of its own. Most editors do not show the space.

The server then either stops at the next line, which is no directive, or
quietly takes the backslash as a value.

## no-break-space

For the server, a space is the space character, the tab and a few control
characters. A no-break space (U+00A0) looks the same on screen and is an
ordinary character to the server. Two words with one between them are read as
one word.

The character usually comes with text copied from a web page, a chat or a
document. Other space characters from outside ASCII, such as the wide space
U+3000, are reported too.

## byte-order-mark

Some editors write three bytes that cannot be seen, a byte-order mark, at the
start of a file. The server reads them as part of the first word of line 1,
does not know that word and refuses to start. When line 1 is a comment, it is
no longer one.

Most editors hide the mark, so the file looks fine. The command-line tool
reads the bytes of the file. In an editor the language server looks at the
file on disk, see [editors.md](editors.md#byte-order-mark).

<!-- off: A comment cannot switch this rule off, because no comment can stand before the first character of the file. -->

## ignored-line

When the first word of a line is an empty quoted string, `""` or `''`, the
server drops the whole line without a message. Whatever follows on that line
is never read.

## unknown-directive

The server knows a directive only when a loaded module provides it. For any
other first word it stops with `Invalid command ..., perhaps misspelled or
defined by a module not included in the server configuration`.

This tool knows the directives of the modules that come with Apache httpd. A
name that none of them has is most often a typing mistake, and the message
then names the closest match. It can also belong to a module from outside the
distribution. That is why this is a warning and not an error, why a name with
no close match is only a note, and why a name inside `<IfModule>` for a module
the tool does not know is left alone.

## section-directive-mixup

`Directory`, `VirtualHost` and the like exist only as sections, with angle
brackets and a closing tag. `ServerName` and the like exist only as plain
lines. Written the other way round, the name is unknown to the server and it
refuses to start.

## removed-directive

Some directives of older releases are gone. The server either keeps the name
only to refuse it with a message that says what to use instead (`Port`,
`FancyIndexing`), or does not know the name at all any more (`LockFile` and
other names of httpd 2.2). In both cases it does not start.

The names and the advice come from the server's own tables and from the
manual's page on upgrading.

## deprecated-directive

These directives still load. Some are old names that the server maps to a new
one (`MaxClients` is `MaxRequestWorkers`). Others no longer do anything and
only print a warning at start (`NameVirtualHost`, `DefaultType`).

Nothing breaks today. The note is there so that the line can be cleaned up
before a later release drops the name.

## directive-not-allowed-here

Every directive has a list of places where it may stand: the server
configuration, `<VirtualHost>`, `<Directory>` and its relatives, `.htaccess`.
In any other place the server stops with `... not allowed here`. In a
`.htaccess` file it answers every request for that folder with a 500.

The lists come from the server's command tables, and from the extra checks
some directives make themselves: `Alias` and `ProxyPass` take one argument
fewer inside `<Location>`, and `RewriteBase` needs a section with a path.

At the top of a file that is only a part of a configuration the tool cannot
know where the file is included, so it stays quiet there.

## else-without-if

`<Else>` and `<ElseIf>` continue the `<If>` or `<ElseIf>` right before them in
the same section. Without one, or after an `<Else>` that already ended the
chain, the server refuses to start.

## wrong-argument-count

Each directive takes a fixed number of arguments, or a range. With too few or
too many the server does not start.

A common cause is a value with a space that is not in quotes: the server
splits it into two arguments.

## invalid-keyword

Many directives take only certain words. A switch takes `On` or `Off`, in any
letter case, and nothing else: `yes`, `true` and `1` are refused, and the server
does not start. Others have a list of their own, such as the options of
`RewriteOptions`, or a fixed form, such as the times of `RequestReadTimeout`.

## ignored-arguments

Some directives read fewer words than the line has and ignore the rest
without a message. A directive that takes `On` or `Off` reads its first word
only. A directive that takes no argument reads none. A list ends at an empty
`""`. `RewriteRule` and `RewriteCond` read three words.

The extra words are not an error for the server, but they show that the
writer expected something the line does not do.

## section-arguments

Section tags take a fixed number of arguments, like directives. `<Directory>`
without a path, a path with a space and no quotes, an `<If>` expression
without quotes, or an argument for `<Else>` all stop the server.

Two forms load and do the wrong thing. `<IfModule>` tests its first word only
and ignores the others. A `!` inside the quotes, as in `<IfModule
"!mod_x.c">`, is part of the name and not a "not", so the section is always
skipped.

## undefined-config-variable

`${NAME}` is replaced while the file is read, by the value of a `Define NAME
value` line above it or of a variable in the environment the server starts
with. When there is none, the server prints the warning AH00111, keeps
the text `${NAME}` in the value and goes on.

The line then holds a path or a name with `${...}` in it. The server may start
and serve the wrong thing, or stop with a message about the value and not
about the variable. Names that are defined outside the file go into the
`knownDefines` setting. Names the start-up environment usually has, such as
`HOME` and those that start with `APACHE_`, are not reported.

## not-apache-config

This is not a check of the configuration. It keeps the other checks away from
a file that is something else: a JSON file, an nginx or HAProxy
configuration, a shell script. Without it such a file would get one "unknown
directive" finding for each line.

The file is reported when it has no section the tool knows, at least eight
statements, and at most one in four of them looks like a line of Apache
configuration. A template and a small file are never judged. When this rule
reports, it is the only finding for the file.

<!-- right: directive names in lower case -->
<!-- off: A `# httpd-lint: disable not-apache-config` comment anywhere in the file switches it off for that file. -->

# Modules

## loadmodule-refused

`LoadModule` takes the identifier of a module and the file that holds it. The
server looks the identifier up in the file, letter for letter. When it is not
there, the server stops with `Can't locate API module structure`. The
identifier is `alias_module`, not `alias`, `mod_alias` or `mod_alias.c`. The
tool knows the files of the modules that come with the server, such as
`mod_alias.so`, and says nothing about others.

A server runs with one MPM: prefork, worker or event. With two of them loaded
it stops with `AH00534: More than one MPM loaded`. Two lines in `<IfDefine>`
sections may be a choice of one, so they are only reported when both are
certainly read.

## module-not-loaded

A directive exists only while its module is loaded. Without the module the
server stops with `Invalid command`. The same goes for the providers of
`Require`: `Require ip` needs mod_authz_host, `Require valid-user` needs
mod_authz_user. It goes for the names in `AuthBasicProvider`, such as `file`,
and for the filters in `AddOutputFilterByType` too.

The tool reports this only when the file shows the module list: it is the
complete configuration, it has `LoadModule` lines, and `assumeModulesLoaded`
is off. A directive
inside `<IfModule>` for its module is fine. So is a directive that stands
above its `LoadModule` line, because the server loads modules while it reads
the file and runs the other directives afterwards.

<!-- right: directive before its LoadModule -->

## ifmodule-unknown-name

`<IfModule>` knows a module by two names only: its identifier
(`headers_module`) and the name of its source file (`mod_headers.c`). The
comparison is exact. `mod_headers`, `mod_headers.so` and `MOD_HEADERS.C` match
nothing, so the test is false and the server skips the section without a
message, also when the module is loaded.

Everything in the section is then missing from the running server: the headers,
the rewrite rules, the TLS settings.

<!-- right: negation of a valid name -->

## ifmodule-before-loadmodule

The server decides an `<IfModule>` test at the moment it reads the tag, with
the modules loaded so far. A section that stands above the `LoadModule` line of
its module is skipped. A negated section, `<IfModule !x>`, is read although the
module is loaded a few lines later.

## filter-module-not-loaded

A filter name is only looked up when a request is served. `httpd -t` accepts
`SetOutputFilter DEFLATE` without mod_deflate. Then, on every request, the
server logs `AH00082: an unknown filter was not added` and sends the response
without the filter: not compressed, not parsed, not rewritten.

## handler-module-not-loaded

A handler name is looked up when a request is served, like a filter name.
When the module that provides `server-status`, `cgi-script` or another
built-in handler is not loaded, nothing takes the request and the server
handles it as a request for a plain file.

One case is dangerous. `SetHandler "proxy:fcgi://..."` with mod_proxy loaded
and mod_proxy_fcgi missing does not fail. The server sends the file itself.
For a `.php` file that is the source code. This case is reported as an error.

`ScriptAlias` needs mod_cgi or mod_cgid in the same way. Without them the server
sends the source of the scripts. The ready-made `ScriptAlias` line of a fresh
installation is left alone.

<!-- wrong: without mod_proxy_fcgi the .php files are served as plain text -->

## proxy-scheme-module-not-loaded

mod_proxy only hands requests on. Each scheme needs its own module: `http`
and `https` need mod_proxy_http, `fcgi` needs mod_proxy_fcgi, `ajp` needs
mod_proxy_ajp, and so on. `httpd -t` does not check this. At request time the
server answers 500 and logs `AH01144: No protocol handler was valid for the
URL`.

A `RewriteRule` with the `[P]` flag needs mod_proxy itself. Without it the
answer is 403.

# Virtual hosts and listeners

## vhost-without-servername

A `<VirtualHost *:80>` without `ServerName` takes the name of the main server.
Two such hosts on one address then have the same name, and the second can
never be chosen by it. `httpd -t` and `httpd -S` say nothing.

The first host of an address answers whatever no other host does. It needs no
name, and the rule leaves it alone unless it has a `ServerAlias`.

A host on a fixed IP address is named in another way: the server looks the
address up in DNS when it starts. The start then depends on DNS, and when the
lookup fails the server prints AH00549 and gives the host a made-up name.

<!-- right: names and addresses in lower case and in quotes -->

## vhost-duplicate-servername

Among the virtual hosts of one address and port, the server picks the first
whose `ServerName` or `ServerAlias` matches the `Host` header. A later host
with the same name is never chosen for it. Two `ServerName` lines in one host
are a related slip: the last one replaces the first.

The same name on another port or address is fine. That is the usual pair for
http and https.

## vhost-port-not-listened

A virtual host only says which requests it takes. The `Listen` lines decide
which ports the server opens. A host for a port that no `Listen` line opens
loads without a message and never gets a request.

The rule needs to see the `Listen` lines, so it is quiet for a file that is
only a part of a configuration.

## vhost-wildcard-port-mix

For each connection the server first picks the hosts whose address fits best,
and only then compares names among those. An exact address beats `*:80`, and
`*:80` beats `*`. So when hosts for one port are written in different forms,
the more specific form takes every request and the others get none, whatever
their `ServerName` says.

## listen-overlap

Two `Listen` lines for the same address and port cannot both open the socket.
When the two are written alike, `httpd -t` already fails with `Cannot define
multiple Listeners on the same IP:port`. A bare port and `*:port` count as
alike.

When they are written differently, as in `Listen 8080` and `Listen
127.0.0.1:8080`, or `localhost` and `127.0.0.1`, the check passes. The server
may then fail when it starts, with `Address already in use`. Those pairs are
reported as a warning.

# TLS

## ssl-engine-without-certificate

`httpd -t` does not start mod_ssl, so it accepts `SSLEngine on` without a
certificate. The real start then stops with `AH02572: Failed to configure at
least one certificate and key`.

A certificate at server level counts for every virtual host. A key
without a certificate does not.

## ssl-without-engine

A virtual host with a certificate, or on port 443, that nothing switches TLS
on for speaks plain HTTP on that port. Browsers that connect with https fail
the handshake.

TLS is on with `SSLEngine on` in the host or the main server. It also comes
on without that line when a certificate applies and the host's protocol is
https: through `Protocol https`, or through a `Listen` line with the same
address and port that says `https` or uses port 443. With a wildcard `Listen`
the outcome depends on the system, and the rule then only leaves a note.

## proxy-https-without-sslproxyengine

Proxying to an `https://` or `wss://` backend needs `SSLProxyEngine on`.
Without it `httpd -t` passes, and every request for that backend fails with a
500 and `AH01961: failed to enable ssl support` in the log.

The line may stand in the virtual host, in the main server for all hosts, or
in a `<Proxy>` section. `https` in a `Redirect` or in `ProxyPassReverse` needs
nothing.

# Rewrite

## rewrite-without-engine

`RewriteRule` and `RewriteCond` lines do nothing until `RewriteEngine On`
applies to the place they stand in. The server ignores them without a message.

The nearest `RewriteEngine` line counts: the one in the same section, then
the sections around it, then the virtual host, then the main server. In a
`.htaccess` file or a part of a configuration the switch may be in a file the
tool does not see, so the finding is only a note there.

## rewrite-cond-without-rule

A `RewriteCond` belongs to the next `RewriteRule` in the same section. When
none follows there, the server drops the condition. A rule in another section
does not count.

## rewrite-pattern-leading-slash-in-directory

In `<Directory>` and in a `.htaccess` file the server cuts the path of the
directory, with its last slash, off the front before it tests the pattern.
What is left never starts with `/`. A pattern that starts with `^/` cannot
match, and the rule is dead.

The URL of the directory goes away with its path. With
`Alias /app /srv/www/app`, a request for `/app/old` is tested in
`<Directory /srv/www/app>` as `old`. So `^/app/old` does not match there, and
`^app/old` does not either: write `^old`. The same holds for a folder below
the `DocumentRoot`. When the file shows that a pattern starts with that URL,
the message names the part, and there is no fix to apply.

When the file does not settle which URL leads to the directory, or leads the
URL of the pattern to another folder, the message does not name a part.
It says to match the file path below the directory, and to leave out the URL
of the directory.

This is a common mistake when rules are moved from a virtual host into a
`.htaccess` file. In the folder of the `DocumentRoot`, `^/?` works in both
places.

## rewrite-pattern-no-leading-slash-at-server-level

At server level and in a virtual host the pattern is tested against the URL
path, which always starts with `/`. A pattern that starts with `^` and a
letter cannot match.

This is the mistake of the rule above in the other direction: rules moved from
a `.htaccess` file into the server configuration.

## rewrite-invalid-flags

The third argument of `RewriteRule` and `RewriteCond` is a list of flags in
square brackets, with commas and no spaces between them. When a bracket is
missing, or a flag is not one the directive has, the server refuses to start.
In a `.htaccess` file every request for that folder fails with a 500.

A space is the usual cause. An argument ends at a space, so the server reads
`[R=301, L]` as `[R=301,` and finds no closing bracket. Another cause is a
flag of the other directive: `OR` belongs to `RewriteCond`, `L` to
`RewriteRule`.

## rewrite-invalid-pattern

The server compiles every pattern when it reads the line. A group or a list of
characters that is never closed, a `)` too many, or a `*` with nothing before
it to repeat cannot be compiled, and the server refuses to start. In a
`.htaccess` file every request for that folder fails with a 500.

A pattern is a regular expression and not a file name with wildcards. `*.php`
is refused, `\.php$` is what was meant.

## rewrite-request-filename-at-server-level

At server level the rewrite rules run before the server has mapped the URL to
a file. `%{REQUEST_FILENAME}` still holds the URL path there. A test such as
`!-f` on it is true for every request, because no file has that name.

The usual victim is the front-controller rules ("send everything that is not
a file to index.php") pasted from a `.htaccess` file into a virtual host:
they then send every request to the script, images and style sheets included.

<!-- right: %{DOCUMENT_ROOT}%{REQUEST_URI} -->

## rewrite-rules-dropped-by-nested-section

mod_rewrite does not merge the rules of a directory with those of the
directory above it. As soon as a `<Directory>` or `.htaccess` has one
mod_rewrite line of its own, even a lone `RewriteEngine On`, the rules of the
parent directory no longer run below it.

`RewriteOptions Inherit` in the child, or `InheritDown` in the parent, brings
them back.

## rewrite-vhost-rules-not-inherited

Rewrite rules written at server level, outside every `<VirtualHost>`, run
only for requests the main server handles itself. A virtual host does not
take them over unless it says `RewriteOptions Inherit`, or the main server
says `RewriteOptions InheritDown`.

On a server where every request goes to a virtual host, such rules never run.

## rewrite-unknown-variable

mod_rewrite has a fixed list of `%{NAME}` variables. Any other name gives an
empty string, and `httpd -t` accepts it. An environment variable is read with
`%{ENV:NAME}` and a request header with `%{HTTP:Name}`.

A common case is `%{UNIQUE_ID}`, which is an environment variable and not a
mod_rewrite variable.

## rewrite-redirect-double-slash

At server level the text a pattern captures from the start of the path begins
with `/`. A target such as `https://www.example.com/$1` then gets two slashes:
`https://www.example.com//page`.

## rewrite-in-non-directory-section

Inside `<Location>`, `<Files>` and `<If>` a `RewriteRule` runs as a
per-directory rule, but no directory path is cut off. The pattern is tested
against the whole file path, such as `/srv/www/site/index.html`, and not
against the URL. Patterns written for URLs do not match. The manual calls
rules in these sections unsupported.

A rule that does the same for every path, such as `RewriteRule ^ - [R=204,L]`,
works there and is not reported.

## rewrite-without-followsymlinks

Per-directory rewriting needs `Options FollowSymLinks` or
`SymLinksIfOwnerMatch` for the directory. When both are off, the server
answers every request below that directory with 403, also requests no rule
matches, and logs AH00670.

The default has `FollowSymLinks` on. It is lost through an `Options` line
without `+` or `-`, such as `Options Indexes` or `Options None`, which
replaces the whole set. A lone `RewriteEngine On` in the directory, or rules
in a directory above it, are enough to trigger the 403.

<!-- right: default Options -->

# Environment variables and request phases

## env-read-never-set

A variable that nothing sets is empty wherever it is read. `Header` prints
the text `(null)` for `%{NAME}e`. A log line shows `-`. An `env=NAME`
condition is never true, and `Require env NAME` never lets anyone in.

The tool knows the variables the server sets by itself. Variables that
another file, the application or a module from outside the distribution sets
go into the `knownVariables` or `knownVariablePrefixes` setting. In a file
that is only a part of a configuration the finding is a note, because another
file may set the variable.

## env-read-out-of-scope

Here the variable is set, but only for other requests than the ones the
reading line sees: in another virtual host, or in a `<Directory>` that does
not hold the directory of the reader. For the requests that reach the reader
the variable is as empty as one that is never set.

## env-cgi-variable-not-set

`REMOTE_ADDR`, `REQUEST_URI`, `HTTP_HOST` and the other CGI variables are put
into the environment only for requests that a CGI script or a server-side
include handles. For a static file or a proxied request `%{REMOTE_ADDR}e` in a
`Header` line prints `(null)`, and in a log format it prints `-`.

The same values are always there as expression variables: write
`"expr=%{REMOTE_ADDR}"`.

## env-rewrite-redirect-prefix

When a per-directory `RewriteRule` rewrites to another path, the server
starts the request again from the top. Every variable set so far is renamed
on the way: `SPA` becomes `REDIRECT_SPA`. A later line that reads `SPA` finds
it unset.

A rule with the target `-` does not rewrite, so its variables keep their
names. Rules at server level are not affected.

## env-setenv-too-late

A request passes through fixed steps, and each directive runs at one of them.
`SetEnv` and `PassEnv` run late: after access control, after `<If>` conditions
and after the rewrite rules. A `Require env`, an `<If>`, a `RewriteCond` or a
`SetEnvIf` that reads such a variable always finds it unset, even when both
lines stand next to each other.

With `Require env` the result is a 403 for everyone. `SetEnvIf` runs early and
is the way to set a variable for these readers. `Header` and the log run late
enough to see `SetEnv`.

## env-unique-id-at-server-level

mod_unique_id and a server-level `SetEnvIf` act at the same step, so they run
in the order of their `LoadModule` lines. When mod_setenvif is loaded first,
`UNIQUE_ID` is still empty when `SetEnvIf` reads it, and every request gets
the same empty value.

Inside `<Directory>` or `<Location>` the `SetEnvIf` runs later and sees the
id. So does mod_rewrite.

## env-ssl-variable-too-late

mod_ssl puts `HTTPS` and the `SSL_` variables into the environment late in
the request. Access control, `<If>` conditions, `SetEnvIf` and `RewriteCond
%{ENV:HTTPS}` run before that and always read an empty value, with or without
TLS.

`%{HTTPS}` without `ENV:` is another thing: a variable of mod_rewrite and of
expressions that asks mod_ssl directly, and it works everywhere.

## env-directory-setenvif-too-late

A `SetEnvIf` inside `<Directory>` runs when the server has found the
directory. `<If>` conditions and server-level rewrite rules are evaluated
before that. They read the variable while it is still unset.

A `SetEnvIf` at server level runs first of all and is seen by both.

## setenvif-expr-attribute

`SetEnvIf` and `SetEnvIfExpr` are two directives. In `SetEnvIf Expr "..."
VAR`, the word `Expr` is the name of a request header, and the text after it
is a regular expression for that header's value. No expression is evaluated.

Browsers send no `Expr` header, so the variable is never set. A client that
does send one decides the outcome.

## setenvif-server-variable-attribute

The first argument of `SetEnvIf` is the name of a request header, or one of
six special names such as `Remote_Addr` and `Request_URI`. `HTTP_USER_AGENT`,
`QUERY_STRING` or `HTTPS` are none of these. The server looks for a request
header with that name first, and a client can send one to decide the test.

Write the header name (`User-Agent`), or test the server variable with
`SetEnvIfExpr`.

## setenvif-attribute-not-a-name

When the first argument of `SetEnvIf` holds a character that cannot be in a
header name, the server takes it as a regular expression over the names of
all request headers. `%{HTTP_HOST}` or `X Forwarded For` match no header
name, so the line never applies.

## setenvif-value-not-expanded

The value in `VAR=value` is stored as it is written. `SetEnv` replaces
nothing in it, and the `SetEnvIf` family replaces only `$0` to `$9`. A
`%{...}` or a function call such as `md5(...)` ends up in the variable as
literal text.

To compute a value, do it in the test of `SetEnvIfExpr` and capture the
result with a group: `SetEnvIfExpr "md5(...) =~ /(.+)/" VAR=$1`.

## setenvif-quoted-value-split

Quotes group words only when they start an argument. In `REALM="Admin area"`
they start in the middle, so the server splits at the space. `REALM` gets the
value `"Admin`, quote included, and a second variable named `area"` is set.

Put the quotes around the whole argument: `"REALM=Admin area"`.

## setenvif-env-chain-spoofable

`SetEnvIf NAME ...` looks for a request header called `NAME` first, and for a
variable of that name only when there is no such header. A test on a variable
that an earlier `SetEnvIf` set can therefore be decided by the client, with a
header of the same name.

This matters when the result guards access. `SetEnvIfExpr "reqenv('NAME') =~
/.../"` reads the variable only.

## setenvifexpr-backref-without-match

`$1` in a `SetEnvIfExpr` value is filled by a `=~` match with a group in
brackets. Without such a match the value is undefined. The server may store an
empty string, reuse what an earlier line captured, or answer every request
with a 500 and AH01505. Which of these happens can change from one start to
the next.

# Headers and Content-Security-Policy

## header-early-env

A `Header` or `RequestHeader` line with `early` runs before everything else
in the request. No environment variable is set at that moment, so `%{NAME}e`
prints `(null)`.

## header-early-in-section

`early` headers are handled before the server knows which directory or
location the request belongs to. Only lines at server level and directly in a
`<VirtualHost>` are looked at. Inside `<Directory>`, `<Location>`, `<If>` or a
`.htaccess` file a line with `early` loads and never runs.

## header-set-and-always-duplicate

mod_headers keeps the headers of `Header set` apart from those of
`Header always set`, and a normal response gets both. A header
that is set in both forms goes out twice.

For most headers that is untidy. For `Content-Security-Policy` the browser
enforces both copies, and with two different nonces nothing is allowed.

## header-table-mismatch

The server keeps the headers set with `always` apart from those set without
it. `Header unset X` and `Header edit X` see only the headers of their own
kind. When the header was set with the other form, the line finds nothing to
change and the header stays.

## header-security-onsuccess-only

Without `always`, a header is added to the responses that a handler produced.
The pages the server makes itself do not get it: a 404 or 403 page, and the
redirect from http to https. For `Strict-Transport-Security`,
`X-Frame-Options` and similar headers these are responses that should carry
them too.

A policy with a nonce for each request is left alone, because a redirect has
no page to protect.

## csp-nonce-static

A nonce allows the scripts that carry it. It protects only when an attacker
cannot know it, so it must be new and random for each response. A nonce
written into the configuration is the same for every visitor, and anyone who
has seen one page can use it.

For scripts that never change, a hash (`'sha256-...'`) does the job without a
nonce.

## csp-nonce-unset-variable

When the variable behind `'nonce-%{NAME}e'` is unset, the policy sent to the
browser reads `'nonce-(null)'`. No script in the page carries that nonce, so
the browser blocks them all.

The variable can be missing for each of the reasons the environment rules
cover: nothing sets it, it is set somewhere else, or it is set too late.

## csp-unsafe-inline-with-nonce

Browsers that know nonces ignore `'unsafe-inline'` in a directive that also
has a nonce or a hash. Inline code without the nonce is blocked, although the
policy seems to allow it. The pair is sometimes written on purpose, for very
old browsers, so this is only a note.

<!-- right: "script-src 'self' 'unsafe-inline'" -->

## csp-nonce-predictable

`UNIQUE_ID` is built to be different for each request, not to be secret. It
is made of the time in seconds, ten bytes that a server process picks once
when it starts, a counter and the number of the connection. Most of it stays
the same from one request to the next, so a person who has seen one value can
guess others. A hash of it adds nothing secret. A nonce should come from a
random source, usually the application.

<!-- right: supplied by the application -->

## csp-nonce-not-in-page

A nonce works only when the same value is in the header and in the `<script
nonce="...">` tags of the page. The server can put a variable into a static
page with a server-side include only. `Substitute` does not fill in
variables.

When nothing in the configuration can carry the value into the page (no
include filter, no backend or script that receives it), the nonce in the page
cannot match and the browser blocks the scripts.

# Access control

## limit-leaves-methods-open

Rules inside `<Limit GET POST>` apply to the listed methods only. A request
with any other method (`PUT`, `DELETE`, a made-up one) is not checked by
them. What looks like "require a login" is "require a login for GET and
POST".

`<LimitExcept>` is the safe form: it covers every method that is not listed.

<!-- right: in the same section covers the other methods -->

## limit-method-spelling

Method names are compared exactly. `<Limit get>` defines a new method called
`get` and leaves `GET` alone. A comma list is the same kind of slip: `<Limit
GET,POST>` names one method, `GET,POST`. In both cases nothing is limited,
and `httpd -t` passes.

## access-compat-mixed-with-require

`Order`, `Allow` and `Deny` are the access rules of httpd 2.2, kept alive by
mod_access_compat. `Require` is the 2.4 way. When both apply to a request,
the server checks them separately and the request must pass both, which is
rarely what the mix was meant to do.

`Satisfy Any` turns that around: passing the old rules is then enough, and
the `Require` lines are not looked at.

## require-all-granted-with-others

Several `Require` lines in one section are alternatives: one match is enough.
`Require all granted` always matches. Next to it, `Require ip ...` or
`Require valid-user` decide nothing, and everyone gets in.

Put the lines in `<RequireAll>` when all of them must hold.

## require-user-without-authtype

`Require valid-user`, `Require user` and `Require group` need to know who the
visitor is, and that needs `AuthType` with its settings. Without them the
server does not ask for a password. It answers 500 and logs `AH00027: No
authentication done but request not allowed without authentication`.

## allowoverride-in-regex-section

`AllowOverride` is read only in a plain `<Directory>` section. In
`<DirectoryMatch>` and `<Directory ~ ...>` the server accepts the line and
ignores it. The `.htaccess` files there keep the rights they had.

## allowoverride-unset

When no `AllowOverride` line applies to a served directory, the server reads
the `.htaccess` files there on each request. What it finds is not allowed to
set anything, so any directive in such a file gives a 500.

`AllowOverride None` in `<Directory "/">` tells the server not to look. That
is faster and safer. This rule needs the whole configuration.

# Paths and proxying

## section-path-not-absolute

A `<Directory>` path that does not start with `/` is not looked up under
`ServerRoot` or `DocumentRoot`. The server joins it to its working
directory. For a server that runs in the background that is `/`, so the
section covers nothing that was meant. A `<Location>` path without a leading `/`
matches no URL at all. `httpd -t` accepts both.

<!-- right: a wildcard path that starts with / -->

## files-section-with-slash

`<Files>` and `<FilesMatch>` see the last part of the path only, the file
name. An argument with a folder in it, such as `<Files
"/srv/www/site/config.php">`, never matches, and the rules inside protect
nothing.

## redirect-trailing-slash-mismatch

`Redirect` cuts the first path off the request and glues the rest to the
target as it is. When only one of the two ends in `/`, the join goes wrong.
`Redirect / https://www.example.com` sends `/foo` to
`https://www.example.comfoo`.

## alias-trailing-slash-mismatch

`Alias` swaps the URL path for the file path and keeps the rest. With `Alias
"/static/" "/srv/www/static"`, a request for `/static/x` is looked up as
`/srv/www/staticx`, and the answer is 404. The other way round, a slash on the
file path only, works.

## proxypass-trailing-slash-mismatch

`ProxyPass` swaps the path for the backend URL and keeps the rest, like
`Alias`. A slash on one side only gives the backend `/api//x` or `/apix`.

## proxypass-shadowed

`ProxyPass` lines are tried in the order they are written, and the first
match wins. A line for `/api/` after a line for `/` is never used. The same
goes for an exclusion (`ProxyPass /static !`) that comes too late.

The lines of the main server are tried before those of a virtual host.

# The rest

## invalid-options

The server reads the words of an `Options` line one after the other and
refuses the configuration at the first word it does not take. In a
`.htaccess` file such a line makes every request for that folder fail with
a 500.

Four things are refused:

- words with a `+` or `-` beside words without one, as in `Options -Indexes
  FollowSymLinks`. Words with a sign change what the place inherits, words
  without one replace it, and the server takes one form for a line;
- a word that is no option, which is most often a slip in the spelling;
- commas between the words, which make one long word that is no option;
- `None` or `All` after another word, or with a sign.

One mix is taken: after `All` or `None` as the first word, words with a sign
may follow, as in `Options All -Indexes`.

## invalid-value

Some directives take only certain words, and the server checks them when it
reads the line. It refuses to start at `Require all deny`, at
`SSLVerifyClient required` and at an address such as `10.0.0.256`. In a
`.htaccess` file every request for that folder fails with a 500.

The rule looks at access lines (`Require`, `Order`, `Allow`, `Deny`,
`Satisfy`), at the action of a `Header` line, at TLS settings, at `Redirect`
and `ErrorDocument`, and at the backend and the parameters of proxy lines. It
also looks at:

- the ports in `Listen` and `<VirtualHost>`;
- the comparison in `<IfVersion>`;
- the fields of log, error log and `Header` formats;
- expiry times, and numbers that have a limit;
- the addresses of mod_remoteip and the path of `VirtualDocumentRoot`.

A word that a variable or a template tag fills in is left alone.

## invalid-expression

`<If>`, `SetEnvIfExpr`, `Require expr`, `RewriteCond expr` and `expr=` in a
`Header` or `CustomLog` line hold an expression, a small language of its own.
The server reads it when it reads the line. A mistake in it, or the name of a
variable that does not exist, and the server refuses to start. In a `.htaccess`
file every request for that folder fails with a 500.

Four things are easy to get wrong. Text needs quotes inside the expression, so
it is `%{HTTP_HOST} == 'example.com'`. A value alone is no test: write
`-n %{HTTP_COOKIE}` to ask whether there is one. A regular expression stands
between slashes and ends at the next one, also after a backslash, so a pattern
with a slash needs another mark, as in `m#^/app/#`. And only a few request
headers have a variable, such as `HTTP_HOST`; every other one is
`%{HTTP:Name}`.

## includes-filter-without-options

Server-side includes need two things: the INCLUDES filter and `Options
Includes` or `IncludesNOEXEC` for the directory. With the filter alone the
server logs AH01374 on every request, takes the filter out and sends the page
with its `<!--#...-->` tags unparsed.

`Options` lines without `+` or `-` replace the set of the directory above, so
the option is easy to lose on the way down.

## customlog-undefined-nickname

The second argument of `CustomLog` is a format string or the nickname of a
`LogFormat` line. When no `LogFormat` defines the nickname, the server takes
the word as the format. Every line of the log is then that one word.

In a file that is only a part of a configuration the finding is a note at
most, because the nicknames are usually defined in the main file.

## errordocument-text-looks-like-path

The argument of `ErrorDocument` is a URL, a path that starts with `/`, or a
message. Anything else is a message. `ErrorDocument 404 notfound.html` sends
the visitor the text "notfound.html".

## expires-without-active

`ExpiresDefault` and `ExpiresByType` only describe what mod_expires would do.
Without `ExpiresActive On` for the same place it adds no `Expires` and no
`Cache-Control` header.

## substitute-without-filter

A `Substitute` line is a rule for the SUBSTITUTE output filter. The filter
runs only where `AddOutputFilterByType SUBSTITUTE ...` or `SetOutputFilter
SUBSTITUTE` switches it on. Without that, nothing is replaced.

## substitute-variable-not-expanded

`Substitute` replaces text with text. It does not fill in `%{NAME}e` or any
other variable, so that text lands in the page as it is.

To print a variable in a page, use a server-side include: `<!--#echo
var="NAME" -->`.

## unused-disable-comment

A `# httpd-lint: disable` or `disable-next-line` comment is written for one
finding. When the line is repaired or removed later, the comment stays. From
then on it silences nothing, and it hides the next real finding on the lines
it covers. A slip in the rule id does the same from the first day: the
comment silences nothing, and the finding it was written for is still shown.

The rule is quiet until you ask for it, because what a comment silences
depends on the settings a file is checked with. Set `reportUnusedDisable` in
the settings, or give `lint` the option `--report-unused-disable`.

A comment that names several rules is reported when one of them reports
nothing, and the message names that rule. Two kinds of comment are not
judged: one about a rule that the settings switch off, because that rule did
not run, and an `enable` comment, which silences nothing by design. The
examples below were checked with every rule at work.

<!-- off: A comment does not switch this rule off. -->
