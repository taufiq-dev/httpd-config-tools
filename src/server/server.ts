/**
 * The language server, wired to a connection the caller supplies. No
 * transport is chosen here, so a test can pass a connection built on
 * in-memory streams (see `test-harness.ts`), and `main.ts` one that talks to
 * an editor.
 *
 * Each feature lives in a file of its own as a plain function. This file
 * only fetches the document and its settings, calls the function, and makes
 * sure that a fault in one request is logged and answered with "nothing"
 * instead of ending the server.
 *
 * The server has one thread, so three rules keep it answering:
 *
 * - One version of a document is parsed once. The check and every feature
 *   read the same parsed file and the same model (`Snapshot`).
 * - A check runs in short steps. Between two steps the server answers what
 *   has come in, so a hover does not wait for a check to end.
 * - Work for an older text is dropped: an edit takes the place of the check
 *   that waits for a pause, and ends the check that is under way.
 */
import { basename } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CodeActionKind,
  DidChangeConfigurationNotification,
  DidChangeWatchedFilesNotification,
  FileChangeType,
  MarkupKind,
  MessageType,
  ShowMessageNotification,
  TextDocumentSyncKind,
  TextDocuments,
  type CodeAction,
  type Connection,
  type Diagnostic as LspDiagnostic,
  type InitializeResult,
  type PublishDiagnosticsParams,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { defaultCatalog } from "../core/catalog-data.ts";
import { CONFIG_FILE_NAME } from "../core/config.ts";
import { format } from "../core/format.ts";
import type { LintOptions } from "../core/lint.ts";
import { NOT_APACHE_CONFIG } from "../core/rules/not-apache-config.ts";
import type { Rule } from "../core/rules/types.ts";
import type { LoadedConfig } from "../node/config-file.ts";
import type { Analysis, Span } from "./analysis.ts";
import { bomDiagnostic, fileStartsWithBom, textHasBom } from "./bom.ts";
import {
  codeActionsFor,
  FIX_ALL_KIND,
  fixAllAction,
  SHOW_RULE_DOCS_COMMAND,
} from "./code-actions.ts";
import {
  completionsAt,
  resolveCompletion,
  type RuleName,
} from "./completion.ts";
import {
  configProblemDiagnostics,
  createConfigFileStore,
  readTextOrEmpty,
} from "./config-files.ts";
import { toLspDiagnostic } from "./diagnostics.ts";
import { foldingRanges } from "./folding.ts";
import {
  formatDocument,
  formatRange,
  type EditorIndent,
} from "./formatting.ts";
import { hoverAt } from "./hover.ts";
import {
  prepare,
  prepareWith,
  type Checker,
  type Prepared,
} from "./lint-run.ts";
import { documentLinks } from "./links.ts";
import { definitionAt, referencesAt } from "./navigation.ts";
import { createTranslator, type Translator } from "./positions.ts";
import { selectionRangeAt } from "./selection.ts";
import {
  DEFAULT_SETTINGS,
  lintOptionsFor,
  readEditorSettings,
  SETTINGS_SECTION,
  type EditorSettings,
} from "./settings.ts";
import { documentSymbols } from "./symbols.ts";

export interface ServerOptions {
  /**
   * A checker to use in place of the built-in one, for tests that need a
   * known result. Its check is one step, and it does not share its parsed
   * file with the features.
   */
  lint?: Checker;
  /** The rules the built-in checker runs. Default: every rule. */
  ruleList?: readonly Rule[];
  /**
   * How long a check runs before it lets other work in, in milliseconds.
   * Default 8. With 0 it stops after every rule.
   */
  step?: number;
  /** The formatter. */
  format?: typeof format;
  /** How long to wait after an edit before the file is checked, in milliseconds. Default 200. */
  debounce?: number;
  /**
   * Says whether a path is an existing file, for links on Include lines. It
   * is asked only about paths inside a workspace folder.
   */
  isFile?: (path: string) => boolean;
  /** Says whether the file on disk starts with a byte-order mark. */
  hasBom?: (path: string) => boolean;
  /** The rules offered when a comment that switches rules off is completed. Default: every rule. */
  rules?: readonly RuleName[];
}

/** One version of an open document, read once for the check and every feature. */
interface Snapshot {
  version: number;
  /** The options the text was read with. Other options make a new snapshot. */
  key: string;
  prepared: Prepared;
  /** What the check found, in the parser's lines. Set when the check is complete. */
  checked?: LspDiagnostic[];
}

/** Everything a request needs to know about one open document. */
interface Context {
  settings: EditorSettings;
  lintOptions: LintOptions;
  /** The document as it is now. Made at the first call for a version. */
  snapshot(): Snapshot;
  analysis(): Analysis;
}

/**
 * How long a check runs before it lets other work in, in milliseconds. A
 * request that comes in during a check waits this long, plus the rest of the
 * rule that is running. A whole check of a small file fits in one step.
 */
const STEP = 8;

/** Lets the server take what has come in, then goes on. */
const nextTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/**
 * True when a request that asks for `only` these kinds of actions wants
 * `kind`. A kind stands for the kinds below it: "source" for
 * "source.fixAll".
 */
function asksFor(only: readonly unknown[], kind: string): boolean {
  return only.some(
    (asked) =>
      typeof asked === "string" &&
      (asked === "" || kind === asked || kind.startsWith(`${asked}.`)),
  );
}

/** Why a text the checker does not take for Apache configuration is left as it is. */
const FOREIGN_REFUSAL = `It does not look like an Apache configuration file, and formatting it as one would spoil its layout. If the file is for Apache, switch the rule "${NOT_APACHE_CONFIG}" off.`;

/** The URI a request names; undefined when the request names none. */
function uriIn(params: unknown): string | undefined {
  const named = (params as { textDocument?: { uri?: unknown } } | null)
    ?.textDocument?.uri;
  return typeof named === "string" ? named : undefined;
}

const hasRange = (value: unknown): value is LspDiagnostic =>
  typeof value === "object" && value !== null && "range" in value;

/** How a formatting request asks for the text to be indented; undefined when it does not say. */
function indentOf(options: unknown): EditorIndent | undefined {
  if (typeof options !== "object" || options === null) return undefined;
  const { tabSize, insertSpaces } = options as Record<string, unknown>;
  return {
    tabSize: typeof tabSize === "number" ? tabSize : Number.NaN,
    insertSpaces: insertSpaces === true,
  };
}

const SERVER_NAME = "httpd-config-tools";
const WATCHED_FILES = `**/${CONFIG_FILE_NAME}`;

const at = (uri: string, range: Span) => ({ uri, range });

const describeError = (error: unknown): string =>
  error instanceof Error ? (error.stack ?? error.message) : String(error);

/** The path behind a `file:` URI; undefined for an unsaved document or another scheme. */
function pathOf(uri: string): string | undefined {
  if (!uri.startsWith("file:")) return undefined;
  try {
    return fileURLToPath(uri);
  } catch {
    return undefined;
  }
}

export function startServer(
  connection: Connection,
  options: ServerOptions = {},
): void {
  const checker = options.lint;
  const step = options.step ?? STEP;
  const formatText = options.format ?? format;
  const debounce = options.debounce ?? 200;
  const { isFile } = options;
  const hasBom = options.hasBom ?? fileStartsWithBom;

  const documents = new TextDocuments(TextDocument);
  let canPullSettings = false;
  let canRegisterSettingsChange = false;
  let canWatchFiles = false;
  let canFollowFolders = false;
  let canShowDocument = false;
  let canInsertSnippets = false;
  /** Settings that were pushed: at start-up, or by a client that cannot be asked. */
  let pushedSettings: unknown;
  let folders: string[] = [];

  const settingsByUri = new Map<string, Promise<EditorSettings>>();
  const snapshots = new Map<string, Snapshot>();
  /** What was last sent for each file, in the parser's lines, with the version of the text it was found in. */
  const published = new Map<
    string,
    { version: number; diagnostics: LspDiagnostic[] }
  >();
  const translators = new Map<
    string,
    { version: number; translator: Translator }
  >();
  /** The check of each file that waits for a pause in the typing. */
  const pending = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Files that were opened or saved, or whose settings changed, since their
   * last complete check. The next check of such a file runs whatever
   * "lint.run" says.
   */
  const owed = new Set<string>();
  /** The check that is under way for each file. A later one takes its place. */
  const checking = new Map<string, object>();
  const justOpened = new Set<string>();
  const withBom = new Set<string>();
  const refusalShown = new Map<string, string>();
  /** The settings file each open document uses, by document URI. */
  const configOf = new Map<string, string>();
  /** The settings files in use, by path, as they were last read. */
  const configSeen = new Map<string, LoadedConfig>();
  /** The settings files whose problems are on show. */
  const configWithProblems = new Set<string>();
  const logged = new Set<string>();
  let stopped = false;
  const configFiles = createConfigFileStore(() => folders);

  /** Writes to the editor's log. A log line that cannot be sent is dropped: the connection is gone. */
  const log = (level: "error" | "warn" | "info", message: string): void => {
    try {
      connection.console[level](message);
    } catch {
      // Nothing to tell anyone.
    }
  };
  /** Logs a message the first time it comes up, so a fault in every check does not flood the log. */
  const logOnce = (message: string): void => {
    if (logged.has(message)) return;
    logged.add(message);
    log("warn", message);
  };
  const logError = (what: string, error: unknown): void => {
    log("error", `${what} failed: ${describeError(error)}`);
  };
  /** Sends the problems of one file. Nothing is sent once the server is shutting down. */
  const publish = (params: PublishDiagnosticsParams): void => {
    if (stopped) return;
    try {
      connection.sendDiagnostics(params).catch(() => undefined);
    } catch {
      // The connection is gone.
    }
  };
  /** Shows a message to the user. It is a notification: the server does not wait for an answer. */
  const tell = (type: MessageType, message: string): void => {
    try {
      connection
        .sendNotification(ShowMessageNotification.type, { type, message })
        .catch(() => undefined);
    } catch {
      // The connection is gone.
    }
  };

  /** Logs a registration the client refused. The server works without it. */
  const register = (what: string, done: Promise<unknown>): void => {
    done.catch((error: unknown) => logError(what, error));
  };

  // Settings

  const readSettings = (value: unknown): EditorSettings => {
    const { settings, problems } = readEditorSettings(value);
    for (const problem of problems) logOnce(`Settings: ${problem}`);
    return settings;
  };

  function settingsFor(uri: string): Promise<EditorSettings> {
    if (!canPullSettings) return Promise.resolve(readSettings(pushedSettings));
    let settings = settingsByUri.get(uri);
    if (!settings) {
      settings = connection.workspace
        .getConfiguration({ scopeUri: uri, section: SETTINGS_SECTION })
        .then(
          (value: unknown) => readSettings(value ?? pushedSettings),
          (error: unknown) => {
            logError("Reading the settings", error);
            return DEFAULT_SETTINGS;
          },
        );
      settingsByUri.set(uri, settings);
    }
    return settings;
  }

  /** Shows the problems of a settings file on that file, once per version of the file. */
  function showConfigProblems(loaded: LoadedConfig): void {
    if (configSeen.get(loaded.path) === loaded) return;
    configSeen.set(loaded.path, loaded);
    for (const problem of loaded.problems) {
      log("warn", `${loaded.path}: ${problem.message}`);
    }
    const uri = pathToFileURL(loaded.path).href;
    if (loaded.problems.length > 0) {
      configWithProblems.add(loaded.path);
      publish({
        uri,
        diagnostics: configProblemDiagnostics(
          loaded.problems,
          // Read again only to find a key in it. A file that was refused
          // as a whole, such as one that is far too large, is left alone.
          loaded.problems.some((problem) => problem.key !== "")
            ? readTextOrEmpty(loaded.path)
            : "",
        ),
      });
    } else if (configWithProblems.delete(loaded.path)) {
      publish({ uri, diagnostics: [] });
    }
  }

  /** Takes a settings file's problems off the list. */
  function clearConfigProblems(path: string): void {
    configSeen.delete(path);
    if (!configWithProblems.delete(path)) return;
    publish({ uri: pathToFileURL(path).href, diagnostics: [] });
  }

  /** Forgets the settings files that no open document uses any more. */
  function forgetUnusedConfigFiles(): void {
    const used = new Set(configOf.values());
    for (const path of configSeen.keys()) {
      if (!used.has(path)) clearConfigProblems(path);
    }
  }

  async function contextFor(document: TextDocument): Promise<Context> {
    const settings = await settingsFor(document.uri);
    const path = pathOf(document.uri);
    const loaded = path === undefined ? undefined : configFiles.lookup(path);
    if (loaded) {
      configOf.set(document.uri, loaded.path);
      showConfigProblems(loaded);
    } else {
      configOf.delete(document.uri);
    }
    forgetUnusedConfigFiles();

    const lintOptions = lintOptionsFor(
      loaded?.config ?? {},
      settings.shared,
      path,
    );
    const key = JSON.stringify(lintOptions);
    const snapshot = (): Snapshot => {
      const kept = snapshots.get(document.uri);
      if (kept && kept.version === document.version && kept.key === key) {
        return kept;
      }
      const text = document.getText();
      const made: Snapshot = {
        version: document.version,
        key,
        prepared: checker
          ? prepareWith(checker, text, lintOptions)
          : prepare(text, lintOptions, options.ruleList),
      };
      snapshots.set(document.uri, made);
      return made;
    };
    return {
      settings,
      lintOptions,
      snapshot,
      analysis: () => snapshot().prepared.analysis,
    };
  }

  /**
   * What the check of a snapshot found, as it is sent. Rules that are left
   * run first, in one piece.
   */
  function conclude(snapshot: Snapshot): LspDiagnostic[] {
    if (snapshot.checked) return snapshot.checked;
    const { diagnostics, failures } = snapshot.prepared.lint().finish();
    for (const failure of failures) {
      logOnce(
        `The rule ${failure.rule} stopped with a fault and was skipped: ${describeError(failure.error)}`,
      );
    }
    snapshot.checked = diagnostics.map(toLspDiagnostic);
    return snapshot.checked;
  }

  /** The way between the editor's positions and the parser's, for the text as it is now. */
  function translatorFor(document: TextDocument): Translator {
    const kept = translators.get(document.uri);
    if (kept && kept.version === document.version) return kept.translator;
    const translator = createTranslator(document);
    translators.set(document.uri, { version: document.version, translator });
    return translator;
  }

  // Diagnostics

  async function check(uri: string): Promise<void> {
    const document = documents.get(uri);
    if (!document || stopped) return;
    const turn = {};
    checking.set(uri, turn);
    // False once the file is closed, the server is stopping, or a later
    // check of the file has started. Nothing is sent then: problems sent
    // after a close would stay on the list for good.
    const wanted = (): boolean =>
      !stopped && documents.get(uri) === document && checking.get(uri) === turn;
    let diagnostics: LspDiagnostic[] = [];
    let version = document.version;
    try {
      const context = await contextFor(document);
      if (!wanted()) return;
      if (!owed.has(uri) && context.settings.lint.run === "onSave") return;
      // The settings were waited for: the text is the one of now.
      version = document.version;
      if (context.settings.lint.enable) {
        const snapshot = context.snapshot();
        if (!snapshot.checked) {
          const run = snapshot.prepared.lint();
          while (!run.step(step)) {
            await nextTurn();
            if (!wanted()) return;
            // The text has changed. The check of the new text is waiting
            // for its pause already, so this one has nothing left to do.
            if (document.version !== version) return;
          }
        }
        diagnostics = conclude(snapshot);
        if (withBom.has(uri) && !textHasBom(document.getText())) {
          const bom = bomDiagnostic(context.lintOptions);
          if (bom) diagnostics = [bom, ...diagnostics];
        }
      }
    } catch (error) {
      logError(`Checking ${uri}`, error);
      if (!wanted()) return;
      diagnostics = [];
    } finally {
      if (checking.get(uri) === turn) checking.delete(uri);
    }
    owed.delete(uri);
    published.set(uri, { version, diagnostics });
    publish({
      uri,
      version,
      diagnostics: translatorFor(document).toEditor(diagnostics),
    });
  }

  /**
   * Checks a document after `delay` ms. `always` is false for an edit, which
   * "onSave" skips. A check that waits is replaced: only the last text is
   * checked.
   */
  function schedule(uri: string, delay: number, always: boolean): void {
    // A check that must run is not lost when an edit comes in before it ran.
    if (always) owed.add(uri);
    clearTimeout(pending.get(uri));
    const timer = setTimeout(() => {
      pending.delete(uri);
      // Nothing waits for a check, so a fault in it has nowhere to go but
      // the log. Left alone it would end the server.
      check(uri).catch((error: unknown) => logError(`Checking ${uri}`, error));
    }, delay);
    pending.set(uri, timer);
  }

  function checkAll(): void {
    for (const document of documents.all()) schedule(document.uri, 0, true);
  }

  function noteBom(uri: string): void {
    const path = pathOf(uri);
    if (path !== undefined && hasBom(path)) withBom.add(uri);
    else withBom.delete(uri);
  }

  documents.onDidOpen(({ document }) => {
    justOpened.add(document.uri);
    noteBom(document.uri);
  });
  documents.onDidChangeContent(({ document }) => {
    const opened = justOpened.delete(document.uri);
    schedule(document.uri, opened ? 0 : debounce, opened);
  });
  documents.onDidSave(({ document }) => {
    noteBom(document.uri);
    schedule(document.uri, 0, true);
  });
  documents.onDidClose(({ document }) => {
    const { uri } = document;
    clearTimeout(pending.get(uri));
    for (const kept of [
      pending,
      checking,
      settingsByUri,
      snapshots,
      translators,
      published,
      refusalShown,
      configOf,
    ]) {
      kept.delete(uri);
    }
    owed.delete(uri);
    justOpened.delete(uri);
    withBom.delete(uri);
    forgetUnusedConfigFiles();
    publish({ uri, diagnostics: [] });
  });

  // Start-up and changes around the documents

  connection.onInitialize((params): InitializeResult => {
    const { workspace, window, textDocument } = params.capabilities;
    canPullSettings = workspace?.configuration === true;
    canRegisterSettingsChange =
      workspace?.didChangeConfiguration?.dynamicRegistration === true;
    canWatchFiles =
      workspace?.didChangeWatchedFiles?.dynamicRegistration === true;
    canFollowFolders = workspace?.workspaceFolders === true;
    canShowDocument = window?.showDocument?.support === true;
    canInsertSnippets =
      textDocument?.completion?.completionItem?.snippetSupport === true;

    const given: unknown = params.initializationOptions;
    pushedSettings =
      (given as Record<string, unknown> | null | undefined)?.[
        SETTINGS_SECTION
      ] ?? given;
    const roots =
      params.workspaceFolders?.map((folder) => folder.uri) ??
      (params.rootUri ? [params.rootUri] : []);
    folders = roots.flatMap((uri) => pathOf(uri) ?? []);

    return {
      capabilities: {
        textDocumentSync: {
          openClose: true,
          change: TextDocumentSyncKind.Incremental,
          save: { includeText: false },
        },
        hoverProvider: true,
        completionProvider: {
          triggerCharacters: ["<", "/", "{"],
          resolveProvider: true,
        },
        codeActionProvider: {
          codeActionKinds: [CodeActionKind.QuickFix, FIX_ALL_KIND],
        },
        executeCommandProvider: { commands: [SHOW_RULE_DOCS_COMMAND] },
        documentSymbolProvider: true,
        foldingRangeProvider: true,
        selectionRangeProvider: true,
        definitionProvider: true,
        referencesProvider: true,
        documentLinkProvider: { resolveProvider: false },
        documentFormattingProvider: true,
        documentRangeFormattingProvider: true,
        ...(canFollowFolders
          ? {
              workspace: {
                workspaceFolders: {
                  supported: true,
                  changeNotifications: true,
                },
              },
            }
          : {}),
      },
      serverInfo: { name: SERVER_NAME },
    };
  });

  connection.onInitialized(() => {
    if (canRegisterSettingsChange) {
      register(
        "Asking for settings changes",
        connection.client.register(
          DidChangeConfigurationNotification.type,
          undefined,
        ),
      );
    }
    if (canWatchFiles) {
      register(
        "Asking for changes of settings files",
        connection.client.register(DidChangeWatchedFilesNotification.type, {
          watchers: [{ globPattern: WATCHED_FILES }],
        }),
      );
    }
    if (canFollowFolders) {
      connection.workspace.onDidChangeWorkspaceFolders((event) => {
        const removed = new Set(
          event.removed.flatMap((folder) => pathOf(folder.uri) ?? []),
        );
        folders = [
          ...folders.filter((folder) => !removed.has(folder)),
          ...event.added.flatMap((folder) => pathOf(folder.uri) ?? []),
        ];
        checkAll();
      });
    }
  });

  connection.onDidChangeConfiguration((change) => {
    if (canPullSettings) {
      settingsByUri.clear();
    } else {
      const sent = change.settings as Record<string, unknown> | null;
      pushedSettings = sent?.[SETTINGS_SECTION] ?? sent;
    }
    checkAll();
  });

  connection.onDidChangeWatchedFiles((params) => {
    configFiles.clear();
    for (const change of params.changes) {
      if (change.type !== FileChangeType.Deleted) continue;
      const path = pathOf(change.uri);
      if (path !== undefined) clearConfigProblems(path);
    }
    checkAll();
  });

  connection.onShutdown(() => {
    stopped = true;
    for (const timer of pending.values()) clearTimeout(timer);
    pending.clear();
  });

  // Requests

  /**
   * Answers a request about one document. A request that names no document,
   * an unknown document, or a fault while answering, gives `nothing`.
   *
   * `run` works in the parser's lines: it reads what the editor sent through
   * `places`, and the ranges of what it returns are turned back here.
   */
  async function answer<T>(
    what: string,
    params: unknown,
    nothing: T,
    run: (
      document: TextDocument,
      context: Context,
      places: Translator,
    ) => T | undefined,
  ): Promise<T> {
    const uri = uriIn(params);
    const document = uri === undefined ? undefined : documents.get(uri);
    if (!document) return nothing;
    try {
      const context = await contextFor(document);
      // The settings were waited for, and the document may be closed by now.
      if (documents.get(document.uri) !== document) return nothing;
      const places = translatorFor(document);
      const found = run(document, context, places);
      return found === undefined ? nothing : places.toEditor(found);
    } catch (error) {
      logError(what, error);
      return nothing;
    }
  }

  connection.onHover((params) =>
    answer("Hover", params, null, (_document, context, places) => {
      const position = places.point(params.position);
      const hover = position && hoverAt(context.analysis(), position);
      return (
        hover && {
          contents: { kind: MarkupKind.Markdown, value: hover.markdown },
          range: hover.range,
        }
      );
    }),
  );

  connection.onCompletion((params) =>
    answer("Completion", params, [], (_document, context, places) => {
      const position = places.point(params.position);
      if (!position) return [];
      const { prepared } = context.snapshot();
      return completionsAt(prepared.analysis, position, {
        snippets: canInsertSnippets,
        foreign: prepared.foreign,
        ...(options.rules ? { rules: options.rules } : {}),
      });
    }),
  );

  connection.onCompletionResolve((item) => {
    try {
      return resolveCompletion(item, defaultCatalog());
    } catch (error) {
      logError("Completion details", error);
      return item;
    }
  });

  connection.onCodeAction((params) =>
    answer("Quick fixes", params, [], (document, context, places) => {
      const asked = params.context as typeof params.context | undefined;
      const only: unknown = asked?.only;
      const actions: CodeAction[] = [];

      // The quick fixes of the problems the editor asks about.
      const wantsFixes =
        !Array.isArray(only) || asksFor(only, CodeActionKind.QuickFix);
      // The findings were made in an older text when the file has changed
      // since. Their places, and the edits of their fixes, no longer fit, so
      // nothing is offered until the file is checked again.
      const last = published.get(document.uri);
      if (
        wantsFixes &&
        Array.isArray(asked?.diagnostics) &&
        last?.version === document.version
      ) {
        const findings = asked.diagnostics.flatMap((diagnostic: unknown) => {
          if (!hasRange(diagnostic)) return [];
          const range = places.span(diagnostic.range);
          if (!range) return [];
          return places.sameLines
            ? [{ ...diagnostic, range }]
            : [{ ...places.toParser(diagnostic), range }];
        });
        actions.push(
          ...codeActionsFor(
            context.analysis(),
            document.uri,
            findings,
            last.diagnostics,
          ),
        );
      }

      // "Fix all safe problems" is for the whole file, and an editor asks
      // for it by its kind, on save or from a menu. It is worked out for
      // the text as it is now: a save right after an edit comes before the
      // check of that edit, and must not get the fixes of an older text.
      if (
        Array.isArray(only) &&
        asksFor(only, FIX_ALL_KIND) &&
        context.settings.lint.enable
      ) {
        actions.push(
          ...fixAllAction(document.uri, conclude(context.snapshot())),
        );
      }
      return actions;
    }),
  );

  connection.onExecuteCommand(async ({ command, arguments: given }) => {
    const url: unknown = Array.isArray(given) ? given[0] : undefined;
    if (command !== SHOW_RULE_DOCS_COMMAND || typeof url !== "string") return;
    // Only web pages are opened, whatever a client sends.
    if (!/^https?:\/\//.test(url)) return;
    try {
      if (canShowDocument) {
        await connection.window.showDocument({ uri: url, external: true });
      } else {
        tell(MessageType.Info, url);
      }
    } catch (error) {
      logError("Opening the documentation", error);
    }
  });

  connection.onDocumentSymbol((params) =>
    answer("The outline", params, [], (_document, context) =>
      documentSymbols(context.analysis()),
    ),
  );

  connection.onFoldingRanges((params) =>
    answer("Folding", params, [], (_document, context, places) =>
      foldingRanges(context.analysis())
        .map((fold) => ({
          ...fold,
          startLine: places.editorLine(fold.startLine),
          endLine: places.editorLine(fold.endLine),
        }))
        .filter((fold) => fold.endLine > fold.startLine),
    ),
  );

  connection.onSelectionRanges((params) =>
    answer("Expand selection", params, [], (_document, context, places) => {
      const sent: unknown = params.positions;
      if (!Array.isArray(sent)) return [];
      const positions = sent.flatMap(
        (position: unknown) => places.point(position) ?? [],
      );
      // One chain for each position, or the editor cannot tell which is whose.
      if (positions.length < sent.length) return [];
      return positions.map((position) =>
        selectionRangeAt(context.analysis(), position),
      );
    }),
  );

  connection.onDefinition((params) =>
    answer("Go to definition", params, [], (document, context, places) => {
      const position = places.point(params.position);
      if (!position) return [];
      return definitionAt(context.analysis(), position).map((range) =>
        at(document.uri, range),
      );
    }),
  );

  connection.onReferences((params) =>
    answer("Find references", params, [], (document, context, places) => {
      const position = places.point(params.position);
      if (!position) return [];
      const asked = params.context as typeof params.context | undefined;
      return referencesAt(
        context.analysis(),
        position,
        asked?.includeDeclaration === true,
      ).map((range) => at(document.uri, range));
    }),
  );

  connection.onDocumentLinks((params) =>
    answer("Links", params, [], (_document, context) =>
      // The paths come from the text of the document, so the server looks
      // for them in the workspace folders and nowhere else.
      documentLinks(context.analysis(), folders, isFile),
    ),
  );

  /** Tells the user why a file was not formatted: once, until the file formats again or the reason changes. */
  function reportRefusal(uri: string, refused: string | undefined): void {
    if (refused === undefined) {
      refusalShown.delete(uri);
      return;
    }
    const name = basename(pathOf(uri) ?? uri);
    const message = `${name} was not formatted. ${refused}`;
    log("info", message);
    if (refusalShown.get(uri) === refused) return;
    refusalShown.set(uri, refused);
    tell(MessageType.Warning, message);
  }

  connection.onDocumentFormatting((params) =>
    answer("Formatting", params, [], (document, context) => {
      if (!context.settings.format.enable) return [];
      const indent = indentOf(params.options);
      if (!indent) return [];
      const { prepared } = context.snapshot();
      if (prepared.foreign) {
        reportRefusal(document.uri, FOREIGN_REFUSAL);
        return [];
      }
      const { edits, refused } = formatDocument(
        document.getText(),
        indent,
        prepared.analysis.document.templates,
        formatText,
      );
      reportRefusal(document.uri, refused);
      return edits;
    }),
  );

  connection.onDocumentRangeFormatting((params) =>
    answer("Formatting", params, [], (document, context, places) => {
      if (!context.settings.format.enable) return [];
      const range = places.span(params.range);
      const indent = indentOf(params.options);
      if (!range || !indent) return [];
      const { prepared } = context.snapshot();
      if (prepared.foreign) {
        reportRefusal(document.uri, FOREIGN_REFUSAL);
        return [];
      }
      const { edits, refused } = formatRange(
        document.getText(),
        range,
        indent,
        prepared.analysis.document.templates,
        formatText,
      );
      reportRefusal(document.uri, refused);
      return edits;
    }),
  );

  documents.listen(connection);
  connection.listen();
}
