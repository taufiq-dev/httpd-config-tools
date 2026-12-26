/**
 * Builds the three files that ship:
 *
 * - `dist/extension.cjs`: the VS Code client, run by the editor;
 * - `dist/server.cjs`: the language server, a Node process the client starts;
 * - `dist/cli.cjs`: the command-line tool.
 *
 * It also writes `dist/ThirdPartyNotices.txt`: the license texts of the
 * packages whose code is inside those files.
 *
 * `tsdown` builds them minified. `tsdown --sourcemap` (the `build:dev` and
 * `watch` scripts) leaves the code readable and writes source maps, for the
 * debugger.
 */
import { rmSync } from "node:fs";
import { defineConfig, type UserConfig } from "tsdown";
import { createNotices } from "./src/extension/third-party-notices.ts";

export default defineConfig((cli) => {
  const debug = Boolean(cli.sourcemap) || Boolean(cli.watch);
  // The three builds share the folder, so none of them may empty it.
  if (!cli.watch) rmSync("dist", { recursive: true, force: true });

  // The three builds add to one list of packages, and each writes the file
  // again with everything known so far.
  const notices = createNotices();

  const shared: UserConfig = {
    // CommonJS in files named .cjs: the editor loads ES modules only from
    // version 1.100 on, and .cjs is CommonJS whatever "type" package.json has.
    format: "cjs",
    platform: "node",
    outDir: "dist",
    clean: false,
    dts: false,
    minify: !debug,
    sourcemap: debug,
    // Nothing is installed next to the built files, so every package must be
    // inside them, also one that is moved to "dependencies" one day.
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
    // The minifier removes the comments that name the authors of that code,
    // so their license texts are written to a file beside it.
    plugins: [notices.plugin()],
  };

  const builds: UserConfig[] = [
    {
      ...shared,
      entry: { extension: "src/extension/extension.ts" },
      // The oldest supported editor (1.91) runs extensions on Node 20.
      target: "node20",
      // The editor provides "vscode" at run time. It is not a file on disk.
      deps: { ...shared.deps, neverBundle: ["vscode"] },
    },
    {
      ...shared,
      entry: { server: "src/server/main.ts" },
      target: "node20",
    },
    {
      ...shared,
      entry: { cli: "src/cli/main.ts" },
      target: "node22",
    },
  ];
  return builds;
});
