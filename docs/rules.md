# Rules

<!-- This file is written by scripts/build-rule-docs.ts. Do not edit it by hand: change the rule, its fixture or scripts/rule-docs/explanations.md and run the script again. -->

The checker has 103 rules. Every finding names its rule, and this page says for each one what the server does, why it matters and how to switch the rule off.

## How to read an entry

- **Default severity** is how serious a finding usually is. `error`: the server refuses the configuration, or the line certainly cannot do what it was written for. `warning`: very likely a mistake. `information`: allowed and sometimes meant, but worth a look. A rule can report a single case lower or higher than its default, for example lower in a file that is only a part of a configuration.
- **Fix** says whether the rule offered a repair on its own examples, and of which kind. A `safe` fix is offered when there is one way only to read what was written. It repairs a line that the server refuses or ignores, or it changes nothing the server does. A `manual` fix is one of several reasonable repairs, or the server does something else after it, so a person has to decide. `lint --fix` applies safe fixes only. An editor offers both kinds.
- **Wrong** and **Right** are taken from the examples the rule is tested with. Unless a note says otherwise, an example was checked as the complete configuration of a server that has every module loaded.
- **Reported** is what the rule says about the wrong example, word for word.

## Switching a rule off

In the settings, for every file. This is the `rules` key of `httpd-config-tools.json` and the `httpdConfig.rules` setting of the editor. See [configuration.md](configuration.md).

```json
{
  "rules": {
    "vhost-without-servername": "off",
    "undefined-config-variable": "error"
  }
}
```

A severity in place of `"off"` keeps the rule and reports all of its findings with that severity. On the command line the same is `--rule vhost-without-servername=off`.

In the file, with a comment on a line of its own:

```apache
# httpd-lint: disable-next-line vhost-without-servername
<VirtualHost 192.0.2.10:80>
</VirtualHost>

# httpd-lint: disable rewrite-in-non-directory-section env-read-never-set
# ... the two rules are off from here on ...
# httpd-lint: enable rewrite-in-non-directory-section env-read-never-set
```

| Comment                                 | What it does                                   |
| --------------------------------------- | ---------------------------------------------- |
| `# httpd-lint: disable-next-line <ids>` | Switches the rules off for the next statement. |
| `# httpd-lint: disable <ids>`           | Switches the rules off from this line on.      |
| `# httpd-lint: enable <ids>`            | Switches the rules on again from this line on. |

- `<ids>` is one rule id or several, with spaces or commas between them. With no id, every rule is meant.
- `disable-next-line` covers the next statement: the next directive or section tag, with every line that a backslash joins to it. In a template a line of tags is a statement too.
- Blank lines and other comments may stand between a `disable-next-line` comment and its statement. So two such comments, one above the other, both hold for the statement below them.
- Of a section, `disable-next-line` covers the opening tag only, not the lines inside.
- `disable` and `enable` hold from their own line to the end of the file, or to the next comment that says otherwise.
- The later comment wins. `enable` with no id switches every rule back on. `enable` with an id switches that rule back on, also after a `disable` with no id.
- Only a comment on a line of its own counts. Apache has no comments at the end of a line, so the same words after a directive switch nothing off.
- A finding is switched off when the line it starts on is covered.

## Known limits

A wrong alarm is worse than a miss, so the checker stays quiet when it cannot be sure. These mistakes are not reported:

- **A name that is like no known one.** The name of a provider, a cache, an HTTP method or a log field may come from a module that is not part of Apache httpd. The checker reports a slip in a known name, and at most warns about others.
- **A value that depends on the machine.** Whether a host name in `Listen` can be looked up, whether a file is there and whether a Windows path is right shows only on the server.
- **Rare spellings of a value.** Some odd forms of IPv6 addresses, some empty `""` arguments, very large numbers and a bad pattern in `<IfVersion ~>` are refused by the server and not reported here.
- **Words that look like placeholders.** `Listen PORT` and `Listen @PORT@` are taken for text that is filled in later. So are `@NAME@`, `__NAME__` and `%NAME%` where a word of a fixed list belongs, as in `KeepAlive @KEEPALIVE@`. Any other wrong word there is reported.
- **The MPM.** A second MPM in an `<IfDefine>` section is not reported, because it is often a choice of one. A configuration that loads no MPM is not reported either, because the MPM can be built into the server.
- **`ScriptAlias` without a CGI module at the top level.** The server then sends the source of the scripts. A fresh installation has such a line too, so the checker speaks up only when an `Options` line names `ExecCGI`, or inside a virtual host. `Options All` switches `ExecCGI` on too, but it does not show that scripts are wanted, so it does not count.
- **Files with another name.** A folder search on the command line does not say which `*.conf` files it passed over. See [the names it takes](cli.md#paths-files-folders-and-patterns).

`httpd -t` on the server finds most of these. Run it before a restart.

## All rules

| Rule                                                                                                  | Severity    | Fix                                   | What it finds                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------- | ----------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [access-compat-mixed-with-require](#access-compat-mixed-with-require)                                 | warning     | manual                                | Order, Allow, Deny or Satisfy are used together with Require, and the two sets of rules are combined in a way that is easy to get wrong.                        |
| [alias-trailing-slash-mismatch](#alias-trailing-slash-mismatch)                                       | warning     | manual                                | The URL path of an Alias ends with / but the file path does not.                                                                                                |
| [allowoverride-in-regex-section](#allowoverride-in-regex-section)                                     | warning     | none                                  | AllowOverride is inside \<DirectoryMatch> or \<Directory \~>, where it is ignored.                                                                              |
| [allowoverride-unset](#allowoverride-unset)                                                           | information | none                                  | No AllowOverride applies to a served directory, so .htaccess files are read and any directive in them causes a 500.                                             |
| [backslash-before-whitespace](#backslash-before-whitespace)                                           | warning     | manual                                | A line ends in a backslash followed by spaces, so the next line is not joined to it.                                                                            |
| [byte-order-mark](#byte-order-mark)                                                                   | error       | safe                                  | The file starts with a byte-order mark.                                                                                                                         |
| [comment-continuation](#comment-continuation)                                                         | warning     | none                                  | A comment ends in a backslash and takes the next line, a directive, with it.                                                                                    |
| [conditional-section-end](#conditional-section-end)                                                   | error       | safe                                  | The closing tag of a section is one the server accepts only while the condition around it holds, or only while it does not.                                     |
| [csp-nonce-not-in-page](#csp-nonce-not-in-page)                                                       | information | none                                  | A per-request nonce is sent in the header, but nothing in the configuration can put the same value into the page.                                               |
| [csp-nonce-predictable](#csp-nonce-predictable)                                                       | information | none                                  | A Content-Security-Policy nonce is taken from UNIQUE\_ID, which is unique but can be guessed.                                                                   |
| [csp-nonce-static](#csp-nonce-static)                                                                 | warning     | none                                  | A Content-Security-Policy nonce is fixed text, so every response carries the same one.                                                                          |
| [csp-nonce-unset-variable](#csp-nonce-unset-variable)                                                 | error       | none                                  | A Content-Security-Policy nonce reads a variable that is unset or empty when the header is built.                                                               |
| [csp-unsafe-inline-with-nonce](#csp-unsafe-inline-with-nonce)                                         | information | none                                  | One Content-Security-Policy directive lists both 'unsafe-inline' and a nonce or hash, and browsers then ignore 'unsafe-inline'.                                 |
| [customlog-undefined-nickname](#customlog-undefined-nickname)                                         | warning     | none                                  | CustomLog names a log format that no LogFormat defines, so that word is written on every line.                                                                  |
| [deprecated-directive](#deprecated-directive)                                                         | information | safe                                  | A directive that still works but is deprecated.                                                                                                                 |
| [directive-not-allowed-here](#directive-not-allowed-here)                                             | error       | none                                  | A directive or section stands in a place where the server does not accept it.                                                                                   |
| [else-without-if](#else-without-if)                                                                   | error       | none                                  | An \<Else> or \<ElseIf> section has no \<If> or \<ElseIf> before it in the same section.                                                                        |
| [empty-section-name](#empty-section-name)                                                             | error       | none                                  | A line starts with "\<" and no section name follows it.                                                                                                         |
| [env-cgi-variable-not-set](#env-cgi-variable-not-set)                                                 | warning     | manual                                | A header or log line reads a CGI variable from the environment, where it is not set for static files and proxied requests.                                      |
| [env-directory-setenvif-too-late](#env-directory-setenvif-too-late)                                   | warning     | none                                  | A variable that a SetEnvIf inside a directory section sets is read earlier, by an \<If> condition or a server-level RewriteCond.                                |
| [env-read-never-set](#env-read-never-set)                                                             | warning     | none                                  | An environment variable is read but nothing in the configuration sets it.                                                                                       |
| [env-read-out-of-scope](#env-read-out-of-scope)                                                       | warning     | none                                  | An environment variable is read in a place that none of the directives that set it can reach.                                                                   |
| [env-rewrite-redirect-prefix](#env-rewrite-redirect-prefix)                                           | warning     | none                                  | A per-directory RewriteRule sets a variable while it rewrites to another path, after which the variable is named REDIRECT\_VAR.                                 |
| [env-setenv-too-late](#env-setenv-too-late)                                                           | warning     | manual                                | A variable set with SetEnv or PassEnv is read by a directive that runs before SetEnv does.                                                                      |
| [env-ssl-variable-too-late](#env-ssl-variable-too-late)                                               | warning     | manual                                | The HTTPS or an SSL\_ environment variable is read before mod\_ssl sets it.                                                                                     |
| [env-unique-id-at-server-level](#env-unique-id-at-server-level)                                       | warning     | none                                  | UNIQUE\_ID is read by SetEnvIf or SetEnvIfExpr at server level, where it is only set when mod\_unique\_id is loaded before mod\_setenvif.                       |
| [errordocument-text-looks-like-path](#errordocument-text-looks-like-path)                             | warning     | manual                                | The ErrorDocument argument looks like a file name without a leading /, so it is sent as the message text.                                                       |
| [expires-without-active](#expires-without-active)                                                     | warning     | manual                                | ExpiresDefault or ExpiresByType is used where ExpiresActive is not On.                                                                                          |
| [files-section-with-slash](#files-section-with-slash)                                                 | warning     | none                                  | A \<Files> or \<FilesMatch> argument holds a /, but these sections only see the file name.                                                                      |
| [filter-module-not-loaded](#filter-module-not-loaded)                                                 | warning     | none                                  | A filter is named but the module that provides it is not loaded.                                                                                                |
| [handler-module-not-loaded](#handler-module-not-loaded)                                               | warning     | none                                  | SetHandler, AddHandler or ScriptAlias needs a handler whose module is not loaded.                                                                               |
| [hash-not-a-comment](#hash-not-a-comment)                                                             | warning     | safe or manual, depending on the case | A "#" after a directive is meant as a comment, but the server reads it as arguments.                                                                            |
| [header-early-env](#header-early-env)                                                                 | warning     | manual                                | A Header or RequestHeader with "early" reads an environment variable, and none is set that early.                                                               |
| [header-early-in-section](#header-early-in-section)                                                   | warning     | manual                                | A Header or RequestHeader with "early" is inside a section, where it is ignored.                                                                                |
| [header-security-onsuccess-only](#header-security-onsuccess-only)                                     | information | manual                                | A security header is set without "always", so it is missing on the error pages and redirects that the server makes itself.                                      |
| [header-set-and-always-duplicate](#header-set-and-always-duplicate)                                   | warning     | none                                  | The same header is set both with "Header" and with "Header always", so normal responses carry it twice.                                                         |
| [header-table-mismatch](#header-table-mismatch)                                                       | warning     | manual                                | A "Header unset" or "Header edit" misses the header, because only one of the two lines has "always".                                                            |
| [ifmodule-before-loadmodule](#ifmodule-before-loadmodule)                                             | warning     | none                                  | An \<IfModule> section comes before the LoadModule line of its module, so the test gives the wrong answer.                                                      |
| [ifmodule-unknown-name](#ifmodule-unknown-name)                                                       | warning     | manual                                | The argument of \<IfModule> is not a module identifier or source file name, so the section is always skipped.                                                   |
| [ignored-arguments](#ignored-arguments)                                                               | warning     | manual                                | Arguments that the server reads and then ignores.                                                                                                               |
| [ignored-line](#ignored-line)                                                                         | warning     | none                                  | A line that the server drops without a message.                                                                                                                 |
| [includes-filter-without-options](#includes-filter-without-options)                                   | warning     | manual                                | The INCLUDES filter is switched on where Options allows neither Includes nor IncludesNOEXEC.                                                                    |
| [invalid-expression](#invalid-expression)                                                             | error       | none                                  | An expression, as in \<If> or Require expr, has a mistake that makes the server refuse the line.                                                                |
| [invalid-keyword](#invalid-keyword)                                                                   | error       | safe                                  | A directive that takes On or Off, a word from another fixed list or a value in a fixed form is given something else.                                            |
| [invalid-options](#invalid-options)                                                                   | error       | safe                                  | An Options line mixes words with and without a sign, or holds a word that is no option, so the server refuses it.                                               |
| [invalid-value](#invalid-value)                                                                       | error       | safe or manual, depending on the case | A line holds a word, an address, a port, a number, a format or a pattern that the server refuses.                                                               |
| [limit-leaves-methods-open](#limit-leaves-methods-open)                                               | warning     | none                                  | An access rule is inside \<Limit>, so it only applies to the listed methods.                                                                                    |
| [limit-method-spelling](#limit-method-spelling)                                                       | error       | manual                                | A method in \<Limit> or \<LimitExcept> is not in upper case, or the list uses commas, so it does not match the real method.                                     |
| [listen-overlap](#listen-overlap)                                                                     | error       | manual                                | Two Listen lines open the same address and port.                                                                                                                |
| [loadmodule-refused](#loadmodule-refused)                                                             | error       | safe or manual, depending on the case | A LoadModule line gives a name that its file does not hold, or loads a second MPM.                                                                              |
| [mismatched-closing-tag](#mismatched-closing-tag)                                                     | error       | none                                  | A closing tag names another section than the one that is open.                                                                                                  |
| [missing-closing-bracket](#missing-closing-bracket)                                                   | error       | safe                                  | A section tag does not end in ">".                                                                                                                              |
| [module-not-loaded](#module-not-loaded)                                                               | error       | none                                  | A directive is used but the module that provides it is not loaded.                                                                                              |
| [name-trailing-bracket](#name-trailing-bracket)                                                       | warning     | safe                                  | A directive or section name ends in a ">" that the server removes.                                                                                              |
| [no-break-space](#no-break-space)                                                                     | error       | safe or manual, depending on the case | A no-break space stands where a normal space is meant, so two words are read as one.                                                                            |
| [not-apache-config](#not-apache-config)                                                               | information | none                                  | The text does not look like an Apache configuration file, so no other check is run on it.                                                                       |
| [proxy-https-without-sslproxyengine](#proxy-https-without-sslproxyengine)                             | error       | manual                                | Requests are proxied to an https backend without "SSLProxyEngine on".                                                                                           |
| [proxy-scheme-module-not-loaded](#proxy-scheme-module-not-loaded)                                     | error       | none                                  | A proxy target uses a scheme whose proxy module is not loaded.                                                                                                  |
| [proxypass-shadowed](#proxypass-shadowed)                                                             | warning     | manual                                | A ProxyPass is never reached because an earlier ProxyPass already matches its path.                                                                             |
| [proxypass-trailing-slash-mismatch](#proxypass-trailing-slash-mismatch)                               | warning     | manual                                | Only one of the path and the backend URL of a ProxyPass ends with /.                                                                                            |
| [redirect-trailing-slash-mismatch](#redirect-trailing-slash-mismatch)                                 | warning     | manual                                | Only one of the two paths of a Redirect ends with /, which glues two path parts together or doubles a slash in the target.                                      |
| [removed-directive](#removed-directive)                                                               | error       | none                                  | A directive of an older Apache version that the server now refuses.                                                                                             |
| [require-all-granted-with-others](#require-all-granted-with-others)                                   | warning     | none                                  | "Require all granted" stands next to other Require lines, which makes them pointless.                                                                           |
| [require-user-without-authtype](#require-user-without-authtype)                                       | error       | none                                  | A Require asks for a logged-in user but no AuthType applies, so the server answers 500.                                                                         |
| [rewrite-cond-without-rule](#rewrite-cond-without-rule)                                               | warning     | none                                  | A RewriteCond is not followed by a RewriteRule in the same context, so it has no effect.                                                                        |
| [rewrite-in-non-directory-section](#rewrite-in-non-directory-section)                                 | information | none                                  | A RewriteRule is inside \<Location>, \<Files> or \<If>, where its pattern is matched against the file path.                                                     |
| [rewrite-invalid-flags](#rewrite-invalid-flags)                                                       | error       | safe or manual, depending on the case | The flags of a RewriteRule or RewriteCond are not in square brackets, or hold a flag the directive does not have, so the server refuses the line.               |
| [rewrite-invalid-pattern](#rewrite-invalid-pattern)                                                   | error       | none                                  | The pattern of a RewriteRule or RewriteCond is not a valid regular expression, so the server refuses the line.                                                  |
| [rewrite-pattern-leading-slash-in-directory](#rewrite-pattern-leading-slash-in-directory)             | warning     | manual                                | A RewriteRule pattern in a directory context starts with ^/, which never matches there.                                                                         |
| [rewrite-pattern-no-leading-slash-at-server-level](#rewrite-pattern-no-leading-slash-at-server-level) | warning     | manual                                | A RewriteRule pattern at server level starts with ^ and a character other than /, which never matches there.                                                    |
| [rewrite-redirect-double-slash](#rewrite-redirect-double-slash)                                       | warning     | manual                                | A RewriteRule puts / in front of a value that already starts with /, which gives // in the target.                                                              |
| [rewrite-request-filename-at-server-level](#rewrite-request-filename-at-server-level)                 | warning     | manual                                | A RewriteCond at server level tests %{REQUEST\_FILENAME} as a file, but there it still holds the URL path.                                                      |
| [rewrite-rules-dropped-by-nested-section](#rewrite-rules-dropped-by-nested-section)                   | warning     | none                                  | A \<Directory> with a mod\_rewrite directive replaces the rewrite rules of its parent directory.                                                                |
| [rewrite-unknown-variable](#rewrite-unknown-variable)                                                 | warning     | manual                                | %{NAME} in a RewriteCond or RewriteRule is not a mod\_rewrite variable and expands to an empty string.                                                          |
| [rewrite-vhost-rules-not-inherited](#rewrite-vhost-rules-not-inherited)                               | information | none                                  | Rewrite rules at server level do not run in a virtual host that does not inherit them.                                                                          |
| [rewrite-without-engine](#rewrite-without-engine)                                                     | warning     | manual                                | A RewriteRule is in a place where RewriteEngine is not On, so the server ignores it.                                                                            |
| [rewrite-without-followsymlinks](#rewrite-without-followsymlinks)                                     | error       | manual                                | Per-directory rewriting is on where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so every request there is answered 403.                        |
| [section-arguments](#section-arguments)                                                               | error       | safe or manual, depending on the case | A section tag has no argument where it needs one, or more than it takes.                                                                                        |
| [section-directive-mixup](#section-directive-mixup)                                                   | error       | none                                  | A section name is written as a directive, or a directive name as a section.                                                                                     |
| [section-path-not-absolute](#section-path-not-absolute)                                               | warning     | manual                                | A \<Directory> path is not absolute, so what it matches depends on how the server is started, or a \<Location> path does not start with /, so it never matches. |
| [setenvif-attribute-not-a-name](#setenvif-attribute-not-a-name)                                       | warning     | manual                                | The first argument of SetEnvIf is written as %{VAR} or holds a space, so it is taken as a pattern over header names and never matches.                          |
| [setenvif-env-chain-spoofable](#setenvif-env-chain-spoofable)                                         | information | manual                                | A SetEnvIf tests a variable set by an earlier SetEnvIf, which a client can override with a request header of the same name.                                     |
| [setenvif-expr-attribute](#setenvif-expr-attribute)                                                   | warning     | manual                                | "SetEnvIf Expr" tests a request header named Expr; it does not evaluate an expression.                                                                          |
| [setenvif-quoted-value-split](#setenvif-quoted-value-split)                                           | warning     | manual                                | VAR="two words" in the SetEnvIf family is split at the space into two variables.                                                                                |
| [setenvif-server-variable-attribute](#setenvif-server-variable-attribute)                             | warning     | manual                                | SetEnvIf is given the name of a server variable, which it reads as a request header that the client controls.                                                   |
| [setenvif-value-not-expanded](#setenvif-value-not-expanded)                                           | warning     | none                                  | A value of SetEnv or of the SetEnvIf family holds %{...} or a function call, which is stored as literal text.                                                   |
| [setenvifexpr-backref-without-match](#setenvifexpr-backref-without-match)                             | error       | none                                  | A SetEnvIfExpr value uses &#36;0 to &#36;9, but the expression can be true without a =\~ match that fills them.                                                 |
| [ssl-engine-without-certificate](#ssl-engine-without-certificate)                                     | error       | none                                  | "SSLEngine on" is set where no certificate is configured, so the server refuses to start.                                                                       |
| [ssl-without-engine](#ssl-without-engine)                                                             | warning     | manual                                | A virtual host has TLS settings or uses port 443, but nothing switches TLS on.                                                                                  |
| [stray-closing-tag](#stray-closing-tag)                                                               | error       | none                                  | A closing tag has no section to close.                                                                                                                          |
| [substitute-variable-not-expanded](#substitute-variable-not-expanded)                                 | warning     | none                                  | The replacement of a Substitute rule holds %{...}, which is inserted as literal text.                                                                           |
| [substitute-without-filter](#substitute-without-filter)                                               | warning     | manual                                | A Substitute rule is used where the SUBSTITUTE filter is not switched on.                                                                                       |
| [text-after-tag](#text-after-tag)                                                                     | warning     | safe                                  | Text follows a section tag on the same line, where the server ignores it or refuses to start because of it.                                                     |
| [unclosed-quote](#unclosed-quote)                                                                     | warning     | manual                                | A quoted argument has no closing quote.                                                                                                                         |
| [unclosed-section](#unclosed-section)                                                                 | error       | none                                  | A section is opened and never closed.                                                                                                                           |
| [undefined-config-variable](#undefined-config-variable)                                               | warning     | none                                  | &#36;{NAME} is used but no Define sets NAME.                                                                                                                    |
| [unknown-directive](#unknown-directive)                                                               | warning     | safe or manual, depending on the case | A directive or section name that no module of the Apache distribution provides, or a macro name that nothing defines.                                           |
| [unused-disable-comment](#unused-disable-comment)                                                     | information | none                                  | A comment that switches rules off silences nothing, so it can be removed.                                                                                       |
| [vhost-duplicate-servername](#vhost-duplicate-servername)                                             | warning     | none                                  | Two virtual hosts on the same address have the same name, so the later one is never chosen.                                                                     |
| [vhost-port-not-listened](#vhost-port-not-listened)                                                   | warning     | none                                  | A \<VirtualHost> uses a port that no Listen line opens.                                                                                                         |
| [vhost-wildcard-port-mix](#vhost-wildcard-port-mix)                                                   | warning     | none                                  | Virtual hosts mix address forms for one port, so the more specific one answers every connection it covers.                                                      |
| [vhost-without-servername](#vhost-without-servername)                                                 | warning     | none                                  | A \<VirtualHost> has no ServerName.                                                                                                                             |
| [wrong-argument-count](#wrong-argument-count)                                                         | error       | manual                                | A directive has more or fewer arguments than it takes.                                                                                                          |

## Syntax and structure

### unclosed-section

A section is opened and never closed.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

The server reads a section up to its closing tag. When the file ends first, it
stops with an error and does not start. In a `.htaccess` file the same mistake
makes every request for that folder fail with a 500.

The usual cause is a closing tag that was deleted with the lines above it, or
an inner section that was closed while the outer one was forgotten.

**Wrong:** a virtual host without its closing tag

```apache
<VirtualHost *:80>
    ServerName www.example.com
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> \<VirtualHost> is never closed. The server refuses to start. Add \</VirtualHost> where the section ends.

**Right:** every section is closed

```apache
<VirtualHost *:80>
    ServerName www.example.com
    <Directory "/srv/www">
        Require all granted
    </Directory>
</VirtualHost>
```

Switch it off with `"unclosed-section": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line unclosed-section` above it.

### stray-closing-tag

A closing tag has no section to close.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

A closing tag needs an open section of the same name. Without one the server
stops with an error. Most often a section was closed twice, or its opening tag
was removed and the closing tag stayed.

**Wrong:** a closing tag on its own

```apache
ServerSignature Off
</VirtualHost>
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> \</VirtualHost> closes a section that is not open here. The server refuses to start. Remove it, or add the opening tag it belongs to.

**Right:** one closing tag per section

```apache
<Directory "/srv/www">
    Require all granted
</Directory>
```

Switch it off with `"stray-closing-tag": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line stray-closing-tag` above it.

### mismatched-closing-tag

A closing tag names another section than the one that is open.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

Sections are closed in the reverse order of opening, and the closing tag must
name the section that is open. `</Location>` after `<Directory>` stops the
server. Upper and lower case do not matter, the name does.

**Wrong:** \<Directory> closed as \<Location>

```apache
<Directory "/srv/www">
    Require all granted
</Location>
```

`httpd -t` refuses this one itself.

Reported on line 3, as error:

> \</Location> does not close \<Directory>, the section that is open here. The server expects \</Directory> and refuses to start. Correct the name, or close \<Directory> first.

**Right:** each tag closes its own section

```apache
<Directory "/srv/www">
    <Files "index.html">
        Require all granted
    </Files>
</Directory>
```

Switch it off with `"mismatched-closing-tag": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line mismatched-closing-tag` above it.

### missing-closing-bracket

A section tag does not end in ">".

- Default severity: error
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

An opening tag with arguments must end in `>` on its own line, and a closing
tag must be exactly `</Name>`. Without the `>` the server refuses to start.

One case looks wrong and is fine: a tag that takes no argument, such as
`<RequireAll`, may lack its `>`. The server accepts it, and so does this rule.

**Wrong:** the opening tag has no ">"

```apache
<Directory "/srv/www"
    Require all granted
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> \<Directory has no ">" at the end of its line. The server refuses to start. End the tag with ">".

Fix offered: Add the missing ">" (safe).

**Right:** complete tags

```apache
<Directory "/srv/www">
    Require all granted
</Directory>
```

Switch it off with `"missing-closing-bracket": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line missing-closing-bracket` above it.

### empty-section-name

A line starts with "\<" and no section name follows it.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

The section name must follow the `<` at once. With a space in between, as in
`< Directory "/srv/www">`, the server finds no name and refuses to start.

**Wrong:** a space between "\<" and the name

```apache
< Directory "/srv/www">
    Require all granted
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> No name follows the "\<" that starts this line. The server refuses to start. Write the section name right after "\<".

**Right:** the name follows the "\<"

```apache
<Directory "/srv/www">
    Require all granted
</Directory>
```

Switch it off with `"empty-section-name": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line empty-section-name` above it.

### conditional-section-end

The closing tag of a section is one the server accepts only while the condition around it holds, or only while it does not.

- Default severity: error
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

The server handles the body of `<IfModule>`, `<IfDefine>` and the other
conditional sections in one of two ways. When the test is true it reads the
lines as configuration. When the test is false it skips them and only looks
for the closing tag. The two ways do not agree on what a valid ending is.

So a file can start on one machine and fail on the next, where a module is
missing or a `-D` name is not given. A section that is never closed passes
only while its body is read. A closing tag in quotes, or with text after it,
passes only while the body is skipped. This rule reports an ending that works
in one of the two cases only.

**Wrong:** a section the server skips is never closed

```apache
LoadModule mpm_event_module modules/mod_mpm_event.so
<IfModule mod_headers.c>
    Header set X-Frame-Options "DENY"
```

The `LoadModule` lines shown are the whole module list. `httpd -t` refuses this one itself.

Reported on line 2, as error:

> \<IfModule> is never closed. The server lets that pass only while it reads the section; when the condition is false it refuses to start. Add \</IfModule>.

**Right:** a closed conditional section

```apache
<IfModule mod_so.c>
    ServerSignature Off
</IfModule>
```

Switch it off with `"conditional-section-end": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line conditional-section-end` above it.

### text-after-tag

Text follows a section tag on the same line, where the server ignores it or refuses to start because of it.

- Default severity: warning
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

The server reads an opening tag up to the last `>` on its line and drops the
rest without a message. In `<Directory "/srv/www"> Options None` the `Options`
part is never read. Text after a closing tag is dropped in the same way.

There is one place where it is not dropped. At the end of a conditional
section whose body the server reads, the closing tag must be alone on its
line. With text after it the server does not see the end of the section and
refuses to start.

**Wrong:** a directive on the line of the opening tag is ignored

```apache
<Directory "/srv/www"> Options None
    Require all granted
</Directory>
```

Reported on line 1, as warning:

> The server ignores everything after the ">" of \<Directory>, without a message. Put this text on a line of its own.

**Right:** tags alone on their lines

```apache
<Directory "/srv/www">
    Require all granted
</Directory>
```

Switch it off with `"text-after-tag": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line text-after-tag` above it.

### name-trailing-bracket

A directive or section name ends in a ">" that the server removes.

- Default severity: warning
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

The server removes a `>` from the end of the first word of a line. So
`ServerAdmin> webmaster@example.com` works, by accident. The `>` is a slip,
often left over from editing a section tag, and the line no longer says what
the server does with it.

**Wrong:** a ">" after a directive name

```apache
ServerAdmin> webmaster@example.com
```

Reported on line 1, as warning:

> The server removes this ">" and reads the line as if it started with ServerAdmin and a space. Remove the ">".

Fix offered: Remove the ">" (safe).

**Right:** a tag that takes no argument ends in ">"

```apache
<Directory "/srv/www">
    <RequireAll>
        Require all granted
    </RequireAll>
</Directory>
```

Switch it off with `"name-trailing-bracket": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line name-trailing-bracket` above it.

### unclosed-quote

A quoted argument has no closing quote.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

A quote that is never closed runs to the end of the line. The server takes
everything after it as one argument, with no word about the quote. The
arguments that were meant to follow are now part of that one value.

A backslash before the last quote has the same effect, as in `"D:\www\"`: the
quote becomes part of the path.

**Wrong:** the closing quote is missing

```apache
ServerAdmin "webmaster@example.com
```

Reported on line 1, as warning:

> This quote is never closed. The server takes the rest of the line as one argument. Add the closing quote.

**Right:** closed quotes

```apache
ServerAdmin "webmaster@example.com"
```

Switch it off with `"unclosed-quote": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line unclosed-quote` above it.

### hash-not-a-comment

A "#" after a directive is meant as a comment, but the server reads it as arguments.

- Default severity: warning
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

`#` starts a comment only as the first character of a line. After a directive
it is an ordinary word, and so is everything behind it.

What happens depends on the directive. One that counts its arguments finds too
many and stops the server. One that takes a list, such as `ServerAlias`, takes
the words of the comment as values. One that reads only its first word ignores
the rest, and the comment is harmless by luck.

**Wrong:** the words of the comment become aliases

```apache
<VirtualHost *:80>
    ServerName example.com
    ServerAlias www.example.com # the usual alias
</VirtualHost>
```

Reported on line 3, as warning:

> Apache has no comments at the end of a line. The server reads "#" and the words after it as arguments of ServerAlias. Put the comment on a line of its own.

Fix offered: Move the comment to its own line (manual).

**Right:** a comment on a line of its own

```apache
# seconds
Timeout 30
```

Switch it off with `"hash-not-a-comment": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line hash-not-a-comment` above it.

### comment-continuation

A comment ends in a backslash and takes the next line, a directive, with it.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

A backslash at the end of a line joins the next line to it. That holds for
comment lines too. A comment that ends in a backslash takes the directive
below it into the comment, and the server never reads that directive.

It happens with Windows paths in comments, and when the first line of a
continued directive is commented out and the rest is not.

**Wrong:** a path in a comment ends in a backslash

```apache
# The old site was in C:\sites\
ServerSignature Off
```

Reported on line 1, as warning:

> This comment ends in a backslash, which joins the next line to it. The server never reads the ServerSignature line below. Remove the backslash, or comment that line out as well.

**Right:** the next line is a comment too

```apache
# The old site was in C:\sites\
# and has moved.
ServerSignature Off
```

Switch it off with `"comment-continuation": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line comment-continuation` above it.

### backslash-before-whitespace

A line ends in a backslash followed by spaces, so the next line is not joined to it.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

Only a backslash right before the line end joins the next line. With a space
or a tab after it the backslash is plain text, and the next line is a
statement of its own. Most editors do not show the space.

The server then either stops at the next line, which is no directive, or
quietly takes the backslash as a value.

**Wrong:** spaces after the backslash of an Options line

```apache
Options Indexes \<space><space>
    FollowSymLinks
```

`<space>` and `<tab>` stand for a space and a tab at the end of a line.

`httpd -t` refuses this one itself.

Reported on line 1, as warning:

> Spaces follow this backslash, so it does not join the next line to Options. The server reads the backslash as text and the next line as a statement of its own. Remove the spaces after the backslash.

Fix offered: Remove the spaces after the backslash (manual).

**Right:** the backslash is the last character of the line

```apache
Options Indexes \
    FollowSymLinks
```

Switch it off with `"backslash-before-whitespace": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line backslash-before-whitespace` above it.

### no-break-space

A no-break space stands where a normal space is meant, so two words are read as one.

- Default severity: error
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

For the server, a space is the space character, the tab and a few control
characters. A no-break space (U+00A0) looks the same on screen and is an
ordinary character to the server. Two words with one between them are read as
one word.

The character usually comes with text copied from a web page, a chat or a
document. Other space characters from outside ASCII, such as the wide space
U+3000, are reported too.

**Wrong:** a no-break space after the directive name

```apache
ServerSignature<U+00A0>Off
```

`<U+00A0>` stands for the character with that code, which cannot be seen in the file.

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> The space after ServerSignature is a no-break space, which the server does not take as a space. It reads "ServerSignature Off" as one unknown name and refuses to start. Type a normal space.

Fix offered: Replace with a normal space (safe).

**Right:** normal spaces

```apache
ServerSignature Off
```

Switch it off with `"no-break-space": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line no-break-space` above it.

### byte-order-mark

The file starts with a byte-order mark.

- Default severity: error
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

Some editors write three bytes that cannot be seen, a byte-order mark, at the
start of a file. The server reads them as part of the first word of line 1,
does not know that word and refuses to start. When line 1 is a comment, it is
no longer one.

Most editors hide the mark, so the file looks fine. The command-line tool
reads the bytes of the file. In an editor the language server looks at the
file on disk, see [editors.md](editors.md#byte-order-mark).

**Wrong:** the mark before the first directive

```apache
<U+FEFF>ServerSignature Off
```

`<U+FEFF>` stands for the character with that code, which cannot be seen in the file.

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> The file starts with a byte-order mark. The server reads it as part of the first word of line 1, does not know that word and refuses to start. Save the file as UTF-8 without a byte-order mark.

Fix offered: Remove the byte-order mark (safe).

**Right:** no mark

```apache
ServerSignature Off
```

Switch it off with `"byte-order-mark": "off"` in the `rules` setting. A comment cannot switch this rule off, because no comment can stand before the first character of the file.

### ignored-line

A line that the server drops without a message.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/configuring.html#syntax>

When the first word of a line is an empty quoted string, `""` or `''`, the
server drops the whole line without a message. Whatever follows on that line
is never read.

**Wrong:** an empty quoted string before a directive

```apache
"" ServerSignature Off
```

Reported on line 1, as warning:

> The first word of this line is an empty quoted string. The server drops the whole line without a message. Remove the quotes, or the line.

**Right:** an empty string as an argument

```apache
SetEnv EMPTY ""
```

Switch it off with `"ignored-line": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ignored-line` above it.

### unknown-directive

A directive or section name that no module of the Apache distribution provides, or a macro name that nothing defines.

- Default severity: warning
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/quickreference.html>

The server knows a directive only when a loaded module provides it. For any
other first word it stops with `Invalid command ..., perhaps misspelled or
defined by a module not included in the server configuration`.

This tool knows the directives of the modules that come with Apache httpd. A
name that none of them has is most often a typing mistake, and the message
then names the closest match. It can also belong to a module from outside the
distribution. That is why this is a warning and not an error, why a name with
no close match is only a note, and why a name inside `<IfModule>` for a module
the tool does not know is left alone.

**Wrong:** two letters swapped

```apache
ServerNmae www.example.com
```

`httpd -t` refuses this one itself.

Reported on line 1, as warning:

> ServerNmae is not a directive of any Apache module. Did you mean ServerName? The server refuses to start unless a module from outside the Apache distribution provides it.

Fix offered: Replace with ServerName (safe).

**Right:** letter case does not count

```apache
servername www.example.com
SERVERSIGNATURE Off
```

Switch it off with `"unknown-directive": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line unknown-directive` above it.

### section-directive-mixup

A section name is written as a directive, or a directive name as a section.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

`Directory`, `VirtualHost` and the like exist only as sections, with angle
brackets and a closing tag. `ServerName` and the like exist only as plain
lines. Written the other way round, the name is unknown to the server and it
refuses to start.

**Wrong:** Directory without angle brackets

```apache
Directory "/srv/www"
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> Directory is a section, not a directive. The server does not know Directory without "\<" and refuses to start. Write \<Directory ...> and close it with \</Directory>.

**Right:** a section as a section

```apache
<Directory "/srv/www">
    Require all granted
</Directory>
```

Switch it off with `"section-directive-mixup": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line section-directive-mixup` above it.

### removed-directive

A directive of an older Apache version that the server now refuses.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/upgrading.html>

Some directives of older releases are gone. The server either keeps the name
only to refuse it with a message that says what to use instead (`Port`,
`FancyIndexing`), or does not know the name at all any more (`LockFile` and
other names of httpd 2.2). In both cases it does not start.

The names and the advice come from the server's own tables and from the
manual's page on upgrading.

**Wrong:** Port, replaced by Listen

```apache
Port 80
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> Port no longer exists. The server refuses to start. Use Listen instead.

**Right:** Listen

```apache
Listen 127.0.0.1:8081
```

Switch it off with `"removed-directive": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line removed-directive` above it.

### deprecated-directive

A directive that still works but is deprecated.

- Default severity: information
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/upgrading.html>

These directives still load. Some are old names that the server maps to a new
one (`MaxClients` is `MaxRequestWorkers`). Others no longer do anything and
only print a warning at start (`NameVirtualHost`, `DefaultType`).

Nothing breaks today. The note is there so that the line can be cleaned up
before a later release drops the name.

**Wrong:** the old name of MaxRequestWorkers

```apache
MaxClients 150
```

Reported on line 1, as information:

> MaxClients is the old name of MaxRequestWorkers and is deprecated. Use MaxRequestWorkers instead.

Fix offered: Replace with MaxRequestWorkers (safe).

**Right:** the current names

```apache
MaxRequestWorkers 150
MaxConnectionsPerChild 1000
```

Switch it off with `"deprecated-directive": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line deprecated-directive` above it.

### directive-not-allowed-here

A directive or section stands in a place where the server does not accept it.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/directive-dict.html#Context>

Every directive has a list of places where it may stand: the server
configuration, `<VirtualHost>`, `<Directory>` and its relatives, `.htaccess`.
In any other place the server stops with `... not allowed here`. In a
`.htaccess` file it answers every request for that folder with a 500.

The lists come from the server's command tables, and from the extra checks
some directives make themselves: `Alias` and `ProxyPass` take one argument
fewer inside `<Location>`, and `RewriteBase` needs a section with a path.

At the top of a file that is only a part of a configuration the tool cannot
know where the file is included, so it stays quiet there.

**Wrong:** a server-level directive inside \<Directory>

```apache
<Directory "/srv/www">
    ServerAdmin webmaster@example.com
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> ServerAdmin is not allowed inside \<Directory>. The server refuses to start. It belongs at the top level of the server config or directly in a \<VirtualHost>.

**Right:** each directive where it belongs

```apache
ServerAdmin webmaster@example.com
<VirtualHost *:80>
    ServerName www.example.com
    ServerAdmin hostmaster@example.com
    <Directory "/srv/www">
        Options Indexes
        AuthType Basic
        AuthName "Members"
        <RequireAll>
            Require valid-user
        </RequireAll>
    </Directory>
</VirtualHost>
```

Switch it off with `"directive-not-allowed-here": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line directive-not-allowed-here` above it.

### else-without-if

An \<Else> or \<ElseIf> section has no \<If> or \<ElseIf> before it in the same section.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#else>

`<Else>` and `<ElseIf>` continue the `<If>` or `<ElseIf>` right before them in
the same section. Without one, or after an `<Else>` that already ended the
chain, the server refuses to start.

**Wrong:** \<Else> with no \<If>

```apache
<Directory "/srv/www">
    <Else>
        Require all denied
    </Else>
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> \<Else> needs an \<If> or \<ElseIf> before it in the same section. The server refuses to start. Put an \<If> before it, or remove the section.

**Right:** a full chain

```apache
<If "%{HTTP_HOST} == 'a.example.com'">
    SetEnv SITE a
</If>
<ElseIf "%{HTTP_HOST} == 'b.example.com'">
    SetEnv SITE b
</ElseIf>
<Else>
    SetEnv SITE other
</Else>
```

Switch it off with `"else-without-if": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line else-without-if` above it.

### wrong-argument-count

A directive has more or fewer arguments than it takes.

- Default severity: error
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/directive-dict.html#Syntax>

Each directive takes a fixed number of arguments, or a range. With too few or
too many the server does not start.

A common cause is a value with a space that is not in quotes: the server
splits it into two arguments.

**Wrong:** two arguments where one is taken

```apache
Timeout 30 60
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> Timeout takes one argument, and this line has 2. The server refuses to start. Syntax: TimeOut seconds

**Right:** the right number

```apache
Timeout 30
ServerAdmin webmaster@example.com
```

Switch it off with `"wrong-argument-count": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line wrong-argument-count` above it.

### invalid-keyword

A directive that takes On or Off, a word from another fixed list or a value in a fixed form is given something else.

- Default severity: error
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/directive-dict.html#Syntax>

Many directives take only certain words. A switch takes `On` or `Off`, in any
letter case, and nothing else: `yes`, `true` and `1` are refused, and the server
does not start. Others have a list of their own, such as the options of
`RewriteOptions`, or a fixed form, such as the times of `RequestReadTimeout`.

**Wrong:** yes

```apache
KeepAlive yes
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> KeepAlive takes On or Off, not "yes". The server refuses to start.

Fix offered: Replace with On (safe).

**Right:** On and Off

```apache
KeepAlive On
RewriteEngine Off
```

Switch it off with `"invalid-keyword": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line invalid-keyword` above it.

### ignored-arguments

Arguments that the server reads and then ignores.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/directive-dict.html#Syntax>

Some directives read fewer words than the line has and ignore the rest
without a message. A directive that takes `On` or `Off` reads its first word
only. A directive that takes no argument reads none. A list ends at an empty
`""`. `RewriteRule` and `RewriteCond` read three words.

The extra words are not an error for the server, but they show that the
writer expected something the line does not do.

**Wrong:** a number after On

```apache
KeepAlive On 100
```

Reported on line 1, as warning:

> KeepAlive reads On and nothing else. The server ignores "100" without a message. Remove it.

Fix offered: Remove the ignored words (manual).

**Right:** On alone

```apache
KeepAlive On
```

Switch it off with `"ignored-arguments": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ignored-arguments` above it.

### section-arguments

A section tag has no argument where it needs one, or more than it takes.

- Default severity: error
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html>

Section tags take a fixed number of arguments, like directives. `<Directory>`
without a path, a path with a space and no quotes, an `<If>` expression
without quotes, or an argument for `<Else>` all stop the server.

Two forms load and do the wrong thing. `<IfModule>` tests its first word only
and ignores the others. A `!` inside the quotes, as in `<IfModule
"!mod_x.c">`, is part of the name and not a "not", so the section is always
skipped.

**Wrong:** \<Directory> without a path

```apache
<Directory>
    Require all granted
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> \<Directory> needs an argument. The server refuses to start. Write it after the name.

**Right:** one argument each

```apache
<Directory "/srv/www/my site">
    Require all granted
</Directory>
<If "%{SERVER_PORT} == 8080">
    SetEnv ALT_PORT 1
</If>
```

Switch it off with `"section-arguments": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line section-arguments` above it.

### undefined-config-variable

&#36;{NAME} is used but no Define sets NAME.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#define>

`${NAME}` is replaced while the file is read, by the value of a `Define NAME
value` line above it or of a variable in the environment the server starts
with. When there is none, the server prints the warning AH00111, keeps
the text `${NAME}` in the value and goes on.

The line then holds a path or a name with `${...}` in it. The server may start
and serve the wrong thing, or stop with a message about the value and not
about the variable. Names that are defined outside the file go into the
`knownDefines` setting. Names the start-up environment usually has, such as
`HOME` and those that start with `APACHE_`, are not reported.

**Wrong:**

```apache
Alias "/static" "${SITE_ROOT}/static"
```

Reported on line 1, as information:

> No Define line above gives &#36;{SITE\_ROOT} a value. Unless the environment the server starts with sets SITE\_ROOT, the server keeps the text "&#36;{SITE\_ROOT}" in this value and warns AH00111. Add "Define SITE\_ROOT value" above this line, or name SITE\_ROOT in the knownDefines setting (--known-define on the command line) if the environment sets it.

**Right:**

```apache
Define SITE_ROOT "/srv/www/site"
Alias "/static" "${SITE_ROOT}/static"
```

Switch it off with `"undefined-config-variable": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line undefined-config-variable` above it.

### not-apache-config

The text does not look like an Apache configuration file, so no other check is run on it.

- Default severity: information
- Fix: none

This is not a check of the configuration. It keeps the other checks away from
a file that is something else: a JSON file, an nginx or HAProxy
configuration, a shell script. Without it such a file would get one "unknown
directive" finding for each line.

The file is reported when it has no section the tool knows, at least eight
statements, and at most one in four of them looks like a line of Apache
configuration. A template and a small file are never judged. When this rule
reports, it is the only finding for the file.

**Wrong:** an nginx server block

```apache
server {
    listen 80;
    server_name www.example.com;
    root /var/www/html;
    index index.html;
    location / {
        try_files $uri $uri/ =404;
    }
    location /api/ {
        proxy_pass http://127.0.0.1:3000;
    }
}
```

`httpd -t` refuses this one itself.

Reported on line 1, as information:

> This does not look like an Apache configuration file: none of its 12 lines starts with a directive name. No other check was run. If the file is for Apache, switch the rule "not-apache-config" off.

**Right:** directive names in lower case

```apache
listen 8080
servername www.example.com
serveradmin webmaster@example.com
serversignature off
servertokens prod
loglevel warn
keepalive on
timeout 60
usecanonicalname off
```

Switch it off with `"not-apache-config": "off"` in the `rules` setting. A `# httpd-lint: disable not-apache-config` comment anywhere in the file switches it off for that file.

## Modules

### loadmodule-refused

A LoadModule line gives a name that its file does not hold, or loads a second MPM.

- Default severity: error
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_so.html#loadmodule>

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

**Wrong:** a slip in the name

```apache
LoadModule alais_module modules/mod_alias.so
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> mod\_alias.so holds the module alias\_module, not "alais\_module", so the server refuses to start ("Can't locate API module structure"). Write "alias\_module".

Fix offered: Replace "alais\_module" with "alias\_module" (safe).

**Right:** every name is the one of its file

```apache
LoadModule mpm_event_module modules/mod_mpm_event.so
LoadModule alias_module modules/mod_alias.so
LoadModule status_module modules/mod_status.so
```

Switch it off with `"loadmodule-refused": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line loadmodule-refused` above it.

### module-not-loaded

A directive is used but the module that provides it is not loaded.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_so.html#loadmodule>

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

**Wrong:** mod\_headers not loaded

```apache
LoadModule mpm_event_module modules/mod_mpm_event.so
Header set X-Frame-Options "DENY"
```

The `LoadModule` lines shown are the whole module list. `httpd -t` refuses this one itself.

Reported on line 2, as error:

> Header needs mod\_headers, which this configuration does not load, so the server refuses to start. Load it with "LoadModule headers\_module modules/mod\_headers.so".

**Right:** directive before its LoadModule

```apache
Header set X-Frame-Options "DENY"
LoadModule headers_module modules/mod_headers.so
```

The `LoadModule` lines shown are the whole module list. Other rules still report this example: [header-security-onsuccess-only](#header-security-onsuccess-only), information.

Switch it off with `"module-not-loaded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line module-not-loaded` above it.

### ifmodule-unknown-name

The argument of \<IfModule> is not a module identifier or source file name, so the section is always skipped.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#ifmodule>

`<IfModule>` knows a module by two names only: its identifier
(`headers_module`) and the name of its source file (`mod_headers.c`). The
comparison is exact. `mod_headers`, `mod_headers.so` and `MOD_HEADERS.C` match
nothing, so the test is false and the server skips the section without a
message, also when the module is loaded.

Everything in the section is then missing from the running server: the headers,
the rewrite rules, the TLS settings.

**Wrong:** missing .c

```apache
<IfModule mod_headers>
    Header set X-Frame-Options "DENY"
</IfModule>
```

Reported on line 1, as warning:

> \<IfModule> knows a module only by its identifier or its source file name, so "mod\_headers" matches no module and the server always skips this section. Write "mod\_headers.c".

Fix offered: Replace "mod\_headers" with "mod\_headers.c" (manual).

**Right:** negation of a valid name

```apache
<IfModule !mod_ssl.c>
    Header set X-Tls "no"
</IfModule>
```

Switch it off with `"ifmodule-unknown-name": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ifmodule-unknown-name` above it.

### ifmodule-before-loadmodule

An \<IfModule> section comes before the LoadModule line of its module, so the test gives the wrong answer.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#ifmodule>

The server decides an `<IfModule>` test at the moment it reads the tag, with
the modules loaded so far. A section that stands above the `LoadModule` line of
its module is skipped. A negated section, `<IfModule !x>`, is read although the
module is loaded a few lines later.

**Wrong:**

```apache
<IfModule headers_module>
    Header set X-Frame-Options "DENY"
</IfModule>
LoadModule headers_module modules/mod_headers.so
```

The `LoadModule` lines shown are the whole module list.

Reported on line 1, as warning:

> The server decides this test before it reads "LoadModule headers\_module" on line 4, so it skips the section. Move the LoadModule line above this section.

**Right:**

```apache
LoadModule headers_module modules/mod_headers.so
<IfModule headers_module>
    Header set X-Frame-Options "DENY"
</IfModule>
```

The `LoadModule` lines shown are the whole module list. Other rules still report this example: [header-security-onsuccess-only](#header-security-onsuccess-only), information.

Switch it off with `"ifmodule-before-loadmodule": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ifmodule-before-loadmodule` above it.

### filter-module-not-loaded

A filter is named but the module that provides it is not loaded.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/filter.html>

A filter name is only looked up when a request is served. `httpd -t` accepts
`SetOutputFilter DEFLATE` without mod_deflate. Then, on every request, the
server logs `AH00082: an unknown filter was not added` and sends the response
without the filter: not compressed, not parsed, not rewritten.

**Wrong:**

```apache
LoadModule mime_module modules/mod_mime.so
SetOutputFilter DEFLATE
```

The `LoadModule` lines shown are the whole module list.

Reported on line 2, as warning:

> The DEFLATE filter comes from mod\_deflate, which this configuration does not load, so the server logs AH00082 on every request and sends the response unfiltered. Load it with "LoadModule deflate\_module modules/mod\_deflate.so".

**Right:**

```apache
LoadModule deflate_module modules/mod_deflate.so
SetOutputFilter DEFLATE
```

The `LoadModule` lines shown are the whole module list.

Switch it off with `"filter-module-not-loaded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line filter-module-not-loaded` above it.

### handler-module-not-loaded

SetHandler, AddHandler or ScriptAlias needs a handler whose module is not loaded.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/handler.html>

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

**Wrong:** error; without mod\_proxy\_fcgi the .php files are served as plain text

```apache
LoadModule proxy_module modules/mod_proxy.so
<FilesMatch "\.php$">
    SetHandler "proxy:fcgi://127.0.0.1:9000"
</FilesMatch>
```

The `LoadModule` lines shown are the whole module list.

Reported on line 3, as error:

> The "fcgi" scheme needs mod\_proxy\_fcgi, which this configuration does not load, so the server does not pass these requests on and sends the file itself, source code included. Load it with "LoadModule proxy\_fcgi\_module modules/mod\_proxy\_fcgi.so".

**Right:**

```apache
LoadModule status_module modules/mod_status.so
<Location "/server-status">
    SetHandler server-status
</Location>
```

The `LoadModule` lines shown are the whole module list.

Switch it off with `"handler-module-not-loaded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line handler-module-not-loaded` above it.

### proxy-scheme-module-not-loaded

A proxy target uses a scheme whose proxy module is not loaded.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_proxy.html>

mod_proxy only hands requests on. Each scheme needs its own module: `http`
and `https` need mod_proxy_http, `fcgi` needs mod_proxy_fcgi, `ajp` needs
mod_proxy_ajp, and so on. `httpd -t` does not check this. At request time the
server answers 500 and logs `AH01144: No protocol handler was valid for the
URL`.

A `RewriteRule` with the `[P]` flag needs mod_proxy itself. Without it the
answer is 403.

**Wrong:**

```apache
LoadModule proxy_module modules/mod_proxy.so
ProxyPass "/api/" "http://127.0.0.1:8080/"
```

The `LoadModule` lines shown are the whole module list.

Reported on line 2, as error:

> The "http" scheme needs mod\_proxy\_http, which this configuration does not load, so the server answers these requests with 500 (AH01144). Load it with "LoadModule proxy\_http\_module modules/mod\_proxy\_http.so".

**Right:**

```apache
LoadModule proxy_module modules/mod_proxy.so
LoadModule proxy_http_module modules/mod_proxy_http.so
ProxyPass "/api/" "http://127.0.0.1:8080/"
```

The `LoadModule` lines shown are the whole module list.

Switch it off with `"proxy-scheme-module-not-loaded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line proxy-scheme-module-not-loaded` above it.

## Virtual hosts and listeners

### vhost-without-servername

A \<VirtualHost> has no ServerName.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#servername>

A `<VirtualHost *:80>` without `ServerName` takes the name of the main server.
Two such hosts on one address then have the same name, and the second can
never be chosen by it. `httpd -t` and `httpd -S` say nothing.

The first host of an address answers whatever no other host does. It needs no
name, and the rule leaves it alone unless it has a `ServerAlias`.

A host on a fixed IP address is named in another way: the server looks the
address up in DNS when it starts. The start then depends on DNS, and when the
lookup fails the server prints AH00549 and gives the host a made-up name.

**Wrong:**

```apache
<VirtualHost *:80>
    DocumentRoot "/srv/www/a"
</VirtualHost>
<VirtualHost *:80>
    DocumentRoot "/srv/www/b"
</VirtualHost>
```

Reported on line 1, as warning:

> This virtual host and the one on line 4 for the same address have no ServerName, so both take the main server's name and only the first is ever chosen by it. Give each one a ServerName.

**Right:** names and addresses in lower case and in quotes

```apache
<virtualhost "*:80">
    servername "a.example"
</virtualhost>
<virtualhost '*:80'>
    servername b.example
</virtualhost>
```

Switch it off with `"vhost-without-servername": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line vhost-without-servername` above it.

### vhost-duplicate-servername

Two virtual hosts on the same address have the same name, so the later one is never chosen.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/vhosts/name-based.html>

Among the virtual hosts of one address and port, the server picks the first
whose `ServerName` or `ServerAlias` matches the `Host` header. A later host
with the same name is never chosen for it. Two `ServerName` lines in one host
are a related slip: the last one replaces the first.

The same name on another port or address is fine. That is the usual pair for
http and https.

**Wrong:**

```apache
<VirtualHost *:80>
    ServerName a.example
    DocumentRoot "/srv/www/a"
</VirtualHost>
<VirtualHost *:80>
    ServerName a.example
    DocumentRoot "/srv/www/a2"
</VirtualHost>
```

Reported on line 6, as warning:

> The virtual host on line 1 already answers to a.example on \*:80 and the first one wins, so this section is never chosen for that name there. Change the name here, or remove this section.

**Right:** http and https

```apache
<VirtualHost *:80>
    ServerName a.example
</VirtualHost>
<VirtualHost *:8443>
    ServerName a.example
</VirtualHost>
```

Switch it off with `"vhost-duplicate-servername": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line vhost-duplicate-servername` above it.

### vhost-port-not-listened

A \<VirtualHost> uses a port that no Listen line opens.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/bind.html>

A virtual host only says which requests it takes. The `Listen` lines decide
which ports the server opens. A host for a port that no `Listen` line opens
loads without a message and never gets a request.

The rule needs to see the `Listen` lines, so it is quiet for a file that is
only a part of a configuration.

**Wrong:**

```apache
Listen 80
<VirtualHost *:443>
    ServerName a.example
</VirtualHost>
```

The `LoadModule` lines shown are the whole module list.

Reported on line 2, as warning:

> No Listen line opens port 443, so this virtual host never receives a request. Add "Listen 443" or change the port.

**Right:**

```apache
Listen 80
<VirtualHost *:80>
    ServerName a.example
</VirtualHost>
```

The `LoadModule` lines shown are the whole module list.

Switch it off with `"vhost-port-not-listened": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line vhost-port-not-listened` above it.

### vhost-wildcard-port-mix

Virtual hosts mix address forms for one port, so the more specific one answers every connection it covers.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/vhosts/details.html>

For each connection the server first picks the hosts whose address fits best,
and only then compares names among those. An exact address beats `*:80`, and
`*:80` beats `*`. So when hosts for one port are written in different forms,
the more specific form takes every request and the others get none, whatever
their `ServerName` says.

**Wrong:** a warning, the first section only answers on other ports

```apache
<VirtualHost *>
    ServerName a.example
</VirtualHost>
<VirtualHost *:80>
    ServerName b.example
</VirtualHost>
```

Reported on line 1, as warning:

> The virtual host on line 4 answers every connection on port 80, whatever the Host header says, so this section only answers on other ports. Write the port in both tags or in neither.

**Right:**

```apache
<VirtualHost *:80>
    ServerName a.example
</VirtualHost>
<VirtualHost *:80>
    ServerName b.example
</VirtualHost>
```

Switch it off with `"vhost-wildcard-port-mix": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line vhost-wildcard-port-mix` above it.

### listen-overlap

Two Listen lines open the same address and port.

- Default severity: error
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mpm_common.html#listen>

Two `Listen` lines for the same address and port cannot both open the socket.
When the two are written alike, `httpd -t` already fails with `Cannot define
multiple Listeners on the same IP:port`. A bare port and `*:port` count as
alike.

When they are written differently, as in `Listen 8080` and `Listen
127.0.0.1:8080`, or `localhost` and `127.0.0.1`, the check passes. The server
may then fail when it starts, with `Address already in use`. Those pairs are
reported as a warning.

**Wrong:**

```apache
Listen 8080
Listen 8080
```

The `LoadModule` lines shown are the whole module list. `httpd -t` refuses this one itself.

Reported on line 2, as error:

> The Listen on line 1 already opens this address and port, so the server refuses the configuration ("Cannot define multiple Listeners on the same IP:port"). Remove one of the two lines.

Fix offered: Remove this Listen line (manual).

**Right:**

```apache
Listen 8080
Listen 8443 https
```

The `LoadModule` lines shown are the whole module list.

Switch it off with `"listen-overlap": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line listen-overlap` above it.

## TLS

### ssl-engine-without-certificate

"SSLEngine on" is set where no certificate is configured, so the server refuses to start.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslcertificatefile>

`httpd -t` does not start mod_ssl, so it accepts `SSLEngine on` without a
certificate. The real start then stops with `AH02572: Failed to configure at
least one certificate and key`.

A certificate at server level counts for every virtual host. A key
without a certificate does not.

**Wrong:**

```apache
<VirtualHost *:8443>
    ServerName a.example
    SSLEngine on
</VirtualHost>
```

Reported on line 3, as error:

> SSLEngine is on, but no SSLCertificateFile applies to this virtual host, so the server refuses to start (AH02572). Add SSLCertificateFile and SSLCertificateKeyFile.

**Right:**

```apache
<VirtualHost *:8443>
    ServerName a.example
    SSLEngine on
    SSLCertificateFile "/etc/ssl/site.crt"
    SSLCertificateKeyFile "/etc/ssl/site.key"
</VirtualHost>
```

Switch it off with `"ssl-engine-without-certificate": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ssl-engine-without-certificate` above it.

### ssl-without-engine

A virtual host has TLS settings or uses port 443, but nothing switches TLS on.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslengine>

A virtual host with a certificate, or on port 443, that nothing switches TLS
on for speaks plain HTTP on that port. Browsers that connect with https fail
the handshake.

TLS is on with `SSLEngine on` in the host or the main server. It also comes
on without that line when a certificate applies and the host's protocol is
https: through `Protocol https`, or through a `Listen` line with the same
address and port that says `https` or uses port 443. With a wildcard `Listen`
the outcome depends on the system, and the rule then only leaves a note.

**Wrong:**

```apache
<VirtualHost *:8443>
    ServerName a.example
    SSLCertificateFile "/etc/ssl/site.crt"
    SSLCertificateKeyFile "/etc/ssl/site.key"
</VirtualHost>
```

Reported on line 1, as warning:

> This virtual host has a certificate, but nothing switches TLS on, so it serves plain HTTP. Add "SSLEngine on".

Fix offered: Add "SSLEngine on" (manual).

**Right:**

```apache
<VirtualHost *:443>
    ServerName a.example
    SSLEngine on
    SSLCertificateFile "/etc/ssl/site.crt"
    SSLCertificateKeyFile "/etc/ssl/site.key"
</VirtualHost>
```

Switch it off with `"ssl-without-engine": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line ssl-without-engine` above it.

### proxy-https-without-sslproxyengine

Requests are proxied to an https backend without "SSLProxyEngine on".

- Default severity: error
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#sslproxyengine>

Proxying to an `https://` or `wss://` backend needs `SSLProxyEngine on`.
Without it `httpd -t` passes, and every request for that backend fails with a
500 and `AH01961: failed to enable ssl support` in the log.

The line may stand in the virtual host, in the main server for all hosts, or
in a `<Proxy>` section. `https` in a `Redirect` or in `ProxyPassReverse` needs
nothing.

**Wrong:**

```apache
ProxyPass "/api/" "https://backend.example.com/api/"
```

Reported on line 1, as error:

> Nothing switches SSLProxyEngine on here, so every request for this https:// backend fails with an error 500 (AH01961). Add "SSLProxyEngine on".

Fix offered: Add "SSLProxyEngine on" (manual).

**Right:**

```apache
SSLProxyEngine on
ProxyPass "/api/" "https://backend.example.com/api/"
```

Switch it off with `"proxy-https-without-sslproxyengine": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line proxy-https-without-sslproxyengine` above it.

## Rewrite

### rewrite-without-engine

A RewriteRule is in a place where RewriteEngine is not On, so the server ignores it.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriteengine>

`RewriteRule` and `RewriteCond` lines do nothing until `RewriteEngine On`
applies to the place they stand in. The server ignores them without a message.

The nearest `RewriteEngine` line counts: the one in the same section, then
the sections around it, then the virtual host, then the main server. In a
`.htaccess` file or a part of a configuration the switch may be in a file the
tool does not see, so the finding is only a note there.

**Wrong:**

```apache
RewriteRule ^/old$ /new [R=301,L]
```

Reported on line 1, as warning:

> No "RewriteEngine On" applies here, so the server ignores this RewriteRule without a message. Add "RewriteEngine On" before the first rule.

Fix offered: Add "RewriteEngine On" before the first rule (manual).

**Right:**

```apache
RewriteEngine On
RewriteRule ^/old$ /new [R=301,L]
```

Switch it off with `"rewrite-without-engine": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-without-engine` above it.

### rewrite-cond-without-rule

A RewriteCond is not followed by a RewriteRule in the same context, so it has no effect.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewritecond>

A `RewriteCond` belongs to the next `RewriteRule` in the same section. When
none follows there, the server drops the condition. A rule in another section
does not count.

**Wrong:**

```apache
RewriteEngine On
RewriteRule ^/a$ /b [L]
RewriteCond %{HTTPS} !=on
```

Reported on line 3, as warning:

> No RewriteRule follows this RewriteCond at the top level of this file, so the server drops it. Put it right before the RewriteRule it belongs to, or remove it.

**Right:**

```apache
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]
```

Switch it off with `"rewrite-cond-without-rule": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-cond-without-rule` above it.

### rewrite-pattern-leading-slash-in-directory

A RewriteRule pattern in a directory context starts with ^/, which never matches there.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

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

**Wrong:**

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^/old\.html$ new.html [L]
</Directory>
```

Reported on line 3, as warning:

> In \<Directory> the server removes the directory path, slash included, before it tests the pattern, so "^/old\\.html&#36;" never matches. Write "^old\\.html&#36;".

Fix offered: Remove the "/" after "^" (manual).

**Right:**

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^old\.html$ new.html [L]
</Directory>
```

Switch it off with `"rewrite-pattern-leading-slash-in-directory": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-pattern-leading-slash-in-directory` above it.

### rewrite-pattern-no-leading-slash-at-server-level

A RewriteRule pattern at server level starts with ^ and a character other than /, which never matches there.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

At server level and in a virtual host the pattern is tested against the URL
path, which always starts with `/`. A pattern that starts with `^` and a
letter cannot match.

This is the mistake of the rule above in the other direction: rules moved from
a `.htaccess` file into the server configuration.

**Wrong:**

```apache
RewriteEngine On
RewriteRule ^old\.html$ /new.html [R=301,L]
```

Reported on line 2, as warning:

> At server level the path a RewriteRule tests starts with "/", so "^old\\.html&#36;" never matches. Write "^/old\\.html&#36;".

Fix offered: Add "/" after "^" (manual).

**Right:**

```apache
RewriteEngine On
RewriteRule ^/old\.html$ /new.html [R=301,L]
```

Switch it off with `"rewrite-pattern-no-leading-slash-at-server-level": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-pattern-no-leading-slash-at-server-level` above it.

### rewrite-invalid-flags

The flags of a RewriteRule or RewriteCond are not in square brackets, or hold a flag the directive does not have, so the server refuses the line.

- Default severity: error
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriteflags>

The third argument of `RewriteRule` and `RewriteCond` is a list of flags in
square brackets, with commas and no spaces between them. When a bracket is
missing, or a flag is not one the directive has, the server refuses to start.
In a `.htaccess` file every request for that folder fails with a 500.

A space is the usual cause. An argument ends at a space, so the server reads
`[R=301, L]` as `[R=301,` and finds no closing bracket. Another cause is a
flag of the other directive: `OR` belongs to `RewriteCond`, `L` to
`RewriteRule`.

**Wrong:** a space after the comma ends the argument

```apache
RewriteEngine On
RewriteRule ^/a$ /b [R=301, L]
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> An argument ends at a space, so the server reads "\[R=301," as all of the flags and finds no closing "]". The server refuses to start. Write the flags without spaces: "\[R=301,L]".

Fix offered: Remove the spaces in the flags (safe).

**Right:** names in any case, long names and values

```apache
RewriteEngine On
RewriteCond %{HTTPS} off [nc,OrNext]
RewriteCond %{HTTP_HOST} ^www\. [NV]
RewriteRule ^/a$ /b [redirect=permanent,Last,e=A:b,QSAppend]
```

Switch it off with `"rewrite-invalid-flags": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-invalid-flags` above it.

### rewrite-invalid-pattern

The pattern of a RewriteRule or RewriteCond is not a valid regular expression, so the server refuses the line.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

The server compiles every pattern when it reads the line. A group or a list of
characters that is never closed, a `)` too many, or a `*` with nothing before
it to repeat cannot be compiled, and the server refuses to start. In a
`.htaccess` file every request for that folder fails with a 500.

A pattern is a regular expression and not a file name with wildcards. `*.php`
is refused, `\.php$` is what was meant.

**Wrong:** a group that is not closed

```apache
RewriteEngine On
RewriteRule ^/a( /b [L]
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> "^/a(" is not a valid regular expression: a "(" has no ")" that closes it. The server refuses to start. Close the group, or write "\\(" for a plain bracket.

**Right:** brackets behind a backslash and in a list of characters

```apache
RewriteEngine On
RewriteRule ^/a\(b\)[()*+\]]$ /b [L]
```

Switch it off with `"rewrite-invalid-pattern": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-invalid-pattern` above it.

### rewrite-request-filename-at-server-level

A RewriteCond at server level tests %{REQUEST\_FILENAME} as a file, but there it still holds the URL path.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewritecond>

At server level the rewrite rules run before the server has mapped the URL to
a file. `%{REQUEST_FILENAME}` still holds the URL path there. A test such as
`!-f` on it is true for every request, because no file has that name.

The usual victim is the front-controller rules ("send everything that is not
a file to index.php") pasted from a `.htaccess` file into a virtual host:
they then send every request to the script, images and style sheets included.

**Wrong:** classic front-controller rules pasted into a vhost

```apache
<VirtualHost *:80>
    ServerName a.example
    RewriteEngine On
    RewriteCond %{REQUEST_FILENAME} !-f
    RewriteCond %{REQUEST_FILENAME} !-d
    RewriteRule ^ /index.html [L]
</VirtualHost>
```

Reported on line 4, as warning:

> At server level %{REQUEST\_FILENAME} still holds the URL path, not a file path, so "!-f" is true for every request. Test %{DOCUMENT\_ROOT}%{REQUEST\_URI}, or %{LA-U:REQUEST\_FILENAME} when an Alias maps the URL.

Fix offered: Test %{DOCUMENT\_ROOT}%{REQUEST\_URI} (manual); Test %{LA-U:REQUEST\_FILENAME} (the server looks the file up first) (manual).

**Right:**

```apache
RewriteEngine On
RewriteCond %{DOCUMENT_ROOT}%{REQUEST_URI} !-f
RewriteRule ^ /index.html [L]
```

Switch it off with `"rewrite-request-filename-at-server-level": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-request-filename-at-server-level` above it.

### rewrite-rules-dropped-by-nested-section

A \<Directory> with a mod\_rewrite directive replaces the rewrite rules of its parent directory.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriteoptions>

mod_rewrite does not merge the rules of a directory with those of the
directory above it. As soon as a `<Directory>` or `.htaccess` has one
mod_rewrite line of its own, even a lone `RewriteEngine On`, the rules of the
parent directory no longer run below it.

`RewriteOptions Inherit` in the child, or `InheritDown` in the parent, brings
them back.

**Wrong:**

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^maintenance$ maintenance.html [L]
</Directory>
<Directory "/srv/www/site/app">
    RewriteEngine On
</Directory>
```

Reported on line 6, as warning:

> The mod\_rewrite lines in this section replace the rules of \<Directory "/srv/www/site"> (line 1), so those rules do not run below "/srv/www/site/app". Add "RewriteOptions Inherit" here if they should.

**Right:** child has no rewrite directive

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^maintenance$ maintenance.html [L]
</Directory>
<Directory "/srv/www/site/app">
    Header set Cache-Control "no-cache"
</Directory>
```

Switch it off with `"rewrite-rules-dropped-by-nested-section": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-rules-dropped-by-nested-section` above it.

### rewrite-vhost-rules-not-inherited

Rewrite rules at server level do not run in a virtual host that does not inherit them.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriteoptions>

Rewrite rules written at server level, outside every `<VirtualHost>`, run
only for requests the main server handles itself. A virtual host does not
take them over unless it says `RewriteOptions Inherit`, or the main server
says `RewriteOptions InheritDown`.

On a server where every request goes to a virtual host, such rules never run.

**Wrong:**

```apache
RewriteEngine On
RewriteRule ^/\.well-known/ - [L]
<VirtualHost *:80>
    ServerName a.example
</VirtualHost>
```

Reported on line 2, as information:

> \<VirtualHost \*:80> on line 3 has no "RewriteOptions Inherit", so its requests skip the rules at server level. Add the option there if the rules should run.

**Right:**

```apache
RewriteEngine On
RewriteRule ^/\.well-known/ - [L]
<VirtualHost *:80>
    ServerName a.example
    RewriteOptions Inherit
</VirtualHost>
```

Switch it off with `"rewrite-vhost-rules-not-inherited": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-vhost-rules-not-inherited` above it.

### rewrite-unknown-variable

%{NAME} in a RewriteCond or RewriteRule is not a mod\_rewrite variable and expands to an empty string.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewritecond>

mod_rewrite has a fixed list of `%{NAME}` variables. Any other name gives an
empty string, and `httpd -t` accepts it. An environment variable is read with
`%{ENV:NAME}` and a request header with `%{HTTP:Name}`.

A common case is `%{UNIQUE_ID}`, which is an environment variable and not a
mod_rewrite variable.

**Wrong:**

```apache
RewriteEngine On
RewriteRule ^ - [E=CSP_NONCE:%{UNIQUE_ID}]
```

Reported on line 2, as warning:

> mod\_rewrite has no variable named UNIQUE\_ID, so %{UNIQUE\_ID} is always empty. An environment variable is read with %{ENV:UNIQUE\_ID}.

Fix offered: Replace with %{ENV:UNIQUE\_ID} (manual).

**Right:**

```apache
RewriteEngine On
RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]
```

Switch it off with `"rewrite-unknown-variable": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-unknown-variable` above it.

### rewrite-redirect-double-slash

A RewriteRule puts / in front of a value that already starts with /, which gives // in the target.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

At server level the text a pattern captures from the start of the path begins
with `/`. A target such as `https://www.example.com/$1` then gets two slashes:
`https://www.example.com//page`.

**Wrong:**

```apache
RewriteEngine On
RewriteRule ^(.*)$ https://www.example.com/$1 [R=301,L]
```

Reported on line 2, as warning:

> At server level &#36;1 already starts with "/", so this puts "//" into the target. Remove the "/" before &#36;1.

Fix offered: Remove the "/" before &#36;1 (manual).

**Right:**

```apache
RewriteEngine On
RewriteRule ^/(.*)$ https://www.example.com/$1 [R=301,L]
```

Switch it off with `"rewrite-redirect-double-slash": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-redirect-double-slash` above it.

### rewrite-in-non-directory-section

A RewriteRule is inside \<Location>, \<Files> or \<If>, where its pattern is matched against the file path.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

Inside `<Location>`, `<Files>` and `<If>` a `RewriteRule` runs as a
per-directory rule, but no directory path is cut off. The pattern is tested
against the whole file path, such as `/srv/www/site/index.html`, and not
against the URL. Patterns written for URLs do not match. The manual calls
rules in these sections unsupported.

A rule that does the same for every path, such as `RewriteRule ^ - [R=204,L]`,
works there and is not reported.

**Wrong:**

```apache
RewriteEngine On
<Location "/app">
    RewriteRule ^/app/(.*)$ /index.html [L]
</Location>
```

Reported on line 3, as information:

> Inside \<Location> the server tests a RewriteRule pattern against the whole file path, such as /srv/www/site/index.html, which the manual calls unsupported. Move the rule to the virtual host, and put the path of the \<Location> into its pattern.

**Right:** a pattern that matches everything does the same whatever path is tested

```apache
RewriteEngine On
<Location "/healthz">
    RewriteRule ^ - [R=204,L]
</Location>
```

Switch it off with `"rewrite-in-non-directory-section": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-in-non-directory-section` above it.

### rewrite-without-followsymlinks

Per-directory rewriting is on where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so every request there is answered 403.

- Default severity: error
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_rewrite.html#rewriterule>

Per-directory rewriting needs `Options FollowSymLinks` or
`SymLinksIfOwnerMatch` for the directory. When both are off, the server
answers every request below that directory with 403, also requests no rule
matches, and logs AH00670.

The default has `FollowSymLinks` on. It is lost through an `Options` line
without `+` or `-`, such as `Options Indexes` or `Options None`, which
replaces the whole set. A lone `RewriteEngine On` in the directory, or rules
in a directory above it, are enough to trigger the 403.

**Wrong:**

```apache
<Directory "/srv/www/app">
    Options Indexes
    RewriteEngine On
    RewriteRule ^old$ new [L]
</Directory>
```

Reported on line 2, as error:

> mod\_rewrite is on for "/srv/www/app", where Options has neither FollowSymLinks nor SymLinksIfOwnerMatch, so the server answers every request there with 403 (AH00670). Add "Options +FollowSymLinks".

Fix offered: Add "Options +FollowSymLinks" to this section (manual).

**Right:** default Options

```apache
<Directory "/srv/www/app">
    RewriteEngine On
    RewriteRule ^old$ new [L]
</Directory>
```

Switch it off with `"rewrite-without-followsymlinks": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line rewrite-without-followsymlinks` above it.

## Environment variables and request phases

### env-read-never-set

An environment variable is read but nothing in the configuration sets it.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/env.html>

A variable that nothing sets is empty wherever it is read. `Header` prints
the text `(null)` for `%{NAME}e`. A log line shows `-`. An `env=NAME`
condition is never true, and `Require env NAME` never lets anyone in.

The tool knows the variables the server sets by itself. Variables that
another file, the application or a module from outside the distribution sets
go into the `knownVariables` or `knownVariablePrefixes` setting. In a file
that is only a part of a configuration the finding is a note, because another
file may set the variable.

**Wrong:** prints X-Request-Id: (null)

```apache
Header set X-Request-Id "%{REQUEST_ID}e"
```

Reported on line 1, as warning:

> Nothing in this configuration sets REQUEST\_ID, so this prints "(null)". Set REQUEST\_ID, or correct the name if it is misspelt.

**Right:** set and read

```apache
SetEnvIf Origin "^https://app\.example\.com$" CORS_ORIGIN=$0
Header set Access-Control-Allow-Origin "%{CORS_ORIGIN}e" env=CORS_ORIGIN
```

Switch it off with `"env-read-never-set": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-read-never-set` above it.

### env-read-out-of-scope

An environment variable is read in a place that none of the directives that set it can reach.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/env.html>

Here the variable is set, but only for other requests than the ones the
reading line sees: in another virtual host, or in a `<Directory>` that does
not hold the directory of the reader. For the requests that reach the reader
the variable is as empty as one that is never set.

**Wrong:** sibling directories

```apache
<Directory "/srv/www/a">
    SetEnvIf Origin "^https://a\.example$" CORS_ORIGIN=$0
</Directory>
<Directory "/srv/www/b">
    Header set Access-Control-Allow-Origin "%{CORS_ORIGIN}e"
</Directory>
```

Reported on line 5, as warning:

> CORS\_ORIGIN is only set inside \<Directory "/srv/www/a"> (line 1), which does not cover this line, so here this prints "(null)". Set CORS\_ORIGIN in a place that covers this line.

**Right:** parent sets, child reads

```apache
<Directory "/srv/www/a">
    SetEnvIf Origin "^https://a\.example$" CORS_ORIGIN=$0
</Directory>
<Directory "/srv/www/a/api">
    Header set Access-Control-Allow-Origin "%{CORS_ORIGIN}e" env=CORS_ORIGIN
</Directory>
```

Switch it off with `"env-read-out-of-scope": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-read-out-of-scope` above it.

### env-cgi-variable-not-set

A header or log line reads a CGI variable from the environment, where it is not set for static files and proxied requests.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/expr.html#vars>

`REMOTE_ADDR`, `REQUEST_URI`, `HTTP_HOST` and the other CGI variables are put
into the environment only for requests that a CGI script or a server-side
include handles. For a static file or a proxied request `%{REMOTE_ADDR}e` in a
`Header` line prints `(null)`, and in a log format it prints `-`.

The same values are always there as expression variables: write
`"expr=%{REMOTE_ADDR}"`.

**Wrong:**

```apache
Header set X-Client-Ip "%{REMOTE_ADDR}e"
```

Reported on line 1, as warning:

> REMOTE\_ADDR is only in the environment for CGI and SSI requests, so for static files and proxied requests this prints "(null)". Use "expr=%{REMOTE\_ADDR}".

Fix offered: Use expression variables: "expr=..." (manual).

**Right:** expression variable

```apache
Header set X-Client-Ip "expr=%{REMOTE_ADDR}"
```

Switch it off with `"env-cgi-variable-not-set": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-cgi-variable-not-set` above it.

### env-rewrite-redirect-prefix

A per-directory RewriteRule sets a variable while it rewrites to another path, after which the variable is named REDIRECT\_VAR.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/custom-error.html#variables>

When a per-directory `RewriteRule` rewrites to another path, the server
starts the request again from the top. Every variable set so far is renamed
on the way: `SPA` becomes `REDIRECT_SPA`. A later line that reads `SPA` finds
it unset.

A rule with the target `-` does not rewrite, so its variables keep their
names. Rules at server level are not affected.

**Wrong:**

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^app/(.*)$ index.html [L,E=SPA:1]
    Header set X-Spa "yes" env=SPA
</Directory>
```

Reported on line 3, as warning:

> This rule rewrites to another path, so the request starts again and SPA is renamed REDIRECT\_SPA. Line 4 then finds SPA unset; read REDIRECT\_SPA there, or set SPA in a rule that does not rewrite ("RewriteRule ^ - \[E=SPA:...]").

**Right:** no rewrite, only a flag

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^ - [E=REQ_ID:%{ENV:UNIQUE_ID}]
    Header set X-Request-Id "%{REQ_ID}e"
</Directory>
```

Switch it off with `"env-rewrite-redirect-prefix": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-rewrite-redirect-prefix` above it.

### env-setenv-too-late

A variable set with SetEnv or PassEnv is read by a directive that runs before SetEnv does.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_env.html#setenv>

A request passes through fixed steps, and each directive runs at one of them.
`SetEnv` and `PassEnv` run late: after access control, after `<If>` conditions
and after the rewrite rules. A `Require env`, an `<If>`, a `RewriteCond` or a
`SetEnvIf` that reads such a variable always finds it unset, even when both
lines stand next to each other.

With `Require env` the result is a 403 for everyone. `SetEnvIf` runs early and
is the way to set a variable for these readers. `Header` and the log run late
enough to see `SetEnv`.

**Wrong:** Require env cannot see SetEnv (403 for everyone)

```apache
SetEnv allow_all 1
<Directory "/srv/www/site">
    Require env allow_all
</Directory>
```

Reported on line 3, as error:

> Require env is evaluated before SetEnv runs, so allow\_all is still unset here. Set it early instead: SetEnvIf Request\_URI "^" allow\_all=1.

Fix offered: Replace with SetEnvIf Request\_URI "^" allow\_all=1 (manual).

**Right:** Header runs late enough

```apache
SetEnv STAGE test
Header set X-Stage "%{STAGE}e"
```

Switch it off with `"env-setenv-too-late": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-setenv-too-late` above it.

### env-unique-id-at-server-level

UNIQUE\_ID is read by SetEnvIf or SetEnvIfExpr at server level, where it is only set when mod\_unique\_id is loaded before mod\_setenvif.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_unique_id.html>

mod_unique_id and a server-level `SetEnvIf` act at the same step, so they run
in the order of their `LoadModule` lines. When mod_setenvif is loaded first,
`UNIQUE_ID` is still empty when `SetEnvIf` reads it, and every request gets
the same empty value.

Inside `<Directory>` or `<Location>` the `SetEnvIf` runs later and sees the
id. So does mod_rewrite.

**Wrong:** setenvif loaded first, value is empty

```apache
LoadModule setenvif_module modules/mod_setenvif.so
LoadModule unique_id_module modules/mod_unique_id.so
SetEnvIfExpr "reqenv('UNIQUE_ID') =~ /(.*)/" CSP_NONCE=$1
```

The `LoadModule` lines shown are the whole module list.

Reported on line 3, as warning:

> mod\_setenvif is loaded before mod\_unique\_id, so this line runs first and UNIQUE\_ID is still empty. Move the line into a section such as \<Location "/">, where it runs after mod\_unique\_id.

**Right:** per-directory

```apache
<Directory "/srv/www/site">
    SetEnvIfExpr "md5(reqenv('UNIQUE_ID')) =~ /(.+)/" CSP_NONCE=$1
</Directory>
```

Switch it off with `"env-unique-id-at-server-level": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-unique-id-at-server-level` above it.

### env-ssl-variable-too-late

The HTTPS or an SSL\_ environment variable is read before mod\_ssl sets it.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_ssl.html#envvars>

mod_ssl puts `HTTPS` and the `SSL_` variables into the environment late in
the request. Access control, `<If>` conditions, `SetEnvIf` and `RewriteCond
%{ENV:HTTPS}` run before that and always read an empty value, with or without
TLS.

`%{HTTPS}` without `ENV:` is another thing: a variable of mod_rewrite and of
expressions that asks mod_ssl directly, and it works everywhere.

**Wrong:**

```apache
RewriteEngine On
RewriteCond %{ENV:HTTPS} !=on
RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]
```

Reported on line 2, as error:

> mod\_ssl sets the HTTPS environment variable only after RewriteCond is evaluated, so it is always empty here and this condition is true for every request, with TLS or without. Use %{HTTPS} instead.

Fix offered: Replace with %{HTTPS} (manual).

**Right:**

```apache
RewriteEngine On
RewriteCond %{HTTPS} !=on
RewriteRule ^ https://%{HTTP_HOST}%{REQUEST_URI} [R=301,L]
```

Switch it off with `"env-ssl-variable-too-late": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-ssl-variable-too-late` above it.

### env-directory-setenvif-too-late

A variable that a SetEnvIf inside a directory section sets is read earlier, by an \<If> condition or a server-level RewriteCond.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html#merging>

A `SetEnvIf` inside `<Directory>` runs when the server has found the
directory. `<If>` conditions and server-level rewrite rules are evaluated
before that. They read the variable while it is still unset.

A `SetEnvIf` at server level runs first of all and is seen by both.

**Wrong:**

```apache
<Directory "/srv/www/site">
    SetEnvIf Origin "^https://app\.example\.com$" CORS_OK
    <If "reqenv('CORS_OK') == '1'">
        Header set Access-Control-Allow-Credentials "true"
    </If>
</Directory>
```

Reported on line 3, as warning:

> \<If> conditions are evaluated before the SetEnvIf inside \<Directory> (line 2) runs, so CORS\_OK is still unset here. Move that line to server level, outside every section.

**Right:** server-level setter

```apache
SetEnvIf Origin "^https://app\.example\.com$" CORS_OK
<Directory "/srv/www/site">
    <If "reqenv('CORS_OK') == '1'">
        Header set Access-Control-Allow-Credentials "true"
    </If>
</Directory>
```

Switch it off with `"env-directory-setenvif-too-late": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line env-directory-setenvif-too-late` above it.

### setenvif-expr-attribute

"SetEnvIf Expr" tests a request header named Expr; it does not evaluate an expression.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvifexpr>

`SetEnvIf` and `SetEnvIfExpr` are two directives. In `SetEnvIf Expr "..."
VAR`, the word `Expr` is the name of a request header, and the text after it
is a regular expression for that header's value. No expression is evaluated.

Browsers send no `Expr` header, so the variable is never set. A client that
does send one decides the outcome.

**Wrong:** the case from the wild

```apache
SetEnvIf Expr "true" CSP_NONCE=%{md5:%{UNIQUE_ID}}
```

Reported on line 1, as warning:

> SetEnvIf Expr tests a request header named "Expr" with a regular expression; it does not evaluate an expression. Use SetEnvIfExpr.

Fix offered: Replace with SetEnvIfExpr (manual).

**Right:** the intended directive

```apache
SetEnvIfExpr "%{REQUEST_URI} =~ m#^/api/#" IS_API
```

Switch it off with `"setenvif-expr-attribute": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-expr-attribute` above it.

### setenvif-server-variable-attribute

SetEnvIf is given the name of a server variable, which it reads as a request header that the client controls.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvif>

The first argument of `SetEnvIf` is the name of a request header, or one of
six special names such as `Remote_Addr` and `Request_URI`. `HTTP_USER_AGENT`,
`QUERY_STRING` or `HTTPS` are none of these. The server looks for a request
header with that name first, and a client can send one to decide the test.

Write the header name (`User-Agent`), or test the server variable with
`SetEnvIfExpr`.

**Wrong:** CGI-style name instead of the header

```apache
SetEnvIf HTTP_USER_AGENT "bot" IS_BOT
```

Reported on line 1, as warning:

> SetEnvIf reads HTTP\_USER\_AGENT as the name of a request header, and browsers send no header with that name. Write the header name instead: User-Agent.

Fix offered: Replace HTTP\_USER\_AGENT with User-Agent (manual).

**Right:** special attribute, any case

```apache
SetEnvIf REQUEST_URI "\.gif$" IS_IMAGE
```

Switch it off with `"setenvif-server-variable-attribute": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-server-variable-attribute` above it.

### setenvif-attribute-not-a-name

The first argument of SetEnvIf is written as %{VAR} or holds a space, so it is taken as a pattern over header names and never matches.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvif>

When the first argument of `SetEnvIf` holds a character that cannot be in a
header name, the server takes it as a regular expression over the names of
all request headers. `%{HTTP_HOST}` or `X Forwarded For` match no header
name, so the line never applies.

**Wrong:** expression variable syntax

```apache
SetEnvIf %{HTTP_HOST} "^www\." HAS_WWW
```

Reported on line 1, as warning:

> SetEnvIf takes %{HTTP\_HOST} as a pattern for request header names, and no header name matches it, so this line never applies. Write the header name: Host.

Fix offered: Replace %{HTTP\_HOST} with Host (manual).

**Right:** header-name regex from the manual

```apache
SetEnvIf ^TS ^[a-z] HAVE_TS
```

Switch it off with `"setenvif-attribute-not-a-name": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-attribute-not-a-name` above it.

### setenvif-value-not-expanded

A value of SetEnv or of the SetEnvIf family holds %{...} or a function call, which is stored as literal text.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvif>

The value in `VAR=value` is stored as it is written. `SetEnv` replaces
nothing in it, and the `SetEnvIf` family replaces only `$0` to `$9`. A
`%{...}` or a function call such as `md5(...)` ends up in the variable as
literal text.

To compute a value, do it in the test of `SetEnvIfExpr` and capture the
result with a group: `SetEnvIfExpr "md5(...) =~ /(.+)/" VAR=$1`.

**Wrong:** function call in the value

```apache
SetEnvIfExpr "true" CSP_NONCE=%{md5:%{UNIQUE_ID}}
```

Reported on line 1, as warning:

> SetEnvIfExpr stores %{md5:%{UNIQUE\_ID}} as literal text: only &#36;0 to &#36;9 are replaced in a value. Compute the value in the test of a SetEnvIfExpr line and capture it with a group, as in SetEnvIfExpr "... =\~ /(.+)/" CSP\_NONCE=&#36;1.

**Right:** backreferences

```apache
SetEnvIf Request_URI "\.(.*)$" EXTENSION=$1
```

Switch it off with `"setenvif-value-not-expanded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-value-not-expanded` above it.

### setenvif-quoted-value-split

VAR="two words" in the SetEnvIf family is split at the space into two variables.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvif>

Quotes group words only when they start an argument. In `REALM="Admin area"`
they start in the middle, so the server splits at the space. `REALM` gets the
value `"Admin`, quote included, and a second variable named `area"` is set.

Put the quotes around the whole argument: `"REALM=Admin area"`.

**Wrong:**

```apache
SetEnvIf Request_URI "^/admin" REALM="Admin area"
```

Reported on line 1, as warning:

> The server splits this at the space: REALM gets the value \["Admin], with the quote mark in it, and a second variable named \[area"] is set. Quote the whole argument: "REALM=Admin area".

Fix offered: Quote the whole argument: "REALM=Admin area" (manual).

**Right:**

```apache
SetEnvIf Request_URI "^/admin" "REALM=Admin area"
```

Switch it off with `"setenvif-quoted-value-split": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-quoted-value-split` above it.

### setenvif-env-chain-spoofable

A SetEnvIf tests a variable set by an earlier SetEnvIf, which a client can override with a request header of the same name.

- Default severity: information
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvif>

`SetEnvIf NAME ...` looks for a request header called `NAME` first, and for a
variable of that name only when there is no such header. A test on a variable
that an earlier `SetEnvIf` set can therefore be decided by the client, with a
header of the same name.

This matters when the result guards access. `SetEnvIfExpr "reqenv('NAME') =~
/.../"` reads the variable only.

**Wrong:**

```apache
SetEnvIf Remote_Addr "^10\." internal
SetEnvIf internal 1 trusted
```

Reported on line 2, as information:

> A client can choose the result of this test by sending a request header named "internal", which SetEnvIf reads before the variable. Use SetEnvIfExpr "reqenv('internal') =\~ /1/", which reads the variable only.

Fix offered: Replace with SetEnvIfExpr "reqenv('internal') =\~ /1/" (manual).

**Right:** expression reads the variable, not a header

```apache
SetEnvIf Remote_Addr "^10\." internal
SetEnvIfExpr "reqenv('internal') == '1'" trusted
```

Switch it off with `"setenvif-env-chain-spoofable": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvif-env-chain-spoofable` above it.

### setenvifexpr-backref-without-match

A SetEnvIfExpr value uses &#36;0 to &#36;9, but the expression can be true without a =\~ match that fills them.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_setenvif.html#setenvifexpr>

`$1` in a `SetEnvIfExpr` value is filled by a `=~` match with a group in
brackets. Without such a match the value is undefined. The server may store an
empty string, reuse what an earlier line captured, or answer every request
with a 500 and AH01505. Which of these happens can change from one start to
the next.

**Wrong:**

```apache
SetEnvIfExpr "true" CSP_NONCE=$1
```

Reported on line 1, as error:

> &#36;1 has no value here: the expression has no =\~ match with a group. The server answers 500 (AH01505) or stores leftover data; capture the value with a group, as in =\~ /(.+)/.

**Right:**

```apache
SetEnvIfExpr "%{REQUEST_URI} =~ m#^/([^/]+)/#" APP=$1
```

Switch it off with `"setenvifexpr-backref-without-match": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line setenvifexpr-backref-without-match` above it.

## Headers and Content-Security-Policy

### header-early-env

A Header or RequestHeader with "early" reads an environment variable, and none is set that early.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#early>

A `Header` or `RequestHeader` line with `early` runs before everything else
in the request. No environment variable is set at that moment, so `%{NAME}e`
prints `(null)`.

**Wrong:**

```apache
SetEnvIf Origin "." HAS_ORIGIN=1
RequestHeader set X-Has-Origin "%{HAS_ORIGIN}e" early
```

Reported on line 2, as warning:

> With "early" this line runs before any environment variable is set, so %{HAS\_ORIGIN}e prints "(null)". Remove "early".

Fix offered: Remove "early" (manual).

**Right:**

```apache
RequestHeader set X-Debug "1" early
```

Switch it off with `"header-early-env": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line header-early-env` above it.

### header-early-in-section

A Header or RequestHeader with "early" is inside a section, where it is ignored.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#early>

`early` headers are handled before the server knows which directory or
location the request belongs to. Only lines at server level and directly in a
`<VirtualHost>` are looked at. Inside `<Directory>`, `<Location>`, `<If>` or a
`.htaccess` file a line with `early` loads and never runs.

**Wrong:**

```apache
<Location "/api">
    Header set X-Api-Version "2" early
</Location>
```

Reported on line 2, as warning:

> The server runs "early" lines only at server or virtual-host level, so inside \<Location> this line does nothing. Remove "early", or move the line out of the section.

Fix offered: Remove "early" (manual).

**Right:** server level

```apache
RequestHeader unset Proxy early
```

Switch it off with `"header-early-in-section": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line header-early-in-section` above it.

### header-set-and-always-duplicate

The same header is set both with "Header" and with "Header always", so normal responses carry it twice.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

mod_headers keeps the headers of `Header set` apart from those of
`Header always set`, and a normal response gets both. A header
that is set in both forms goes out twice.

For most headers that is untidy. For `Content-Security-Policy` the browser
enforces both copies, and with two different nonces nothing is allowed.

**Wrong:**

```apache
Header set X-Frame-Options "DENY"
Header always set X-Frame-Options "DENY"
```

Reported on line 2, as warning:

> X-Frame-Options is set with "Header" on line 1 and with "Header always" on line 2, so normal responses carry it twice. Keep the "always" line and put "Header onsuccess unset X-Frame-Options" before it.

**Right:** documented idiom

```apache
Header onsuccess unset X-Frame-Options
Header always set X-Frame-Options "DENY"
```

Switch it off with `"header-set-and-always-duplicate": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line header-set-and-always-duplicate` above it.

### header-table-mismatch

A "Header unset" or "Header edit" misses the header, because only one of the two lines has "always".

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

The server keeps the headers set with `always` apart from those set without
it. `Header unset X` and `Header edit X` see only the headers of their own
kind. When the header was set with the other form, the line finds nothing to
change and the header stays.

**Wrong:**

```apache
Header set X-Powered-By "example"
Header always unset X-Powered-By
```

Reported on line 2, as warning:

> This removes X-Powered-By only where it was set with "always", but line 1 sets it without "always". The header stays as it is; remove "always" here.

Fix offered: Remove "always" (manual).

**Right:**

```apache
Header set X-Powered-By "example"
Header unset X-Powered-By
```

Switch it off with `"header-table-mismatch": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line header-table-mismatch` above it.

### header-security-onsuccess-only

A security header is set without "always", so it is missing on the error pages and redirects that the server makes itself.

- Default severity: information
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

Without `always`, a header is added to the responses that a handler produced.
The pages the server makes itself do not get it: a 404 or 403 page, and the
redirect from http to https. For `Strict-Transport-Security`,
`X-Frame-Options` and similar headers these are responses that should carry
them too.

A policy with a nonce for each request is left alone, because a redirect has
no page to protect.

**Wrong:**

```apache
Header set Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

Reported on line 1, as information:

> Without "always" the server leaves Strict-Transport-Security off the error pages and redirects it makes itself, such as a 404 page or the redirect from http to https. Write "Header always set".

Fix offered: Add "always" (manual).

**Right:**

```apache
Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"
```

Switch it off with `"header-security-onsuccess-only": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line header-security-onsuccess-only` above it.

### csp-nonce-static

A Content-Security-Policy nonce is fixed text, so every response carries the same one.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

A nonce allows the scripts that carry it. It protects only when an attacker
cannot know it, so it must be new and random for each response. A nonce
written into the configuration is the same for every visitor, and anyone who
has seen one page can use it.

For scripts that never change, a hash (`'sha256-...'`) does the job without a
nonce.

**Wrong:**

```apache
Header set Content-Security-Policy "script-src 'self' 'nonce-2726c7f26c'"
```

Reported on line 1, as warning:

> This nonce is fixed text, so every response carries the same one and an attacker can reuse it. Use a new nonce for each response, or a hash such as 'sha256-...' for fixed scripts.

**Right:** hash

```apache
Header set Content-Security-Policy "script-src 'self' 'sha256-B2yPHKaXnvFWtRChIbabYmUBFZdVfKKXHbWtWidDVF8='"
```

Other rules still report this example: [header-security-onsuccess-only](#header-security-onsuccess-only), information.

Switch it off with `"csp-nonce-static": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line csp-nonce-static` above it.

### csp-nonce-unset-variable

A Content-Security-Policy nonce reads a variable that is unset or empty when the header is built.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

When the variable behind `'nonce-%{NAME}e'` is unset, the policy sent to the
browser reads `'nonce-(null)'`. No script in the page carries that nonce, so
the browser blocks them all.

The variable can be missing for each of the reasons the environment rules
cover: nothing sets it, it is set somewhere else, or it is set too late.

**Wrong:** nothing sets CSP\_NONCE

```apache
Header set Content-Security-Policy "script-src 'self' 'strict-dynamic' 'nonce-%{CSP_NONCE}e'"
```

Reported on line 1, as error:

> Nothing in this configuration sets CSP\_NONCE, so the policy has 'nonce-(null)' and browsers block the scripts that need it. Set CSP\_NONCE for these requests.

**Right:** the server in front sends a new nonce with each request

```apache
SetEnvIf X-App-Nonce "^([A-Za-z0-9+/=]{22,})$" CSP_NONCE=$1
Header set Content-Security-Policy "script-src 'self' 'strict-dynamic' 'nonce-%{CSP_NONCE}e'"
```

Switch it off with `"csp-nonce-unset-variable": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line csp-nonce-unset-variable` above it.

### csp-unsafe-inline-with-nonce

One Content-Security-Policy directive lists both 'unsafe-inline' and a nonce or hash, and browsers then ignore 'unsafe-inline'.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_headers.html#header>

Browsers that know nonces ignore `'unsafe-inline'` in a directive that also
has a nonce or a hash. Inline code without the nonce is blocked, although the
policy seems to allow it. The pair is sometimes written on purpose, for very
old browsers, so this is only a note.

**Wrong:**

```apache
Header set Content-Security-Policy "script-src 'self' 'unsafe-inline' 'nonce-%{CSP_NONCE}e'"
```

Reported on line 1, as information:

> Browsers ignore 'unsafe-inline' in script-src when a nonce or hash stands next to it, so inline code without the nonce or hash is blocked. Keep it only as a fallback for very old browsers.

**Right:**

```apache
Header set Content-Security-Policy "script-src 'self' 'unsafe-inline'"
```

Other rules still report this example: [header-security-onsuccess-only](#header-security-onsuccess-only), information.

Switch it off with `"csp-unsafe-inline-with-nonce": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line csp-unsafe-inline-with-nonce` above it.

### csp-nonce-predictable

A Content-Security-Policy nonce is taken from UNIQUE\_ID, which is unique but can be guessed.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_unique_id.html>

`UNIQUE_ID` is built to be different for each request, not to be secret. It
is made of the time in seconds, ten bytes that a server process picks once
when it starts, a counter and the number of the connection. Most of it stays
the same from one request to the next, so a person who has seen one value can
guess others. A hash of it adds nothing secret. A nonce should come from a
random source, usually the application.

**Wrong:** a file of a larger configuration

```apache
Header set Content-Security-Policy "script-src 'nonce-%{UNIQUE_ID}e'"
```

The text is a part of a larger configuration.

Reported on line 1, as information:

> This nonce comes from UNIQUE\_ID, which is unique but can be guessed: it is made of the time, ten bytes that a server process picks once, a counter and a connection number. Let the application create a random nonce, or use hashes.

**Right:** nonce supplied by the application behind the proxy

```apache
SetEnvIf X-App-Nonce "^([A-Za-z0-9+/=]{22,})$" APP_NONCE=$1
Header set Content-Security-Policy "script-src 'nonce-%{APP_NONCE}e'" env=APP_NONCE
```

Switch it off with `"csp-nonce-predictable": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line csp-nonce-predictable` above it.

### csp-nonce-not-in-page

A per-request nonce is sent in the header, but nothing in the configuration can put the same value into the page.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_include.html>

A nonce works only when the same value is in the header and in the `<script
nonce="...">` tags of the page. The server can put a variable into a static
page with a server-side include only. `Substitute` does not fill in
variables.

When nothing in the configuration can carry the value into the page (no
include filter, no backend or script that receives it), the nonce in the page
cannot match and the browser blocks the scripts.

**Wrong:**

```apache
<Directory "/srv/www/site">
    RewriteEngine On
    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]
    Header set Content-Security-Policy "script-src 'nonce-%{CSP_NONCE}e'"
</Directory>
```

Reported on line 4, as information:

> No SSI filter, script or backend here can put CSP\_NONCE into the page. If nothing else does, the nonce in the HTML cannot match and browsers block the scripts. Let the application that makes the page set the nonce, or use hashes.

**Right:** SSI can echo the variable

```apache
<Directory "/srv/www/site">
    Options +IncludesNOEXEC
    AddOutputFilter INCLUDES .html
    RewriteEngine On
    RewriteRule ^ - [E=CSP_NONCE:%{ENV:UNIQUE_ID}]
    Header set Content-Security-Policy "script-src 'nonce-%{CSP_NONCE}e'"
</Directory>
```

Other rules still report this example: [csp-nonce-predictable](#csp-nonce-predictable), information.

Switch it off with `"csp-nonce-not-in-page": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line csp-nonce-not-in-page` above it.

## Access control

### limit-leaves-methods-open

An access rule is inside \<Limit>, so it only applies to the listed methods.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#limit>

Rules inside `<Limit GET POST>` apply to the listed methods only. A request
with any other method (`PUT`, `DELETE`, a made-up one) is not checked by
them. What looks like "require a login" is "require a login for GET and
POST".

`<LimitExcept>` is the safe form: it covers every method that is not listed.

**Wrong:**

```apache
<Directory "/srv/www/private">
    AuthType Basic
    AuthName "Private"
    AuthUserFile "/srv/www/.htpasswd"
    <Limit GET POST>
        Require valid-user
    </Limit>
</Directory>
```

Reported on line 5, as warning:

> Inside \<Limit GET POST> the access rules apply only to the listed methods, and every other method is left open. Use \<LimitExcept>, or remove the \<Limit>.

**Right:** \<LimitExcept> in the same section covers the other methods

```apache
<Directory "/srv/www/dav">
    <Limit GET HEAD OPTIONS>
        Require all granted
    </Limit>
    <LimitExcept GET HEAD OPTIONS>
        Require ip 10.0.0.0/8
    </LimitExcept>
</Directory>
```

Switch it off with `"limit-leaves-methods-open": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line limit-leaves-methods-open` above it.

### limit-method-spelling

A method in \<Limit> or \<LimitExcept> is not in upper case, or the list uses commas, so it does not match the real method.

- Default severity: error
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#limit>

Method names are compared exactly. `<Limit get>` defines a new method called
`get` and leaves `GET` alone. A comma list is the same kind of slip: `<Limit
GET,POST>` names one method, `GET,POST`. In both cases nothing is limited,
and `httpd -t` passes.

**Wrong:**

```apache
<Directory "/srv/www/private">
    <Limit get post>
        Require all denied
    </Limit>
</Directory>
```

Reported on line 2, as error:

> Method names are case-sensitive: "get" does not match GET requests, so this \<Limit> does not restrict them. Write GET.

Fix offered: Replace with GET (manual).

**Right:**

```apache
<Directory "/srv/www/private">
    <LimitExcept GET POST>
        Require all denied
    </LimitExcept>
</Directory>
```

Switch it off with `"limit-method-spelling": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line limit-method-spelling` above it.

### access-compat-mixed-with-require

Order, Allow, Deny or Satisfy are used together with Require, and the two sets of rules are combined in a way that is easy to get wrong.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/upgrading.html#access>

`Order`, `Allow` and `Deny` are the access rules of httpd 2.2, kept alive by
mod_access_compat. `Require` is the 2.4 way. When both apply to a request,
the server checks them separately and the request must pass both, which is
rarely what the mix was meant to do.

`Satisfy Any` turns that around: passing the old rules is then enough, and
the `Require` lines are not looked at.

**Wrong:**

```apache
<Directory "/srv/www/site">
    Order allow,deny
    Allow from all
    Require all granted
</Directory>
```

Reported on line 2, as information:

> The server checks the Order and Allow lines and the Require lines separately here, and a request must pass both. Use Require lines only.

Fix offered: Remove the Order and Allow lines (manual).

**Right:**

```apache
<Directory "/srv/www/site">
    Require all granted
</Directory>
```

Switch it off with `"access-compat-mixed-with-require": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line access-compat-mixed-with-require` above it.

### require-all-granted-with-others

"Require all granted" stands next to other Require lines, which makes them pointless.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_authz_core.html#requireany>

Several `Require` lines in one section are alternatives: one match is enough.
`Require all granted` always matches. Next to it, `Require ip ...` or
`Require valid-user` decide nothing, and everyone gets in.

Put the lines in `<RequireAll>` when all of them must hold.

**Wrong:**

```apache
<Directory "/srv/www/admin">
    Require all granted
    Require ip 10.0.0.0/8
</Directory>
```

Reported on line 2, as warning:

> Require lines in one section are alternatives, so "Require all granted" lets every request in and the other conditions have no effect. Put them in \<RequireAll>, or remove this line.

**Right:**

```apache
<Directory "/srv/www/admin">
    Require ip 10.0.0.0/8
</Directory>
```

Switch it off with `"require-all-granted-with-others": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line require-all-granted-with-others` above it.

### require-user-without-authtype

A Require asks for a logged-in user but no AuthType applies, so the server answers 500.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_authn_core.html#authtype>

`Require valid-user`, `Require user` and `Require group` need to know who the
visitor is, and that needs `AuthType` with its settings. Without them the
server does not ask for a password. It answers 500 and logs `AH00027: No
authentication done but request not allowed without authentication`.

**Wrong:**

```apache
<Directory "/srv/www/private">
    Require valid-user
</Directory>
```

Reported on line 2, as error:

> "Require valid-user" needs a logged-in user, but no AuthType applies here, so the server answers 500 (AH00027) and never asks for a password. Add AuthType and its settings to this section.

**Right:**

```apache
<Directory "/srv/www/private">
    AuthType Basic
    AuthName "Private"
    AuthUserFile "/srv/www/.htpasswd"
    Require valid-user
</Directory>
```

Switch it off with `"require-user-without-authtype": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line require-user-without-authtype` above it.

### allowoverride-in-regex-section

AllowOverride is inside \<DirectoryMatch> or \<Directory \~>, where it is ignored.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#allowoverride>

`AllowOverride` is read only in a plain `<Directory>` section. In
`<DirectoryMatch>` and `<Directory ~ ...>` the server accepts the line and
ignores it. The `.htaccess` files there keep the rights they had.

**Wrong:**

```apache
<DirectoryMatch "^/srv/www/[^/]+/public">
    AllowOverride All
</DirectoryMatch>
```

Reported on line 2, as warning:

> The server ignores AllowOverride in \<DirectoryMatch>, because the section matches by regular expression. Move the line to a plain \<Directory> section.

**Right:**

```apache
<Directory "/srv/www">
    AllowOverride None
</Directory>
```

Switch it off with `"allowoverride-in-regex-section": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line allowoverride-in-regex-section` above it.

### allowoverride-unset

No AllowOverride applies to a served directory, so .htaccess files are read and any directive in them causes a 500.

- Default severity: information
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#allowoverride>

When no `AllowOverride` line applies to a served directory, the server reads
the `.htaccess` files there on each request. What it finds is not allowed to
set anything, so any directive in such a file gives a 500.

`AllowOverride None` in `<Directory "/">` tells the server not to look. That
is faster and safer. This rule needs the whole configuration.

**Wrong:**

```apache
DocumentRoot "/srv/www/site"
<Directory "/srv/www/site">
    Require all granted
</Directory>
```

Reported on line 1, as information:

> No AllowOverride applies to "/srv/www/site", so the server reads .htaccess files there and answers 500 when one holds a directive. Add "AllowOverride None" in \<Directory "/">, or allow what the files need.

**Right:**

```apache
<Directory "/">
    AllowOverride None
    Require all denied
</Directory>
DocumentRoot "/srv/www/site"
<Directory "/srv/www/site">
    Require all granted
</Directory>
```

Switch it off with `"allowoverride-unset": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line allowoverride-unset` above it.

## Paths and proxying

### section-path-not-absolute

A \<Directory> path is not absolute, so what it matches depends on how the server is started, or a \<Location> path does not start with /, so it never matches.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/sections.html#file-and-web>

A `<Directory>` path that does not start with `/` is not looked up under
`ServerRoot` or `DocumentRoot`. The server joins it to its working
directory. For a server that runs in the background that is `/`, so the
section covers nothing that was meant. A `<Location>` path without a leading `/`
matches no URL at all. `httpd -t` accepts both.

**Wrong:** joined to the folder the server runs in, which is "/" for a background start

```apache
<Directory "htdocs/app">
    Require all denied
</Directory>
```

Reported on line 1, as warning:

> "htdocs/app" is not a full path, so the server joins it to the directory it runs in, which is "/" when it runs as a service, and never to ServerRoot or DocumentRoot. Write the whole path, starting with "/".

**Right:** a wildcard path that starts with /

```apache
<Directory "/home/*/public_html">
    Options -Indexes
</Directory>
```

Switch it off with `"section-path-not-absolute": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line section-path-not-absolute` above it.

### files-section-with-slash

A \<Files> or \<FilesMatch> argument holds a /, but these sections only see the file name.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#files>

`<Files>` and `<FilesMatch>` see the last part of the path only, the file
name. An argument with a folder in it, such as `<Files
"/srv/www/site/config.php">`, never matches, and the rules inside protect
nothing.

**Wrong:**

```apache
<Files "/srv/www/site/config.php">
    Require all denied
</Files>
```

Reported on line 1, as error:

> \<Files> sees only the file name, not the directories before it, so "/srv/www/site/config.php" never matches and the access rules in this section protect nothing. Put the section inside a \<Directory> and keep only the file name, or use \<Location>.

**Right:**

```apache
<Files "config.php">
    Require all denied
</Files>
```

Switch it off with `"files-section-with-slash": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line files-section-with-slash` above it.

### redirect-trailing-slash-mismatch

Only one of the two paths of a Redirect ends with /, which glues two path parts together or doubles a slash in the target.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_alias.html#redirect>

`Redirect` cuts the first path off the request and glues the rest to the
target as it is. When only one of the two ends in `/`, the join goes wrong.
`Redirect / https://www.example.com` sends `/foo` to
`https://www.example.comfoo`.

**Wrong:** http://www.example.comfoo

```apache
Redirect permanent / https://www.example.com
```

Reported on line 1, as warning:

> The rest of the request path is added to the target as it is, so "/foo" is redirected to "https://www.example.comfoo". End the target with "/" as well.

Fix offered: Add "/" to the end of the target (manual).

**Right:**

```apache
Redirect permanent / https://www.example.com/
```

Switch it off with `"redirect-trailing-slash-mismatch": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line redirect-trailing-slash-mismatch` above it.

### alias-trailing-slash-mismatch

The URL path of an Alias ends with / but the file path does not.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_alias.html#alias>

`Alias` swaps the URL path for the file path and keeps the rest. With `Alias
"/static/" "/srv/www/static"`, a request for `/static/x` is looked up as
`/srv/www/staticx`, and the answer is 404. The other way round, a slash on the
file path only, works.

**Wrong:**

```apache
Alias "/static/" "/srv/www/static"
```

Reported on line 1, as warning:

> "/static/" ends with "/" and "/srv/www/static" does not, so "/static/x" is looked up as "/srv/www/staticx". End both with "/" or neither.

Fix offered: Add "/" to the end of the file path (manual).

**Right:**

```apache
Alias "/static/" "/srv/www/static/"
```

Switch it off with `"alias-trailing-slash-mismatch": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line alias-trailing-slash-mismatch` above it.

### proxypass-trailing-slash-mismatch

Only one of the path and the backend URL of a ProxyPass ends with /.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_proxy.html#proxypass>

`ProxyPass` swaps the path for the backend URL and keeps the rest, like
`Alias`. A slash on one side only gives the backend `/api//x` or `/apix`.

**Wrong:**

```apache
ProxyPass "/api" "http://127.0.0.1:8080/api/"
```

Reported on line 1, as warning:

> The backend URL ends with "/" and "/api" does not, so "/api/x" is sent to "http://127.0.0.1:8080/api//x". End both with "/" or neither.

Fix offered: Remove the "/" at the end of the backend URL (manual).

**Right:**

```apache
ProxyPass "/api/" "http://127.0.0.1:8080/api/"
```

Switch it off with `"proxypass-trailing-slash-mismatch": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line proxypass-trailing-slash-mismatch` above it.

### proxypass-shadowed

A ProxyPass is never reached because an earlier ProxyPass already matches its path.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_proxy.html#proxypass>

`ProxyPass` lines are tried in the order they are written, and the first
match wins. A line for `/api/` after a line for `/` is never used. The same
goes for an exclusion (`ProxyPass /static !`) that comes too late.

The lines of the main server are tried before those of a virtual host.

**Wrong:**

```apache
ProxyPass "/" "http://127.0.0.1:8080/"
ProxyPass "/api/" "http://127.0.0.1:9090/"
```

Reported on line 2, as warning:

> "/api/" is already matched by the ProxyPass for "/" on line 1, which comes first, so this line is never used. Move this line above it.

Fix offered: Move this line above line 1 (manual).

**Right:**

```apache
ProxyPass "/api/" "http://127.0.0.1:9090/"
ProxyPass "/" "http://127.0.0.1:8080/"
```

Switch it off with `"proxypass-shadowed": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line proxypass-shadowed` above it.

## The rest

### invalid-options

An Options line mixes words with and without a sign, or holds a word that is no option, so the server refuses it.

- Default severity: error
- Fix: safe
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#options>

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

**Wrong:** a word with a sign, then one without

```apache
<Directory "/srv/www">
    Options -Indexes FollowSymLinks
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> The words of an Options line must all start with "+" or "-", or none of them may, and "FollowSymLinks" breaks that. The server refuses to start. Words with a sign change what is inherited, words without one replace it, so choose one form for the line.

**Right:** every word has a sign

```apache
<Directory "/srv/www">
    Options -Indexes +FollowSymLinks
</Directory>
```

Switch it off with `"invalid-options": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line invalid-options` above it.

### invalid-value

A line holds a word, an address, a port, a number, a format or a pattern that the server refuses.

- Default severity: error
- Fix: safe or manual, depending on the case
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/directives.html>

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

**Wrong:**

```apache
<Directory "/srv/www/private">
    Require all deny
</Directory>
```

`httpd -t` refuses this one itself.

Reported on line 2, as error:

> "Require all" takes "granted" or "denied", not "deny". The server refuses to start. Write "denied".

Fix offered: Replace with denied (manual).

**Right:**

```apache
<Directory "/srv/www/private">
    Require all denied
</Directory>
```

Switch it off with `"invalid-value": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line invalid-value` above it.

### invalid-expression

An expression, as in \<If> or Require expr, has a mistake that makes the server refuse the line.

- Default severity: error
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/expr.html>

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

**Wrong:** text in an expression needs quotes

```apache
<If "%{HTTP_HOST} == example.com">
    Header set X-Site "main"
</If>
```

`httpd -t` refuses this one itself.

Reported on line 1, as error:

> The text example.com is not in quotes. The server refuses to start. Put quotes around it: 'example.com'.

**Right:** quotes around the text

```apache
<If "%{HTTP_HOST} == 'example.com'">
    Header set X-Site "main"
</If>
```

Switch it off with `"invalid-expression": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line invalid-expression` above it.

### includes-filter-without-options

The INCLUDES filter is switched on where Options allows neither Includes nor IncludesNOEXEC.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_include.html>

Server-side includes need two things: the INCLUDES filter and `Options
Includes` or `IncludesNOEXEC` for the directory. With the filter alone the
server logs AH01374 on every request, takes the filter out and sends the page
with its `<!--#...-->` tags unparsed.

`Options` lines without `+` or `-` replace the set of the directory above, so
the option is easy to lose on the way down.

**Wrong:** only +FollowSymLinks -Indexes, no Includes

```apache
<Directory "/srv/www/app">
    Options +FollowSymLinks -Indexes
    SetOutputFilter INCLUDES
</Directory>
```

Reported on line 3, as warning:

> The INCLUDES filter needs Options Includes or IncludesNOEXEC, and neither is on here, so the server sends the pages with their SSI tags unparsed (AH01374). Add "Options +IncludesNOEXEC".

Fix offered: Add "Options +IncludesNOEXEC" to allow server-side includes here (manual).

**Right:**

```apache
<Directory "/srv/www/app">
    Options +FollowSymLinks -Indexes +IncludesNOEXEC
    AddOutputFilter INCLUDES .html
</Directory>
```

Switch it off with `"includes-filter-without-options": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line includes-filter-without-options` above it.

### customlog-undefined-nickname

CustomLog names a log format that no LogFormat defines, so that word is written on every line.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_log_config.html#customlog>

The second argument of `CustomLog` is a format string or the nickname of a
`LogFormat` line. When no `LogFormat` defines the nickname, the server takes
the word as the format. Every line of the log is then that one word.

In a file that is only a part of a configuration the finding is a note at
most, because the nicknames are usually defined in the main file.

**Wrong:**

```apache
LoadModule log_config_module modules/mod_log_config.so
CustomLog "logs/access_log" combined
```

The `LoadModule` lines shown are the whole module list.

Reported on line 2, as warning:

> No LogFormat defines the nickname "combined", so the server writes the text "combined" on every log line. Define it with LogFormat, or fix the name.

**Right:**

```apache
LogFormat "%h %l %u %t \"%r\" %>s %b" common
CustomLog "logs/access_log" common
```

Switch it off with `"customlog-undefined-nickname": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line customlog-undefined-nickname` above it.

### errordocument-text-looks-like-path

The ErrorDocument argument looks like a file name without a leading /, so it is sent as the message text.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/core.html#errordocument>

The argument of `ErrorDocument` is a URL, a path that starts with `/`, or a
message. Anything else is a message. `ErrorDocument 404 notfound.html` sends
the visitor the text "notfound.html".

**Wrong:**

```apache
ErrorDocument 404 notfound.html
```

Reported on line 1, as warning:

> Without a leading "/" the server sends the text "notfound.html" as the error page. Write "/notfound.html" to serve the file.

Fix offered: Add the leading "/" (manual).

**Right:**

```apache
ErrorDocument 404 /notfound.html
```

Switch it off with `"errordocument-text-looks-like-path": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line errordocument-text-looks-like-path` above it.

### expires-without-active

ExpiresDefault or ExpiresByType is used where ExpiresActive is not On.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_expires.html#expiresactive>

`ExpiresDefault` and `ExpiresByType` only describe what mod_expires would do.
Without `ExpiresActive On` for the same place it adds no `Expires` and no
`Cache-Control` header.

**Wrong:**

```apache
ExpiresByType image/png "access plus 1 year"
```

Reported on line 1, as warning:

> ExpiresActive is not On here, so the server adds no Expires or Cache-Control header and this line does nothing. Add "ExpiresActive On".

Fix offered: Add "ExpiresActive On" above this line (manual).

**Right:**

```apache
ExpiresActive On
ExpiresByType image/png "access plus 1 year"
```

Switch it off with `"expires-without-active": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line expires-without-active` above it.

### substitute-without-filter

A Substitute rule is used where the SUBSTITUTE filter is not switched on.

- Default severity: warning
- Fix: manual
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_substitute.html#substitute>

A `Substitute` line is a rule for the SUBSTITUTE output filter. The filter
runs only where `AddOutputFilterByType SUBSTITUTE ...` or `SetOutputFilter
SUBSTITUTE` switches it on. Without that, nothing is replaced.

**Wrong:**

```apache
<Location "/app">
    Substitute "s|http://old.example.com|https://new.example.com|n"
</Location>
```

Reported on line 2, as warning:

> No directive switches the SUBSTITUTE filter on here, so the server never applies this rule. Add "AddOutputFilterByType SUBSTITUTE text/html" or "SetOutputFilter SUBSTITUTE".

Fix offered: Add "AddOutputFilterByType SUBSTITUTE text/html" above this line (manual).

**Right:**

```apache
<Location "/app">
    AddOutputFilterByType SUBSTITUTE text/html
    Substitute "s|http://old.example.com|https://new.example.com|n"
</Location>
```

Switch it off with `"substitute-without-filter": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line substitute-without-filter` above it.

### substitute-variable-not-expanded

The replacement of a Substitute rule holds %{...}, which is inserted as literal text.

- Default severity: warning
- Fix: none
- Apache manual: <https://httpd.apache.org/docs/2.4/mod/mod_substitute.html#substitute>

`Substitute` replaces text with text. It does not fill in `%{NAME}e` or any
other variable, so that text lands in the page as it is.

To print a variable in a page, use a server-side include: `<!--#echo
var="NAME" -->`.

**Wrong:**

```apache
AddOutputFilterByType SUBSTITUTE text/html
Substitute "s|__NONCE__|%{CSP_NONCE}e|"
```

Reported on line 2, as warning:

> Substitute does not fill in "%{CSP\_NONCE}e": the server puts that text into the page as it is. To print a variable in a page, use a server-side include, \<!--#echo var="CSP\_NONCE" -->.

**Right:**

```apache
AddOutputFilterByType SUBSTITUTE text/html
Substitute "s|http://old.example.com|https://new.example.com|n"
```

Switch it off with `"substitute-variable-not-expanded": "off"` in the `rules` setting. For one line, write `# httpd-lint: disable-next-line substitute-variable-not-expanded` above it.

### unused-disable-comment

A comment that switches rules off silences nothing, so it can be removed.

- Default severity: information
- Fix: none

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

**Wrong:** the line below has nothing to report

```apache
# httpd-lint: disable-next-line deprecated-directive
MaxRequestWorkers 150
```

Reported on line 1, as information:

> "deprecated-directive" reports nothing on the lines this comment covers. The comment can be removed.

**Right:** the comment silences the finding on the next line

```apache
# httpd-lint: disable-next-line deprecated-directive
NameVirtualHost *:80
```

Switch it off with `"unused-disable-comment": "off"` in the `rules` setting. A comment does not switch this rule off.
