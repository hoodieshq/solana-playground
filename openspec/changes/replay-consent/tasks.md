# Tasks

One PR (HOO-3103). Plan: [plans/1-replay-consent.md](plans/1-replay-consent.md). Task 1.2 follows 1.1 in order only; 2.1 depends on 1.1 and 1.2;
2.2 may run beside 2.1.

## 1. Store and reporter

- [x] 1.1 Consent key move (HOO-3103). `shared/lib/telemetry/consent.ts` reads
      and writes `telemetry-consent`, reads a legacy `analytics-consent` =
      `declined` as `declined` and anything else there as `unanswered`, removes the
      legacy key on a stored write, and its `storage` listener reacts to both keys.
      `e2e/analytics-choice.ts` points at the new key. Verified by new in-source
      cases (legacy allowed reads unanswered, legacy declined reads declined, a
      write removes the legacy key, another tab's write to either key is heard) and
      the existing ones, under `yarn test-unit`.
- [x] 1.2 Replay switch on the reporter (HOO-3103, after 1.1, in order only). `Reporter.startReplay` and `stopReplay`, its Sentry implementation (add on first
      allow, `stop({ flush: false })` on decline, hand-sampled restart) and its
      no-op in `sentry-off.ts`; `sentryOptions` sets the two replay rates. Verified
      by `sentry-replay.integration.test.ts`: no replay before `startReplay()`,
      the replay added with the client's rates and masking options after it,
      stopped without a flush by `stopReplay()`, and restarted by hand-sampling.

## 2. Widget and copy

- [x] 2.1 Wire consent to replay (HOO-3103, depends on 1.1 and 1.2).
      `initObservability` calls `reporter.startReplay`/`stopReplay` with the current choice and on
      every change; `Observability` shows `ConsentBanner` with a DSN or a
      measurement id. Verified by in-source cases in `model/init.ts` (switch
      follows this tab's write and another tab's `storage` event) and an
      `Observability.test.tsx` case for the banner with a DSN alone.
- [x] 2.2 Copy (HOO-3103). Banner line in `BaseConsentBanner.tsx`, Settings row
      in `widgets/settings-page/model/sections.ts`, the `gdpr-duties`
      analytics-consent spec's banner and Settings lines, `docs/assistant-context.md`
      privacy paragraph then `yarn sync-assistant-context`. No telemetry event
      changes (`obs_analytics_consent_set` keeps its name and parameters). Verified
      by `ConsentBanner.test.tsx` and `analytics-consent.e2e.spec.ts` asserting
      the new line, and `e2e/session-replay.e2e.spec.ts` for a legacy `allowed`
      (banner shows), a legacy `declined` (no banner) and the new line.
