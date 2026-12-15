# Spec Delta

## Purpose

**Area:** Sentry session replay and the consent that governs it (client-v2 UI)

When the browser records a session replay for Sentry, what a replay may
contain, and how the visitor's one analytics and replay choice starts and
stops it.

## ADDED Requirements

### Requirement: Replay records only while the choice is allowed

In a build with a Sentry DSN, session replay SHALL record only while the
visitor's analytics choice reads `allowed`. While it reads `unanswered` or
`declined`, no replay SHALL be recorded and no replay SHALL be sent
to Sentry. Error reports and traces are not governed by this choice.

#### Scenario: A visitor who has not answered (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts` and the in-source block of `client-v2/src/widgets/observability/model/init.ts`, under `yarn test-unit`.

- **WHEN** a visitor with no stored choice uses Playground
- **THEN** no replay integration is added to Sentry's client, so nothing is recorded or sent

#### Scenario: A visitor who allows (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts`, under `yarn test-unit`.

- **WHEN** a visitor presses Allow
- **THEN** the replay integration is added to Sentry's client, sampled at the session and on-error rates below

#### Scenario: No DSN (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts`, under `yarn test-unit`.

- **WHEN** Playground runs without a Sentry DSN and the visitor allows
- **THEN** no replay is added and no request goes to Sentry

### Requirement: Declining stops replay at once

When the choice changes from `allowed` to `declined`, in this tab, from
Settings, or in another tab, recording SHALL stop without sending the segment
not yet sent. Turning the choice back to `allowed` SHALL start recording
again without a reload.

#### Scenario: Turning the switch off (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts` and the in-source block of `client-v2/src/widgets/observability/model/init.ts`, under `yarn test-unit`.

- **WHEN** a visitor who allowed turns the Settings switch off
- **THEN** replay stops without sending its pending segment, and turning the switch on again restarts it in the mode it recorded in

#### Scenario: Allow and decline in quick succession (manual)
Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts`, under `yarn test-unit`.
- **WHEN** a visitor declines, allows and declines again before the first stop finished
- **THEN** no recording starts, and a restart waits until the last stop finished

#### Scenario: A decline in another tab (manual)

Pinned by the in-source block of `client-v2/src/widgets/observability/model/init.ts`, under `yarn test-unit`.

- **WHEN** a visitor who allowed declines in another tab
- **THEN** this tab stops recording

### Requirement: Replays hide what people type and read

A replay SHALL mask all text and all input values and block images, video
and other media. It SHALL NOT record request or response bodies or headers.

#### Scenario: The replay options (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts`, under `yarn test-unit`.

- **WHEN** the reporter builds its replay integration
- **THEN** text and inputs are masked, media is blocked, and no URL is allowed network detail

### Requirement: Replay is sampled

Of the sessions that may record, 10% SHALL be recorded whole. The others SHALL
keep only a rolling buffer, sent when an error is reported in that session. A
replay stopped by a decline and allowed again SHALL record in the mode it was
in, so turning the switch off and on does not draw the sample again.

#### Scenario: The sample rates (manual)

Pinned by `client-v2/src/shared/lib/reporter/sentry-replay.integration.test.ts`, under `yarn test-unit`.

- **WHEN** the reporter's Sentry options are built
- **THEN** the session sample rate is 0.1 and the on-error sample rate is 1

### Requirement: Visitors who allowed analytics alone are asked again

The choice SHALL be stored under a new `localStorage` key, `telemetry-consent`.
A `declined` under the old key `analytics-consent` SHALL read `declined`, even
when the new key holds a choice, since only a tab opened before this release
writes the old key after the new one exists. Otherwise an `allowed` under the
old key SHALL read `unanswered`, so the banner asks once more. Storing a choice
SHALL remove the old key; a removal storage refuses SHALL NOT make the choice
read as unsaved.

#### Scenario: A visitor who allowed before replay

- **WHEN** a visitor whose browser holds `analytics-consent` = `allowed` and no `telemetry-consent` opens Playground
- **THEN** the banner shows and Google Analytics does not load

#### Scenario: A visitor who declined before replay

- **WHEN** a visitor whose browser holds `analytics-consent` = `declined` and no `telemetry-consent` opens Playground
- **THEN** no banner shows and the choice reads `declined`

### Requirement: The banner and Settings name both

The consent banner (`role` "region", `aria-label` "Analytics consent") SHALL
read "Playground uses Google Analytics to see which features people use, and
Sentry session replay to see what led to an error. Replays hide all text and
everything you type. Allow both?", followed by the "Privacy policy" link. It
SHALL show while the choice is `unanswered` in a build with a GA4 measurement
id, or with a Sentry DSN in a build that carries the reporter. The Settings row in Advanced SHALL be labelled "Analytics
and session replay" with the help line "Send usage events to Google Analytics
and masked session replays to Sentry."; its switch keeps the `aria-label`
"Analytics".

#### Scenario: The banner on a fresh browser

- **WHEN** a visitor opens Playground with no stored choice
- **THEN** the banner shows the line naming Google Analytics and Sentry session replay, with Decline, Allow and the Privacy policy link

#### Scenario: A build with a DSN and no measurement id (manual)

Pinned by `client-v2/src/widgets/observability/ui/Observability.test.tsx`, under `yarn test-unit`.

- **WHEN** Observability renders with a Sentry DSN, no measurement id and no stored choice
- **THEN** the banner shows
