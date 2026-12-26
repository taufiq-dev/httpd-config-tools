/**
 * The VS Code side of the extension. It starts the language server as a
 * process of its own and tells the editor which documents the server looks
 * after. Checking, formatting and all other features are in the server.
 */
import {
  commands,
  window,
  workspace,
  Uri,
  type ExtensionContext,
} from "vscode";
import {
  LanguageClient,
  TransportKind,
  type LanguageClientOptions,
  type ServerOptions,
} from "vscode-languageclient/node";
import { explicitSettings, settingKeys } from "./explicit-settings.ts";
import { createLifecycle, type Lifecycle } from "./lifecycle.ts";

const NAME = "httpd Config Tools";
const LANGUAGE = "httpd-config";
/** Also the id of the client, so the editor reads `httpdConfig.trace.server`. */
const SECTION = "httpdConfig";
/** The setting that only the client reads. */
const CLIENT_ONLY = "trace.server";

let lifecycle: Lifecycle | undefined;

interface Manifest {
  contributes?: { configuration?: { properties?: unknown } };
}

export async function activate(context: ExtensionContext): Promise<void> {
  const manifest = context.extension.packageJSON as Manifest;
  const keys = settingKeys(
    manifest.contributes?.configuration?.properties,
    SECTION,
  ).filter((key) => key !== CLIENT_ONLY);

  const module = context.asAbsolutePath("dist/server.cjs");
  const serverOptions: ServerOptions = {
    run: { module, transport: TransportKind.ipc },
    debug: {
      module,
      transport: TransportKind.ipc,
      options: { execArgv: ["--nolazy", "--inspect=6009"] },
    },
  };

  const clientOptions: LanguageClientOptions = {
    // Saved files and documents that have no file yet. A file that is not on
    // the local disk is left to the grammar: the server could not read the
    // settings file next to it.
    documentSelector: [
      { scheme: "file", language: LANGUAGE },
      { scheme: "untitled", language: LANGUAGE },
    ],
    middleware: {
      workspace: {
        // The server gets only the settings the user has made, so a default
        // does not win over the project's settings file.
        configuration: async (params, token, next) => {
          const answer = await next(params, token);
          if (!Array.isArray(answer)) return answer;
          return params.items.map((item, index): unknown => {
            if (item.section !== SECTION) return answer[index];
            const scope =
              item.scopeUri === undefined
                ? undefined
                : { uri: Uri.parse(item.scopeUri), languageId: LANGUAGE };
            return explicitSettings(
              keys,
              workspace.getConfiguration(SECTION, scope),
            );
          });
        },
      },
    },
  };

  // One log for every server this session starts, so a restart keeps what
  // the server before it wrote.
  const output = window.createOutputChannel(NAME, { log: true });
  const started = createLifecycle(
    () =>
      new LanguageClient(SECTION, NAME, serverOptions, {
        ...clientOptions,
        outputChannel: output,
      }),
    (message) => {
      output.error(message);
      void window.showErrorMessage(`${NAME}: ${message}`);
    },
  );
  lifecycle = started;

  context.subscriptions.push(
    output,
    commands.registerCommand("httpdConfigTools.restartServer", () =>
      started.restart(),
    ),
    commands.registerCommand("httpdConfigTools.showOutput", () => {
      output.show();
    }),
  );

  // A server that does not start is reported to the user. The activation
  // does not fail with it, so the restart command stays there to try again.
  await started.start();
}

export function deactivate(): Promise<void> | undefined {
  const running = lifecycle;
  lifecycle = undefined;
  return running?.stop();
}
