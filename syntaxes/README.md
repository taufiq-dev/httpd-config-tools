# The grammar

`httpd-config.tmLanguage.json` is the TextMate grammar for Apache httpd
configuration files. Its scope name is `source.httpd-config` and the language
id is `httpd-config`. Both names were chosen to differ from `apacheconf` and
`source.apacheconf`, which other Apache extensions for VS Code use. VS Code
keeps one grammar file for each scope name, so with a shared name one of the
two grammars would replace the other.

The grammar colours a file. It does not check it. Whether a directive exists,
and what its arguments mean, is the job of the checker.

## How it reads a file

It follows what httpd does, not what the documentation suggests.

- **The first word of a line is the directive.** There is no list of directive
  names, so a new or third-party directive looks like any other.
- **`#` starts a comment only as the first thing on a line.** Anywhere else it
  is an ordinary character.
- **A backslash right before the line end joins the next line on.** This holds
  for directives, section tags, quoted strings and comments. A line that starts
  with `#` after a continued line is part of that line, not a comment.
- **`<Name ...>` and `</Name>` at the start of a line are section tags**,
  whatever the name. The opening tag ends at the last `>` of the line, so
  `<IfVersion >= 2.4>` and `<If "%{REQUEST_URI} =~ m#^/a>b#">` are read right.
  httpd drops text after that `>` without a word, so it is shown as a comment.
- **A quote opens a string only at the start of a word.** The escapes are `\\`
  and a backslash before the quote that opened the string. A string that is
  never closed stops at the end of its line.
- **Numbers, `On` and `Off` are scoped only as whole words** outside strings.
- **Template tags** (`{{...}}`, `{{{...}}}`, `{{{{...}}}}`) are scoped wherever
  they are: in a string, inside a word, alone on a line, or before a directive.
  A tag counts only when it is closed on the same line. `{{!-- ... --}}` is the
  one tag that may span lines.

A few directives get more detail, because it is cheap and cannot go wrong for
other directives: the condition, action and header name of `Header` and
`RequestHeader`, the module and path of `LoadModule`, the name after `Define`
and `UnDefine`, the method list of `<Limit>` and `<LimitExcept>`, and the flag
list of `RewriteRule` and `RewriteCond`.

## Scopes

Every scope ends in `.httpd-config`, except those of template tags, which end
in `.handlebars`.

| Text                               | Scope                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `# comment`                        | `comment.line.number-sign`, the `#` also `punctuation.definition.comment`                                         |
| directive name                     | `keyword.other.directive support.function.directive`, inside `meta.directive`                                     |
| `<Name ...>`                       | `meta.tag.section.begin`: `punctuation.definition.tag.begin`, `entity.name.tag`, `punctuation.definition.tag.end` |
| `</Name>`                          | `meta.tag.section.end`, with the same three scopes inside                                                         |
| unquoted section argument          | `string.unquoted.argument`                                                                                        |
| `>=`, `~`, `!` in a section tag    | `keyword.operator.comparison`, `keyword.operator.logical`                                                         |
| text after a tag's closing `>`     | `comment.line.ignored`                                                                                            |
| `"..."`, `'...'`                   | `string.quoted.double`, `string.quoted.single`, quotes `punctuation.definition.string.begin` and `.end`           |
| `\"`, `\\` in a string             | `constant.character.escape`                                                                                       |
| `\` at the end of a line           | `constant.character.escape.line-continuation`                                                                     |
| `${NAME}`, the name after Define   | `variable.other.define`                                                                                           |
| `%{NAME}`, `%{NAME}e`              | `variable.language`, the letter after it `storage.type.format`                                                    |
| `$1`, `%1`                         | `variable.language.back-reference`                                                                                |
| `env=NAME`, `env=!NAME`            | `meta.env-clause`: `keyword.other.env`, `keyword.operator.assignment`, `variable.other.environment`               |
| `80`, `2.4`, `2.4.67`              | `constant.numeric.integer`, `.decimal`, `.version`                                                                |
| `192.0.2.1`, `10.0.0.0/8`          | `constant.numeric.ip-address.ipv4`                                                                                |
| `*:80`, `[::1]:80`                 | `constant.language.wildcard`, `constant.numeric.ip-address.ipv6`, `constant.numeric.integer.port`                 |
| `On`, `Off`                        | `constant.language.boolean`                                                                                       |
| `[R=301,L]` on a rewrite line      | `meta.flags`: `storage.modifier.flag`, `keyword.operator.assignment`, `punctuation.separator.flag`                |
| Header action, condition, name     | `keyword.other.action`, `storage.modifier.condition`, `entity.other.attribute-name.header`                        |
| LoadModule identifier, path        | `entity.name.type.module`, `string.unquoted.path`                                                                 |
| method in `<Limit>`                | `constant.language.http-method`                                                                                   |
| `{{value}}`, `{{{value}}}`         | `meta.embedded.inline.handlebars`                                                                                 |
| `{{#if x}}`, `{{/if}}`, `{{else}}` | `meta.embedded.block.handlebars`, the word `keyword.control.handlebars`                                           |
| `{{! note }}`, `{{!-- note --}}`   | `comment.block.handlebars`                                                                                        |

The directive name carries two scopes on purpose. A theme colours a token by
its innermost scope that has a rule, and the last scope in a name is the
innermost. Themes that colour `support.function` use that colour. The others
fall back to the `keyword` colour. The order must stay as it is.

Regular expression arguments get no scope of their own. Nothing in the syntax
tells a pattern from any other word.

## Known limits

- `"a""b"` is two words for httpd. The second quote does not start a word here,
  so only `"a"` is scoped as a string.
- A continuation that joins two halves of one word (`Server\` and `Name` on the
  next line) is scoped as a name and an argument.
- A number or a quote right after a value tag, as in `{{base}}80`, is scoped as
  if it started a word. That is the price of reading `{{#if x}}On{{/if}}` right.
- `{{` and `}}` on one line of a file that is not a template are still read as
  a tag, as the parser does. A lone `{{`, and `{{` followed by a backslash as
  in a JSON log format, are left alone.
- A template tag that holds a `>` after the closing `>` of a section tag, such
  as `<VirtualHost *:80>{{> partial}}`, moves the end of the tag.
- Only `{{ }}` tags are known. ERB (`<% %>`) and Jinja statements (`{% %}`) are
  not.

## Tests

The tests are in `src/grammar/`. They tokenize text with `vscode-textmate` and
`vscode-oniguruma`, the libraries the editor itself uses, and compile every
pattern with that engine. A pattern that is fine as a JavaScript regular
expression can still fail there.

```sh
pnpm exec vitest run src/grammar
```

In a rule that must stay open over a continued line, the end pattern looks for
the line feed (`(?<!\\)\n`), never for `$`. The engine sees each line with a
line feed added, and `$` matches both before and after it, so a rule that ends
at `$` closes on the first line.
