import "server-only";
import { randomUUID } from "node:crypto";
import { Redis } from "@upstash/redis";
import { hasOpenAIKey, requestOpenAI } from "@/lib/ai/openai";

export const bestCaseModel = "gpt-6-luna";

const creditEndsAt = Date.UTC(2027, 7, 31) / 1000;
// This tool has its own capped allowance backed by verified OpenAI credits.
const budgetMicros = 3_000_000;
const ledgerKey = "caseload:openai:best-case:grant-ending-2027-08-31";
// Match the shared Luna policy's conservative cost and context ceilings.
const maxInputTokens = 922_000;
const maxOutputTokens = 4096;
const guarded = () => process.env.VERCEL_ENV === "production" || process.env.CASELOAD_OPENAI_PILOT_BUDGET === "true";

const reserveScript = `
if tonumber(redis.call('TIME')[1]) >= tonumber(ARGV[1]) then return 0 end
local used = tonumber(redis.call('HGET', KEYS[1], 'used') or 0)
if used + tonumber(ARGV[3]) > tonumber(ARGV[2]) then return 0 end
redis.call('HINCRBY', KEYS[1], 'used', ARGV[3])
redis.call('HSET', KEYS[1], ARGV[4], ARGV[3])
redis.call('EXPIREAT', KEYS[1], ARGV[1])
return 1`;

const settleScript = `
local reserved = tonumber(redis.call('HGET', KEYS[1], ARGV[1]) or 0)
if reserved == 0 then return end
local used = redis.call('HINCRBY', KEYS[1], 'used', math.min(reserved, tonumber(ARGV[2])) - reserved)
redis.call('HDEL', KEYS[1], ARGV[1])
return used`;

export function bestCaseOpenAIAvailable(): boolean {
  if (!hasOpenAIKey()) return false;
  if (!guarded()) return true;
  return Date.now() / 1000 < creditEndsAt && Boolean(process.env.UPSTASH_REDIS_REST_URL?.trim() && process.env.UPSTASH_REDIS_REST_TOKEN?.trim());
}

export class BestCaseCreditUnavailable extends Error {
  readonly status = 503;
  constructor() { super("Best Case Profile OpenAI credit unavailable"); }
}

export const requestBestCaseOpenAI: typeof requestOpenAI = async request => {
  if (!guarded()) return requestOpenAI(request);
  const url = process.env.UPSTASH_REDIS_REST_URL?.trim();
  const token = process.env.UPSTASH_REDIS_REST_TOKEN?.trim();
  if (!url || !token || !bestCaseOpenAIAvailable() || request.model !== bestCaseModel ||
      !Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 || request.maxOutputTokens > maxOutputTokens) {
    throw new BestCaseCreditUnavailable();
  }
  const redis = new Redis({ url, token, retry: false, enableAutoPipelining: false, signal: () => AbortSignal.timeout(1800) });
  const id = randomUUID();
  const holdMicros = maxInputTokens + request.maxOutputTokens;
  const reserved = await redis.eval(reserveScript, [ledgerKey], [creditEndsAt, budgetMicros, holdMicros, id]).catch(() => 0);
  if (reserved !== 1 || Date.now() / 1000 >= creditEndsAt) throw new BestCaseCreditUnavailable();
  // Keep the hold when the provider outcome or token counts are unknown.
  const result = await requestOpenAI({ ...request, serviceTier: "default" });
  const { inputTokens, outputTokens } = result;
  if (Number.isSafeInteger(inputTokens) && inputTokens > 0 && inputTokens <= maxInputTokens &&
      Number.isSafeInteger(outputTokens) && outputTokens > 0 && outputTokens <= request.maxOutputTokens) {
    try {
      const usedMicros = await redis.eval(settleScript, [ledgerKey], [id, inputTokens + outputTokens]);
      if (typeof usedMicros === "number" && Number.isSafeInteger(usedMicros) && usedMicros >= 0) {
        console.info(JSON.stringify({ event: "[desired-client] OpenAI credit settled", usedMicros }));
      }
    } catch {
      console.warn("[desired-client] OpenAI credit settlement unconfirmed");
    }
  }
  return result;
};
