# How it works

For people who want to change the tool. One page: the four parts of the core,
what each one knows, and where its files are.

```text
text --> parser --> document --> model --> rules --> findings
                                   ^
                                   |
                                catalog (what httpd knows about each directive)
```

The same core runs in three programs: the command-line tool (`src/cli`), the
language server (`src/server`) and, through the server, the VS Code extension
(`src/extension`). The core (`src/core`) reads no files and knows nothing
about editors, so it gives the same answer everywhere.

```ts
import { lint } from "./src/core/index.ts";

const { diagnostics } = lint("Listen 80\nListen 80\n", { wholeConfig: true });
```

## 1. The parser

`src/core/parser.ts` turns text into a `Document` (`src/core/ast.ts`): a tree
of directives, sections, comments and, in a template, lines of tags. Every
node knows its exact place in the text.

It follows the server's own reader, not the manual's description of the
language. A few rules that surprise people:

- Lines are joined first: a backslash right before the line end takes the
  next line with it, in a comment too.
- `#` starts a comment only as the first character of a line.
- An opening tag ends at the last `>` on its line. Text after it is dropped.
- A quote that is never closed runs to the end of the line.

Two things make it usable in an editor:

- **It never throws.** Text the server would refuse becomes an entry in
  `Document.problems`, and the rest of the file is still read. Half-written
  files are the normal case in an editor.
- **It keeps what the server silently drops.** Text after a tag, an empty
  first word, a `>` at the end of a directive name: the server accepts these
  and ignores them. The parser notes them on the node so that a rule can
  report them.

**How it stays right.** `src/core/parser-cases.json` holds about 400 inputs
that were given to a real httpd 2.4.67, each with what the server answered.
`parser.conformance.test.ts` runs the parser on every one and compares.
When the parser and a recorded case disagree, the case wins.

## 2. The catalog

`data/catalog.json` lists the 769 directives and sections and the 133
modules of httpd 2.4.72. For each directive it holds what the manual says
(description, syntax, default, contexts, the link) and what the server's C
source says: how the arguments are counted (`TAKE1`, `FLAG`, `RAW_ARGS`
...), where the directive is allowed, and the placement checks it makes
itself.

The file is never edited by hand. `scripts/build-catalog.ts` builds it from
a checkout of the httpd source, and stops when the source holds something it
does not understand. A few facts are not in the release, because they are
about earlier 2.4 releases. They are written by hand in
`scripts/catalog/overrides.ts`, each with its evidence, and the script
copies them in. See [data/README.md](../data/README.md).

`src/core/catalog.ts` holds the types and the lookup. Names are looked up
without regard to letter case, as the server does.

## 3. The model

Most mistakes cannot be seen on one line. "This variable is read before it is
set" needs to know every line that sets it, in which section, and at which
step of a request each of them runs. The model (`src/core/analysis/`) works
such facts out once for the whole file, and every rule asks it.

```ts
model.context(node).virtualHost; // the <VirtualHost> around a node
model.modules.isLoaded("headers_module"); // "yes" | "no" | "unknown"
model.optionsAt(node).ssi; // are server-side includes allowed here?
model.env.resolve(reader).status; // is the variable set in time?
```

What it holds, by file:

| File                                      | What it knows                                                                                                     |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `structure.ts`, `sections.ts`, `scope.ts` | What each section is, which conditional sections the server reads, and which directives apply at a node           |
| `modules.ts`                              | Which modules are loaded, and when: an `<IfModule>` sees only the lines above it                                  |
| `defines.ts`                              | `Define` lines and what each `${NAME}` stands for                                                                 |
| `env.ts`, `env-data.ts`                   | Who sets and who reads each request environment variable, and at which step of a request                          |
| `options.ts`, `paths.ts`                  | The `Options` and `AllowOverride` in effect at a place, and how two directory paths relate                        |
| `macros.ts`                               | `<Macro>` definitions and their `Use` lines                                                                       |
| `templates.ts`                            | Where template tags separate lines that may never be in the same output                                           |
| `version.ts`                              | The httpd release the file is written for, and which `<IfVersion>` sections are read                              |
| `ranges.ts`                               | Where a part of a value stands in the text, behind quotes, escapes and joined lines                               |
| `parsers/`                                | Readers for single directives: `Listen`, `Header`, `RewriteRule`, `Require`, `SetEnvIf`, `CustomLog`, expressions |

Three habits of the model matter for anyone who writes a rule:

- **Answers have three values.** `"yes"`, `"no"` or `"unknown"`. An
  `<IfDefine>` section may or may not be read, and a value with `${NAME}` or a
  template tag may be anything. A rule reports on `"no"`, not on
  `"unknown"`.
- **Parts are computed when first asked for.** A rule that needs nothing pays
  nothing.
- **It knows whether it sees everything.** `model.wholeConfig` is true only
  for a complete server configuration. A rule that says "nothing in the
  configuration does X" checks it first.

## 4. The rules

A rule is an object with a description of itself and one function
(`src/core/rules/types.ts`):

```ts
export interface Rule {
  meta: { id: string; severity: Severity; description: string; url?: string };
  check(context: RuleContext): void;
}
```

`check` gets the document, the catalog, the model and a `report` function. It
calls `report` with a place, a message and, when there is a repair, a fix. A
fix is a list of text edits, marked `safe` (applied by `lint --fix`) or
`manual` (offered in an editor only).

The rules are in `src/core/rules/`, grouped by subject (`rewrite.ts`,
`env.ts`, `tls.ts` ...). `rules/index.ts` lists them in the order they run.
`defaultRules` in `src/core/lint.ts` is that list with two rules the checker
runs in its own way: the gate in front and `unused-disable-comment` at the
end.

`lint()` in `src/core/lint.ts` puts it together. It decides whether the text
is a template, parses it and calls `lintDocument()`. A program that holds
the tree already calls `lintDocument()` itself. That function does the rest:

1. Build the model.
2. Read the `# httpd-lint:` comments, unless `inlineConfig` is `false`.
3. Run the gate rule `not-apache-config`. When it reports, stop: the file is
   not Apache configuration, and nothing else is worth saying.
4. Run every rule that the settings do not switch off. A finding that starts
   on a line a comment covers is dropped. A rule that throws is caught and
   listed in `failures`; the other rules still run.
5. With `reportUnusedDisable`, add one finding for every comment that
   silenced nothing.
6. Sort the findings by place.

**How the rules stay right.** Three sets of files, three questions:

| Files                                    | Question                                                 | Test                              |
| ---------------------------------------- | -------------------------------------------------------- | --------------------------------- |
| `src/core/rules/fixtures/<rule-id>.conf` | Does the rule report what it should, and only that?      | `src/core/rules/fixtures.test.ts` |
| `test/corpus/`                           | Does any rule complain about a configuration that works? | `test/corpus.test.ts`             |
| `test/not-apache/`                       | Does a file of another kind get one finding and no more? | `test/not-apache.test.ts`         |

Each fixture has snippets the rule must report and snippets it must leave
alone, and each snippet was run through `httpd -t`. The corpus holds the
sample configuration that httpd ships and files written for this project.
No rule may report an error or a warning in it. `test/performance.test.ts`
runs every rule on a file of 40,000 lines and fails a rule whose time grows
much faster than the file.

[CONTRIBUTING.md](../CONTRIBUTING.md) says how to add a rule.

## The parts around the core

| Folder                                   | What it is                                                                                                        |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `src/core/format.ts`, `src/core/format/` | The formatter. See [formatter.md](formatter.md).                                                                  |
| `src/core/config.ts`                     | The reader of the settings file. See [configuration.md](configuration.md).                                        |
| `src/cli/`                               | The command-line tool: finds files, reads settings, prints reports, applies fixes. See [cli.md](cli.md).          |
| `src/node/`                              | Finds the settings file on disk, for the command-line tool and the server.                                        |
| `src/server/`                            | The language server: findings, formatting, hover, completion, quick fixes, outline. See [editors.md](editors.md). |
| `src/extension/`                         | The VS Code extension. It starts the server and passes the settings on.                                           |
| `syntaxes/`                              | The grammar for syntax highlighting, with its tests in `src/grammar/`.                                            |
| `scripts/`                               | `build-catalog.ts` and `build-rule-docs.ts`, which writes [rules.md](rules.md).                                   |

`pnpm build` makes three files, each with everything it needs inside:
`dist/cli.cjs`, `dist/server.cjs` and `dist/extension.cjs`.
