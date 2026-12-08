import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";
import type { AnalysisRequestEnvelope, DesiredClientAnswers, InterviewClarificationRequestEnvelope } from "@/lib/desired-client/types";
import { completeAnswers, mixedPaymentProviderBlueprint, negativeEconomicsAnswers, providerBlueprint, validBlueprint } from "@/lib/desired-client/__tests__/blueprint-helpers";
import { validateAnalysisResponseResult, validateAnalysisResult } from "@/lib/desired-client/output";
import { DRAFT_STORAGE_KEY, loadDraft, saveDraft, savedAnalysis } from "@/lib/desired-client/storage";
import type { DesiredClientBriefV4 } from "@/lib/desired-client/types";
import { buildDesiredClientEvidenceGroups } from "@/lib/desired-client/evidence-contract";
import { buildStructuredBlueprintV4 } from "@/lib/desired-client/structured-blueprint";

const mocks = vi.hoisted(() => ({
  requestOpenAI: vi.fn(),
  redisEval: vi.fn(),
  checkRateLimit: vi.fn(),
  reserveDesiredClientProviderCall: vi.fn(),
  releaseDesiredClientProviderRun: vi.fn(),
  providerBudget: new Map<string, { revision: number; answerFingerprint: string; used: number; ownerToken: string | null }>(),
  ipFromRequest: vi.fn(() => "203.0.113.42"),
  rateLimitHeaders: vi.fn(() => ({ "Retry-After": "60", "X-RateLimit-Limit": "20" })),
}));
vi.mock("@/lib/ai/openai", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ai/openai")>(),
  requestOpenAI: mocks.requestOpenAI,
}));
vi.mock("@upstash/redis", () => ({ Redis: class { eval = mocks.redisEval; } }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  reserveDesiredClientProviderCall: mocks.reserveDesiredClientProviderCall,
  releaseDesiredClientProviderRun: mocks.releaseDesiredClientProviderRun,
  ipFromRequest: mocks.ipFromRequest,
  rateLimitHeaders: mocks.rateLimitHeaders,
}));

import { GET, POST } from "../route";

const ROUTE = "https://app.caseloadselect.ca/api/tools/desired-client-matter/analyze";
const B0: DesiredClientAnswers = (() => {
  const answers = completeAnswers();
  answers.revision = 1;
  answers.practice.firm_type = "Ontario business law firm";
  return answers;
})();
const ENVELOPE: AnalysisRequestEnvelope = {
  schemaVersion: 4,
  operation: "generate",
  requestId: "11111111-1111-4111-8111-111111111111",
  answerRevision: 1,
  reviewRunId: "22222222-2222-4222-8222-222222222222",
  analysisIndex: 0,
  aiConsent: true,
  answers: B0,
  clarifications: [],
};
function makeClarificationRequest(): InterviewClarificationRequestEnvelope {
  const answers = structuredClone(B0);
  answers.interview = { ai_clarification_consent: true, clarification_count: 0, clarified_stages: [], followups: [] };
  return {
    schemaVersion: 4,
    operation: "clarify",
    requestId: "44444444-4444-4444-8444-444444444444",
    answerRevision: answers.revision,
    interviewRunId: "55555555-5555-4555-8555-555555555555",
    clarificationIndex: 0,
    stage: 3,
    aiConsent: true,
    answers,
  };
}
const MODEL_RESULT = validBlueprint(B0);
const EXPECTED_RESULT = validateAnalysisResult({
  ...MODEL_RESULT,
  brief: { ...MODEL_RESULT.brief, why_firm_wants_work: buildStructuredBlueprintV4(B0).why_firm_wants_work },
}, B0, []);
const ORIGINAL_ENV = new Map<string, string | undefined>();
const ENV_KEYS = ["DESIRED_CLIENT_AI_ENABLED", "CASELOAD_OPENAI_API_KEY", "CASELOAD_OPENAI_PILOT_BUDGET", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "VERCEL_ENV"];

function browserHeaders(extra: Record<string, string> = {}): Headers {
  return new Headers({ "content-type": "application/json", origin: "https://app.caseloadselect.ca", "sec-fetch-site": "same-origin", "x-caseload-ai-provider": "openai", ...extra });
}
function makeRequest(body: string, extra: Record<string, string> = {}): NextRequest {
  return new Request(ROUTE, { method: "POST", headers: browserHeaders(extra), body }) as unknown as NextRequest;
}
async function expectNoStore(response: Response) { expect(response.headers.get("cache-control")).toBe("no-store"); }
function openAIProfile(value: { brief: DesiredClientBriefV4; clarification_code: unknown }, answers: DesiredClientAnswers = B0) {
  const encoded = providerBlueprint({ brief: value.brief, clarification_code: null }, answers) as { brief: Record<string, unknown>; clarification_code?: unknown };
  delete encoded.brief.why_firm_wants_work;
  if (value.clarification_code != null) encoded.clarification_code = value.clarification_code;
  return encoded;
}
function providerResponse(value: { brief: DesiredClientBriefV4; clarification_code: unknown }) {
  return rawProviderResponse(openAIProfile(value));
}
function rawProviderResponse(value: unknown) {
  return { text: JSON.stringify(value), inputTokens: 1200, outputTokens: 400 };
}

beforeEach(() => {
  for (const key of ENV_KEYS) ORIGINAL_ENV.set(key, process.env[key]);
  process.env.DESIRED_CLIENT_AI_ENABLED = "true";
  process.env.CASELOAD_OPENAI_API_KEY = "test-provider-key";
  delete process.env.CASELOAD_OPENAI_PILOT_BUDGET;
  process.env.UPSTASH_REDIS_REST_URL = "https://redis.invalid";
  process.env.UPSTASH_REDIS_REST_TOKEN = "test-redis-token";
  delete process.env.VERCEL_ENV;
  mocks.requestOpenAI.mockReset().mockResolvedValue(providerResponse(MODEL_RESULT));
  mocks.redisEval.mockReset().mockResolvedValue(1);
  mocks.checkRateLimit.mockReset().mockResolvedValue({ ok: true, active: true, remaining: 19, reset: Date.now() + 60_000, limit: 20 });
  mocks.providerBudget.clear();
  mocks.reserveDesiredClientProviderCall.mockReset().mockImplementation(async (input: { reviewRunId: string; answerRevision: number; expectedCallsUsed: number; limit: number; answerFingerprint: string; ownerToken: string }) => {
    let run = mocks.providerBudget.get(input.reviewRunId);
    if (run && (run.revision !== input.answerRevision || run.answerFingerprint !== input.answerFingerprint)) return { status: "stale", callsUsed: run.used };
    if (!run && input.expectedCallsUsed !== 0) return { status: "sequence_conflict", callsUsed: 0 };
    if (!run) {
      run = { revision: input.answerRevision, answerFingerprint: input.answerFingerprint, used: 0, ownerToken: null };
      mocks.providerBudget.set(input.reviewRunId, run);
    }
    if (run.ownerToken && run.ownerToken !== input.ownerToken) return { status: "busy", callsUsed: run.used };
    run.ownerToken = input.ownerToken;
    if (run.used >= input.limit) return { status: "exhausted", callsUsed: run.used };
    if (run.used !== input.expectedCallsUsed) return { status: "sequence_conflict", callsUsed: run.used };
    run.used += 1;
    return { status: "reserved", callsUsed: run.used };
  });
  mocks.releaseDesiredClientProviderRun.mockReset().mockImplementation(async (runId: string, ownerToken: string) => {
    const run = mocks.providerBudget.get(runId);
    if (run?.ownerToken === ownerToken) run.ownerToken = null;
  });
  mocks.ipFromRequest.mockClear().mockReturnValue("203.0.113.42");
  mocks.rateLimitHeaders.mockClear();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = ORIGINAL_ENV.get(key);
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GET /api/tools/desired-client-matter/analyze readiness", () => {
  it("reports AI readiness and the server generation-call limit without caching", async () => {
    process.env.DESIRED_CLIENT_AI_ENABLED="false";
    const disabled=await GET();
    expect(await disabled.json()).toEqual({enabled:false,providerCallLimit:3});
    await expectNoStore(disabled);
    process.env.DESIRED_CLIENT_AI_ENABLED="true";
    const enabled=await GET();
    expect(await enabled.json()).toEqual({enabled:true,providerCallLimit:3});
    await expectNoStore(enabled);
    process.env.VERCEL_ENV="preview";
    const preview=await GET();
    expect(await preview.json()).toEqual({enabled:true,providerCallLimit:3});
    delete process.env.VERCEL_ENV;
    delete process.env.UPSTASH_REDIS_REST_TOKEN;
    const incomplete=await GET();
    expect(await incomplete.json()).toEqual({enabled:false,providerCallLimit:3});
    await expectNoStore(incomplete);
  });
});

describe("POST /api/tools/desired-client-matter/analyze", () => {
  it("requires a JSON same-origin browser request and returns no-store failures", async () => {
    const missingOrigin = await POST(new Request(ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ENVELOPE) }) as unknown as NextRequest);
    expect(missingOrigin.status).toBe(403);
    await expectNoStore(missingOrigin);
    const foreignOrigin = await POST(makeRequest(JSON.stringify(ENVELOPE), { origin: "https://evil.example" }));
    expect(foreignOrigin.status).toBe(403);
    await expectNoStore(foreignOrigin);
    const crossSite = await POST(makeRequest(JSON.stringify(ENVELOPE), { "sec-fetch-site": "cross-site" }));
    expect(crossSite.status).toBe(403);
    await expectNoStore(crossSite);
    const wrongType = await POST(new Request(ROUTE, { method: "POST", headers: { origin: "https://app.caseloadselect.ca", "content-type": "text/plain" }, body: JSON.stringify(ENVELOPE) }) as unknown as NextRequest);
    expect(wrongType.status).toBe(400);
    await expectNoStore(wrongType);
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("rejects declared and streamed oversize bodies before provider calls", async () => {
    const declared = await POST(makeRequest("{}", { "content-length": "32769" }));
    expect(declared.status).toBe(413);
    await expectNoStore(declared);
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) { if (pulls >= 8) { controller.close(); return; } pulls += 1; controller.enqueue(new Uint8Array(8192).fill(65)); },
      cancel() { cancelled = true; },
    });
    const streamed = await POST(new Request(ROUTE, { method: "POST", headers: browserHeaders(), body: stream, duplex: "half" } as RequestInit) as unknown as NextRequest);
    expect(streamed.status).toBe(413);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(8);
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("rejects invalid envelopes without contacting OpenAI", async () => {
    const invalid = { ...ENVELOPE, answers: { ...B0, extra: "sentinel" } };
    const response = await POST(makeRequest(JSON.stringify(invalid)));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("INVALID_REQUEST");
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
    await expectNoStore(response);
  });

  it("fails closed without a provider call when the atomic budget store is unavailable", async () => {
    mocks.reserveDesiredClientProviderCall.mockResolvedValueOnce({ status: "unavailable", callsUsed: 0 });
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "AI_UNAVAILABLE" }, providerCallsUsed: 0, providerCallLimit: 3 });
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("requires the current v3 answer contract and does not accept legacy schema envelopes", async () => {
    const oldEnvelope = { ...ENVELOPE, schemaVersion: 2 };
    const oldAnswers = { ...ENVELOPE, answers: { ...B0, schema_version: "dcm-v2.2" } };
    for (const invalid of [oldEnvelope, oldAnswers]) {
      const response = await POST(makeRequest(JSON.stringify(invalid)));
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("INVALID_REQUEST");
      await expectNoStore(response);
    }
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("keeps AI disabled unless the server opt-in, key and both Redis settings exist", async () => {
    for (const key of ["DESIRED_CLIENT_AI_ENABLED", "CASELOAD_OPENAI_API_KEY", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"]) {
      const configured = process.env[key]!;
      delete process.env[key];
      const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
      expect(response.status).toBe(503);
      expect((await response.json()).error.code).toBe("AI_DISABLED");
      await expectNoStore(response);
      process.env[key] = configured;
    }
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("reports the expired Best Case funding as disabled and skips generation", async () => {
    process.env.VERCEL_ENV = "production";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-09-01T00:00:00Z"));
    const readiness = await GET();
    expect(await readiness.json()).toEqual({ enabled: false, providerCallLimit: 3 });
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("AI_DISABLED");
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("uses three sequential limits, sends only the validated answer payload and returns a validated brief", async () => {
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, requestId: ENVELOPE.requestId, answerRevision: 1, reviewRunId: ENVELOPE.reviewRunId, providerCallsUsed: 1, providerCallLimit: 3, result: EXPECTED_RESULT });
    expect(body.result.brief.report_version).toBe("dcm-blueprint-v4");
    expect(body.result.brief.definition_sentence).toContain("The firm wants to attract and serve");
    expect(Object.keys(body.result.brief).sort()).toEqual([
      "report_version", "definition_sentence", "definition_components", "client_and_matter", "client_goals_needs",
      "why_firm_wants_work", "why_client_chooses_firm", "recognizable_circumstances", "evidence_and_open_questions", "decision_pathway",
    ].sort());
    expect(mocks.checkRateLimit.mock.calls).toEqual([
      ["desiredClientAnalyze", "203.0.113.42"],
      ["desiredClientDaily", "203.0.113.42"],
      ["desiredClientGlobal", "all"],
    ]);
    const [request] = mocks.requestOpenAI.mock.calls[0];
    expect(request).toMatchObject({
      model: "gpt-6-luna",
      maxOutputTokens: 4096,
      signal: expect.any(AbortSignal),
      format: { name: "best_case_profile", schema: { type: "object", additionalProperties: false } },
    });
    expect(request.format.schema.properties.brief.properties).not.toHaveProperty("why_firm_wants_work");
    const prompt = request.input as string;
    expect(prompt).toContain("Best Case Profile");
    expect(prompt).toContain('"eligible_codes":[]');
    expect(prompt).not.toContain("203.0.113.42");
    expect(prompt).not.toContain("app.caseloadselect.ca");
    await expectNoStore(response);
  });

  it("returns recovery metadata derived by server validation and rejects provider self-assertion", async () => {
    const encoded = openAIProfile(MODEL_RESULT);
    encoded.brief.client_goals_needs = { claims: [{ text: "The client needs transaction advice.", evidence_group_ids: ["unregistered"] }] };
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(encoded));

    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.result.recoveredSections).toEqual(["client_goals_needs"]);
    expect(body.result.brief.client_goals_needs).toEqual(buildStructuredBlueprintV4(B0).client_goals_needs);
    expect(validateAnalysisResponseResult(body.result, B0, [])?.recoveredSections).toEqual(["client_goals_needs"]);

    const selfAsserted = { ...openAIProfile(MODEL_RESULT), recoveredSections: ["client_goals_needs"] };
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(selfAsserted));
    const rejected = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, reviewRunId: "33333333-3333-4333-8333-333333333333" })));
    expect(rejected.status).toBe(502);
    expect(await rejected.json()).toMatchObject({ error: { code: "INVALID_AI_OUTPUT", diagnostic: { field: "report", reason: "root_shape" } } });
  });

  it("allows only one concurrent provider request for a review run", async () => {
    const [first, duplicate] = await Promise.all([
      POST(makeRequest(JSON.stringify(ENVELOPE))),
      POST(makeRequest(JSON.stringify(ENVELOPE))),
    ]);
    expect([first.status, duplicate.status].sort()).toEqual([200, 409]);
    const rejected = first.status === 409 ? await first.json() : await duplicate.json();
    expect(rejected.error.code).toBe("ANALYSIS_RUN_BUSY");
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("caps primary and repair generations at three for one review run", async () => {
    const invalid = structuredClone(MODEL_RESULT);
    invalid.brief.client_goals_needs.claims[0].text = "x".repeat(701);
    mocks.requestOpenAI.mockImplementation(async () => providerResponse(invalid));
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ providerCallsUsed: 3, providerCallLimit: 3 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);

    const retry = { ...ENVELOPE, requestId: "33333333-3333-4333-8333-333333333333", analysisIndex: 2 as const };
    const denied = await POST(makeRequest(JSON.stringify(retry)));
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ error: { code: "PROVIDER_CALL_LIMIT_REACHED" }, providerCallsUsed: 3, providerCallLimit: 3 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
  });

  it("rejects a repeated sequence index without spending another provider call", async () => {
    const first = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(first.status).toBe(200);
    const replay = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, requestId: "33333333-3333-4333-8333-333333333333" })));
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: "ANALYSIS_RUN_SEQUENCE_CONFLICT" }, providerCallsUsed: 1 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("rejects changed answers on an existing run even when the revision is replayed", async () => {
    const first = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(first.status).toBe(200);
    const changedAnswers = structuredClone(B0);
    changedAnswers.practice.firm_type = "A different Ontario business law firm";
    const stale = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, requestId: "33333333-3333-4333-8333-333333333333", analysisIndex: 1, answers: changedAnswers })));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "ANALYSIS_RUN_STALE" }, providerCallsUsed: 1 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("rebuilds an over-limit evidence card in Preview without a wording repair", async () => {
    process.env.VERCEL_ENV = "preview";
    const invalid = structuredClone(MODEL_RESULT);
    invalid.brief.evidence_and_open_questions.claims = Array.from({ length: 7 }, () => ({
      ...structuredClone(invalid.brief.evidence_and_open_questions.claims[0]),
      text: "DISCARDED_ROUTE_EVIDENCE_SENTINEL: 99 clients prove demand.",
    }));
    mocks.requestOpenAI.mockResolvedValueOnce(providerResponse(invalid));
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, providerCallsUsed: 1, providerCallLimit: 3 });
    expect(validateAnalysisResponseResult(body.result, B0, [])).toEqual(body.result);
    expect(body.result.brief.evidence_and_open_questions).toEqual(buildStructuredBlueprintV4(B0).evidence_and_open_questions);
    expect(body.result.brief.evidence_and_open_questions.claims.length).toBeLessThanOrEqual(6);
    expect(JSON.stringify(body.result.brief.evidence_and_open_questions)).not.toContain("DISCARDED_ROUTE_EVIDENCE_SENTINEL");
    expect(savedAnalysis(body.result, B0)?.brief).toEqual(body.result.brief);
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("keeps Preview within the same three-total-call ceiling", async () => {
    process.env.VERCEL_ENV = "preview";
    const invalid = structuredClone(MODEL_RESULT);
    invalid.brief.client_goals_needs.claims[0].text = "The client will decide within 27 days.";
    mocks.requestOpenAI.mockResolvedValue(providerResponse(invalid));
    const first = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(first.status).toBe(502);
    expect(await first.json()).toMatchObject({ providerCallsUsed: 3, providerCallLimit: 3 });
    const retry = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, requestId: "33333333-3333-4333-8333-333333333333", analysisIndex: 1 })));
    expect(retry.status).toBe(429);
    expect(await retry.json()).toMatchObject({ error: { code: "PROVIDER_CALL_LIMIT_REACHED" }, providerCallsUsed: 3, providerCallLimit: 3 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
  });

  it("rejects a previously valid stage clarification before billing or provider access", async () => {
    const request = makeClarificationRequest();
    const response = await POST(makeRequest(JSON.stringify(request)));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, requestId: request.requestId, error: { code: "INVALID_REQUEST" } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.reserveDesiredClientProviderCall).not.toHaveBeenCalled();
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });

  it("rejects legacy post-draft clarification codes on the final profile", async () => {
    const answers = { ...B0, delivery: { ...B0.delivery, capacity: "change" as const } };
    mocks.requestOpenAI.mockResolvedValueOnce(providerResponse({ ...MODEL_RESULT, clarification_code: "CAPACITY_CONFLICT" }));
    const early = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, reviewRunId: "33333333-3333-4333-8333-333333333333", answers, analysisIndex: 0 })));
    expect(early.status).toBe(502);
    expect((await early.json()).error.code).toBe("INVALID_AI_OUTPUT");
    const earlyPrompt = JSON.parse(mocks.requestOpenAI.mock.calls[0][0].input as string);
    expect(earlyPrompt.eligible_codes).toEqual([]);

    mocks.requestOpenAI.mockResolvedValueOnce(providerResponse({ ...MODEL_RESULT, clarification_code: "CAPACITY_CONFLICT" }));
    const final = await POST(makeRequest(JSON.stringify({ ...ENVELOPE, reviewRunId: "44444444-4444-4444-8444-444444444444", answers, analysisIndex: 0 })));
    expect(final.status).toBe(502);
    expect((await final.json()).error.code).toBe("INVALID_AI_OUTPUT");
    const finalPrompt = JSON.parse(mocks.requestOpenAI.mock.calls[1][0].input as string);
    expect(finalPrompt.eligible_codes).toEqual([]);
  });

  it("stops at the first quota denial and never calls OpenAI", async () => {
    mocks.checkRateLimit.mockResolvedValueOnce({ ok: true, active: true, remaining: 1, reset: Date.now() + 60_000, limit: 20 });
    mocks.checkRateLimit.mockResolvedValueOnce({ ok: false, active: true, remaining: 0, reset: Date.now() + 60_000, limit: 100 });
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(429);
    expect((await response.json()).error.code).toBe("RATE_LIMITED");
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(2);
    expect(mocks.rateLimitHeaders).toHaveBeenCalledWith(expect.objectContaining({ ok: false, limit: 100 }));
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
    await expectNoStore(response);
  });

  it("returns safe unavailable output when the provider fails", async () => {
    mocks.requestOpenAI.mockRejectedValueOnce(new Error("provider echoed private prompt sentinel"));
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toEqual({ ok: false, requestId: ENVELOPE.requestId, error: { code: "AI_UNAVAILABLE" }, providerCallsUsed: 1, providerCallLimit: 3 });
    expect(JSON.stringify(body)).not.toContain("private prompt sentinel");
    await expectNoStore(response);
  });

  it("rejects malformed OpenAI JSON before returning it", async () => {
    mocks.requestOpenAI.mockResolvedValueOnce({ ...providerResponse(MODEL_RESULT), text: "{incomplete" });
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("INVALID_AI_OUTPUT");
    await expectNoStore(response);
  });

  it("logs safe rejection details when blueprint validation fails", async () => {
    const invalid = structuredClone(MODEL_RESULT);
    invalid.brief.client_goals_needs.claims[0].text = "x".repeat(701);
    mocks.requestOpenAI.mockResolvedValueOnce(providerResponse(invalid));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(502);
    const failure = await response.json();
    expect(failure).toEqual({
      ok: false, requestId: ENVELOPE.requestId,
      error: { code: "INVALID_AI_OUTPUT", diagnostic: { field: "client_goals_needs", reason: "card_shape" } },
      providerCallsUsed: 3, providerCallLimit: 3,
    });
    expect(JSON.parse(warn.mock.calls[0][0] as string)).toEqual({
      event: "[desired-client] analysis output rejected",
      requestId: ENVELOPE.requestId,
      model: "gpt-6-luna",
      field: "client_goals_needs",
      reason: "statement_text_budget_or_format",
      finalField: "client_goals_needs",
      finalReason: "card_shape",
      repairAttempts: 2,
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("x".repeat(701));
    expect(JSON.stringify(failure)).not.toContain("x".repeat(701));
  });

  it("does not log provider-supplied answer paths or model text", async () => {
    process.env.VERCEL_ENV = "preview";
    const invalid = openAIProfile(MODEL_RESULT) as unknown as {
      brief: { definition_components: { client: { text: string; evidence_group_ids: string[]; source_answer_ids?: string[] } } };
    };
    invalid.brief.definition_components.client.text = "Ontario business owners";
    invalid.brief.definition_components.client.evidence_group_ids = [];
    invalid.brief.definition_components.client.source_answer_ids = ["practice.firm_type"];
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(invalid)).mockResolvedValue(rawProviderResponse(invalid.brief.definition_components.client));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));
    expect(response.status).toBe(502);
    const log = JSON.parse(warn.mock.calls[0][0] as string);
    expect(log).toMatchObject({
      event: "[desired-client] analysis output rejected",
      requestId: ENVELOPE.requestId,
      model: "gpt-6-luna",
      field: "definition_components.client",
      reason: "evidence_group_selection_invalid",
      finalField: "definition_components.client",
      finalReason: "evidence_group_selection_invalid",
      repairAttempts: 2,
    });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
    expect(log).not.toHaveProperty("sourcePath");
    expect(log.firstClaimDiagnostic).toMatchObject({ slot: "definition_client_type", claimIndex: 1, sourceAnswerIds: [], groupIds: [], expectedGroups: [] });
    expect(JSON.stringify(warn.mock.calls)).not.toContain(JSON.stringify(ENVELOPE.answers));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("Ontario business owners");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("practice.firm_type");
  });

  it("rejects a non-registered outcome selection after bounded Preview repairs without exposing text", async () => {
    process.env.VERCEL_ENV = "preview";
    const invalid = openAIProfile(MODEL_RESULT) as unknown as {
      brief: { definition_components: { outcome: { text: string; evidence_group_ids: string[] } } };
    };
    const privateClaim = "private diagnostic claim text sentinel";
    const privateGroup = "private-unrecognized-id-sentinel";
    const candidate = invalid.brief.definition_components.outcome;
    candidate.text = privateClaim;
    candidate.evidence_group_ids = [privateGroup];
    const privateAnswer = "private diagnostic answer text sentinel";
    const request = structuredClone(ENVELOPE);
    request.answers.client.goal_detail = privateAnswer;
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(invalid)).mockResolvedValue(rawProviderResponse(candidate));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await POST(makeRequest(JSON.stringify(request)));

    expect(response.status).toBe(502);
    const body = await response.json();
    expect(body).toEqual({
      ok: false,
      requestId: ENVELOPE.requestId,
      error: { code: "INVALID_AI_OUTPUT", diagnostic: { field: "definition_components.outcome", reason: "evidence_group_selection_invalid" } },
      providerCallsUsed: 3,
      providerCallLimit: 3,
    });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
    const log = JSON.parse(warn.mock.calls[0][0] as string);
    expect(log.repairAttempts).toBe(2);
    expect(log.firstClaimDiagnostic).toMatchObject({
      claimIndex: 1,
      selectionMetadataPresent: true,
      selectionShapeValid: true,
      selectionFailure: "unknown_group_id",
      rawGroupIdCount: 1,
      uniqueGroupIdCount: 1,
      resolvedGroupIdCount: 0,
      slot: "definition_outcome",
      sourceAnswerIds: [],
      groupIds: [],
      expectedGroups: [],
    });
    expect(log.finalClaimDiagnostic).toEqual(log.firstClaimDiagnostic);
    const serializedLog = JSON.stringify(warn.mock.calls);
    expect(serializedLog).toContain("evidence_group_selection_invalid");
    expect(serializedLog).not.toContain(privateClaim);
    expect(serializedLog).not.toContain(privateGroup);
    expect(serializedLog).not.toContain(privateAnswer);
    expect(serializedLog).not.toContain(JSON.stringify(request.answers));
    expect(JSON.stringify(body)).not.toContain(privateClaim);
    expect(JSON.stringify(body)).not.toContain(privateAnswer);
  });

  it("returns canonical negative-economics and payment facts after one OpenAI call", async () => {
    process.env.VERCEL_ENV = "preview";
    const answers = negativeEconomicsAnswers();
    const request = { ...structuredClone(ENVELOPE), answerRevision: answers.revision, answers };
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(openAIProfile(validBlueprint(answers), answers)));
    const response = await POST(makeRequest(JSON.stringify(request)));
    expect(response.status).toBe(200);
    await expectNoStore(response);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, requestId: request.requestId, answerRevision: answers.revision, reviewRunId: request.reviewRunId, providerCallsUsed: 1, providerCallLimit: 3 });
    const canonicalCard = buildStructuredBlueprintV4(answers).why_firm_wants_work;
    expect(body.result.brief.why_firm_wants_work).toEqual(canonicalCard);
    expect(body.result.brief.why_firm_wants_work.claims.find((claim: { source_answer_ids: string[] }) => claim.source_answer_ids.includes("value.payment_context"))).toMatchObject({ evidence_basis: "client_reported" });
    expect(validateAnalysisResponseResult(body.result, answers, [])).toEqual(body.result);
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("rebuilds an over-limit evidence card into separate bases and saves the report", async () => {
    const answers = negativeEconomicsAnswers();
    const request = { ...structuredClone(ENVELOPE), answerRevision: answers.revision, answers };
    const original = validBlueprint(answers);
    const initial = openAIProfile(original, answers) as unknown as { brief: Record<string, { claims: Array<Record<string, unknown>> }> };
    initial.brief.evidence_and_open_questions.claims = Array.from({ length: 7 }, () => structuredClone(initial.brief.evidence_and_open_questions.claims[0]));
    const groups = buildDesiredClientEvidenceGroups("evidence_and_open_questions", answers);
    const paymentGroup = groups.find(group => group.source_answer_ids.includes("value.payment"));
    const contextGroup = groups.find(group => group.source_answer_ids.includes("value.payment_context"));
    expect(paymentGroup).toBeDefined();
    expect(contextGroup).toBeDefined();
    initial.brief.evidence_and_open_questions.claims = Array.from({ length: 7 }, () => ({
      ...structuredClone(initial.brief.evidence_and_open_questions.claims[0]),
      text: "DISCARDED_NEGATIVE_ECONOMICS_EVIDENCE_SENTINEL: payment and client feedback are one source.",
    }));
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(initial));

    const response = await POST(makeRequest(JSON.stringify(request)));

    expect(response.status).toBe(200);
    await expectNoStore(response);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, requestId: request.requestId, answerRevision: answers.revision, reviewRunId: request.reviewRunId, providerCallsUsed: 1, providerCallLimit: 3 });
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
    expect(validateAnalysisResponseResult(body.result, answers, [])).toEqual(body.result);
    expect(body.result.brief.evidence_and_open_questions.claims.length).toBeLessThanOrEqual(6);
    expect(JSON.stringify(body.result.brief.evidence_and_open_questions)).not.toContain("DISCARDED_NEGATIVE_ECONOMICS_EVIDENCE_SENTINEL");
    const payment = body.result.brief.evidence_and_open_questions.claims.find((claim: { source_answer_ids: string[] }) => claim.source_answer_ids.includes("value.payment"));
    const context = body.result.brief.evidence_and_open_questions.claims.find((claim: { source_answer_ids: string[] }) => claim.source_answer_ids.includes("value.payment_context"));
    expect(payment).toMatchObject({ evidence_basis: "firm_reported_observation", source_answer_ids: ["value.payment"] });
    expect(context).toMatchObject({ evidence_basis: "client_reported", source_answer_ids: ["value.payment_context", "value.payment_context_basis"] });
    expect(body.result.brief.client_and_matter).toEqual(original.brief.client_and_matter);

    const recovered = savedAnalysis(body.result, answers);
    expect(recovered).toBeDefined();
    expect(recovered).not.toHaveProperty("recoveredSections");
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => store.clear(),
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() { return store.size; },
    } as Storage;
    expect(saveDraft(storage, answers, 7, recovered).status).toBe("saved");
    expect(store.has(DRAFT_STORAGE_KEY)).toBe(true);
    const reopened = loadDraft(storage);
    expect(reopened.status).toBe("ready");
    if (reopened.status === "ready") {
      expect(reopened.draft.savedBrief).not.toHaveProperty("recoveredSections");
      const reopenedBrief = reopened.draft.savedBrief?.brief as DesiredClientBriefV4 | undefined;
      expect(reopenedBrief?.report_version).toBe("dcm-blueprint-v4");
      expect(reopenedBrief?.evidence_and_open_questions.claims).toEqual(body.result.brief.evidence_and_open_questions.claims);
    }
  });

  it("replaces a supplied firm-value card with canonical evidence before validation", async () => {
    process.env.VERCEL_ENV = "preview";
    const answers = negativeEconomicsAnswers();
    const request = { ...structuredClone(ENVELOPE), answerRevision: answers.revision, answers };
    const raw = mixedPaymentProviderBlueprint(answers);
    const claims = raw.brief.why_firm_wants_work.claims;
    const context = claims.find(claim => claim.evidence_group_ids.some(id => id.includes("_payment_context")))!;
    const privateId = "private-unrecognized-id-sentinel";
    context.evidence_group_ids.push(privateId);
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(raw));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const response = await POST(makeRequest(JSON.stringify(request)));
    expect(response.status).toBe(200);
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(1);
    const result = await response.json();
    expect(result.result.brief.why_firm_wants_work).toEqual(buildStructuredBlueprintV4(answers).why_firm_wants_work);
    expect(JSON.stringify(result)).not.toContain(privateId);
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps detailed Preview claim diagnostics out of Production logs", async () => {
    process.env.VERCEL_ENV = "production";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-11T12:00:00Z"));
    const invalid = openAIProfile(MODEL_RESULT) as unknown as {
      brief: { definition_components: { outcome: { text: string; evidence_group_ids: string[] } } };
    };
    const candidate = invalid.brief.definition_components.outcome;
    candidate.text = "A private production-only claim sentinel";
    candidate.evidence_group_ids = ["unregistered"];
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(invalid)).mockResolvedValue(rawProviderResponse(candidate));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await POST(makeRequest(JSON.stringify(ENVELOPE)));

    expect(response.status).toBe(502);
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
    const log = JSON.parse(warn.mock.calls[0][0] as string);
    expect(log).toMatchObject({
      field: "definition_components.outcome",
      reason: "evidence_group_selection_invalid",
      finalField: "definition_components.outcome",
      finalReason: "evidence_group_selection_invalid",
      repairAttempts: 2,
    });
    expect(log).not.toHaveProperty("firstClaimDiagnostic");
    expect(log).not.toHaveProperty("finalClaimDiagnostic");
    expect(log).not.toHaveProperty("firstRecoveryDiagnostic");
    expect(log).not.toHaveProperty("finalRecoveryDiagnostic");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("A private production-only claim sentinel");
  });

  it.each([
    ["unbounded numeric suffix", `interview.followups.${"9".repeat(512)}`],
    ["unknown followup index", "interview.followups.999"],
  ])("omits %s from Preview diagnostics after bounded retries", async (_label, unsafeSourceId) => {
    process.env.VERCEL_ENV = "preview";
    const invalid = openAIProfile(MODEL_RESULT) as unknown as {
      brief: { definition_components: { outcome: { text: string; evidence_group_ids: string[]; source_answer_ids?: string[] } } };
    };
    const privateClaim = "private unsupported followup claim sentinel";
    const candidate = invalid.brief.definition_components.outcome;
    candidate.text = privateClaim;
    candidate.evidence_group_ids = [];
    candidate.source_answer_ids = [unsafeSourceId];
    const privateAnswer = "private unsupported followup answer sentinel";
    const request = structuredClone(ENVELOPE);
    request.answers.client.goal_detail = privateAnswer;
    mocks.requestOpenAI.mockResolvedValueOnce(rawProviderResponse(invalid)).mockResolvedValue(rawProviderResponse(candidate));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const response = await POST(makeRequest(JSON.stringify(request)));

    expect(response.status).toBe(502);
    expect(mocks.requestOpenAI).toHaveBeenCalledTimes(3);
    const log = JSON.parse(warn.mock.calls[0][0] as string);
    expect(log.repairAttempts).toBe(2);
    expect(log.firstClaimDiagnostic).toMatchObject({ sourceAnswerIds: [], expectedGroups: [] });
    expect(log).not.toHaveProperty("sourcePath");
    const serializedLog = JSON.stringify(warn.mock.calls);
    expect(serializedLog).not.toContain(unsafeSourceId);
    expect(serializedLog).not.toContain(privateClaim);
    expect(serializedLog).not.toContain(privateAnswer);
    expect(JSON.stringify(await response.json())).not.toContain(unsafeSourceId);
  });

  it("rejects a request without explicit AI consent", async () => {
    const invalid = { ...ENVELOPE, aiConsent: false };
    const response = await POST(makeRequest(JSON.stringify(invalid)));
    expect(response.status).toBe(400);
    expect(mocks.requestOpenAI).not.toHaveBeenCalled();
  });
});

it("rejects absent and stale Gemini disclosure headers before processing new or retired requests", async () => {
  for (const oldHeader of [undefined, "gemini"]) {
    for (const body of [ENVELOPE, { ...ENVELOPE, operation: "clarify" }]) {
      const headers = browserHeaders();
      if (oldHeader) headers.set("x-caseload-ai-provider", oldHeader);
      else headers.delete("x-caseload-ai-provider");
      const request = new Request(ROUTE, { method: "POST", headers, body: JSON.stringify(body) }) as unknown as NextRequest;
      const response = await POST(request);
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("AI_UNAVAILABLE");
      await expectNoStore(response);
    }
  }
  expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  expect(mocks.requestOpenAI).not.toHaveBeenCalled();
});
