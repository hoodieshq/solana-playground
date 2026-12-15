# Proposal

## Why

The team wants Sentry session replay, so an error report shows what led to
it. A replay records the page, so under GDPR it needs the visitor's consent,
and declining must stop recording. The analytics consent banner (HOO-2955)
already asks once about Google Analytics; the 2 Dec call decided that one
answer covers both (HOO-3103).

## What Changes

- Sentry session replay is added to the browser reporter. It starts only while
  the visitor's consent reads `allowed`; a decline, the Settings switch turned
  off, or a decline in another tab stops it at once without sending the
  pending segment. A build without a Sentry DSN records nothing, as today.
- The toast for an Allow the browser could not store says analytics and
  session replay stay off.
- Replays mask all text and inputs and block media (Sentry's defaults, kept on
  explicitly). No network request or response bodies or headers are recorded.
- Sampling: 10% of consenting sessions are recorded whole; the rest keep a
  rolling buffer that is sent only when an error is reported.
- The stored choice moves to a new `localStorage` key. A stored `declined`
  carries over; a stored `allowed`, given when the banner named only Google
  Analytics, reads `unanswered`, so those visitors are asked once more.
- Banner copy: "Playground uses Google Analytics to see which features people
  use, and Sentry session replay to see what led to an error. Replays hide all
  text and everything you type. Allow both?" The banner's aria-label stays
  "Analytics consent".
- Settings row: label "Analytics and session replay", help "Send usage events
  to Google Analytics and masked session replays to Sentry." The switch's
  aria-label stays "Analytics".
- The banner shows when a GA4 measurement id is set, or a Sentry DSN in a
  build that carries Sentry (today: only with a measurement id).
- Telemetry: `widgets/observability` keeps `obs_analytics_consent_set`
  unchanged; it now records the one choice that covers both. No event is
  added, renamed or removed. No funnel step's code is touched.

## Capabilities

### New Capabilities

- `session-replay`: when Sentry session replay records, what it may capture,
  how the visitor's consent starts and stops it, and how the banner and
  Settings describe it.

### Modified Capabilities

None in `openspec/specs/`. The analytics consent requirements live in the open
change `gdpr-duties` (`specs/analytics-consent`); its banner line and Settings
help line are edited there to the new copy so the two changes do not
contradict.

## Impact

- `client-v2/src/shared/lib/reporter/` (Sentry options, a replay switch on the
  `Reporter` interface, its no-op in `sentry-off.ts`).
- `client-v2/src/shared/lib/telemetry/consent.ts` (new key, legacy read).
- `client-v2/src/widgets/observability/` (wiring consent to the reporter,
  banner copy, banner shown with a DSN alone).
- `client-v2/src/widgets/settings-page/model/sections.ts` (row copy).
- e2e: `analytics-choice.ts` key, `analytics-consent.e2e.spec.ts` copy.
- `docs/assistant-context.md` privacy paragraph.
- Bundle: the replay integration adds tens of KB to builds that carry Sentry
  ; CI's bundle snapshot builds without Sentry, so `bench/BUNDLE.md` does not
  move.
- Out of scope: Sentry error reports and traces stay outside consent (they
  are scrubbed and are legitimate interest); separate switches for analytics
  and replay; replay in `api/` functions; canvas recording; any change to
  scrubbing of error events.
