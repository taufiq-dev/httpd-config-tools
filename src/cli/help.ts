/** The help texts. They are written for people: what a command does first, then each option in a sentence. */
import { CONFIG_FILE_NAME } from "../core/config.ts";
import { APACHE_FILES } from "./apache-files.ts";
import { PROGRAM } from "./io.ts";

const names = [
  ...APACHE_FILES.filenames,
  ...APACHE_FILES.extensions.map((extension) => `*${extension}`),
  ...APACHE_FILES.filenamePatterns,
];

/** Breaks a list of words into lines of at most `width` characters, each starting with `indent`. */
export function wrapWords(
  words: readonly string[],
  indent: string,
  width: number,
): string {
  const lines: string[] = [];
  let line = indent;
  for (const word of words) {
    const next = line === indent ? line + word : `${line} ${word}`;
    if (next.length > width && line !== indent) {
      lines.push(line);
      line = indent + word;
    } else {
      line = next;
    }
  }
  if (line !== indent) lines.push(line);
  return lines.join("\n");
}

const PATHS = `Paths:
  A file is taken as it is, whatever its name.
  A folder is searched, with the folders below it, for files whose name is
  certainly Apache's, such as httpd.conf, apache2.conf and .htaccess.
  "${PROGRAM} help files" lists the names. Folders that start
  with a dot and node_modules are not entered.
  A pattern such as "conf/**/*.conf" takes every file it matches. Put it in
  quotes so the shell leaves it alone.
  "-" reads standard input.`;

const SETTINGS = `Settings file:
  -c, --config <file>      Read the settings from this file.
  --no-config              Read no settings file.
  --debug                  Say on standard error which settings file the
                           files of each folder get.
  Without the first two, each file gets the nearest ${CONFIG_FILE_NAME}:
  the one in its folder, or else in the closest folder above it. The search
  ends at the top folder of a repository (a folder with a .git entry), and
  at the root of the disk. Options given here win over the file.`;

const EXIT_CODES = `Exit codes:
  0  Nothing to report. Warnings alone do not fail.
  1  At least one error, more warnings than --max-warnings allows, or a
     file that is not formatted.
  2  Wrong usage, a file that cannot be read or written, a broken settings
     file, or a rule that crashed. A report may then lack findings.`;

const MAIN = `${PROGRAM}: checks and formats Apache httpd configuration files.

Usage:
  ${PROGRAM} lint [options] <paths...>
  ${PROGRAM} format [options] <paths...>
  ${PROGRAM} rules [--format json]
  ${PROGRAM} help [command]
  ${PROGRAM} --version

Commands:
  lint     Check files and report what is wrong, with the line and the rule.
  format   Fix indentation, blank lines and spaces at the end of a line.
           No other character is changed.
  rules    List every rule with its id, its severity and what it finds.
  help     Show this text, or the options of one command.

Options:
  -V, --version   Print the version of the tool.
  -h, --help      Show this text, or after a command the help of it.

Examples:
  ${PROGRAM} lint conf/
  ${PROGRAM} lint --format github "sites/**/*.conf"
  ${PROGRAM} format --check conf/
  ${PROGRAM} format --write conf/httpd.conf

${EXIT_CODES}

Run "${PROGRAM} help lint" or "${PROGRAM} help format"
for the options, and "${PROGRAM} help files" for the file names
that a folder is searched for.
`;

const LINT = `${PROGRAM} lint: check files and report what is wrong.

Usage:
  ${PROGRAM} lint [options] <paths...>
  ${PROGRAM} lint [options] --stdin [--stdin-filename <name>]

${PATHS}

Output:
  -f, --format <name>      stylish (the default): findings by file, for people.
                           json: one JSON document, for programs.
                           github: annotations for a GitHub Actions run.
                           sarif: SARIF 2.1.0, for code scanning.
  -q, --quiet              Report errors only.
  --max-warnings <n>       Fail when there are more than n warnings.
  Colour is used on a terminal, unless NO_COLOR is set or TERM is "dumb".

What is checked:
  --rule <id>=<severity>   Set one rule to off, error, warning, information
                           or hint. May be given many times. "info", as
                           the report prints it, is taken for information.
  --templates <on|off|auto>
                           Read {{...}} as template tags. auto (the default)
                           turns it on for a text with tags like {{#each}}
                           or {{name}}.
  --whole-config           Every file is a complete server configuration.
  --fragment               Every file is a part of one, so rules that need
                           the whole configuration stay quiet. Without
                           either option the content decides.
  --assume-modules-loaded  Take every module as loaded.
  --known-variable <name>  A request environment variable that is set
                           outside the files. May be given many times.
  --known-define <name>    A name defined with "httpd -D" or in the
                           environment of the server. May be given many times.
  --static-module <name>   A module compiled into the server, such as
                           log_config_module. May be given many times.
  --server-version <x.y.z> The httpd release the files are written for,
                           such as 2.4.58, or 2.4. Without it only the
                           release line, 2.4, is taken as known.
  A text that is not Apache configuration at all gets one line that says
  so (the rule not-apache-config), and no other rule runs on it.

Comments in a file that switch rules off:
  # httpd-lint: disable-next-line <ids>   For the next line.
  # httpd-lint: disable <ids>             From here on.
  # httpd-lint: enable <ids>              Switch them on again.
  Without ids, every rule is meant.
  --no-inline-config       Do not read these comments. Every finding is
                           reported, whatever a file says about it. For
                           files that somebody else wrote.
  --report-unused-disable  Report each of these comments that silences
                           nothing (the rule unused-disable-comment).

Fixing:
  --fix                    Apply every fix that is safe, write the files,
                           and report what is left. A file that a folder
                           search found through a link is not written when
                           it lies outside that folder.
  --fix-dry-run            Print what --fix would change, as a unified
                           diff. Nothing is written and no report is
                           printed. The exit code is that of a run without
                           the option.
  A fix is safe when its rule says that the repair needs no decision. Every
  other fix is offered in the editor only, where you choose it yourself.

Standard input:
  --stdin                  Check the text on standard input. "-" as a path
                           does the same.
  --stdin-filename <name>  The name to report it under. It also decides
                           whether the text is a .htaccess file and where
                           the settings file is looked for.

${SETTINGS}

${EXIT_CODES}

Examples:
  ${PROGRAM} lint conf/
  ${PROGRAM} lint --rule unclosed-quote=error --max-warnings 0 conf/
  ${PROGRAM} lint --format json "sites/**/*.conf" > findings.json
  cat .htaccess | ${PROGRAM} lint --stdin --stdin-filename .htaccess
`;

const FORMAT = `${PROGRAM} format: fix indentation, blank lines and
spaces at the end of a line.

The formatter changes spaces, tabs and blank lines only, and only where
httpd does not care about them. When it cannot be sure how a file nests, it
leaves the file alone and says why. It also leaves a text alone that is not
Apache configuration at all.

Usage:
  ${PROGRAM} format [options] <file>
      Print the formatted text of one file.
  ${PROGRAM} format --check [options] <paths...>
      List the files that would change.
  ${PROGRAM} format --write [options] <paths...>
      Rewrite the files that change.
  ${PROGRAM} format [options] --stdin [--stdin-filename <name>]
      Format the text on standard input and print it.

${PATHS}

Options:
  --check                  Change nothing. Print the name of every file that
                           would change, and exit with 1 when there is one.
  -w, --write              Rewrite the files. Print the name of every file
                           that changed. A file that a folder search found
                           through a link is not rewritten when it lies
                           outside that folder: give such a file by name.
  --indent <tab|n>         One level of indentation: a tab, or n spaces
                           (1 to 16). The default is 4 spaces.
  --templates <on|off|auto>
                           Read {{...}} as template tags. auto (the default)
                           turns it on for a text with tags like {{#each}}
                           or {{name}}.
  --stdin                  Format the text on standard input and print it.
                           "-" as a path does the same.
  --stdin-filename <name>  The name to report it under, and where the
                           settings file is looked for.

${SETTINGS}

${EXIT_CODES}

Examples:
  ${PROGRAM} format conf/httpd.conf
  ${PROGRAM} format --check conf/
  ${PROGRAM} format --write --indent tab "sites/**/*.conf"
`;

const RULES = `${PROGRAM} rules: list every rule.

Usage:
  ${PROGRAM} rules [--format <stylish|json>]

Each line has the id of a rule, its severity and what it finds. The id is
what --rule, the settings file and "# httpd-lint: disable" comments take.
The rules listed are the rules that "lint" runs.

Options:
  -f, --format <name>      stylish (the default): one rule on a line.
                           json: a JSON document with the address of the
                           page that explains each rule.
`;

const FILES = `${PROGRAM} help files: the files a folder is searched for.

When a path is a folder, "lint" and "format" take the files in it, and in
the folders below it, whose name is certainly Apache's. These are the names
the editor extension claims too:

${wrapWords(names, "  ", 78)}

A name without "/" is compared with the file name, one with "/" with the
whole path. "*" stands for any text inside one name, and "**/" for any
number of folders. Upper and lower case are the same.

Never taken from a folder: backup and swap files (site.conf~, *.bak, *.orig,
*.swp, *.dpkg-old, *.rpmnew and the like), folders that start with a dot,
and node_modules.

Where a name above ends in "/*", every file of that folder is taken, but
not one whose name says it is something else: README, LICENSE, Makefile,
and names that end in .txt, .html, .crt, .key, .pem, .json, .yml, .php,
.log, .gz and the like. docs/cli.md has the whole list.

To work on a file with another name, give the file itself or a pattern:
  ${PROGRAM} lint conf/site.inc "templates/*.conf.tmpl"
`;

const HELP = `${PROGRAM} help: show how to use a command.

Usage:
  ${PROGRAM} help [lint|format|rules|files]
`;

export const HELP_TEXTS: Readonly<Record<string, string>> = {
  lint: LINT,
  format: FORMAT,
  rules: RULES,
  files: FILES,
  help: HELP,
};

export const MAIN_HELP = MAIN;
