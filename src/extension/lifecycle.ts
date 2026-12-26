/**
 * Starting, restarting and stopping the language server. It is kept apart
 * from the editor's API, so it can be tested without an editor.
 *
 * It follows three rules of the client library:
 *
 * - a client whose start failed keeps that failure: starting it again gives
 *   the same error, and it cannot be restarted. A new client is needed;
 * - only a running client can be stopped or restarted. One that is still
 *   starting has to come up first;
 * - a client that gave up after the server ended several times is stopped,
 *   and can be started again.
 */

/** The part of the library's client that is used here. */
export interface ServerClient {
  isRunning(): boolean;
  /** True while the client is starting or running. */
  needsStop(): boolean;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
}

export interface Lifecycle {
  /** Starts a server. A failure is reported, not thrown. */
  start(): Promise<void>;
  /** Restarts the server, or starts one when none is running. */
  restart(): Promise<void>;
  /** Stops the server and waits until it is gone. */
  stop(): Promise<void>;
}

const detailOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Stops a client, whatever it is doing. Never throws. */
async function halt(client: ServerClient): Promise<void> {
  try {
    if (!client.needsStop()) return;
    // start() of a client that is starting or running gives the start that is under way.
    await client.start();
    await client.stop();
  } catch {
    // It did not come up, or is gone already: nothing is left to stop.
  }
}

/**
 * `create` makes a new client each time it is called. `report` shows a
 * message to the user.
 */
export function createLifecycle(
  create: () => ServerClient,
  report: (message: string) => void,
): Lifecycle {
  let current: ServerClient | undefined;
  /** One change at a time: a second restart waits for the first. */
  let last: Promise<void> = Promise.resolve();
  const inTurn = (change: () => Promise<void>): Promise<void> => {
    last = last.then(change, change);
    return last;
  };

  const startNew = async (): Promise<void> => {
    const client = create();
    current = client;
    try {
      await client.start();
    } catch (error) {
      report(
        `The server did not start. ${detailOf(error)} Run "httpd Config Tools: Restart Server" to try again.`,
      );
    }
  };

  return {
    start: () => inTurn(startNew),
    restart: () =>
      inTurn(async () => {
        const old = current;
        if (old?.isRunning()) {
          try {
            await old.restart();
            return;
          } catch {
            // The old one is in no state to go on with: a new one is made.
          }
        }
        if (old) await halt(old);
        await startNew();
      }),
    stop: () =>
      inTurn(async () => {
        const old = current;
        current = undefined;
        if (old) await halt(old);
      }),
  };
}
