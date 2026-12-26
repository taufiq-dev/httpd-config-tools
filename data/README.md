# Directive catalog

`catalog.json` lists every directive, section and module of the Apache HTTP
Server 2.4, with what the checker, the formatter and the editor need to know
about each one.

## Where the data comes from

The data is derived from the Apache HTTP Server, release **2.4.72**
(<https://github.com/apache/httpd>, tag `2.4.72`). Three parts of that
release are read:

- the manual's module pages, `docs/manual/mod/*.xml`: names, descriptions,
  syntax, defaults, contexts, compatibility notes and the first paragraph of
  each usage text;
- the command tables in the C source (`modules/`, `server/`, `os/`,
  `include/`): how the server counts a directive's arguments, where it
  allows the directive, and the placement checks a directive makes itself;
- the manual's page on upgrading from 2.2, `docs/manual/upgrading.xml`: the
  directive names that 2.4 no longer has, with what the page says to use
  instead.

The data was converted. It is not a copy of the original files: the XML was
turned into JSON, its inline markup into plain text or Markdown, and the
facts from the C source into fields. A script writes every file in this
folder except this one, and none of them is edited by hand.

A few facts are not in the release at all, because they are about what
earlier 2.4 releases did. They are written by hand in
`scripts/catalog/overrides.ts`, each with the evidence for it, and the build
copies them into `catalog.json`. The build stops when one of them no longer
fits the release.

The same file holds one more thing written by hand: for each name that the
server refuses or has deprecated, a sentence that says what to do about it
(`advice`) and the names to use instead (`replacedBy`). The manual says this
in a paragraph, often one paragraph for six names, which is too long for a
message. The build stops when such a name has no entry, and when an entry
fits no name.

## License

The data is under the Apache License, Version 2.0, like the server it comes
from. `LICENSE-APACHE-2.0` is the license text and `NOTICE` holds the
attribution; both must stay with `catalog.json` wherever it is distributed.
`NOTICE` leaves out the two paragraphs of the server's own NOTICE file that
are about code the catalog takes nothing from. `LICENSE-APACHE-2.0` is the
license itself, without the licenses of bundled third-party code that follow
it in the server's `LICENSE` file.

The rest of this repository has its own license; see the `LICENSE` file at
the top.

## How to rebuild it

```sh
node scripts/build-catalog.ts
```

This needs Node 24 and git. It fetches the pinned release into `.cache/`
(about 25 MB, kept out of git) and writes `catalog.json`, `NOTICE` and
`LICENSE-APACHE-2.0` here. To build from a checkout you already have:

```sh
node scripts/build-catalog.ts --source /path/to/httpd
```

`--out <folder>` writes somewhere else, which is handy for comparing a new
release with the files here.

To move to a newer release, change `HTTPD_TAG` in `scripts/build-catalog.ts`
and the release number in this file, run the script, read the diff of
`catalog.json`, and run the tests. The script stops without writing anything
when the source holds something it does not know: a new XML entity, a
directive name or a flag it cannot work out, a command table entry in an
unknown form, a manual stub that points nowhere, an entry of
`scripts/catalog/overrides.ts` that no longer applies, or a name the release
refuses or deprecates that has no `advice` there yet. Teach the script the
new case; do not edit the JSON.

## What is in the file

The shapes are `CatalogData`, `CatalogModule` and `CatalogDirective` in
`src/core/catalog.ts`, with a comment on every field. In short:

- `modules`: the 132 module pages of the manual, plus `http_core`, which the
  server always has but the manual describes on the `core` page. `builtIn`
  is true only for `core`, `http_core` and `mod_so`, which can never be
  loaded with `LoadModule`. `sourceFile` is the C file that declares the
  module, which is the name `<IfModule>` compares with.
- `directives`: one record per line, sorted by name. The 734 entries of the
  manual, and 35 names the manual's module pages do not have (marked
  `undocumented`):
  - 19 names that only the command tables know: old names the server still
    accepts (`MaxClients`), names it keeps only to refuse them (`Port`),
    `<MDomain>`, and the mod_lua hook blocks, whose body is Lua source;
  - 15 names of httpd 2.2 that the upgrading page says are gone
    (`LockFile`, `RewriteLog`, `AuthzUserAuthoritative` and others). Their
    `removed` is the page's advice and their `removedIn` is `"2.4"`;
  - `AuthDigestNonceFormat`, which left in 2.4.69 (from the overrides).

Things to keep in mind when using it:

- `contexts` and `override` are what the manual says. `allowed` and `args`
  are what the server's tables say, and `forbidden` is what the directive's
  own code checks. Where they differ, the server follows the last three.
- A directive with `allowed.execOnRead` runs while the file is read. In the
  server's configuration files the server does not check where it stands,
  whatever `allowed` and `forbidden` say.
- `forbidden` holds the checks that are made on every way through the
  directive's handler: its own, and those of a helper function that the
  handler passes its `cmd` to (`Alias`, `ProxyPass`, the mod_md directives).
  A check on one branch of an `if` only, or inside an `#if` block, is not in
  it, unless the condition of the `#if` holds in every current build; those
  conditions are listed in `scripts/catalog/overrides.ts`.
- `allowed.accessConf` says that the table names the directive for
  directory sections by itself (`ACCESS_CONF`), and not only through a class
  of `AllowOverride`. `<AuthnProviderAlias>` and `<AuthzProviderAlias>` take
  a directive only when it has this flag or the class `AuthConfig`.
- `pathCheck` is the test a handler makes of the path of the place it stands
  in: `RewriteBase` needs one, so it fails at the server level;
  `SSLCACertificateFile` and `SSLCACertificatePath` refuse one.
- `removed` without `removedIn` is the server's own error text for a name it
  still knows. With `removedIn` it is advice for a name the server no longer
  knows at all, and the record has no table facts.
- `advice` is set for every name with `removed` or `deprecated`: one or two
  short sentences, in this project's words, that say what to do with the
  line. It never names the directive it is about, so it can follow a
  sentence such as "LockFile was removed in httpd 2.4." `replacedBy` lists
  the names to use instead, when there are any. Use these two for a message
  or a hover; `removed` and `deprecated` are the long form.
- `execOnReadBefore` and `earlierProviders` say what releases before the
  given one did: the two `RemoteIP...ProxyList` directives ran while the
  file was read, and mod_auth_digest had an `AuthName` of its own.
- `deprecated` always says what to do instead, in whole sentences. It comes
  from the manual's note on the directive, else from the upgrading page,
  else from the warning the handler logs, else from the table's help text.
- `summary` is whole sentences of the first paragraph, about 400 characters
  at most. It is left out when the paragraph only announces a list.
- `args` is the name of the table macro. The server never counts the
  arguments of a `NO_ARGS` directive, and it reads only the first word of a
  `FLAG` directive.
- A name in the catalog is no proof that a given server has it: `conditional`
  marks the ones that depend on the build or the operating system, and every
  directive needs its module.
- Two manual entries have no table entry, so their `args` and `allowed` are
  null: `LuaHookPreTranslate` (the server's name is
  `LuaHookPreTranslateName`) and `MDCertificateMonitor`.
- A table entry that no build has is left out: `<RequireNotAll>` stands in
  mod_authz_core.c under a macro that the file itself switches off.
- `HeartbeatStorage` has two records, one per module that documents it.
