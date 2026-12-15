// Runs the real SDK. Sentry allows one replay integration per page, so every
// test re-imports the SDK and the reporter after `vi.resetModules()`.
// TODO(HOO-3103): these pin the integration's lifecycle, not the wire; a case with
// a recording transport that sees a replay envelope after Allow and an error, and
// none after a decline, needs rrweb recording under jsdom, which is not set up here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DSN = "https://key@o0.ingest.sentry.io/0";

type SentryModule = typeof import("@sentry/react");
type BrowserClient = import("@sentry/react").BrowserClient;
type ReporterModule = typeof import("./sentry");

interface ReplayLike {
  start: () => void;
  startBuffering: () => void;
  getRecordingMode: () => "session" | "buffer" | undefined;
  stop: (options?: { flush?: boolean }) => Promise<void>;
  _initialOptions: Record<string, unknown>;
}

let Sentry: SentryModule;
let reporter: ReporterModule["reporter"];

const replayOf = () =>
  Sentry.getClient()?.getIntegrationByName("Replay") as ReplayLike | undefined;

/** The replay, failing the test when the reporter added none */
const requireReplay = () => {
  const replay = replayOf();
  if (!replay) throw new Error("the reporter added no replay integration");
  return replay;
};

beforeEach(async () => {
  vi.resetModules();
  Sentry = await import("@sentry/react");
  ({ reporter } = await import("./sentry"));
  // The SDK keeps its client on a global carrier, which outlives the module reset
  Sentry.getCurrentScope().setClient(undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Sentry.close();
});

describe("session-replay", () => {
  describe("session-replay: A visitor who has not answered", () => {
    it("should add no replay until the reporter is told it may record", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });

      expect(replayOf()).toBeUndefined();
    });

    it("should add no replay when told to stop before any start", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.stopReplay();

      expect(replayOf()).toBeUndefined();
    });
  });

  describe("session-replay: A visitor who allows", () => {
    it("should add a replay", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();

      expect(replayOf()).toBeDefined();
    });

    it("should add the replay once however often it is allowed", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const first = requireReplay();
      const start = vi.spyOn(first, "start");
      const buffer = vi.spyOn(first, "startBuffering");
      reporter.startReplay();

      expect(replayOf()).toBe(first);
      expect(start).not.toHaveBeenCalled();
      expect(buffer).not.toHaveBeenCalled();
    });
  });

  describe("session-replay: No DSN", () => {
    it("should do nothing before the reporter is initialised", () => {
      expect(() => reporter.startReplay()).not.toThrow();
      expect(Sentry.getClient()).toBeUndefined();
      expect(() => reporter.stopReplay()).not.toThrow();
    });
  });

  describe("session-replay: Turning the switch off", () => {
    it("should stop without sending the pending segment", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const stop = vi.spyOn(requireReplay(), "stop");

      reporter.stopReplay();

      expect(stop).toHaveBeenCalledWith({ flush: false });
    });

    it("should stop once, not on every repeated stop", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const stop = vi.spyOn(requireReplay(), "stop");

      reporter.stopReplay();
      reporter.stopReplay();

      expect(stop).toHaveBeenCalledTimes(1);
    });

    it("should record a whole session again for a replay that recorded one", async () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      vi.spyOn(replay, "getRecordingMode").mockReturnValue("session");
      reporter.stopReplay();
      const start = vi.spyOn(replay, "start").mockImplementation(() => {});

      reporter.startReplay();

      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    });

    it("should buffer for errors again for a replay that buffered", async () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      vi.spyOn(replay, "getRecordingMode").mockReturnValue("buffer");
      reporter.stopReplay();
      const buffer = vi
        .spyOn(replay, "startBuffering")
        .mockImplementation(() => {});

      reporter.startReplay();

      await vi.waitFor(() => expect(buffer).toHaveBeenCalledTimes(1));
    });

    it("should draw the sample for a replay that had not recorded yet", async () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      vi.spyOn(replay, "getRecordingMode").mockReturnValue(undefined);
      vi.spyOn(Math, "random").mockReturnValue(0.05);
      reporter.stopReplay();
      const start = vi.spyOn(replay, "start").mockImplementation(() => {});

      reporter.startReplay();

      await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    });
  });

  describe("session-replay: Allow and decline in quick succession", () => {
    it("should start nothing when a decline follows an Allow before the last stop finished", async () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      let finishStop = () => {};
      vi.spyOn(replay, "stop").mockReturnValue(
        new Promise<void>((resolve) => (finishStop = resolve))
      );
      const start = vi.spyOn(replay, "start").mockImplementation(() => {});
      const buffer = vi
        .spyOn(replay, "startBuffering")
        .mockImplementation(() => {});

      reporter.stopReplay();
      reporter.startReplay();
      reporter.stopReplay();
      finishStop();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(start).not.toHaveBeenCalled();
      expect(buffer).not.toHaveBeenCalled();
    });

    it("should restart only after the last stop finished", async () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      vi.spyOn(replay, "getRecordingMode").mockReturnValue("buffer");
      let finishStop = () => {};
      vi.spyOn(replay, "stop").mockReturnValue(
        new Promise<void>((resolve) => (finishStop = resolve))
      );
      const buffer = vi
        .spyOn(replay, "startBuffering")
        .mockImplementation(() => {});

      reporter.stopReplay();
      reporter.startReplay();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(buffer).not.toHaveBeenCalled();
      finishStop();

      await vi.waitFor(() => expect(buffer).toHaveBeenCalledTimes(1));
    });
  });

  describe("session-replay: The sample rates", () => {
    it("should record a tenth of sessions whole and buffer the rest for errors", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });

      const options = Sentry.getClient<BrowserClient>()?.getOptions();
      expect(options?.replaysSessionSampleRate).toBe(0.1);
      expect(options?.replaysOnErrorSampleRate).toBe(1);
    });
  });

  describe("session-replay: The replay options", () => {
    it("should mask text and inputs, block media and record no network detail", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();

      const options = requireReplay()._initialOptions;
      expect(options.maskAllText).toBe(true);
      expect(options.maskAllInputs).toBe(true);
      expect(options.blockAllMedia).toBe(true);
      expect(options.networkDetailAllowUrls).toEqual([]);
      expect(options.networkCaptureBodies).toBe(false);
    });
  });
});
