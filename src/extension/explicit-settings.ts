/**
 * Picks the settings the user has made, and leaves out the ones that only
 * have their default value.
 *
 * The server needs the difference. A project can keep its settings in a file
 * (`httpd-config-tools.json`), and a setting made in the editor wins over
 * the file. A default must not win: with `"templates": false` in the file
 * and nothing set in the editor, the file's value has to hold.
 */

/** What the editor knows about one setting: its value at each place it can be set. */
export interface SettingValues {
  globalValue?: unknown;
  workspaceValue?: unknown;
  workspaceFolderValue?: unknown;
  globalLanguageValue?: unknown;
  workspaceLanguageValue?: unknown;
  workspaceFolderLanguageValue?: unknown;
}

/** Reads one setting: where it is set, and the value that is in force. */
export interface SettingReader {
  inspect(key: string): SettingValues | undefined;
  get(key: string): unknown;
}

const PLACES = [
  "globalValue",
  "workspaceValue",
  "workspaceFolderValue",
  "globalLanguageValue",
  "workspaceLanguageValue",
  "workspaceFolderLanguageValue",
] as const;

/** True when the user has set the value somewhere: for the user, the workspace or a folder. */
export function isSetByUser(values: SettingValues | undefined): boolean {
  return (
    values !== undefined && PLACES.some((place) => values[place] !== undefined)
  );
}

/**
 * The settings to send to the server, as a nested object.
 *
 *     explicitSettings(["lint.run", "templates"], reader)
 *     // { lint: { run: "onSave" } } when only lint.run is set
 */
export function explicitSettings(
  keys: readonly string[],
  reader: SettingReader,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    if (!isSetByUser(reader.inspect(key))) continue;
    const path = key.split(".");
    const last = path.pop()!;
    let target = result;
    for (const part of path) {
      const next = target[part];
      if (typeof next === "object" && next !== null) {
        target = next as Record<string, unknown>;
      } else {
        const created: Record<string, unknown> = {};
        target[part] = created;
        target = created;
      }
    }
    target[last] = reader.get(key);
  }
  return result;
}

/**
 * The names of the settings under a section, read from the `properties` of
 * the extension's own manifest, without the section in front.
 *
 *     settingKeys({ "httpdConfig.lint.run": {} }, "httpdConfig") // ["lint.run"]
 */
export function settingKeys(properties: unknown, section: string): string[] {
  if (typeof properties !== "object" || properties === null) return [];
  const prefix = `${section}.`;
  return Object.keys(properties)
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length));
}
