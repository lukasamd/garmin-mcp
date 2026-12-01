import { Encoder, Profile } from "@garmin/fitsdk";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import worker from "../src";
import { handleAuthorize } from "../src/auth/authorize";
import { MAX_RESULT_CHARS } from "../src/mcp/result";
import { mockGarmin } from "./helpers";

const BASE = "https://garmin-mcp.example.com";
const REDIRECT = "https://client.example.com/callback";
let lastClientId = "";
let lastRefreshToken = "";

/**
 * An execution context as Cloudflare passes it once Access has signed the
 * owner in (`access.dev` in wrangler.jsonc only applies to `wrangler dev`).
 */
function contextWithAccess(ctx: ExecutionContext): ExecutionContext {
  const access = { aud: env.ACCESS_AUD, getIdentity: async () => ({ email: "owner@example.com" }) };
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "access") return access;
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function call(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  // Requests reaching a Worker carry incoming `cf` properties; these tests don't need any.
  const request = new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
  const response = await worker.fetch(request, env, contextWithAccess(ctx));
  await waitOnExecutionContext(ctx);
  return response;
}
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Run the whole OAuth flow (DCR, consent, PKCE token exchange) and return an access token. */
async function authorize(): Promise<string | Response> {
  const client = await (
    await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    })
  ).json<{ client_id: string }>();
  lastClientId = client.client_id;

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    scope: "garmin:read",
    resource: `${BASE}/mcp`,
  });

  const consent = await call(`/authorize?${query}`);
  const html = await consent.text();
  const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const cookie = consent.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");

  const approval = await call(`/authorize?${query}`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  if (approval.status !== 302) return approval;

  const code = new URL(approval.headers.get("location")!).searchParams.get("code")!;
  const token = await (
    await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    })
  ).json<{ access_token: string; refresh_token?: string }>();
  lastRefreshToken = token.refresh_token ?? "";
  return token.access_token;
}

let accessToken: string;
let rpcId = 0;

async function rpc<T = any>(method: string, params: object = {}): Promise<T> {
  const response = await call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return JSON.parse(json).result as T;
}

const callTool = (name: string, args: object = {}) =>
  rpc<{ content: Array<{ text: string }>; isError?: boolean }>("tools/call", { name, arguments: args });

describe("OAuth", () => {
  it("challenges unauthenticated MCP requests", async () => {
    const response = await call("/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("rejects invalid bearer tokens and forged consent handles", async () => {
    const badToken = await call("/mcp", { method: "POST", headers: { authorization: "Bearer invalid-token" }, body: "{}" });
    expect(badToken.status).toBe(401);
    const forged = await call("/authorize", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ handle: "fake", decision: "approve" }) });
    expect(forged.status).toBeGreaterThanOrEqual(400);
  });

  it("serves the consent page only to requests that passed this Access application", async () => {
    const request = new Request(`${BASE}/authorize?client_id=x`);
    const withAccess = (aud: string) =>
      ({ access: { aud, getIdentity: async () => ({ email: "owner@example.com" }) } }) as unknown as ExecutionContext;

    expect((await handleAuthorize(request, env, {} as ExecutionContext)).status).toBe(403);
    expect((await handleAuthorize(request, env, withAccess("another-app"))).status).toBe(403);
    expect((await handleAuthorize(request, { ...env, ACCESS_AUD: "" }, withAccess(""))).status).toBe(403);
  });

  it("returns 400 when POST /authorize receives an invalid Content-Type", async () => {
    const response = await call("/authorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(400);
  });
});

describe("MCP server", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;

  beforeAll(async () => {
    const token = await authorize();
    if (typeof token !== "string") throw new Error(`authorization failed: ${token.status}`);
    accessToken = token;
    await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  });

  afterEach(() => garmin?.restore());

  it("exposes read-only Garmin tools", async () => {
    const { tools } = await rpc<{
      tools: Array<{ name: string; title?: string; annotations?: { title?: string; readOnlyHint?: boolean } }>;
    }>("tools/list");
    expect(tools).toHaveLength(28);
    expect(
      tools.every(
        (tool) =>
          tool.name.startsWith("garmin_") &&
          typeof tool.title === "string" &&
          tool.title.length > 0 &&
          tool.annotations?.readOnlyHint === true &&
          typeof tool.annotations.title === "string" &&
          tool.annotations.title.length > 0,
      ),
    ).toBe(true);
  });

  it("exposes all four prompts", async () => {
    const { prompts } = await rpc<{ prompts: Array<{ name: string }> }>("prompts/list");
    expect(prompts.map((prompt) => prompt.name).sort()).toEqual([
      "activity_deep_dive",
      "fitness_trends",
      "readiness_check",
      "training_review",
    ]);
  });

  it("refreshes an authorized client and refuses refresh for another client", async () => {
    const original = await authorize();
    expect(typeof original).toBe("string");
    expect(lastRefreshToken).not.toBe("");
    const refresh = lastRefreshToken, client = lastClientId;
    const post = (clientId: string) => call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId, resource: `${BASE}/mcp` }) });
    expect((await post("wrong-client")).status).toBeGreaterThanOrEqual(400);
    const response = await post(client);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ access_token: expect.any(String) });
  });

  it("revokes an authorized client's refresh grant", async () => {
    const original = await authorize();
    expect(typeof original).toBe("string");
    const refresh = lastRefreshToken, client = lastClientId;
    const revoke = await call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token: refresh, token_type_hint: "refresh_token", client_id: client }) });
    expect(revoke.status).toBe(200);
    const after = await call("/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: client, resource: `${BASE}/mcp` }) });
    expect(after.status).toBeGreaterThanOrEqual(400);
  });

  it("requests VO2 max for the chosen dates and optional sport", async () => {
    garmin = mockGarmin(() => Response.json([{ calendarDate: "2026-11-01", vo2Max: 50 }]));
    const result = await callTool("garmin_get_vo2_max", { startDate: "2026-11-01", endDate: "2026-11-10", sport: "running" });
    const url = garmin.calls.find((call) => call.pathname.includes("/metrics/maxmet/"))!;
    expect(url.pathname).toBe("/metrics-service/metrics/maxmet/daily/2026-11-01/2026-11-10");
    expect(url.searchParams.get("sport")).toBe("running");
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([{ calendarDate: "2026-11-01", vo2Max: 50 }]);
  });

  it("splits long VO2 histories and aggregates by sport", async () => {
    garmin = mockGarmin((url) => Response.json([{ generic: { calendarDate: url.pathname.split('/').at(-2), vo2MaxValue: 50, sport: "running" } }]));
    const result = await callTool("garmin_get_vo2_max", { startDate: "2026-01-01", endDate: "2026-02-01", period: "month" });
    expect(garmin.calls.filter(url => url.pathname.includes('/metrics/maxmet/'))).toHaveLength(2);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([expect.objectContaining({ month: "2026-01", sport: "running", measurements: 2, vo2Max: 50 })]);
  });

  it("aggregates both nested and flat VO2 max records for period=month", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { generic: { calendarDate: "2026-01-05", vo2MaxValue: 50 } },
        { calendarDate: "2026-01-10", vo2MaxValue: 54 },
      ]),
    );
    const result = await callTool("garmin_get_vo2_max", { startDate: "2026-01-01", endDate: "2026-01-20", period: "month" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { month: "2026-01", measurements: 2, vo2Max: 52, vo2MaxMin: 50, vo2MaxMax: 54, sport: "generic" },
    ]);
  });

  it("marks grouped results partial when a later page fails and errors when page 1 fails", async () => {
    garmin = mockGarmin((url) => Number(url.searchParams.get("start")) === 0
      ? Response.json(Array.from({length: 100}, (_, i) => ({ activityId: i + 1, activityType: { typeKey: "running" }, startTimeLocal: "2026-01-01 08:00:00", distance: 1000, duration: 300 })))
      : new Response(null, { status: 500 }));
    const result = await callTool("garmin_search_activities", { groupBy: "month" });
    expect(result.content[0]!.text).toContain("INCOMPLETE");
    expect(JSON.parse(result.content.at(-1)!.text)[0]).toMatchObject({ count: 100 });

    garmin.restore();
    garmin = mockGarmin(() => new Response(null, { status: 500 }));
    const failed = await callTool("garmin_search_activities", { groupBy: "month" });
    expect(failed.isError).toBe(true);
  });

  it("requests Garmin's activity types", async () => {
    garmin = mockGarmin(() => Response.json([{ typeKey: "running" }]));
    const result = await callTool("garmin_get_activity_types");
    expect(garmin.calls.some((url) => url.pathname === "/activity-service/activity/activityTypes/simple")).toBe(true);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([{ typeKey: "running" }]);
  });

  it("splits long ranges into Garmin's per-request windows", async () => {
    garmin = mockGarmin((url) => {
      const [, , , , , from] = url.pathname.split("/");
      return Response.json([{ calendarDate: from, totalSteps: 1000, stepGoal: null }]);
    });
    const result = await callTool("garmin_get_steps", { startDate: "2026-01-01", endDate: "2026-02-15" });

    const stepCalls = garmin.calls.filter((url) => url.pathname.includes("/stats/steps/"));
    expect(stepCalls.map((url) => url.pathname)).toEqual([
      "/usersummary-service/stats/steps/daily/2026-01-01/2026-01-28",
      "/usersummary-service/stats/steps/daily/2026-01-29/2026-02-15",
    ]);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { calendarDate: "2026-01-01", totalSteps: 1000 },
      { calendarDate: "2026-01-29", totalSteps: 1000 },
    ]);
  });

  it("leaves sample arrays out unless asked", async () => {
    garmin = mockGarmin(() => Response.json({ restingHeartRate: 48, heartRateValues: [[0, 50]] }));
    const lean = await callTool("garmin_get_heart_rate", { date: "2026-11-01" });
    expect(JSON.parse(lean.content.at(-1)!.text)).toEqual({ restingHeartRate: 48 });

    const full = await callTool("garmin_get_heart_rate", { date: "2026-11-01", includeSamples: true });
    expect(JSON.parse(full.content.at(-1)!.text)).toHaveProperty("heartRateValues");
  });

  it("buckets heart rate into chunks and formats epoch-ms samples as local ISO strings", async () => {
    garmin = mockGarmin(() =>
      Response.json({
        restingHeartRate: 48,
        startTimestampGMT: "2026-01-14T23:00:00.0",
        startTimestampLocal: "2026-01-15T00:00:00.0",
        endTimestampGMT: "2026-01-15T23:00:00.0",
        heartRateValues: [
          [1768452660000, 50],
          [1768452720000, 61],
        ],
      }),
    );

    const chunked = await callTool("garmin_get_heart_rate", { date: "2026-01-15", chunks: 24 });
    const chunkedBody = JSON.parse(chunked.content.at(-1)!.text);
    expect(chunkedBody.intervals).toEqual([
      { start: "2026-01-15T05:00", end: "2026-01-15T06:00", min: 50, max: 61, avg: 55.5, samples: 2 },
    ]);
    expect(chunkedBody).not.toHaveProperty("heartRateValues");

    const sampled = await callTool("garmin_get_heart_rate", { date: "2026-01-15", includeSamples: true });
    const sampledBody = JSON.parse(sampled.content.at(-1)!.text);
    expect(sampledBody.heartRateValues).toEqual([
      ["2026-01-15T05:51", 50],
      ["2026-01-15T05:52", 61],
    ]);
  });

  it("strips activity coordinates by default and includes them when includeLocations=true", async () => {
    garmin = mockGarmin(() =>
      Response.json({
        activityId: 42,
        activityName: "Morning Run",
        startLatitude: 48.8584,
        startLongitude: 2.2945,
        endLatitude: 48.86,
        endLongitude: 2.3,
      }),
    );

    const stripped = await callTool("garmin_get_activity", { activityId: 42 });
    const strippedBody = JSON.parse(stripped.content.at(-1)!.text);
    expect(strippedBody).toEqual({ activityId: 42, activityName: "Morning Run" });

    const withLocations = await callTool("garmin_get_activity", { activityId: 42, includeLocations: true });
    const withLocationsBody = JSON.parse(withLocations.content.at(-1)!.text);
    expect(withLocationsBody).toEqual({
      activityId: 42,
      activityName: "Morning Run",
      startLatitude: 48.8584,
      startLongitude: 2.2945,
      endLatitude: 48.86,
      endLongitude: 2.3,
    });
  });

  it("maps search filters to Garmin's query parameters", async () => {
    garmin = mockGarmin(() => Response.json([{ activityId: 1, ownerFullName: "Me", distance: 5000 }]));
    const result = await callTool("garmin_search_activities", {
      activityType: "running",
      favoritesOnly: true,
      boundingBox: { north: 43, south: 42, east: -8, west: -9 },
      limit: 1,
    });

    const url = garmin.calls.find((call) => call.pathname.includes("/activities/search/"))!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      activityType: "running",
      favorite: "1",
      upperLatitude: "43",
      leftLongitude: "-9",
      excludeChildren: "true",
      limit: "1",
    });
    expect(result.content[0]!.text).toContain("start=1");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([{ activityId: 1, distance: 5000 }]);
  });

  it("reports weights in kilograms although Garmin sends grams", async () => {
    garmin = mockGarmin(() =>
      Response.json([{ calendarDate: "2026-01-15", weight: 70500, muscleMass: 55000, bodyFat: 21, metabolicAge: 1199163188000 }]),
    );
    const result = await callTool("garmin_get_weigh_ins", { startDate: "2026-01-01", endDate: "2026-01-31" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { calendarDate: "2026-01-15", weight: 70.5, muscleMass: 55, bodyFat: 21 },
    ]);
  });

  it("pages through every match to total activities", async () => {
    // 150 runs of 5 km in January: two pages of up to 100.
    garmin = mockGarmin((url) => {
      const start = Number(url.searchParams.get("start"));
      const count = Math.max(0, Math.min(100, 150 - start));
      return Response.json(
        Array.from({ length: count }, (_, index) => ({
          activityId: start + index,
          startTimeLocal: "2026-01-15 08:00:00",
          activityType: { typeKey: "running" },
          distance: 5000,
          duration: 1500,
        })),
      );
    });
    const result = await callTool("garmin_search_activities", { startDate: "2026-01-01", groupBy: "month" });
    expect(garmin.calls.filter((url) => url.pathname.includes("/search/")).map((url) => url.searchParams.get("start"))).toEqual(["0", "100"]);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      expect.objectContaining({ month: "2026-01", sport: "running", count: 150, distanceKm: 750 }),
      expect.objectContaining({ month: "2026-01", sport: "all", count: 150 }),
    ]);
    expect(result.content[0]!.text).toContain("150 activities in total: 750 km");
  });

  it("averages weigh-ins per month with min and max", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { calendarDate: "2026-02-20", weight: 75000, samplePk: 2 },
        { calendarDate: "2026-02-01", weight: 77000, samplePk: 1 },
      ]),
    );
    const result = await callTool("garmin_get_weigh_ins", { startDate: "2026-02-01", endDate: "2026-02-28", period: "month" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { month: "2026-02", weighIns: 2, weight: 76, weightMin: 75, weightMax: 77 },
    ]);
  });

  it("labels Body Battery levels with local times", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        {
          date: "2026-01-15",
          startTimestampGMT: "2026-01-14T23:00:00.0",
          startTimestampLocal: "2026-01-15T00:00:00.0",
          endTimestampGMT: "2026-01-15T23:00:00.0",
          bodyBatteryValuesArray: [[1768452660000, 50], [1768457340000, null]],
          bodyBatteryValueDescriptorDTOList: [{ bodyBatteryValueDescriptorKey: "timestamp" }],
        },
      ]),
    );
    const result = await callTool("garmin_get_body_battery", { startDate: "2026-01-15", endDate: "2026-01-15", chunks: 24 });
    const [report] = JSON.parse(result.content.at(-1)!.text);
    expect(report.intervals).toEqual([{ start: "2026-01-15T05:00", end: "2026-01-15T06:00", min: 50, max: 50 }]);
    expect(report).not.toHaveProperty("bodyBatteryValuesArray");
  });

  it("falls back to Body Battery levels when dayEnd <= dayStart", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        {
          date: "2026-01-15",
          startTimestampGMT: "2026-01-15T00:00:00.0",
          startTimestampLocal: "2026-01-15T00:00:00.0",
          endTimestampGMT: "2026-01-15T00:00:00.0",
          bodyBatteryValuesArray: [[1768435200000, 65]],
        },
      ]),
    );
    const result = await callTool("garmin_get_body_battery", { startDate: "2026-01-15", endDate: "2026-01-15", chunks: 24 });
    expect(result.isError).not.toBe(true);
    const [report] = JSON.parse(result.content.at(-1)!.text);
    expect(report.levels).toEqual([{ timeLocal: "2026-01-15T00:00", level: 65 }]);
    expect(report).not.toHaveProperty("intervals");
  });

  it("aggregates HRV history per month with nights and lastNightAvg extremes", async () => {
    garmin = mockGarmin(() =>
      Response.json({
        hrvSummaries: [
          { calendarDate: "2026-01-10", lastNightAvg: 50, weeklyAvg: 52 },
          { calendarDate: "2026-01-20", lastNightAvg: 60, weeklyAvg: 54 },
        ],
      }),
    );
    const result = await callTool("garmin_get_hrv_history", { startDate: "2026-01-01", endDate: "2026-01-31", period: "month" });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { month: "2026-01", nights: 2, lastNightAvg: 55, lastNightAvgMin: 50, lastNightAvgMax: 60, weeklyAvg: 53 },
    ]);
  });

  it("returns Garmin errors as tool errors", async () => {
    garmin = mockGarmin(() => new Response(null, { status: 404 }));
    const result = await callTool("garmin_get_activity", { activityId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/nothing at this address/);
  });

  it("rejects ranges that run backwards", async () => {
    const result = await callTool("garmin_get_sleep_history", { startDate: "2026-02-01", endDate: "2026-01-01" });
    expect(result.isError).toBe(true);
  });
});

describe("activity files", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;
  afterEach(() => garmin?.restore());

  /** A small FIT activity: one-second records at a fixed test location, one lap, one session. */
  function fitActivity(totalSeconds = 600): Uint8Array {
    const start = new Date("2026-11-01T08:00:00Z");
    const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
    const semicircles = (degrees: number) => Math.round(degrees * (2 ** 31 / 180));
    const mesgNum = Profile.MesgNum as Record<"FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY", number>;
    const encoder = new Encoder();
    // Generic so each message literal keeps its own fields; onMesg() is typed with the base Mesg.
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    for (let second = 0; second < totalSeconds; second++) {
      write(mesgNum.RECORD, {
        timestamp: at(second),
        heartRate: 140,
        distance: second * 3,
        positionLat: semicircles(48.8584),
        positionLong: semicircles(2.2945),
      });
    }
    const totals = { startTime: start, totalElapsedTime: totalSeconds, totalTimerTime: totalSeconds, totalDistance: totalSeconds * 3 };
    write(mesgNum.LAP, { timestamp: at(totalSeconds), ...totals });
    write(mesgNum.SESSION, { timestamp: at(totalSeconds), sport: "running", avgHeartRate: 140, ...totals });
    write(mesgNum.ACTIVITY, { timestamp: at(totalSeconds), numSessions: 1, totalTimerTime: totalSeconds });
    return encoder.close();
  }

  it("unzips and decodes the FIT file, downsampling the timeline", async () => {
    const archive = zipSync({ "123_ACTIVITY.fit": fitActivity() });
    garmin = mockGarmin(() => new Response(archive, { headers: { "content-type": "application/x-zip-compressed" } }));

    const result = await callTool("garmin_get_activity_fit", { activityId: 123, includeRecords: true, includeLocations: true, maxRecords: 50 });
    const decoded = JSON.parse(result.content.at(-1)!.text);

    expect(decoded.fileName).toBe("123_ACTIVITY.fit");
    expect(decoded.sessions[0]).toMatchObject({ sport: "running", totalDistance: 1800, avgHeartRate: 140 });
    expect(decoded.laps).toHaveLength(1);
    expect(decoded.recordCount).toBe(600);
    // 3 m/s for 600 s: one full kilometre and an 800 m remainder, at 5:33/km.
    expect(decoded.distanceSplits).toEqual([
      { split: 1, distanceMeters: 1000, seconds: 333, pacePerKm: "5:33", avgHeartRate: 140 },
      { split: 2, distanceMeters: 797, seconds: 266, pacePerKm: "5:33", avgHeartRate: 140 },
    ]);
    const { columns, rows } = decoded.records;
    expect(columns).toEqual(["elapsedSeconds", "distance", "heartRate", "lat", "lon"]);
    expect(rows).toHaveLength(50);
    expect(rows.at(-1)[0]).toBe(599);
    expect(rows[0][columns.indexOf("lat")]).toBeCloseTo(48.8584, 4);
    expect(rows[0][columns.indexOf("lon")]).toBeCloseTo(2.2945, 4);
  });

  it("explains archives without FIT data", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "activity.gpx": new TextEncoder().encode("<gpx/>") })));
    const result = await callTool("garmin_get_activity_fit", { activityId: 124 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no FIT data/);
  });

  it("omits GPS by default and returns a selected time window", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "test.fit": fitActivity() })));
    const result = await callTool("garmin_get_activity_fit", { activityId: 125, includeRecords: true, startSeconds: 100, endSeconds: 110 });
    const decoded = JSON.parse(result.content.at(-1)!.text);
    expect(decoded.records.columns).not.toContain("lat");
    expect(decoded.sampling).toMatchObject({ windowRecords: 11, startSeconds: 100, endSeconds: 110 });
    expect(decoded.records.rows[0][0]).toBe(100);
  });

  it("returns the timeline when startSeconds/endSeconds are set without includeRecords", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "window.fit": fitActivity() })));
    const result = await callTool("garmin_get_activity_fit", { activityId: 128, startSeconds: 100, endSeconds: 110 });
    const decoded = JSON.parse(result.content.at(-1)!.text);
    expect(decoded.records.rows).toHaveLength(11);
    expect(decoded.records.rows[0][0]).toBe(100);
    expect(decoded.sampling).toMatchObject({ windowRecords: 11, startSeconds: 100, endSeconds: 110 });
  });

  it("caps recordBuckets at 40 and stays within MAX_RESULT_CHARS for maxRecords=500 on 1000 records", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "long.fit": fitActivity(1000) })));
    const result = await callTool("garmin_get_activity_fit", { activityId: 127, includeRecords: true, maxRecords: 500 });
    expect(result.isError).not.toBe(true);
    const body = result.content.at(-1)!.text;
    expect(body.length).toBeLessThanOrEqual(MAX_RESULT_CHARS);
    const decoded = JSON.parse(body);
    expect(decoded.records.rows).toHaveLength(500);
    expect(decoded.recordBuckets.length).toBeLessThanOrEqual(40);
  });

  it("reuses FIT_ARCHIVE_CACHE across window calls for the same activityId", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "cached.fit": fitActivity() })));
    const first = await callTool("garmin_get_activity_fit", { activityId: 126, startSeconds: 0, endSeconds: 10 });
    const second = await callTool("garmin_get_activity_fit", { activityId: 126, startSeconds: 100, endSeconds: 110 });
    expect(JSON.parse(first.content.at(-1)!.text).records.rows[0][0]).toBe(0);
    expect(JSON.parse(second.content.at(-1)!.text).records.rows[0][0]).toBe(100);
    expect(garmin.calls.filter((url) => url.pathname === "/download-service/files/activity/126")).toHaveLength(1);
  });
});
