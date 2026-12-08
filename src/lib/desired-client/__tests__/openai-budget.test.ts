import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestOpenAI } from "@/lib/ai/openai";
import { bestCaseModel, bestCaseOpenAIAvailable, requestBestCaseOpenAI } from "../openai-budget";

const { evalRedis } = vi.hoisted(() => ({ evalRedis: vi.fn() }));
vi.mock("@upstash/redis", () => ({ Redis: class { eval = evalRedis; } }));
vi.mock("@/lib/ai/openai", async original => ({
  ...await original<typeof import("@/lib/ai/openai")>(), requestOpenAI: vi.fn(),
}));

const request = { model: bestCaseModel, input: "Synthetic matter pattern", maxOutputTokens: 4096 };
const usage = { text: "Test", inputTokens: 100, outputTokens: 23 };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-11T12:00:00Z"));
  vi.stubEnv("VERCEL_ENV", "production");
  vi.stubEnv("CASELOAD_OPENAI_API_KEY", "test-openai-key");
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://redis.example");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-redis-token");
  evalRedis.mockReset().mockResolvedValue(1);
  vi.mocked(requestOpenAI).mockReset().mockResolvedValue(usage);
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

describe("Best Case Profile OpenAI credit", () => {
  it.each(["2026-12-07T23:00:00Z", "2026-12-11T12:00:00Z"])("uses the dedicated credit ledger on %s", async date => {
    vi.setSystemTime(new Date(date));
    vi.stubEnv("CASELOAD_PUBLIC_TOOLS_PILOT_USD", undefined);
    expect(bestCaseOpenAIAvailable()).toBe(true);

    await expect(requestBestCaseOpenAI(request)).resolves.toBe(usage);

    const [, reserveKeys, [expiry, budget, hold, id]] = evalRedis.mock.calls[0];
    expect(reserveKeys).toEqual(["caseload:openai:best-case:grant-ending-2027-08-31"]);
    expect([expiry, budget, hold]).toEqual([Date.UTC(2027, 7, 31) / 1000, 3_000_000, 926_096]);
    expect(evalRedis.mock.calls[1].slice(1)).toEqual([reserveKeys, [id, 123]]);
    expect(requestOpenAI).toHaveBeenCalledWith({ ...request, serviceTier: "default" });
  });

  it("keeps the hold when the provider outcome is unknown and fails closed when Redis denies the next reserve", async () => {
    vi.mocked(requestOpenAI).mockRejectedValueOnce(new Error("provider unreachable"));
    await expect(requestBestCaseOpenAI(request)).rejects.toThrow("provider unreachable");
    expect(evalRedis).toHaveBeenCalledTimes(1);

    evalRedis.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error("redis unreachable"));
    await expect(requestBestCaseOpenAI(request)).rejects.toThrow("OpenAI credit unavailable");
    await expect(requestBestCaseOpenAI(request)).rejects.toThrow("OpenAI credit unavailable");
    expect(requestOpenAI).toHaveBeenCalledTimes(1);
  });

  it("refuses missing configuration, oversized requests, and calls after credit expiry", async () => {
    await expect(requestBestCaseOpenAI({ ...request, maxOutputTokens: 4097 })).rejects.toThrow("OpenAI credit unavailable");
    await expect(requestBestCaseOpenAI({ ...request, model: "unsupported" })).rejects.toThrow("OpenAI credit unavailable");

    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    expect(bestCaseOpenAIAvailable()).toBe(false);
    await expect(requestBestCaseOpenAI(request)).rejects.toThrow("OpenAI credit unavailable");

    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "test-redis-token");
    vi.setSystemTime(new Date("2027-08-31T00:00:00Z"));
    expect(bestCaseOpenAIAvailable()).toBe(false);
    await expect(requestBestCaseOpenAI(request)).rejects.toThrow("OpenAI credit unavailable");
    expect(evalRedis).not.toHaveBeenCalled();
    expect(requestOpenAI).not.toHaveBeenCalled();
  });
});
