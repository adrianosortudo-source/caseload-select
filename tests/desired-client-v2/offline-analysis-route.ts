import { build } from "esbuild";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import type { NextRequest } from "next/server";

/** Test-only loopback HTTP server: actual route + analysis service, stubbed SDK
 * and rate-limit store. No live provider, Redis or database capability is loaded. */
export async function startOfflineAnalysisRoute(providerOutput: unknown, outputDir: string, appOrigin = "http://localhost:3301") {
 const appUrl = new URL("/api/tools/desired-client-matter/analyze", appOrigin);
 const bundlePath = path.join(outputDir, "offline-analysis-route.cjs");
 await build({
  stdin: {
   contents: 'export { GET, POST } from "./src/app/api/tools/desired-client-matter/analyze/route"; export { offlineProviderCalls, offlineProviderSchema } from "@/lib/ai/openai";',
   resolveDir: process.cwd(), loader: "ts",
  },
  outfile: bundlePath, bundle: true, platform: "node", format: "cjs", external: ["next/server"], logLevel: "silent",
  plugins: [{ name: "offline-boundaries", setup(builder) {
   builder.onResolve({ filter: new RegExp("^(?:@/lib/ai/openai|@/lib/rate-limit|server-only)$") }, args => ({ path: args.path, namespace: "offline" }));
   builder.onLoad({ filter: /.*/, namespace: "offline" }, args => ({ loader: "js", contents:
    args.path === "server-only" ? "" : args.path === "@/lib/ai/openai" ?
     `let calls = 0, schema;
       export const getProvider = () => "openai";
       export const hasOpenAIKey = () => true;
       export const offlineProviderCalls = () => calls;
       export const offlineProviderSchema = () => schema;
       export async function requestOpenAI(request) {
         calls++;
         schema = request.format?.schema;
         return { text: JSON.stringify(${JSON.stringify(providerOutput)}), inputTokens: 1, outputTokens: 1 };
       }` :
     'let used=0; export const checkRateLimit=async()=>({ok:true,active:true,remaining:19,reset:Date.now()+60000,limit:20}); export const ipFromRequest=()=>"127.0.0.1"; export const rateLimitHeaders=()=>({}); export const releaseDesiredClientProviderRun=async()=>{}; export const reserveDesiredClientProviderCall=async(input)=>{if(input.expectedCallsUsed!==used)return {status:"sequence_conflict",callsUsed:used};if(used>=input.limit)return {status:"exhausted",callsUsed:used};return {status:"reserved",callsUsed:++used};};',
   }));
  } }],
 });
 const env = {
  DESIRED_CLIENT_AI_ENABLED: "true",
  DESIRED_CLIENT_PROVIDER: "openai",
  DESIRED_CLIENT_OPENAI_PERCENT: "100",
  CASELOAD_OPENAI_PILOT_BUDGET: "false",
  UPSTASH_REDIS_REST_URL: "http://127.0.0.1:1",
  UPSTASH_REDIS_REST_TOKEN: "offline-stub",
  VERCEL_ENV: "preview",
 };
 const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
 Object.assign(process.env, env);
 const route = createRequire(path.join(process.cwd(), "package.json"))(bundlePath) as {
  GET: (request: Request) => Promise<Response>;
  POST: (request: NextRequest) => Promise<Response>;
  offlineProviderCalls: () => number;
  offlineProviderSchema: () => unknown;
 };
 const server = createServer(async (incoming, outgoing) => {
  try {
   const chunks: Buffer[] = [];
   for await (const chunk of incoming) chunks.push(Buffer.from(chunk));
   const headers = new Headers();
   for (const [key, value] of Object.entries(incoming.headers)) if (value) headers.set(key, Array.isArray(value) ? value.join(",") : value);
   const response = incoming.method === "GET"
    ? await route.GET(new Request(appUrl, { headers }))
    : await route.POST(new Request(appUrl, { method: "POST", headers, body: Buffer.concat(chunks).toString() }) as NextRequest);
   outgoing.writeHead(response.status, Object.fromEntries(response.headers));
   outgoing.end(await response.text());
  } catch {
   outgoing.writeHead(500); outgoing.end("Offline route harness failed");
  }
 });
 await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
 const address = server.address();
 if (!address || typeof address === "string") throw new Error("Offline route address missing");
 return {
  url: "http://127.0.0.1:" + address.port + "/api/tools/desired-client-matter/analyze",
  providerCalls: route.offlineProviderCalls,
  providerSchema: route.offlineProviderSchema,
  close: async () => {
   await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
   for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  },
 };
}
