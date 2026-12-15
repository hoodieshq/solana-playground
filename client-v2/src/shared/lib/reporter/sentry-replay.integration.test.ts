// Runs the real SDK. Sentry allows one replay integration per page, so every
// test re-imports the SDK and the reporter after `vi.resetModules()`
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DSN = "https://key@o0.ingest.sentry.io/0";

type SentryModule = typeof import("@sentry/react");
type BrowserClient = import("@sentry/react").BrowserClient;
type ReporterModule = typeof import("./sentry");

interface ReplayLike {
  start: () => void;
  startBuffering: () => void;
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
    it("should add a replay, sampled by the client's rates", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();

      requireReplay();
      const options = Sentry.getClient<BrowserClient>()?.getOptions();
      expect(options?.replaysSessionSampleRate).toBe(0.1);
      expect(options?.replaysOnErrorSampleRate).toBe(1);
    });

    it("should add the replay once however often it is allowed", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const first = requireReplay();
      reporter.startReplay();

      expect(replayOf()).toBe(first);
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

    it("should record a whole session again when the sample falls in", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      reporter.stopReplay();
      const start = vi.spyOn(replay, "start").mockImplementation(() => {});
      vi.spyOn(Math, "random").mockReturnValue(0.05);

      reporter.startReplay();

      expect(start).toHaveBeenCalledTimes(1);
    });

    it("should buffer for errors again when the sample falls out", () => {
      reporter.init({ dsn: DSN, tracesSampleRate: 0 });
      reporter.startReplay();
      const replay = requireReplay();
      reporter.stopReplay();
      const buffer = vi
        .spyOn(replay, "startBuffering")
        .mockImplementation(() => {});
      vi.spyOn(Math, "random").mockReturnValue(0.5);

      reporter.startReplay();

      expect(buffer).toHaveBeenCalledTimes(1);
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
