# Config templates

Many configurations are not written by hand. A generator fills in a template
with `{{...}}` tags, as Handlebars and Mustache write them. The tool can check
and format such a template as it is, before the tags are filled in.

```apache
{{#each hosts}}
<VirtualHost *:{{port}}>
    ServerName {{name}}
    {{#if tls}}
    SSLEngine on
    SSLCertificateFile "{{certificate}}"
    {{else}}
    ServerNmae {{name}}
    {{/if}}
    DocumentRoot "/srv/www/{{name}}"
</VirtualHost>
{{/each}}
```

```text
vhosts.conf
  8:5  warning  ServerNmae is not a directive of any Apache module. Did you mean ServerName? The server refuses to start unless a module from outside the Apache distribution provides it.  unknown-directive
```

The typing mistake is found. Nothing is said about the tags, or about a port
and a name that are not known yet.

## How a template is detected

With the `templates` setting at `"auto"`, the default, each file is looked at.
It is read as a template when it has:

- a block tag: `{{#each hosts}}`, `{{/if}}`, `{{^missing}}`, `{{else}}`,
  `{{> partial}}`, or a raw block `{{{{raw}}}}`;
- or a value tag whose content is a name, a path or a helper call:
  `{{hostname}}`, `{{{name}}}`, `{{site.port}}`, `{{../name}}`, `{{@index}}`,
  `{{quote name}}`, `{{ name | default("x") }}`.

Braces alone are not enough, because plain configuration has them too. None
of these makes a file a template:

| Text                                   | Why it is not a tag                                    |
| -------------------------------------- | ------------------------------------------------------ |
| `LogFormat "{{\"host\":\"%h\"}}" json` | JSON: a quote follows the braces                       |
| `RewriteRule "^/a{{2}}/" - [L]`        | a number, as in a pattern                              |
| `%{ENV:{{x}}}`                         | the braces are inside a `%{...}` lookup                |
| `${{ matrix.node }}`                   | a `$` stands before the braces                         |
| `# ServerName {{name}}`                | a value tag in a comment                               |
| `Substitute "s\|{{title}}\|Home\|"`    | a value tag in a `Substitute` line, which is page text |

A template comment, `{{! note }}`, is not one of these signs. A file whose
only tags are comments is read as plain configuration until you say
otherwise.

To decide yourself, set `templates` in the settings
([configuration.md](configuration.md#templates)): `true` or `false` in the
settings file, `"on"` or `"off"` in the editor. On the command line it is
`--templates on` or `--templates off`.

## How a template is read

The tool does not run the template. It reads the text around the tags and
treats each tag as text it cannot see into.

- **A tag inside a value**, as in `ServerName {{name}}`: the directive is
  checked, the value is "not known yet".
- **A line of tags only**, such as `{{#if tls}}` or `{{> logging}}`: set
  aside. It is not a directive and not an unknown one.
- **Block tags in front of a statement or behind a closing tag**, as in
  `{{#if tls}}SSLEngine on` and `</VirtualHost>{{/each}}`: they leave no text
  behind, so the statement is read without them.
- **The `>` of `{{> partial}}`** does not end a section tag.
- **A template comment**, `{{! note }}` or `{{!-- note --}}`, may run over
  several lines. All of them are comment text.

## What is skipped

A template is not one configuration but many: a block keeps, drops or
repeats its lines, and a tag can turn into any text. So the tool holds back
wherever the final text decides.

- **A value with a tag in it is not judged.** `KeepAlive maybe` is an error,
  `KeepAlive {{switch}}` is not. A `<VirtualHost *:{{port}}>` is not checked
  against the `Listen` lines.
- **Lines on two sides of a block tag are not compared.** In the example
  below the port is not reported as opened twice, because the two lines may
  never be in the same output.

  ```apache
  Listen 443
  {{#if extra_listener}}
  Listen 443
  {{/if}}
  ```

- **"Nothing does X" is not said when a line may be filled in.** A line such
  as `{{> logging}}` or `{{extra_lines}}` can become any directive. A file
  that has one gets no "this variable is never set" and no "`${NAME}` is not
  defined".
- **The file is never taken for something that is not Apache
  configuration.** The rule `not-apache-config` does not judge a template.

Everything that does not turn on the missing text is still checked: section
nesting, directive names, where a directive may stand, how many arguments a
line without tags has.

## Formatting a template

The formatter indents a line of tags like the lines around it. A block tag
does not add a level of its own, so the output of the template keeps the same
indentation as the template.

```apache
<VirtualHost *:80>
    {{#if tls}}
    SSLEngine on
    {{/if}}
</VirtualHost>
```

A template comment that runs over several lines keeps its inner lines as
they are. Only the line it starts on is indented, and a last line that holds
nothing but the end mark:

```apache
<VirtualHost *:80>
    {{!--
  Filled in by the deploy job.
      Do not edit the output.
    --}}
    ServerName {{name}}
</VirtualHost>
```

It refuses a template in the same cases as any other file; see
[formatter.md](formatter.md#when-it-refuses).

## Limits

- **Only `{{...}}` tags are known.** Statement tags of other template
  languages, such as `{% for host in hosts %}`, are not. Such a line is read
  as a directive and reported as unknown.
- **The sections must balance as the file is written.** A section that is
  opened in both arms of an `{{#if}}` and closed once after it looks like two
  open sections, and is reported as not closed:

  ```apache
  {{#if tls}}
  <VirtualHost *:443>
  {{else}}
  <VirtualHost *:80>
  {{/if}}
      ServerName www.example.com
  </VirtualHost>
  ```

  Write the tag once with the tag inside it, `<VirtualHost *:{{port}}>`, or
  put a whole section in each arm.

- **The tags themselves are not checked.** A `{{#each}}` without its
  `{{/each}}` is not reported.
