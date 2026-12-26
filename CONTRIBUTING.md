# Contributing

Bug reports with a small configuration that shows the problem are the most
useful thing you can send. A false alarm is a bug: say what the server does
with the lines, and how you know.

To change the code, read [docs/how-it-works.md](docs/how-it-works.md) first.
It is one page.

## Set-up

You need Node.js 24 and pnpm 11.

```sh
pnpm install
pnpm test
```

Nothing has to be built to run the tests or the command-line tool. Node runs
the TypeScript files as they are. The tests of the built files are skipped
until the first `pnpm build`.

```sh
node src/cli/main.ts lint path/to/httpd.conf
```

To try the extension, open the folder in VS Code and press F5. A second
window opens with the extension loaded.

## Commands

| Command                           | What it does                                                                       |
| --------------------------------- | ---------------------------------------------------------------------------------- |
| `pnpm test`                       | Runs every test once                                                               |
| `pnpm test:watch`                 | Runs the tests again when a file changes                                           |
| `pnpm exec vitest run <file>`     | Runs one test file                                                                 |
| `pnpm typecheck`                  | Checks the types                                                                   |
| `pnpm lint`                       | Runs oxlint                                                                        |
| `pnpm format`                     | Formats the code and the documents with oxfmt                                      |
| `pnpm format:check`               | Lists the files that are not formatted                                             |
| `pnpm build`                      | Builds `dist/cli.cjs`, `dist/server.cjs`, `dist/extension.cjs`                     |
| `pnpm package`                    | Makes the `.vsix` file of the extension                                            |
| `node scripts/build-rule-docs.ts` | Writes `docs/rules.md`. With `--check` it only says whether the file is up to date |
| `pnpm build:catalog`              | Builds `data/catalog.json` from the httpd source                                   |

Before you send a change, these must pass: `pnpm test`, `pnpm typecheck`,
`pnpm lint` and `pnpm format:check`.

## Rules for the code

- TypeScript, strict. ES modules with `.ts` in import paths, `import type`
  for types. No enums, no namespaces, no default exports, no `any`.
- A comment says why, not what.
- Every message, comment and document is plain English that a tired engineer
  understands at once. Short sentences. A finding says what the server does
  and what to write instead.
- Examples use `example.com`, `/srv/www`, `/var/www` and
  `/usr/local/apache2`.
- Do not copy code or configuration from other projects.
- A test must be able to fail. Do not weaken a test to make it pass.

## Adding a rule

**A false alarm is worse than a miss.** A rule that cries wolf gets switched
off, and then it finds nothing. When the file does not show enough to be
sure, the rule says nothing, or says it one level lower.

1. **Find out what the server does.** Not what the manual suggests: what a
   real httpd does with the lines. Read the source or run an experiment.
   `httpd -t -f /full/path/to/test.conf` checks a file without starting a
   server.

2. **Write the fixture first.** Create
   `src/core/rules/fixtures/<rule-id>.conf`:

   ```apache
   # A RewriteCond has no RewriteRule after it in the same section.
   #== FLAG: the condition is the last line of the section
   <Directory "/srv/www">
       RewriteEngine On
       RewriteCond %{HTTPS} off
   </Directory>
   #== OK: a rule follows
   RewriteEngine On
   RewriteCond %{HTTPS} off
   RewriteRule ^ https://www.example.com%{REQUEST_URI} [R=301,L]
   ```

   Line 1 says in one sentence what the rule finds. A `FLAG` snippet must be
   reported, an `OK` snippet must not. Write at least three of each, and
   spend most of your time on the `OK` side: the look-alikes that work, the
   file that is only a part, the template, the module that may be loaded
   elsewhere. The format, the tags and the options are described in
   [src/core/rules/fixtures/README.md](src/core/rules/fixtures/README.md).

3. **Check every snippet with `httpd -t`.** A snippet must pass, unless it
   carries the tag `[t-fails]`, and then it must be refused. The README of
   the fixtures says how a snippet is placed in a base configuration for
   this. There is no script for it, because it needs a server on your
   machine.

4. **Write the rule.** Put it in the file of its subject in
   `src/core/rules/` and add it to the `rules` list at the end of that file.
   Ask the model (`context.model`) and the catalog; do not walk the tree for
   what they already know. Give the rule a link to the page of the Apache
   manual that explains the behaviour.

5. **Run the false-alarm corpus.** `pnpm exec vitest run test/corpus.test.ts`
   runs every rule over configurations that work, among them the sample
   configuration httpd ships. No rule may report an error or a warning
   there. When yours does, find out which side is wrong. If the lines work,
   fix the rule, not the file. See [test/corpus/README.md](test/corpus/README.md).

6. **Document it.** Add a short text for the rule to
   `scripts/rule-docs/explanations.md`, in the group it belongs to: what the
   server does and why it matters. Then run
   `node scripts/build-rule-docs.ts`. A rule without a text fails the tests,
   and so does a `docs/rules.md` that is out of date.

7. **Run everything.** `pnpm test` includes a speed test that runs each rule
   on a file of 40,000 lines.

When you change a rule's description, its messages or its fixture, run
`node scripts/build-rule-docs.ts` again: `docs/rules.md` quotes all three.

## Changing a document

`docs/rules.md` is written by a script, as said above. The other pages are
written by hand. Where a page states something about the tool that a test
can check, `scripts/rule-docs/documents.test.ts` checks it: the report
quoted in the README, the tables of settings, the file names the extension
takes. When that test fails after a change to the code, find out which side
is wrong and put it right. A new statement of that kind gets a check there.

## Changing the parser

The parser follows the server's own reader. `src/core/parser-cases.json`
holds inputs that were given to a real httpd, with what the server
answered. When the parser and a recorded case disagree, the case is right. A
change that needs a case to be different needs a new experiment with a real
server first.

## Moving to a new httpd release

The directive catalog, `data/catalog.json`, is built from the httpd source.
It is never edited by hand.

1. Change `HTTPD_TAG` in `scripts/build-catalog.ts` and the release number
   in `data/README.md`.
2. Run `pnpm build:catalog`. It needs git, and fetches the release into
   `.cache/`. To use a checkout you already have:
   `node scripts/build-catalog.ts --source /path/to/httpd`.
3. The script stops, and writes nothing, when the source holds something it
   does not know. Teach the script the new case. Do not edit the JSON.
4. Read the diff of `data/catalog.json`, then run `pnpm test`.
5. Update the release number in `NOTICE` at the top of the repository and in
   `README.md`. `data/NOTICE` is written by the script.

The details are in [data/README.md](data/README.md).

## Licenses

Your contribution is under the MIT license of this repository. The directive
catalog in `data/` and the files in `test/corpus/httpd-2.4.72/` come from
the Apache HTTP Server and stay under the Apache License 2.0. Do not add
configuration files from a distribution package or from a site whose license
you have not read.
