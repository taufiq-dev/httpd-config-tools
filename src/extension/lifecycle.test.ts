import { describe, expect, it } from "vitest";
import { createLifecycle, type ServerClient } from "./lifecycle.ts";

/**
 * A client that keeps the rules of the client library (version 12): the
 * states, what each call does in each state, and the words of its errors.
 */
class FakeClient implements ServerClient {
  state: "initial" | "starting" | "running" | "startFailed" | "stopped" =
    "initial";
  starts = 0;
  private started: Promise<void> | undefined;
  private readonly outcome: () => Promise<void>;

  constructor(outcome: () => Promise<void> = () => Promise.resolve()) {
    this.outcome = outcome;
  }

  isRunning(): boolean {
    return this.state === "running";
  }

  needsStop(): boolean {
    return this.state === "starting" || this.state === "running";
  }

  start(): Promise<void> {
    // A start that is under way, has worked or has failed is given again.
    if (this.started) return this.started;
    this.starts++;
    this.state = "starting";
    this.started = this.outcome().then(
      () => {
        this.state = "running";
      },
      (error: unknown) => {
        this.state = "startFailed";
        throw error;
      },
    );
    return this.started;
  }

  async stop(): Promise<void> {
    if (this.state === "stopped" || this.state === "initial") return;
    if (this.state !== "running") {
      throw new Error(
        `Client is not running and can't be stopped. It's current state is: ${this.state}`,
      );
    }
    this.state = "stopped";
    this.started = undefined;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  /** What the library does when the server ended too often: it gives up. */
  giveUp(): void {
    this.state = "stopped";
    this.started = undefined;
  }
}

function setUp(...clients: FakeClient[]) {
  const made: FakeClient[] = [];
  const reports: string[] = [];
  const lifecycle = createLifecycle(
    () => {
      const client = clients[made.length] ?? new FakeClient();
      made.push(client);
      return client;
    },
    (message) => reports.push(message),
  );
  return { lifecycle, made, reports };
}

const failing = (): FakeClient =>
  new FakeClient(() => Promise.reject(new Error("spawn node ENOENT")));

/** A start that stays under way until `finish` is called. */
function slow(): { client: FakeClient; finish: () => void } {
  const finishers: (() => void)[] = [];
  const gate = new Promise<void>((resolve) => {
    finishers.push(resolve);
  });
  return {
    client: new FakeClient(() => gate),
    finish: () => finishers.forEach((finish) => finish()),
  };
}

describe("start", () => {
  it("starts a server", async () => {
    const { lifecycle, made, reports } = setUp();
    await lifecycle.start();
    expect(made.map((client) => client.state)).toEqual(["running"]);
    expect(reports).toEqual([]);
  });

  it("reports a server that does not start, and does not throw", async () => {
    const { lifecycle, reports } = setUp(failing());
    await expect(lifecycle.start()).resolves.toBeUndefined();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("spawn node ENOENT");
    expect(reports[0]).toContain("Restart Server");
  });
});

describe("restart", () => {
  it("restarts a running server in place", async () => {
    const { lifecycle, made } = setUp();
    await lifecycle.start();
    await lifecycle.restart();
    expect(made).toHaveLength(1);
    expect(made[0]!.starts).toBe(2);
    expect(made[0]!.state).toBe("running");
  });

  it("makes a new client after a start that failed", async () => {
    const { lifecycle, made, reports } = setUp(failing());
    await lifecycle.start();
    // The library's client would give the same failure for ever.
    await expect(made[0]!.start()).rejects.toThrow("ENOENT");
    await expect(made[0]!.restart()).rejects.toThrow("can't be stopped");

    await lifecycle.restart();
    expect(made).toHaveLength(2);
    expect(made[1]!.state).toBe("running");
    expect(reports).toHaveLength(1);
  });

  it("reports each start that fails", async () => {
    const { lifecycle, made, reports } = setUp(failing(), failing());
    await lifecycle.start();
    await lifecycle.restart();
    expect(made).toHaveLength(2);
    expect(reports).toHaveLength(2);
  });

  it("starts a server again after the library gave up on it", async () => {
    const { lifecycle, made } = setUp();
    await lifecycle.start();
    made[0]!.giveUp();
    await lifecycle.restart();
    expect(made.at(-1)!.state).toBe("running");
    expect(made.filter((client) => client.state === "running")).toHaveLength(1);
  });

  it("waits for a server that is still starting, and leaves one server behind", async () => {
    const first = slow();
    const { lifecycle, made } = setUp(first.client);
    const starting = lifecycle.start();
    const restarting = lifecycle.restart();
    first.finish();
    await Promise.all([starting, restarting]);
    expect(made.filter((client) => client.state === "running")).toHaveLength(1);
    expect(made.filter((client) => client.needsStop())).toHaveLength(1);
  });

  it("asked twice at once leaves one server behind", async () => {
    const { lifecycle, made } = setUp();
    await lifecycle.start();
    await Promise.all([lifecycle.restart(), lifecycle.restart()]);
    expect(made.filter((client) => client.needsStop())).toHaveLength(1);
  });
});

describe("stop", () => {
  it("stops a running server", async () => {
    const { lifecycle, made } = setUp();
    await lifecycle.start();
    await lifecycle.stop();
    expect(made[0]!.state).toBe("stopped");
  });

  it("stops a server that was still starting", async () => {
    const first = slow();
    const { lifecycle, made } = setUp(first.client);
    void lifecycle.start();
    const stopping = lifecycle.stop();
    first.finish();
    await stopping;
    expect(made[0]!.state).toBe("stopped");
  });

  it("does nothing, and does not throw, for a server that never started", async () => {
    const { lifecycle, made } = setUp(failing());
    await lifecycle.start();
    await expect(lifecycle.stop()).resolves.toBeUndefined();
    expect(made[0]!.state).toBe("startFailed");
    const none = setUp();
    await expect(none.lifecycle.stop()).resolves.toBeUndefined();
  });
});
