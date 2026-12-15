// The only browser module that imports `@sentry/react`: everything else in the app reports through it
import * as Sentry from "@sentry/react";

import type { Level } from "../logger/severity";
import type { LogEntry } from "../logger/types";
import {
  scrubBreadcrumb,
  scrubEvent,
  scrubSamplingContext,
  scrubSpan,
  scrubTransactionWith,
} from "./scrub";
import type { Feedback, Reporter, ReporterConfig } from "./types";

const SEVERITY: Record<Level, Sentry.SeverityLevel> = {
  panic: "fatal",
  error: "error",
  warn: "warning",
  info: "info",
  debug: "debug",
};

/**
 * Sentry's integrations this app leaves out: the logger installs its own
 * global handlers, so every error takes one path; and the console carries the
 * user's own test output, so the logger's trail comes from `trail` instead
 */
const LEFT_OUT = new Set(["GlobalHandlers", "Console"]);

/** Redacts the span name each sampling context carries into an envelope header */
const scrubSamplingContextIntegration = () => ({
  name: "ScrubSamplingContext",
  setup: (client: Sentry.BrowserClient) => {
    client.on("createDsc", scrubSamplingContext);
  },
});

/** Whether this session has reported a withheld transaction: one message says the scrub fails, more only cost quota */
let hasReportedWithheld = false;

/** Sends one message per session when a transaction is dropped because scrubbing it threw; `beforeSend` scrubs it */
const reportWithheldTransaction = (failure: string | undefined) => {
  if (hasReportedWithheld) return;
  hasReportedWithheld = true;
  const scope = new Sentry.Scope();
  scope.setTag("scrub_error", failure ?? "unknown");
  // Fresh scopes: the value the scrub threw on usually sits in the app's, and would withhold this message too
  Sentry.withIsolationScope(new Sentry.Scope(), () =>
    Sentry.getClient()?.captureMessage(
      "Transaction withheld: scrubbing it failed",
      "warning",
      undefined,
      scope
    )
  );
};

const scrubTransaction = scrubTransactionWith(reportWithheldTransaction);

/** The share of consenting sessions recorded whole; the rest keep a buffer sent with an error */
const REPLAYS_SESSION_SAMPLE_RATE = 0.1;

/** What `init` passes `Sentry.init`, and the integration test passes it too */
export const sentryOptions = ({
  dsn,
  release,
  environment,
  tracesSampleRate,
}: ReporterConfig): Sentry.BrowserOptions => ({
  dsn,
  release,
  environment,
  tracesSampleRate,
  // No `sentry-trace` or `baggage` on any request, so the API functions sample at their own rate
  tracePropagationTargets: [],
  // Only a static transaction runs `beforeSendTransaction`, the one hook that can drop it
  traceLifecycle: "static",
  // Read only once `startReplay` adds the replay integration, which it does after consent
  replaysSessionSampleRate: REPLAYS_SESSION_SAMPLE_RATE,
  replaysOnErrorSampleRate: 1,
  integrations: (defaults) => [
    ...defaults.filter((integration) => !LEFT_OUT.has(integration.name)),
    Sentry.browserTracingIntegration(),
    scrubSamplingContextIntegration(),
  ],
  // Neither the user's program output nor a secret key leaves the page
  beforeBreadcrumb: scrubBreadcrumb,
  beforeSend: scrubEvent,
  beforeSendTransaction: scrubTransaction,
  // Static mode sends INP as a standalone span; only a `withStaticSpan` callback runs on it
  beforeSendSpan: Sentry.withStaticSpan(scrubSpan),
});

const init = (config: ReporterConfig) => {
  Sentry.init(sentryOptions(config));
};

/**
 * Whether the error's stack holds a frame Sentry can parse. Chrome's
 * DOMExceptions (a fetch's TimeoutError, IndexedDB's UnknownError) come with
 * no `stack` or with only their header line; Sentry then attaches frames made
 * at the capture, which are the logger's and the same for every caller, so
 * every such report grouped into one issue titled "withScope"
 */
const hasOwnFrames = (error: Error) =>
  Sentry.defaultStackParser(error.stack ?? "").length > 0;

/**
 * A plain `Error` with the given name and message and the log call's stack:
 * Sentry sends a plain error's name and message as the exception's type and
 * value, and its stack as the frames. With no call site the stack is empty,
 * and Sentry attaches none of its own, which would name the reporter as the
 * source
 */
const plainError = ({
  name,
  message,
  callSite,
  cause,
}: {
  name: string;
  message: string;
  callSite: Error | undefined;
  cause?: unknown;
}) => {
  const plain = new Error(message, { cause });
  plain.name = name;
  plain.stack = callSite?.stack ?? "";
  return plain;
};

const capture = (entry: LogEntry) =>
  Sentry.withScope((scope) => {
    scope.setLevel(SEVERITY[entry.level]);
    // Sentry titles an exception by its own message, so the tag is what tells slices apart
    scope.setTag("ns", entry.ns);
    if (entry.context) scope.setExtras(entry.context);

    if (entry.error) {
      const { error } = entry;
      const isFrameless = !hasOwnFrames(error);
      // Its frames, if any, are the log call's and not the throw's, so the namespace is what tells causes apart
      if (isFrameless)
        scope.setFingerprint([entry.ns, error.name, error.message]);
      Sentry.captureException(
        isFrameless
          ? plainError({
              name: error.name,
              message: error.message,
              callSite: entry.callSite,
              cause: error.cause,
            })
          : error,
        entry.unhandled
          ? { mechanism: { handled: false, type: "auto.logger.global" } }
          : undefined
      );
    } else {
      const message = entry.message ?? "";
      // The text groups a message, so a reported one keeps variable parts in `context`
      scope.setFingerprint([entry.ns, "message", message]);
      // Not `captureMessage`: Sentry takes that event's frames inside this
      // reporter and titles the event `withScope` (SOLANA-PLAYGROUND-4M, -4N, -40)
      Sentry.captureException(
        plainError({ name: entry.ns, message, callSite: entry.callSite })
      );
    }
  });

const trail = ({ ns, level, message, error, context }: LogEntry) =>
  Sentry.addBreadcrumb({
    category: ns,
    level: SEVERITY[level],
    message: message ?? (error && `${error.name}: ${error.message}`),
    data: context,
  });

const sendFeedback = async ({ message, name, source, tags }: Feedback) => {
  // `sendFeedback` sets its tags on the current scope, so it runs in a forked one; the promise
  // is boxed because `withScope` keeps a returned promise's scope on the stack until it settles
  const { delivery } = Sentry.withScope(() => ({
    delivery: Sentry.sendFeedback({ message, name, source, tags }),
  }));
  await delivery;
};

type Replay = ReturnType<typeof Sentry.replayIntegration>;

type RecordingMode = "session" | "buffer";

/**
 * Where the page's one replay integration is: Sentry allows one per page, and
 * making it in `init` would record before the visitor answered. A stopped
 * replay keeps the mode it recorded in, so a decline and a new Allow do not
 * draw the session sample again.
 */
type ReplayState =
  | { kind: "idle" }
  | { kind: "recording"; replay: Replay }
  | { kind: "stopped"; replay: Replay; mode: RecordingMode };

let replayState: ReplayState = { kind: "idle" };

/** The last stop: a restart waits for it, so a stop finishing late never ends the new recording */
let stopping: Promise<void> = Promise.resolve();

/** A replay may show only the page's shape: what a person reads or types, and what the app sends, can hold their code and keys */
const maskedReplay = () =>
  Sentry.replayIntegration({
    maskAllText: true,
    maskAllInputs: true,
    blockAllMedia: true,
    networkDetailAllowUrls: [],
    networkCaptureBodies: false,
  });

/** Sentry's own draw, made here for a replay that has not recorded yet */
const drawMode = (): RecordingMode =>
  Math.random() < REPLAYS_SESSION_SAMPLE_RATE ? "session" : "buffer";

/**
 * Reports a replay that failed to start or stop. The logger cannot be used
 * here, since it imports this module; the tag groups it as the logger would
 */
const reportReplayFailureFor = (step: string) => (error: unknown) =>
  Sentry.withScope((scope) => {
    scope.setTag("ns", "reporter:replay");
    scope.setExtra("step", step);
    Sentry.captureException(error);
  });

const restart = (replay: Replay, mode: RecordingMode) => {
  replayState = { kind: "recording", replay };
  stopping
    .then(() => {
      // A decline that came while the last stop finished wins
      if (replayState.kind !== "recording") return;
      if (mode === "session") replay.start();
      else replay.startBuffering();
    })
    .catch(reportReplayFailureFor("start"));
};

const startReplay = () => {
  // No client: no DSN, or `init` has not run, so there is nothing to record for
  if (!Sentry.getClient()) return;
  if (replayState.kind === "recording") return;
  if (replayState.kind === "stopped") {
    restart(replayState.replay, replayState.mode);
    return;
  }
  try {
    const replay = maskedReplay();
    // Sentry draws the session sample as it sets the integration up
    Sentry.addIntegration(replay);
    replayState = { kind: "recording", replay };
  } catch (error) {
    reportReplayFailureFor("add")(error);
  }
};

const stopReplay = () => {
  if (replayState.kind !== "recording") return;
  const { replay } = replayState;
  replayState = {
    kind: "stopped",
    replay,
    mode: replay.getRecordingMode() ?? drawMode(),
  };
  // `flush: false`: the segment not yet sent is dropped, since consent is gone
  stopping = replay
    .stop({ flush: false })
    .catch(reportReplayFailureFor("stop"));
};

export const reporter: Reporter = {
  carried: true,
  init,
  capture,
  trail,
  sendFeedback,
  startReplay,
  stopReplay,
};
