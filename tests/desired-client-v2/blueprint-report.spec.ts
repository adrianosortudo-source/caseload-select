import { expect, test } from "@playwright/test";
import { exportedLayout } from "./helpers";
import { pathToFileURL } from "node:url";
import { completeAnswers, mixedPaymentProviderBlueprint, negativeEconomicsAnswers, providerBlueprint, validBlueprint } from "../../src/lib/desired-client/__tests__/blueprint-helpers";
import { validateAnalysisResult } from "../../src/lib/desired-client/output";
import { buildStructuredBlueprintV4 } from "../../src/lib/desired-client/structured-blueprint";
import { buildDesiredClientEvidenceGroups } from "../../src/lib/desired-client/evidence-contract";
import { startOfflineAnalysisRoute } from "./offline-analysis-route";
import { REPORT_EDIT_LINKS } from "../../src/lib/desired-client/blueprint";
import { REPORT_FOOTNOTE_COPY } from "../../src/lib/desired-client/copy";
import { STAGE_DEFINITIONS } from "../../src/lib/desired-client/screens";
import { validateSavedDraft } from "../../src/lib/desired-client/storage";
import { decodeProviderEvidenceGroups, decodeProviderTargetCard } from "../../src/lib/desired-client/provider-schema";

const route = "**/api/tools/desired-client-matter/analyze";
const storageKey = "cls-desired-client-v2";
const answers = completeAnswers();
Object.assign(answers.value, {
  fee_amount: "8000",
  direct_cost_amount: "8500",
  currency: "CAD",
  amount_basis: "recorded",
  amount_scope: "per_matter",
  collected_fee: "15to50",
  team_hours: "16to40",
  payment: "predictable",
  payment_context: "Clients told the firm that the first invoice was usually paid on schedule.",
  payment_context_basis: "client_feedback",
});
answers.delivery.capacity = "room";
Object.assign(answers.repeatability, {
  success_measure: "retained_matters",
  target: "2 additional retained matters per quarter",
  review_period: "6 months",
  additional_matters: "2 comparable matters per quarter",
  staffing_constraint: "An associate must be hired before increasing volume.",
});
const result = validateAnalysisResult(validBlueprint(answers), answers, [])!;
if (!result) throw new Error("The fictional export fixture must satisfy the current report contract before browser assertions run.");


test("a reviewed six-section draft becomes a synthesized blueprint and HTML report", async ({ page }, testInfo) => {
  let analysisCalls = 0;
  await page.addInitScript(({ key, savedAnswers }) => {
    const now = Date.now();
    localStorage.setItem(key, JSON.stringify({
      schemaVersion: 2,
      answers: savedAnswers,
      currentStage: 7,
      lastEditedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 7 * 86400000).toISOString(),
    }));
  }, { key: storageKey, savedAnswers: answers });

  await page.route(route, async requestRoute => {
    if (requestRoute.request().method() === "GET") {
      await requestRoute.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ enabled: true }) });
      return;
    }
    analysisCalls += 1;
    const request = requestRoute.request().postDataJSON();
    await requestRoute.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        requestId: request.requestId,
        answerRevision: request.answerRevision,
        reviewRunId: request.reviewRunId,
        result,
      }),
    });
  });

  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/tools/best-cases-profile");
  await page.getByRole("button", { name: "Continue my saved draft", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Review your direction", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Create my Best Case Profile", exact: true }).click();

  const blueprintTitle = page.getByRole("heading", { level: 1 });
  await expect(blueprintTitle).toBeVisible();
  await expect(blueprintTitle).toContainText("Business & commercial");
  await expect(page.getByText(result.brief.definition_sentence, { exact: true })).toBeVisible();
  await expect(page.getByText("Client definition", { exact: true })).toBeVisible();
  await expect(page.getByText("Client decision pathway", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Progress review", exact: true })).toBeVisible();
  await expect(page.getByText("6 months", { exact: true })).toBeVisible();
  await expect(page.getByText("Before increasing volume, the firm identified this prerequisite: An associate must be hired before increasing volume.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Download HTML report", exact: true })).toBeVisible();
  expect(analysisCalls).toBe(1);

  const downloadReady = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download HTML report", exact: true }).click();
  const download = await downloadReady;
  expect(download.suggestedFilename()).toMatch(/\.html$/);
  const reportPath = testInfo.outputPath("blueprint-negative-report.html");
  await download.saveAs(reportPath);
  const html = await import("node:fs/promises").then(fs => fs.readFile(reportPath, "utf8"));
  const printPage = await page.context().newPage();
  await printPage.goto(pathToFileURL(reportPath).href);
  await expect(printPage.locator("article.page")).toHaveCount(1);
  await expect(printPage.getByRole("heading", { level: 1 })).toContainText("Business & commercial");
  for (const width of [1440, 1024, 768, 640, 390, 375, 320]) {
    await printPage.setViewportSize({ width, height: 1000 });
    await exportedLayout(printPage);
  }
  await printPage.setViewportSize({ width: 1440, height: 1000 });
  await printPage.emulateMedia({ media: "print" });
  const printPdf = await printPage.pdf({
    path: testInfo.outputPath("blueprint-negative-report-print-preview.pdf"),
    printBackground: true,
  });
  expect(printPdf.byteLength).toBeGreaterThan(0);
  await printPage.close();
  expect(html).toContain("Best Case Profile");
  expect(html).toContain(REPORT_FOOTNOTE_COPY);
  const progressReview = html.match(/<section class="progress"><h2>Progress review<\/h2>[\s\S]*?<\/section>/)?.[0];
  expect(progressReview).toBeDefined();
  expect(progressReview).toContain("<dt>Target</dt><dd>2 additional retained matters per quarter</dd>");
  expect(progressReview).toContain("<dt>Review period</dt><dd>6 months</dd>");
  const conditions = html.match(/<section class="conditions">[\s\S]*?<\/section>/)?.[0];
  expect(conditions).toBeDefined();
  expect(conditions).toContain("<li>Before increasing volume, the firm identified this prerequisite: An associate must be hired before increasing volume.</li>");
  const valueCard = html.match(/<section class="card"><h2>Why this work<\/h2>[\s\S]*?<\/section>/)?.[0];
  expect(valueCard).toBeDefined();
  expect(valueCard).toContain("8000");
  expect(valueCard).toContain("8500");
  expect(valueCard).toContain("C$15,000 to under C$50,000");
  expect(valueCard).toContain("More than 15, up to 40 hours");
  expect(valueCard).toContain("Firm-reported records");
  expect(valueCard).toContain("Client-reported information");
  expect(valueCard).toContain("−C$500.00");
  expect(valueCard).toContain("−6.25%");
  expect(valueCard).toContain("Clients told the firm that the first invoice was usually paid on schedule.");
  expect(valueCard).toContain("2 comparable matters per quarter");
  expect(valueCard).toContain("An associate must be hired before increasing volume.");
  expect(valueCard).toContain("before overhead and acquisition costs");
  expect(valueCard).toContain("This is not net profit");
  const exportedDefinition = html.match(/<section class="definition"><h2>Client definition<\/h2><p>([\s\S]*?)<\/p><\/section>/)?.[1];
  expect(exportedDefinition).toBeDefined();
  const plainDefinition = exportedDefinition!
    .replace(/<[^>]*>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  expect(plainDefinition).toBe(result.brief.definition_sentence);

  for (const width of [1440, 1024, 768, 640, 375, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const layout = await page.evaluate(() => {
      const failures: string[] = [];
      for (const element of Array.from(document.querySelectorAll<HTMLElement>(".dc-brief :is(h1,h2,h3,h4,p,li)"))) {
        if (element.dataset.uiCopyException || !element.getClientRects().length || element.closest("details:not([open])")) continue;
        if (element.scrollWidth > element.clientWidth + 1) failures.push(`overflow: ${element.textContent?.trim() ?? "unknown copy"}`);
        const lines: Array<{ top: number; wordCount: number }> = [];
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        let node: Node | null;
        while ((node = walker.nextNode())) {
          for (const match of (node.textContent ?? "").matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(node, match.index!);
            range.setEnd(node, match.index! + match[0].length);
            const rect = range.getBoundingClientRect();
            if (!rect.width || !rect.height) continue;
            const line = lines.find((item) => Math.abs(item.top - rect.top) < 1.5);
            if (line) line.wordCount += 1;
            else lines.push({ top: rect.top, wordCount: 1 });
          }
        }
        lines.sort((a, b) => a.top - b.top);
        if (lines.length > 1 && lines.at(-1)?.wordCount === 1) failures.push(`${element.tagName.toLocaleLowerCase()}${element.className ? `.${String(element.className).replace(/\s+/g, ".")}` : ""} (${element.clientWidth}px): ${element.textContent?.trim() ?? "unknown copy"}`);
      }
      return { viewport: innerWidth, scrollWidth: document.documentElement.scrollWidth, failures };
    });
    expect(layout.scrollWidth, `horizontal overflow at ${width}px`).toBeLessThanOrEqual(width);
    expect(layout.failures, `single-word final lines at ${width}px`).toEqual([]);
    if (width === 1440 || width === 375) {
      await page.screenshot({ path: testInfo.outputPath(`blueprint-report-${width}.png`), fullPage: true });
    }
  }

  const expectedEditDestinations = [
    [1, "Edit practice", "What work does the firm want to build around?"],
    [2, "Edit client and matter", "Which client situation and specific matter do you want more of?"],
    [3, "Edit value", "Why would the firm welcome this work again?"],
    [4, "Edit firm fit", "Why might this client choose your firm?"],
    [5, "Edit matter signals", "What would help you recognize this matter?"],
    [6, "Edit opportunity and progress", "Where have these clients come from, and what do you know?"],
  ] as const;
  expect(REPORT_EDIT_LINKS).toEqual(expectedEditDestinations.map(([stage, label]) => [stage, label]));
  for (const [stage, label, heading] of expectedEditDestinations) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true }), `${label} should open interview stage ${stage}`).toBeVisible();
    if (stage === 6) {
      await expect(page.getByText("How do clients find or approach the firm for this work? (optional)", { exact: true })).toBeVisible();
      await expect(page.getByText("What evidence has the firm seen for this type of work?", { exact: true })).toBeVisible();
      await expect(page.getByText("What would the firm want to review over time? (optional)", { exact: true })).toBeVisible();
    }
    await page.getByRole("button", { name: STAGE_DEFINITIONS[6].label, exact: true }).click();
    await expect(page.getByRole("heading", { name: "Review your direction", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Create my Best Case Profile", exact: true }).click();
    await expect(blueprintTitle).toBeVisible();
  }
});

test("the offline HTTP route combines OpenAI narrative and grounded firm answers through save, reopen, export and print", async ({ page }, testInfo) => {
  const savedAnswers = negativeEconomicsAnswers();
  const customMeasure = "Comparable agreements completed after one review round";
  savedAnswers.repeatability.success_measure = "other";
  savedAnswers.repeatability.success_other = customMeasure;
  const sourceResult = validateAnalysisResult(validBlueprint(savedAnswers), savedAnswers, []);
  if (!sourceResult) throw new Error("The synthetic profile must satisfy the report contract.");
  type ProviderCard = { claims: Array<{ text: string; evidence_group_ids: string[] }> };
  const providerOutput = providerBlueprint(sourceResult, savedAnswers) as { brief: {
    why_firm_wants_work?: unknown;
    why_client_chooses_firm: ProviderCard;
    evidence_and_open_questions: ProviderCard;
  } };
  delete providerOutput.brief.why_firm_wants_work;
  providerOutput.brief.why_client_chooses_firm.claims = [{
    text: "DISCARDED_HTTP_CHOICE_SENTINEL: Generated text without a registered evidence group.",
    evidence_group_ids: ["unregistered_group"],
  }];
  const checklistGroups = buildDesiredClientEvidenceGroups("evidence_and_open_questions", savedAnswers);
  const paymentGroup = checklistGroups.find(group => group.source_answer_ids.includes("value.payment"));
  const contextGroup = checklistGroups.find(group => group.source_answer_ids.includes("value.payment_context"));
  if (!paymentGroup || !contextGroup) throw new Error("The current payment sources must remain registered separately.");
  providerOutput.brief.evidence_and_open_questions.claims = Array.from({ length: 7 }, () => ({
    text: "DISCARDED_HTTP_CHECKLIST_SENTINEL: 99 clients; payment and client feedback are one source.",
    evidence_group_ids: [paymentGroup.id, contextGroup.id],
  }));
  const worksheet = buildStructuredBlueprintV4(savedAnswers);
  const groundedValue = worksheet.why_firm_wants_work;
  const recoveredCard = "why_client_chooses_firm";
  const disclosure = "Your worksheet supplies why clients choose the firm.";
  const directionClaim = groundedValue.claims.find(claim => claim.source_answer_ids.includes("practice.direction"));
  const demandGap = worksheet.evidence_and_open_questions.claims.find(claim => claim.source_answer_ids.includes("opportunity.sources"));
  if (!directionClaim || !demandGap) throw new Error("The canonical report must include the selected direction and the unresolved evidence.");
  const offline = await startOfflineAnalysisRoute(providerOutput, testInfo.outputDir, testInfo.project.use.baseURL);
  try {
    let analysisPosts = 0;
    await page.addInitScript(({ key, savedAnswers: initialAnswers }) => {
      if (localStorage.getItem(key) !== null) return;
      const now = Date.now();
      localStorage.setItem(key, JSON.stringify({
        schemaVersion: 2,
        answers: initialAnswers,
        currentStage: 7,
        lastEditedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 7 * 86400000).toISOString(),
      }));
    }, { key: storageKey, savedAnswers });
    await page.route(route, async requestRoute => {
      if (requestRoute.request().method() === "POST") {
        analysisPosts += 1;
        expect(requestRoute.request().headers()["x-caseload-ai-provider"]).toBe("openai");
      }
      const response = await requestRoute.fetch({ url: offline.url });
      expect(response.status()).toBe(200);
      if (requestRoute.request().method() === "POST") {
        const body = await response.json();
        expect(body.result.recoveredSections).toEqual([recoveredCard]);
        expect(body.providerCallsUsed).toBe(1);
        expect(body.result.brief.why_firm_wants_work).toEqual(groundedValue);
        expect(body.result.brief.client_goals_needs).toEqual(sourceResult.brief.client_goals_needs);
        expect(body.result.brief.why_client_chooses_firm).toEqual(worksheet.why_client_chooses_firm);
        expect(JSON.stringify(body.result.brief.why_client_chooses_firm)).not.toContain("DISCARDED_HTTP_CHOICE_SENTINEL");
        expect(body.result.brief.evidence_and_open_questions.claims.length).toBeLessThanOrEqual(6);
        const payment = body.result.brief.evidence_and_open_questions.claims.find((claim: { source_answer_ids: string[] }) => claim.source_answer_ids.includes("value.payment"));
        const context = body.result.brief.evidence_and_open_questions.claims.find((claim: { source_answer_ids: string[] }) => claim.source_answer_ids.includes("value.payment_context"));
        expect(payment).toMatchObject({ evidence_basis: "firm_reported_observation", source_answer_ids: ["value.payment"] });
        expect(context).toMatchObject({ evidence_basis: "client_reported", source_answer_ids: ["value.payment_context", "value.payment_context_basis"] });
        expect(payment.source_answer_ids).not.toContain("value.payment_context");
        expect(context.source_answer_ids).not.toContain("value.payment");
        expect(JSON.stringify(body.result.brief.evidence_and_open_questions)).not.toContain("DISCARDED_HTTP_CHECKLIST_SENTINEL");
        expect(body.result.brief.evidence_and_open_questions.claims).toContainEqual(demandGap);
        await testInfo.attach("actual-offline-http-response", { body: await response.body(), contentType: "application/json" });
      }
      await requestRoute.fulfill({ response });
    });

    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto("/tools/best-cases-profile");
    await page.getByRole("button", { name: "Continue my saved draft", exact: true }).click();
    await page.getByRole("button", { name: "Create my Best Case Profile", exact: true }).click();
    const report = page.locator(".dc-brief");
    await expect(report).toContainText(directionClaim.text);
    await expect(report).toContainText(demandGap.text);
    await expect(page.locator(".dc-report-meta")).toContainText("AI-assisted draft");
    await expect(page.locator(".dc-report-meta")).toContainText(disclosure);
    await expect(page.getByRole("region", { name: "Progress review", exact: true })).toContainText(customMeasure);
    expect(analysisPosts).toBe(1);
    await page.reload();
    const reloadedDraft = await page.evaluate(key => JSON.parse(localStorage.getItem(key) ?? "null"), storageKey) as unknown;
    const persistedCheck = validateSavedDraft(reloadedDraft);
    expect(persistedCheck?.savedBrief?.mode).toBe("ai");
    expect(persistedCheck?.savedBrief?.recoveredSections).toEqual([recoveredCard]);
    expect(persistedCheck?.answers.repeatability.success_other).toBe(customMeasure);
    await page.getByRole("button", { name: "Continue my saved draft", exact: true }).click({ timeout: 10_000 });
    await expect(page.getByRole("region", { name: "Progress review", exact: true })).toContainText(customMeasure);

    await expect(page.locator(".dc-report-meta")).toContainText(disclosure);
    const downloadReady = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download HTML report", exact: true }).click();
    const download = await downloadReady;
    const reportPath = testInfo.outputPath("offline-openai-report.html");
    await download.saveAs(reportPath);
    const exported = await import("node:fs/promises").then(fs => fs.readFile(reportPath, "utf8"));
    expect(exported).toContain(directionClaim.text);
    expect(exported).not.toContain("DISCARDED_HTTP_CHECKLIST_SENTINEL");
    expect(exported).not.toContain("DISCARDED_HTTP_CHOICE_SENTINEL");
    expect(exported).toContain(disclosure);
    expect(exported).toContain(customMeasure);
    for (const fact of ["8000", "8500", "−C$500.00", "per matter", "recorded", "first invoice", "2 comparable matters per quarter", "An associate must be hired before increasing volume", "2 additional retained matters per quarter", "6 months"]) expect(exported).toContain(fact);
    expect(exported).toContain("AI-assisted draft");

    const printPage = await page.context().newPage();
    await printPage.goto(pathToFileURL(reportPath).href);
    const exportedMeasure = printPage.locator(".progress");
    await expect(exportedMeasure).toContainText(customMeasure);
    await expect(printPage.locator(".cards")).toContainText(demandGap.text);
    await printPage.setViewportSize({ width: 1440, height: 1000 });
    await printPage.emulateMedia({ media: "print" });
    await expect(exportedMeasure).toBeVisible();
    const printPdf = await printPage.pdf({ path: testInfo.outputPath("offline-openai-report.pdf"), printBackground: true });
    expect(printPdf.byteLength).toBeGreaterThan(0);
    await printPage.close();
    expect(analysisPosts).toBe(1);
    expect(offline.providerCalls()).toBe(1);
    const providerSchema = offline.providerSchema() as { properties?: { brief?: { properties?: Record<string, unknown>; required?: string[] } } };
    expect(providerSchema.properties?.brief?.properties).toHaveProperty("client_goals_needs");
    expect(providerSchema.properties?.brief?.properties).not.toHaveProperty("why_firm_wants_work");
    expect(providerSchema.properties?.brief?.required).not.toContain("why_firm_wants_work");

    const legacyAnswers = negativeEconomicsAnswers();
    const legacyProvider = mixedPaymentProviderBlueprint(legacyAnswers);
    const legacyDecoded = decodeProviderEvidenceGroups(decodeProviderTargetCard(legacyProvider, legacyAnswers), legacyAnswers);
    const legacyResult = validateAnalysisResult(legacyDecoded, legacyAnswers, []);
    expect(legacyResult?.recoveredSections).toEqual(["why_firm_wants_work"]);
    await page.evaluate(({ key, legacyAnswers, legacyResult }) => {
      if (!legacyResult) throw new Error("Legacy report fixture must be valid");
      const now = Date.now();
      const generatedAt = new Date(now).toISOString();
      localStorage.setItem(key, JSON.stringify({
        schemaVersion: 2,
        answers: legacyAnswers,
        currentStage: 7,
        lastEditedAt: generatedAt,
        expiresAt: new Date(now + 7 * 86400000).toISOString(),
        savedBrief: {
          brief: legacyResult.brief,
          sourceAnswersVersion: "dcm-v3.3",
          sourceAnswersSnapshot: legacyAnswers,
          sourceBriefRevision: legacyAnswers.revision,
          generatedAt,
          wordingReviewed: false,
          mode: "ai",
          recoveredSections: legacyResult.recoveredSections,
        },
      }));
    }, { key: storageKey, legacyAnswers, legacyResult });
    await page.reload();
    await page.getByRole("button", { name: "Continue my saved draft", exact: true }).click({ timeout: 10_000 });
    const recovery = page.locator('[data-ui-component-content="desired-client-recovery-disclosure"]');
    await expect(recovery).toContainText("Built from your answers");
    await expect(recovery).toContainText("This section was rebuilt from your answers because the AI combined different evidence types.");

    for (const width of [1440, 1024, 768, 640, 375, 320]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.evaluate(() => document.fonts.ready);
      const failures = await recovery.evaluate(box => {
        const issues: string[] = [];
        const bounds = box.getBoundingClientRect();
        const style = getComputedStyle(box);
        const left = bounds.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
        const right = bounds.right - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth);
        for (const copy of Array.from(box.querySelectorAll<HTMLElement>("[data-ui-copy]"))) {
          const rect = copy.getBoundingClientRect();
          if (Math.abs(rect.left - left) > 1 || Math.abs(rect.right - right) > 1) issues.push("copy width");
          const lines: Array<{ top: number; left: number; right: number; words: number; firstWidth: number }> = [];
          const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
          let node: Node | null;
          while ((node = walker.nextNode())) for (const word of (node.textContent ?? "").matchAll(/\S+/g)) {
            const range = document.createRange();
            range.setStart(node, word.index!); range.setEnd(node, word.index! + word[0].length);
            const wordRect = range.getBoundingClientRect();
            if (!wordRect.width || !wordRect.height) continue;
            const line = lines.find(item => Math.abs(item.top - wordRect.top) < 1.5);
            if (line) { line.words++; line.left = Math.min(line.left, wordRect.left); line.right = Math.max(line.right, wordRect.right); }
            else lines.push({ top: wordRect.top, left: wordRect.left, right: wordRect.right, words: 1, firstWidth: wordRect.width });
          }
          lines.sort((a, b) => a.top - b.top);
          if (lines.length > 1 && lines.at(-1)?.words === 1) issues.push("single-word final line");
          for (let index = 0; index < lines.length - 1; index++) {
            const line = lines[index];
            if ((line.right - line.left) / (right - left) < 0.75 && right - line.right > lines[index + 1].firstWidth + 5) issues.push("avoidable short nonfinal line");
          }
        }
        return issues;
      });
      expect(failures, "recovery disclosure layout at " + width).toEqual([]);
      if (width === 1440 || width === 320) {
        await page.screenshot({ path: testInfo.outputPath("recovery-disclosure-" + width + ".png"), fullPage: true });
        await recovery.screenshot({ path: testInfo.outputPath("recovery-notice-" + width + ".png") });
      }
    }

    const legacyDownload = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download HTML report", exact: true }).click();
    const legacyReportPath = testInfo.outputPath("legacy-inline-recovery-report.html");
    await (await legacyDownload).saveAs(legacyReportPath);
    const legacyHtml = await import("node:fs/promises").then(fs => fs.readFile(legacyReportPath, "utf8"));
    expect(legacyHtml).toContain("Built from your answers");
    expect(legacyHtml).toContain("This section was rebuilt from your answers because the AI combined different evidence types.");
    const legacyPrintPage = await page.context().newPage();
    await legacyPrintPage.goto(pathToFileURL(legacyReportPath).href);
    for (const width of [1440, 1024, 768, 640, 390, 375, 320]) {
      await legacyPrintPage.setViewportSize({ width, height: 1000 });
      await exportedLayout(legacyPrintPage);
    }
    await legacyPrintPage.emulateMedia({ media: "print" });
    await expect(legacyPrintPage.locator(".recovery-disclosure")).toBeVisible();
    await legacyPrintPage.close();
  } finally { await offline.close(); }
});
