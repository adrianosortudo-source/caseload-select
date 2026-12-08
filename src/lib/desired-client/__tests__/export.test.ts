import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BriefView } from "@/components/desired-client/BriefView";
import { createAnswersDownload, createHtmlDownload, createProfileDownload, formatBriefHtml, formatBriefMarkdown, formatBriefText } from "../export";
import { getSourceDetails } from "../sources";
import { applyStructuredFallback, enterTool } from "../state";
import { buildStructuredBlueprintV4 } from "../structured-blueprint";
import { completeAnswers, validBlueprint } from "./blueprint-helpers";
import { interviewClarificationSourceFingerprint, type LegacyDesiredClientBriefV1, type SavedBrief } from "../types";
describe("Blueprint exports", () => {
  const setup = () => { const answers = completeAnswers(), saved: SavedBrief = { brief: buildStructuredBlueprintV4(answers), sourceAnswersSnapshot: answers, sourceAnswersVersion: "dcm-v3.3", sourceBriefRevision: answers.revision, generatedAt: "2026-09-26T12:00:00.000Z", wordingReviewed: false, mode: "structured" }; return { answers, saved }; };
  it("retains the full custom measure at the input limit in the structured report and exports", () => {
    const answers = completeAnswers();
    const outcome = "Percentage of reviews where the client receives a written risk summary before the deal team sets its negotiation priorities, with confirmation that counsel addressed supplier terms, renewal dates, assignment rights and the required consent.";
    expect(outcome).toHaveLength(240);
    Object.assign(answers.repeatability, {
      success_measure: "other",
      success_other: outcome,
      target: "Every review in the sample",
      review_period: "After one quarter",
    });

    const report = applyStructuredFallback(enterTool({ answers, stage: 7 }));
    expect(report).toMatchObject({ view: "brief", mode: "structured" });
    if (!report.savedBrief) throw new Error("The structured report was not generated.");
    const saved = report.savedBrief;
    const rendered = renderToStaticMarkup(createElement(BriefView, {
      saved, answers, dismissedCode: null, reviewed: false, onReview: () => undefined,
      onEdit: () => undefined, onAnother: () => undefined, onClear: () => undefined, storageWarning: false,
    }));
    expect(rendered).toContain(outcome);
    expect(formatBriefText(saved, answers)).toContain("Measure: " + outcome);
    expect(formatBriefMarkdown(saved, answers)).toContain("**Measure:** " + outcome);
    expect(formatBriefHtml(saved, answers)).toContain("<dt>Measure</dt><dd>" + outcome + "</dd>");
    expect(createAnswersDownload(answers).content).toContain(outcome);
  });
  it("preserves older clarification history with a reconfirmation label after its source changes", () => {
    const {answers,saved}=setup();
    Object.assign(answers.value,{fee_amount:"8000",direct_cost_amount:"10000",currency:"CAD",amount_basis:"estimated",amount_scope:"per_matter"});
    const paths=["value.fee_amount","value.direct_cost_amount"] as const;
    answers.interview.followups=[{id:"11111111-1111-4111-8111-111111111111",stage:3,purpose:"economics_effort_conflict",source_answer_ids:[...paths],source_answer_fingerprint:interviewClarificationSourceFingerprint(answers,paths),question:"Does the C$10,000 cost cover the same scope?",answer:"These are estimates for the same scope.",skipped:false}];
    expect(getSourceDetails("interview.followups.0",answers).question).toBe("Does the C$10,000 cost cover the same scope?");
    answers.value.direct_cost_amount="4800";
    saved.brief=buildStructuredBlueprintV4(answers);
    const question=getSourceDetails("interview.followups.0",answers).question;
    expect(question).toBe("Earlier clarification (reconfirm before use): Does the C$10,000 cost cover the same scope?");
    expect(formatBriefHtml(saved,answers)).toContain(question);
    expect(formatBriefMarkdown(saved,answers)).toContain(question);
    expect(createAnswersDownload(answers,new Date(2026,8,26)).content).toContain(question);
    expect(formatBriefText(saved,answers)).not.toContain("C$10,000");
  });
  it("exports the synthesis and evidence cards, not an answer inventory", () => { const { answers, saved } = setup(), text = formatBriefText(saved, answers); expect(text).toContain((saved.brief as ReturnType<typeof buildStructuredBlueprintV4>).definition_sentence); expect(text).toContain("Best Case Profile"); expect(text).toContain("WHY THIS WORK"); expect(text).toContain("DESIRED CLIENT AND MATTER"); expect(text).toContain("EVIDENCE & OPEN QUESTIONS"); expect(text).not.toContain("What would you like the lawyer to help you with?"); });
  it("exports the calculated contribution margin with its limits and profit caveat", () => {
    const { answers, saved } = setup();
    Object.assign(answers.value, { fee_amount: "8000", direct_cost_amount: "4800", currency: "CAD", amount_basis: "recorded", amount_scope: "per_matter" });
    saved.brief = buildStructuredBlueprintV4(answers);
    const outputs = [formatBriefText(saved, answers), formatBriefMarkdown(saved, answers), formatBriefHtml(saved, answers)];
    for (const output of outputs) {
      expect(output).toContain("C$3,200.00");
      expect(output).toContain("Contribution margin on collected fees");
      expect(output).toContain("40.00%");
      expect(output).toContain("overhead and acquisition costs are excluded");
      expect(output).toContain("This is not net profit");
    }
  });
  it("preserves optional payment context and its evidence source through report and answer exports", () => {
    const { answers, saved } = setup();
    const note = "The firm observed that 8 of 10 buyers paid the first invoice within 15 days.\nThe pattern is based on closed matters.";
    answers.value.payment_context = note;
    answers.value.payment_context_basis = "firm_observation";
    saved.brief = buildStructuredBlueprintV4(answers);
    const outputs = [formatBriefText(saved, answers), formatBriefMarkdown(saved, answers), formatBriefHtml(saved, answers)];
    for (const output of outputs) {
      expect(output).toContain(note);
      expect(output).toContain("Firm observation:");
    }
    expect(getSourceDetails("value.payment_context", answers)).toMatchObject({ question: "Payment context supplied", answer: note });
    expect(getSourceDetails("value.payment_context_basis", answers).answer).toBe("The firm has observed this");
    const answersExport = createAnswersDownload(answers).content;
    expect(answersExport).toContain(note);
    expect(answersExport).toContain("Payment context supplied");
    expect(answersExport).toContain("Source of payment context");
    expect(answersExport).toContain("The firm has observed this");
  });
  it("provides a print-ready HTML download with six cards and no PDF route", () => { const { answers, saved } = setup(), html = formatBriefHtml(saved, answers); expect(html).toContain("@media print"); expect(html).toContain("Evidence &amp; open questions"); expect(html).not.toContain("Download PDF"); expect(html).not.toContain("application/pdf"); const download = createHtmlDownload(saved, answers, new Date(2026, 8, 26)); expect(download.filename).toBe("best-cases-profile-2026-09-26.html"); expect(download.content).toBe(html); });
  it("exports material conditions after the definition and omits the section when there are none", () => {
    const {answers,saved}=setup();
    answers.opportunity.uncertainty="Demand beyond existing referrals is not yet known.";
    saved.brief=buildStructuredBlueprintV4(answers);
    const html=formatBriefHtml(saved,answers), text=formatBriefText(saved,answers), markdown=formatBriefMarkdown(saved,answers);
    expect(html.indexOf("class=\"definition\"")).toBeLessThan(html.indexOf("class=\"conditions\""));
    expect(html).toContain("Demand beyond existing referrals is not yet known.");
    expect(text).toContain("CONDITIONS AND UNRESOLVED QUESTIONS");
    expect(markdown).toContain("## Conditions and unresolved questions");

    answers.opportunity.uncertainty="";
    answers.opportunity.sources=[];
    saved.brief=buildStructuredBlueprintV4(answers);
    expect(formatBriefHtml(saved,answers)).not.toContain("class=\"conditions\"");
    expect(formatBriefText(saved,answers)).not.toContain("CONDITIONS AND UNRESOLVED QUESTIONS");
    expect(formatBriefMarkdown(saved,answers)).not.toContain("## Conditions and unresolved questions");
  });
  it("keeps the client and matter distinct and the decision pathway separate in v4 outputs", () => {
    const { answers, saved } = setup();
    const html = formatBriefHtml(saved, answers);
    const text = formatBriefText(saved, answers);
    const markdown = formatBriefMarkdown(saved, answers);
    expect((html.match(/<section class="card">/g) ?? [])).toHaveLength(6);
    expect([...html.matchAll(/<section class="card"><h2>(.*?)<\/h2>/g)].map((match) => match[1])).toEqual([
      "Desired client and matter",
      "Client goals and needs",
      "Why this work",
      "Why clients choose the firm",
      "Matter signals",
      "Evidence &amp; open questions",
    ]);
    expect(html).toContain('<strong data-definition-part="client">');
    expect(html).toContain('<strong data-definition-part="client_matter">');
    expect(html).toContain('<section class="decision-pathway"');
    expect(html).toContain("Situation / trigger");
    expect(html).toContain("First contact");
    expect(html).toContain("Desired progress");
    expect(html).toContain("Client goals and needs");
    expect(html).toContain("Why clients choose the firm");
    expect(text).toContain("CLIENT TYPE");
    expect(text).toContain("CLIENT SITUATION AND MATTER");
    expect(text).toContain("CLIENT DECISION PATHWAY · WORKING INTERPRETATION");
    expect(markdown).toContain("## Client decision pathway · working interpretation");
    expect(markdown).toContain("## Client goals and needs");
    expect(html).not.toContain("Points still to resolve</h2>");
  });
  it("preserves uncertainty, capacity prerequisites, review period and newer answers in reports and answer downloads", () => {
    const answers=completeAnswers();
    answers.opportunity.uncertainty="We have not tested whether enough buyers are seeking this service.";
    answers.delivery.capacity="change";
    answers.repeatability.staffing_constraint="Reserve associate time before promoting additional matters.";
    answers.repeatability.review_period="Review after two quarters";
    answers.client.goal_detail="Understand liabilities and closing obligations before committing.";
    answers.client.decision_context="The owner and lender review the terms before signing.";
    answers.practice.client_strength_support="Clients have said our transaction explanations are clear.";
    answers.client_context.discovery_behaviour="They usually ask their accountant for a referral.";
    answers.repeatability.additional_matters="Two additional matters per quarter";
    const saved:SavedBrief={brief:buildStructuredBlueprintV4(answers),sourceAnswersSnapshot:answers,sourceAnswersVersion:"dcm-v3.3",sourceBriefRevision:answers.revision,generatedAt:"2026-09-26T12:00:00.000Z",wordingReviewed:false,mode:"structured"};
    for(const output of [formatBriefText(saved,answers),formatBriefMarkdown(saved,answers),formatBriefHtml(saved,answers)]) {
      expect(output).toContain("We have not tested whether enough buyers are seeking this service.");
      expect(output).toContain("Reserve associate time before promoting additional matters.");
      expect(output).toContain("Review after two quarters");
    }
    const allAnswers=createAnswersDownload(answers).content;
    for(const answer of [answers.client.goal_detail,answers.client.decision_context,answers.practice.client_strength_support,answers.client_context.discovery_behaviour,answers.repeatability.additional_matters]) expect(allAnswers).toContain(answer);
    expect(allAnswers).toContain(getSourceDetails("repeatability.additional_matters", answers).question);
    expect(getSourceDetails("repeatability.additional_matters", answers).question).not.toContain("per month");
  });
  it("keeps v1 reports visibly on the original-version rendering path", () => { const { answers, saved } = setup(); const statement = (text: string) => ({ text, kind: "preference" as const, source_answer_ids: ["focus.work" as const] }); const legacy: LegacyDesiredClientBriefV1 = { report_version: "dcm-blueprint-v1", portrait: statement("Original portrait"), client_need: statement("Original client need"), firm_value: statement("Original firm value"), marketing: { message: statement("Original message"), content: statement("Original content"), next_step: statement("Original next step") }, open_questions: [] }; const old: SavedBrief = { ...saved, brief: legacy, sourceAnswersVersion: "dcm-v2.2", sourceAnswersSnapshot: { focus: { work: "original source value" } } }; const text = formatBriefText(old, answers), html = formatBriefHtml(old, answers); expect(text).toContain("Original version"); expect(html).toContain("ORIGINAL REPORT VERSION"); expect(html).toContain("Desired Client Blueprint"); expect(html).toContain("original source value"); expect(html).toContain("This is the original dcm-blueprint-v1 report"); expect(html).not.toContain("Practice we are building"); });
  it("uses neutral date-stamped HTML and text filenames", () => { const { answers, saved } = setup(), date = new Date(2026, 8, 26); expect(createProfileDownload(saved, answers, date).filename).toBe("best-cases-profile-2026-09-26.txt"); expect(createHtmlDownload(saved, answers, date).filename).toBe("best-cases-profile-2026-09-26.html"); expect(formatBriefHtml(saved, answers)).toContain("<title>Best Case Profile</title>"); expect(formatBriefMarkdown(saved, answers)).toContain("# Best Case Profile"); expect(createAnswersDownload(answers,date).filename).toBe("best-cases-profile-discovery-answers-2026-09-26.md"); });
});
