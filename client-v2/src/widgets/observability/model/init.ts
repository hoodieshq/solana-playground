import type { Level } from "@/shared/lib/logger";
import {
  consoleProvider,
  createLogger,
  initLogger,
  installGlobalHandlers,
  sentryProvider,
} from "@/shared/lib/logger";
import type { Reporter } from "@/shared/lib/reporter";
import { reporter } from "@/shared/lib/reporter";
import { SAMPLE_RATE } from "@/shared/lib/sample-rate.mjs";
import type { Consent } from "@/shared/lib/telemetry";
import {
  ga4Provider,
  initTelemetry,
  logProvider,
  readConsent,
  subscribeToConsent,
} from "@/shared/lib/telemetry";

import { observabilityTelemetry } from "./telemetry";

export interface ObservabilityConfig {
  sentry: {
    dsn?: string;
    release?: string;
    environment?: string;
    /** `REACT_APP_SENTRY_TRACES_SAMPLE_RATE` as built; {@link parseTracesSampleRate} reads it */
    tracesSampleRate?: string;
  };
  googleAnalytics: { measurementId?: string };
  /** Console threshold; the console provider's default when absent */
  logLevel?: Level;
}

const log = createLogger("observability:init");

let initialised = false;

/** Ends `followConsentWith`; only the test seam calls it, since the page follows the choice for its whole life */
let unfollowConsent: (() => void) | undefined;

/** Names each vendor left off for want of an id, so a misconfigured deploy shows in the console */
const warnAboutMissingIds = ({
  sentry,
  googleAnalytics,
}: ObservabilityConfig) => {
  if (!sentry.dsn) {
    log.warn("Sentry DSN is not set; errors are not reported to Sentry");
  }
  if (!googleAnalytics.measurementId) {
    log.warn(
      "GA4 measurement id is not set; events are not sent to Google Analytics"
    );
  }
};

/** Every page load and navigation: `REACT_APP_SENTRY_TRACES_SAMPLE_RATE` exists to lower the rate */
const DEFAULT_TRACES_SAMPLE_RATE = 1;

/**
 * The share of page loads and navigations to trace: {@link DEFAULT_TRACES_SAMPLE_RATE}
 * when unset or blank, and the same with a warning when the value is not a
 * decimal from 0 to 1 as {@link SAMPLE_RATE}, the build check's pattern, reads one.
 */
const parseTracesSampleRate = (value: string | undefined) => {
  const text = value?.trim() ?? "";
  if (text === "") return DEFAULT_TRACES_SAMPLE_RATE;
  if (SAMPLE_RATE.test(text)) return Number(text);
  log.warn(
    `REACT_APP_SENTRY_TRACES_SAMPLE_RATE is "${value}", not a decimal from 0 to 1; tracing every page load and navigation`
  );
  return DEFAULT_TRACES_SAMPLE_RATE;
};

/**
 * Keeps session replay in step with the visitor's one analytics and replay
 * choice: now, on every later choice in this tab, and on one made in another
 * tab (`session-replay`). Returns the unsubscribe.
 */
const followConsentWith = (
  target: Pick<Reporter, "startReplay" | "stopReplay">
) => {
  const follow = (choice: Consent) => {
    // Replay is optional: a throw here must not stop the page's start-up or the consent store's other listeners
    try {
      if (choice === "allowed") target.startReplay();
      else target.stopReplay();
    } catch (error) {
      log.error(error, {
        report: true,
        context: { choice, step: "session replay did not follow the choice" },
      });
    }
  };
  follow(readConsent());
  return subscribeToConsent(follow);
};

/** Runs once per page: React's StrictMode renders twice, and `Sentry.init` must not */
export const initObservability = ({
  sentry,
  googleAnalytics,
  logLevel,
}: ObservabilityConfig) => {
  if (initialised) return;
  initialised = true;

  initLogger({
    providers: [
      consoleProvider({ level: logLevel }),
      sentryProvider({
        dsn: sentry.dsn,
        release: sentry.release,
        environment: sentry.environment,
        tracesSampleRate: parseTracesSampleRate(sentry.tracesSampleRate),
      }),
    ],
  });
  warnAboutMissingIds({ sentry, googleAnalytics });
  installGlobalHandlers();
  initTelemetry({
    providers: [ga4Provider(googleAnalytics), logProvider()],
  });
  // After `initLogger`, which initialises the reporter when a DSN is set
  unfollowConsent = followConsentWith(reporter);
  observabilityTelemetry.track("obs_initialised", {});
};

/** Test seam: allow the next `initObservability` to run */
export const resetObservability = () => {
  initialised = false;
  unfollowConsent?.();
  unfollowConsent = undefined;
};

if (import.meta.vitest) {
  const { describe, it, expect, vi, afterEach, beforeAll } = import.meta.vitest;

  describe("widgets/observability/model/init", () => {
    let writeConsent: typeof import("@/shared/lib/telemetry").writeConsent;

    beforeAll(async () => {
      ({ writeConsent } = await import("@/shared/lib/telemetry"));
    });

    afterEach(() => {
      vi.restoreAllMocks();
      window.localStorage.clear();
    });

    const fakeTarget = () => ({ startReplay: vi.fn(), stopReplay: vi.fn() });

    describe("session-replay: A visitor who has not answered", () => {
      it("should not start replay", () => {
        const target = fakeTarget();
        const unsubscribe = followConsentWith(target);
        unsubscribe();

        expect(target.startReplay).not.toHaveBeenCalled();
      });
    });

    describe("session-replay: Turning the switch off", () => {
      it("should start replay on Allow and stop it on a later decline", () => {
        const target = fakeTarget();
        const unsubscribe = followConsentWith(target);

        writeConsent("allowed");
        expect(target.startReplay).toHaveBeenCalledTimes(1);
        writeConsent("declined");
        unsubscribe();

        expect(target.stopReplay).toHaveBeenLastCalledWith();
        expect(target.startReplay).toHaveBeenCalledTimes(1);
      });

      it("should start replay at once for a choice stored on an earlier visit", () => {
        writeConsent("allowed");
        const target = fakeTarget();
        const unsubscribe = followConsentWith(target);
        unsubscribe();

        expect(target.startReplay).toHaveBeenCalledTimes(1);
      });
    });

    it("should report a replay that throws and keep following the choice", () => {
      const error = vi.spyOn(log, "error").mockImplementation(() => {});
      const target = fakeTarget();
      target.startReplay.mockImplementation(() => {
        throw new Error("no MutationObserver");
      });
      const unsubscribe = followConsentWith(target);

      writeConsent("allowed");
      writeConsent("declined");
      unsubscribe();

      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ message: "no MutationObserver" }),
        expect.objectContaining({ report: true })
      );
      expect(target.stopReplay).toHaveBeenCalled();
    });

    describe("session-replay: A decline in another tab", () => {
      it("should stop replay when another tab stores a decline", () => {
        writeConsent("allowed");
        const target = fakeTarget();
        const unsubscribe = followConsentWith(target);
        target.stopReplay.mockClear();

        window.localStorage.setItem("telemetry-consent", "declined");
        window.dispatchEvent(
          new StorageEvent("storage", { key: "telemetry-consent" })
        );
        unsubscribe();

        expect(target.stopReplay).toHaveBeenCalledTimes(1);
      });
    });

    it.each([
      { value: undefined, rate: 1, warnings: 0 },
      { value: "", rate: 1, warnings: 0 },
      { value: " ", rate: 1, warnings: 0 },
      { value: "0", rate: 0, warnings: 0 },
      // `sample-rate.test.mjs` holds the pattern's table; one invalid value reaches the warning
      { value: "1.5", rate: 1, warnings: 1 },
    ])(
      "parseTracesSampleRate reads $value as $rate with $warnings warnings",
      ({ value, rate, warnings }) => {
        const warn = vi.spyOn(log, "warn").mockImplementation(() => {});

        expect(parseTracesSampleRate(value)).toBe(rate);
        expect(warn).toHaveBeenCalledTimes(warnings);
        if (warnings) {
          expect(warn.mock.calls[0][0]).toContain(
            `REACT_APP_SENTRY_TRACES_SAMPLE_RATE is "${value}"`
          );
        }
      }
    );
  });
}
