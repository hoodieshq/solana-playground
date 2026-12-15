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
parameter). In `sentry.ts` both are no-ops until `init` has run (no DSN, no
client). The first `startReplay()`
builds `replayIntegration({ maskAllText, maskAllInputs, blockAllMedia })` and
adds it with `Sentry.addIntegration`; Sentry then samples the session from the
client's `replaysSessionSampleRate` (0.1) and `replaysOnErrorSampleRate` (1),
which `sentryOptions` always sets (they do nothing without the integration).
`stopReplay()` calls `replay.stop({ flush: false })`, so the pending
segment is dropped. A later `startReplay()` on a stopped integration samples
by hand with the same rate: `start()` for a whole session, `startBuffering()`
otherwise, because Sentry runs its own sampling only when the integration is
set up. `sentry-off.ts` adds a no-op.

Alternative: create the integration in `Sentry.init` and only stop it. Rejected:
it would start recording before the consent check runs, and the buffer it keeps
from the first paint is data taken without consent.

### `init.ts` wires the choice to the switch

After `initLogger`, `initObservability` calls
`followConsentWith(reporter)`: `startReplay` for `allowed`, `stopReplay`
otherwise, now and on every change of the consent store. The subscription already covers this tab's writes,
another tab's `storage` event, and a decline storage refused (the store reads
`declined` for the page). It lives as long as the page, like the logger.
`widgets/observability` already imports `shared/lib`, so no layer rule changes.

### Re-asking by a new key, with a read of the old one

The store reads `telemetry-consent`; when it holds no valid choice, it reads
`analytics-consent` and maps `declined` to `declined` and anything else to
`unanswered`. `writeConsent` writes the new key and removes the old one, so the
legacy read stops once a choice is stored. The `storage` listener reacts to
either key and to `clear()`.

Alternative: keep the key and store a new value such as `allowed-2`. Rejected:
older tabs still open after the deploy would read it as none of the three and
treat it as `unanswered`, and the value would carry a version forever.

### The banner shows with either id

`Observability` renders `ConsentBanner` when a measurement id or a DSN is set,
since either vendor alone now has something to ask about. Production sets both.

## Risks / Trade-offs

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
