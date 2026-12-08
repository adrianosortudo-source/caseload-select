import { expect, test } from "@playwright/test";
import { createServer, type Server } from "node:http";
import { completeAnswers } from "../../src/lib/desired-client/__tests__/blueprint-helpers";
import { layout } from "./helpers";
import { buildStructuredBlueprintV4 } from "../../src/lib/desired-client/structured-blueprint";

test("the new name and legacy address share the same tool and framing policy", async ({ page }) => {
  for (const route of ["/tools/desired-client-matter", "/tools/best-cases-profile"]) {
    const response = await page.goto(route + "?embed=1");
    expect(response?.status()).toBe(200);
    expect(response?.headers()["x-frame-options"]).toBeUndefined();
    expect(response?.headers()["content-security-policy"]).toContain("https://caseloadselect.ca");
    await expect(page).toHaveTitle("Best Case Profile | CaseLoad Select");
    await expect(page.getByRole("button", { name: "Build my profile", exact: true }).first()).toBeVisible();
    await expect(page.getByText("What is Best Case Profile?", { exact: true })).toBeVisible();
  }
});

test("a reviewed saved report survives navigation from the old address to the new one", async ({ page }) => {
  let analysisCalls = 0;
  await page.route("**/api/tools/desired-client-matter/analyze", async route => {
    if (route.request().method() === "POST") analysisCalls++;
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ enabled: false }) });
  });
  const answers = completeAnswers();
  const now = Date.now();
  const draft = {
    schemaVersion: 2, answers, currentStage: 7,
    lastEditedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 7 * 86400000).toISOString(),
    savedBrief: {
      brief: buildStructuredBlueprintV4(answers),
      sourceAnswersSnapshot: structuredClone(answers), sourceAnswersVersion: "dcm-v3.3",
      sourceBriefRevision: answers.revision, generatedAt: new Date(now).toISOString(),
      wordingReviewed: true, mode: "structured",
    },
  };
  await page.goto("/tools/desired-client-matter");
  await page.evaluate(value => localStorage.setItem("cls-desired-client-v2", JSON.stringify(value)), draft);
  await page.goto("/tools/best-cases-profile");
  await expect(page.getByRole("button", { name: "Continue my saved draft", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Continue my saved draft", exact: true }).click();
  await expect(page.locator(".dc-brief")).toContainText("BEST CASE PROFILE");
  const restored = await page.evaluate(() => JSON.parse(localStorage.getItem("cls-desired-client-v2")!));
  expect(restored.answers).toEqual(draft.answers);
  expect(restored.savedBrief).toEqual(draft.savedBrief);
  expect(restored.expiresAt).toBe(draft.expiresAt);
  expect(analysisCalls).toBe(0);
});

test("the confidentiality reminder reflows in the 320px public wrapper", async ({ page }) => {
  // The wrapper's 16px sides and iframe borders leave a 286px child viewport.
  await page.setViewportSize({ width: 286, height: 1000 });
  await page.goto("/tools/best-cases-profile?embed=1");
  await layout(page, ".closing [data-ui-copy]");
});

test.describe("Clear draft in the public embed", () => {
  const wrapper = "http://localhost:3300/tools/best-cases-profile.html";
  let server: Server | undefined;

  test.beforeAll(async ({ baseURL }) => {
    // The full embed review already runs the actual wrapper on this origin.
    if (process.env.DESIRED_CLIENT_FULL_REVIEW === "1") return;
    const appOrigin = new URL(baseURL!).origin;
    server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end(`<!doctype html>
        <iframe title="Best Case Profile" src="${appOrigin}/tools/best-cases-profile?embed=1" style="display:block;width:100%;height:1500px;border:0"></iframe>
        <script>
          const frame = document.querySelector('iframe');
          addEventListener('message', event => {
            if (event.origin === ${JSON.stringify(appOrigin)} && event.source === frame.contentWindow && event.data?.type === 'desired-client:height') {
              frame.style.height = event.data.height + 'px';
            }
          });
        </script>`);
    });
    const fixture = server;
    await new Promise<void>((resolve, reject) => fixture.once("error", reject).listen(3300, "localhost", resolve));
  });

  test.afterAll(async () => {
    if (server?.listening) await new Promise<void>((resolve, reject) => server!.close(error => error ? reject(error) : resolve()));
  });

  for (const width of [1400, 390]) test(`stays visible in a long cross-origin embed at ${width}px`, async ({ page, baseURL }) => {
    const viewport = { width, height: 760 };
    await page.setViewportSize(viewport);
    const appOrigin = new URL(baseURL!).origin;
    const storageKey = "cls-desired-client-v2";
    const answers = completeAnswers();
    const now = Date.now();
    const savedDraft = {
      schemaVersion: 2, answers, currentStage: 7,
      lastEditedAt: new Date(now).toISOString(), expiresAt: new Date(now + 7 * 86400000).toISOString(),
      savedBrief: {
        brief: buildStructuredBlueprintV4(answers), sourceAnswersSnapshot: answers, sourceAnswersVersion: "dcm-v3.3",
        sourceBriefRevision: answers.revision, generatedAt: new Date(now).toISOString(), wordingReviewed: false, mode: "structured",
      },
    };
    await page.addInitScript(({ origin, key, draft }) => {
      if (location.origin === origin) localStorage.setItem(key, JSON.stringify(draft));
    }, { origin: appOrigin, key: storageKey, draft: savedDraft });
    await page.goto(wrapper);
    const frame = page.frameLocator("iframe");
    await frame.getByRole("button", { name: "Continue my saved draft", exact: true }).click();
    await expect(frame.locator(".dc-brief")).toBeVisible();
    await expect.poll(async () => (await page.locator("iframe").boundingBox())?.height ?? 0).toBeGreaterThan(2 * viewport.height);
    const storedDraft = () => frame.locator("html").evaluate((_, key) => localStorage.getItem(key), storageKey);
    const initialDraft = await storedDraft();
    expect(initialDraft).not.toBeNull();

    const trigger = frame.getByRole("button", { name: "Clear draft", exact: true });
    const confirmation = frame.getByRole("dialog", { name: "Clear the draft and profile saved in this browser?" });
    await trigger.click();
    await expect(confirmation).toBeVisible();
    const box = await confirmation.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height);
    await confirmation.getByRole("button", { name: "Keep draft" }).click();
    await expect(confirmation).toBeHidden();
    expect(await storedDraft()).toBe(initialDraft);

    await trigger.click();
    await confirmation.getByRole("button", { name: "Clear draft", exact: true }).click();
    await expect(frame.getByRole("button", { name: "Build my profile", exact: true }).first()).toBeVisible();
    expect(await storedDraft()).toBeNull();
  });
});
