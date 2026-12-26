# Texts that are not Apache configuration

Files of other kinds, as people open them with the Apache language by mistake
or because of a file name: configs of other servers, JSON, YAML, INI, scripts,
build files, prose. `../not-apache.test.ts` runs the tool over each of them.
Each must get one finding, of the rule `not-apache-config`, and no other.

All of them were written for this project and are under this repository's own
license. Nothing was copied from another project.

Every name ends in `.txt` so that editors, formatters and test runners leave
the files alone. The part before it says what the file would be called.

| File                     | What it is                                                              |
| ------------------------ | ----------------------------------------------------------------------- |
| `nginx.conf.txt`         | A main nginx config                                                     |
| `nginx-site.conf.txt`    | One nginx server block, with words Apache has too (`listen`, `allow`)   |
| `haproxy.cfg.txt`        | A HAProxy config, with words Apache has too (`user`, `timeout`)         |
| `Caddyfile.txt`          | A Caddy config                                                          |
| `squid.conf.txt`         | A Squid config                                                          |
| `package.json.txt`       | JSON: an object                                                         |
| `settings.json.txt`      | JSON: a list of objects                                                 |
| `docker-compose.yml.txt` | YAML                                                                    |
| `ci-workflow.yml.txt`    | YAML with `${{ ... }}`, which is not a template tag of the kind we read |
| `php.ini.txt`            | INI with spaces around `=`                                              |
| `database.ini.txt`       | INI without them, with words Apache has too (`user`, `port`)            |
| `config.toml.txt`        | TOML                                                                    |
| `env.txt`                | `NAME=value` lines                                                      |
| `deploy.sh.txt`          | A shell script                                                          |
| `backup.sh.txt`          | A shell script with functions and a loop                                |
| `Dockerfile.txt`         | A container build file: every line starts with a word in capitals       |
| `Makefile.txt`           | A makefile                                                              |
| `app.py.txt`             | Python                                                                  |
| `server.js.txt`          | JavaScript                                                              |
| `pom.xml.txt`            | XML: every line starts with `<`, as a section tag does                  |
| `redirects.csv.txt`      | Comma-separated values                                                  |
| `README.md.txt`          | Prose with headings and lists                                           |
| `notes.txt`              | Prose with sentences that start with `Header`, `Listen` and `Redirects` |

## Adding a file

Add a kind that is not here yet, or a shape of a kind that the rule gets
wrong. Write it yourself. Keep it at ten lines or more: the rule does not
judge a file with fewer than eight statements. Use `example.com`, `/srv/www`
and `/var/www` in it, and name no company, person or project.

If the rule does not report the new file, that is a finding about the rule.
Do not change the file until it passes: read the header of
`../../src/core/rules/not-apache-config.ts` and decide whether the rule can
tell the kind apart without raising a false alarm on Apache configuration. A
missed file is better than a false alarm.
