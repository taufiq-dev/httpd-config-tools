# The formatter

The formatter changes whitespace only, and only where the server does not
care about it. It never changes a word, a quote, a letter case or the order
of lines. When it is not sure that the file means the same afterwards, it
changes nothing and says why.

Before:

```apache
<VirtualHost *:80>
ServerName   www.example.com
  DocumentRoot "/srv/www"



<Directory "/srv/www">
	Options Indexes \
   FollowSymLinks
# a comment
Require all granted
        </Directory>
</VirtualHost>
```

After:

```apache
<VirtualHost *:80>
    ServerName   www.example.com
    DocumentRoot "/srv/www"


    <Directory "/srv/www">
        Options Indexes \
   FollowSymLinks
        # a comment
        Require all granted
    </Directory>
</VirtualHost>
```

Run it with `httpd-config-tools format` ([cli.md](cli.md#format)) or with
Format Document and Format Selection in an editor.

## What changes

- **Indentation.** The first line of every directive, section tag and comment
  is indented by how deep it is nested. One level is 4 spaces unless you say
  otherwise.
- **Spaces at the end of a line.** Spaces and tabs at the end of a line are
  removed.
- **Blank lines.** Three or more blank lines in a row become two. Blank lines
  at the end of the file are removed.
- **The end of the file.** The last line gets a line ending when it has none.
  A last line that ends in a backslash is left as it is.

## What never changes

- **The text of a line.** Spaces between the words of a line stay as they
  are, so columns you lined up by hand are kept. In the example above,
  `ServerName   www.example.com` keeps its three spaces.
- **Lines that continue a line.** After a backslash at the end of a line, the
  next line is part of the same statement, and its leading spaces can be part
  of a value. Such lines are not touched. That is why `FollowSymLinks` above
  keeps its three spaces.
- **Spaces after a backslash at the end of a line.** `Options Indexes \` with
  spaces behind the backslash is not a continued line for the server. Taking
  the spaces away would make it one, so they stay. The checker reports them
  with the rule `backslash-before-whitespace`.
- **Line endings.** Each line keeps its own ending, LF or CRLF. A line ending
  that is added at the end of the file is the kind the line before has.
- **Code inside the configuration.** The body of `<Perl>` and of the mod_lua
  blocks (`<LuaHookFixups>` and its relatives, `<LuaQuickHandler>`) is program
  code, and so is mod_perl's `=pod` to `=cut` and everything after `__END__`.
  The opening and closing tags are indented, the code is not.
- **The inside of a template comment.** In a config template a comment,
  `{{! ... }}` or `{{!-- ... --}}`, may run over several lines. The lines
  inside it stay byte for byte, blank lines and spaces at the end included.
  The line the comment starts on is indented like any other line, and so is
  a last line that holds only the mark that ends the comment.
- **A byte-order mark** at the start of the file. The checker reports it; the
  formatter does not remove it.

The body of a `<Macro>` is formatted like any other section.

## When it refuses

The formatter needs to know the nesting of the file for certain. If it does
not, a wrong guess would move every line below the fault, so it leaves the
whole file alone and names the line.

```text
httpd-config-tools: conf/site.conf: not formatted. Line 1: <VirtualHost> was not closed. The nesting is not certain, so nothing was changed.
```

It refuses when:

- a section is never closed;
- a closing tag closes nothing, or names another section than the open one;
- an opening tag with arguments has no `>`, as in `<Directory "/srv/www"`;
- a section has no name, as in `< Directory "/srv/www">`;
- the end of a `<Perl>` or mod_lua block is not certain;
- the text has a NUL character, where the server cuts the line;
- sections are nested more than 1,000 levels deep;
- the indentation asked for is not made of spaces or tabs.

These hold inside `<IfModule>` and `<Macro>` too, where the server itself may
accept such text.

It also refuses a file that is not Apache configuration at all, such as an
nginx configuration or a JSON file. It asks the rule
[not-apache-config](rules.md#not-apache-config) for that. When the rule is
wrong about a file, switch the rule off and the file is formatted.

There are two more checks that should never be needed. The formatter reads
its own result again, and refuses when the result is not the same
configuration as the input, or when its line rules and the parser disagree on
which lines a backslash joins. Either one is a bug in the tool. Please report
it with the file.

It does **not** refuse a quote that is never closed. The server reads such a
quote to the end of the line, so the nesting is still certain.

On the command line a refused file gives exit code 1. In an editor the
reason is shown once and nothing changes.

## Switching it off for some lines

```apache
<VirtualHost *:80>
    # httpd-format: off
ServerName      www.example.com
ServerAlias     example.com
    # httpd-format: on
    ServerAdmin webmaster@example.com
</VirtualHost>
```

The lines between the two comments stay exactly as they are, indentation and
spaces at the end included. The two comment lines are indented like any other
comment.

- Each comment stands on a line of its own and holds nothing else.
  `# httpd-format: off because of the table` is an ordinary comment.
- Without an `on` comment, the rest of the file stays as it is.

## Indentation

|              | One level is                                                                        |
| ------------ | ----------------------------------------------------------------------------------- |
| Command line | `--indent tab` or `--indent <n>`, else `indent` of the settings file, else 4 spaces |
| Editor       | what the editor sends with the request: its tab size, and spaces or tabs            |

`n` is a number of spaces from 1 to 16.

## Templates

In a config template, a line of tags such as `{{#if tls}}` is indented like
the lines around it and does not add a level. See
[templates.md](templates.md).
