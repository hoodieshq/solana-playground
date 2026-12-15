import type { Page } from "@playwright/test";

import { ANALYTICS_CHOICE_KEY } from "./analytics-choice";
import { expect, LONG, test } from "./fixtures";

/** Where the choice lived while the banner named Google Analytics alone */
const LEGACY_CHOICE_KEY = "analytics-consent";

const GOOGLE = /googletagmanager\.com|google-analytics\.com/;

/**
 * Starts as a visitor who answered the Google-Analytics-only banner: the
 * current key, which `playwright.config.mts` stores for every spec, is
 * dropped and the legacy one holds `choice`. Once per tab, so a reload keeps
 * what the page stored.
 */
const answeredBeforeReplay = (page: Page, choice: "allowed" | "declined") =>
  page.addInitScript(
    ([key, legacyKey, value]) => {
      if (sessionStorage.getItem("e2e-choice-forgotten")) return;
      sessionStorage.setItem("e2e-choice-forgotten", "1");
      localStorage.removeItem(key);
      localStorage.setItem(legacyKey, value);
    },
    [ANALYTICS_CHOICE_KEY, LEGACY_CHOICE_KEY, choice]
  );

/** Stubs Google's hosts, so nothing reaches Google, and records each request */
const watchGoogle = async (page: Page) => {
  const urls: string[] = [];
  page.on("request", (request) => {
    if (GOOGLE.test(request.url())) urls.push(request.url());
  });
  await page.route(GOOGLE, (route) =>
    route.fulfill({ contentType: "text/javascript", body: "" })
  );
  return urls;
};

const banner = (page: Page) =>
  page.getByRole("region", { name: "Analytics consent" });

const appIsUp = (page: Page) =>
  expect(
    page.getByRole("heading", { name: "Where should we begin?" })
  ).toBeVisible(LONG);

test("session-replay: A visitor who allowed before replay", async ({
  page,
}) => {
  await answeredBeforeReplay(page, "allowed");
  const google = await watchGoogle(page);

  await page.goto("/");

  await expect(banner(page)).toBeVisible(LONG);
  await expect(banner(page)).toContainText("Sentry session replay");
  expect(google).toEqual([]);
});

test("session-replay: A visitor who declined before replay", async ({
  page,
}) => {
  await answeredBeforeReplay(page, "declined");
  await watchGoogle(page);

  await page.goto("/");

  await appIsUp(page);
  await expect(banner(page)).toBeHidden();
});

test("session-replay: The banner on a fresh browser", async ({ page }) => {
  await page.addInitScript((key) => {
    if (sessionStorage.getItem("e2e-choice-forgotten")) return;
    sessionStorage.setItem("e2e-choice-forgotten", "1");
    localStorage.removeItem(key);
  }, ANALYTICS_CHOICE_KEY);
  await watchGoogle(page);

  await page.goto("/");

  await expect(banner(page)).toContainText(
    "Playground uses Google Analytics to see which features people use, and Sentry session replay to see what led to an error. Replays hide all text and everything you type. Allow both?",
    LONG
  );
  await expect(
    banner(page).getByRole("link", { name: "Privacy policy" })
  ).toBeVisible();
  await expect(
    banner(page).getByRole("button", { name: "Decline" })
  ).toBeVisible();
  await expect(
    banner(page).getByRole("button", { name: "Allow" })
  ).toBeVisible();
});
