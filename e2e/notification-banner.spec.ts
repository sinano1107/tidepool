import { expect, test } from "./fixtures.js";

test("the notification banner leaves an open tab when the permission is granted elsewhere", async ({
  boot,
  page,
}) => {
  const t = await boot();
  // Headless Chromium pins Notification.permission to "denied" whatever is granted, so only
  // that value is faked. The Permissions API change event is the browser's own.
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "permission", { value: "default", configurable: true });
  });
  await page.goto(t.baseUrl);
  const enable = page.getByRole("button", { name: "Enable", exact: true });
  await expect(enable).toBeVisible();

  const subscribing = page.waitForRequest("**/api/push/vapid-public-key");
  // set before the grant: the order in which change listeners run is not fixed
  await page.evaluate(() => {
    Object.defineProperty(Notification, "permission", { value: "granted", configurable: true });
  });
  await page.context().grantPermissions(["notifications"], { origin: new URL(t.baseUrl).origin });

  await expect(enable).toBeHidden();
  await subscribing;
});
