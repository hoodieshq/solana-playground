# Design

## Context

`shared/lib/telemetry/consent.ts` holds the choice (`unanswered`, `allowed`,
`declined`) with a subscribe that also hears other tabs. `shared/lib/reporter`
is the only module that imports `@sentry/react`; `sentry-off.ts` replaces it in
builds without Sentry. `widgets/observability/model/init.ts` initialises the
logger (which calls `reporter.init` when a DSN is set) and telemetry once per
page. No replay integration exists today. `@sentry/react` is 11.4.

## Goals / Non-Goals

**Goals:** replay follows the stored choice live, in every tab; nothing about
replay is loaded into Sentry's client before consent; the decision to record
stays inside the reporter, so no other module imports Sentry.

**Non-Goals:** gating error reports or traces; a second switch; lazy-loading
the replay code from Sentry's CDN.

## Decisions

### The reporter gets `startReplay` and `stopReplay`

`Reporter` gains `startReplay()` and `stopReplay()` (two names, not a boolean
parameter); `widgets/observability` is their one caller. In `sentry.ts` both are
no-ops until `init` has run (no DSN, no client). The first `startReplay()`
builds `replayIntegration` with text, inputs and media masked and no network
detail, and adds it with `Sentry.addIntegration`; Sentry then samples the
session from the client's `replaysSessionSampleRate` (0.1) and
`replaysOnErrorSampleRate` (1), which `sentryOptions` always sets (they do
nothing without the integration). `stopReplay()` calls
`replay.stop({ flush: false })`, so the pending segment is dropped.

The replay's lifecycle is one union, `idle | recording | stopped`; a stopped
replay keeps the mode it recorded in (`session` or `buffer`), and a later
`startReplay()` restarts it in that mode (`start()` or `startBuffering()`),
because Sentry samples only when the integration is set up and a fresh draw on
every toggle would raise the share of whole sessions. A restart waits for the
last `stop()` promise, so a stop that finishes late never ends the new
recording, and a decline that arrives meanwhile wins. A failure to add, start
or stop is reported to Sentry under the tag `ns: reporter:replay`; the reporter
cannot use the logger, which imports it. `sentry-off.ts` adds no-ops.

Alternative: create the integration in `Sentry.init` and only stop it. Rejected:
it would start recording before the consent check runs, and the buffer it keeps
from the first paint is data taken without consent.

### `init.ts` wires the choice to the switch

After `initLogger`, `initObservability` calls
`followConsentWith(reporter)`, after the global handlers and telemetry:
`startReplay` for `allowed`, `stopReplay` otherwise, now and on every change of
the consent store. A throw there is logged with `report: true` and never stops
start-up or the store's other listeners. The subscription already covers this tab's writes,
another tab's `storage` event, and a decline storage refused (the store reads
`declined` for the page). It lives as long as the page, like the logger.
`widgets/observability` already imports `shared/lib`, so no layer rule changes.

### Re-asking by a new key, with a read of the old one

The store reads `telemetry-consent`; when it holds no valid choice, it reads
`analytics-consent` and maps `declined` to `declined` and anything else to
`unanswered`. A `declined` under the old key wins even over the new key: a
store removes the old key, so a decline found there was written later, by a tab
opened before the release. `writeConsent` writes the new key and then removes
the old one in a step of its own, so a refused removal never reports the
choice as unsaved. The `storage` listener reacts to
either key and to `clear()`.

Alternative: keep the key and store a new value such as `allowed-2`. Rejected:
older tabs still open after the deploy would read it as none of the three and
treat it as `unanswered`, and the value would carry a version forever.

### The banner shows with either id

`Observability` renders `ConsentBanner` when a measurement id is set, or a DSN
in a build that carries the reporter (`reporter.carried`),
since either vendor alone now has something to ask about. Production sets both.

## Risks / Trade-offs

- [The banner names both vendors in a build with only one of them] → accepted:
  production sets both, and a build missing one asks about a vendor that then
  receives nothing, which overstates rather than hides what is collected.
- [Bundle grows by the replay code in Sentry builds] → accepted; it loads with
  the reporter that is already there and adds no request before consent.
- [rrweb masking misses something, for example text drawn on a canvas] →
  canvas is not recorded (no `replayCanvasIntegration`), media is blocked, and
  Monaco renders text as DOM spans, which `maskAllText` masks.
- [Every existing `allowed` visitor sees the banner once more] → intended: their
  consent did not cover replay.
- [`stop()` cannot recall segments already sent] → spec says recording stops;
  earlier segments were sent under consent.

## Migration Plan

Ships in one PR. Rollback is a revert: the old code reads only
`analytics-consent`, which `writeConsent` has removed for anyone who answered
again, so those visitors are asked once more after a rollback; nobody is
recorded without consent either way.
