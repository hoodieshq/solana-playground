# Plan: replay-consent (HOO-3103)

Inline execution, TDD, one PR into foundation `master`.

1. Task 1.1: write the failing in-source cases in `consent.ts` (legacy
   allowed -> unanswered, legacy declined -> declined, write removes legacy,
   storage event on either key), then move the key. Point
   `e2e/analytics-choice.ts` and `ConsentBanner.test.tsx` at the new key.
2. Task 1.2: failing cases in `sentry.integration.test.ts` (replay envelope
   only after `setReplay(true)`, none after `setReplay(false)`) and an
   in-source case for `sentryOptions` rates and the replay options; then
   `Reporter.setReplay`, `sentry.ts`, `sentry-off.ts`.
3. Task 2.1: failing in-source cases in `model/init.ts` with a spy on
   `reporter.setReplay`; `Observability.test.tsx` case for a DSN alone; then
   wire.
4. Task 2.2: copy in banner, settings row, gdpr-duties spec lines,
   assistant context + sync; update unit and e2e assertions; e2e case for a
   legacy `allowed`.
5. Gate: `yarn run check` from `client-v2/`, the changed e2e spec in CI,
   `/sx:review-pr full` + `/sx:review-pr`, before/after shots of the banner and
   the Settings row, DESIGN-CHECK, PR.
