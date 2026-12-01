import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { GarminApiError, GarminClient } from "../src/garmin/client";
import { GARMIN, fakeJwt } from "./helpers";

function clientWith(handler: (url: URL, init?: RequestInit) => Response) {
  const calls: Array<{ url: URL; init?: RequestInit }> = [];
  const client = new GarminClient({
    // A fresh key per client keeps the token caches of different tests apart.
    apiKey: `key-${crypto.randomUUID()}`,
    region: "global",
    kv: env.OAUTH_KV,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      calls.push({ url, init });
      return handler(url, init);
    }) as typeof fetch,
  });
  return { client, calls };
}

const isTokenRequest = (url: URL) => url.pathname.endsWith("/personal-api-key/token");

describe("GarminClient", () => {
  it("exchanges the key once and reuses the token", async () => {
    const { client, calls } = clientWith((url) =>
      isTokenRequest(url) ? new Response(fakeJwt()) : Response.json({ ok: true }),
    );
    await client.getJson("/userprofile-service/userprofile/settings");
    await client.getJson("/userprofile-service/userprofile/settings");

    const tokenCalls = calls.filter(({ url }) => isTokenRequest(url));
    expect(tokenCalls).toHaveLength(1);
    const tokenHeaders = new Headers(tokenCalls[0]!.init?.headers);
    expect(tokenHeaders.get("Authorization")).toMatch(/^ApiKey key-/);
    // Garmin answers 406 to `Accept: application/json` on the token endpoint.
    expect(tokenHeaders.get("Accept")).toBe("*/*");
    expect(new Headers(calls[1]!.init?.headers).get("Authorization")).toMatch(/^Bearer /);
    expect(calls[1]!.url.origin).toBe(GARMIN);
  });

  it("shares token refresh between concurrent calls in one isolate", async () => {
    const { client, calls } = clientWith((url) => isTokenRequest(url) ? new Response(fakeJwt()) : Response.json({ ok: true }));
    await Promise.all([client.getJson("/a"), client.getJson("/b"), client.getJson("/c")]);
    expect(calls.filter(({ url }) => isTokenRequest(url))).toHaveLength(1);
  });

  it("does not expose upstream error bodies or send a token to another origin", async () => {
    const { client } = clientWith((url) => isTokenRequest(url) ? new Response(fakeJwt()) : new Response("sensitive-response", { status: 500 }));
    await expect(client.getJson("/a")).rejects.not.toThrow(/sensitive-response/);
    await expect(client.getJson("https://example.com/steal")).rejects.toThrow(/Invalid Garmin endpoint/);
  });

  it("constructs requests in Workers with manual redirects and does not follow them", async () => {
    const { client, calls } = clientWith((url, init) => {
      const request = new Request(url, init);
      expect(request.redirect).toBe("manual");
      return isTokenRequest(url) ? new Response(fakeJwt()) : Response.redirect("https://example.com/steal", 302);
    });
    await expect(client.getJson("/a")).rejects.toThrow(/HTTP 302/);
    expect(calls.every(({ url }) => url.origin === GARMIN)).toBe(true);
  });

  it("renews a revoked token once and retries", async () => {
    let dataCalls = 0;
    const { client, calls } = clientWith((url) => {
      if (isTokenRequest(url)) return new Response(fakeJwt());
      dataCalls += 1;
      return dataCalls === 1 ? new Response(null, { status: 401 }) : Response.json([1]);
    });
    expect(await client.getJson("/sleep-service/sleep/dailySleep")).toEqual([1]);
    expect(calls.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
  });

  it("encodes repeated query parameters and skips undefined ones", async () => {
    const { client, calls } = clientWith((url) => (isTokenRequest(url) ? new Response(fakeJwt()) : Response.json([])));
    await client.getJson("/activitylist-service/activities/search/activities", {
      requiredField: ["avgPower", "avgHr"],
      search: undefined,
      limit: 5,
    });
    const url = calls.at(-1)!.url;
    expect(url.searchParams.getAll("requiredField")).toEqual(["avgPower", "avgHr"]);
    expect(url.searchParams.has("search")).toBe(false);
    expect(url.searchParams.get("limit")).toBe("5");
  });

  it("returns null for 204 No Content", async () => {
    const { client } = clientWith((url) =>
      isTokenRequest(url) ? new Response(fakeJwt()) : new Response(null, { status: 204 }),
    );
    expect(await client.getJson("/hrv-service/hrv/2026-11-01")).toBeNull();
  });

  it("explains a rejected API key", async () => {
    const { client } = clientWith(() => new Response("expired", { status: 401 }));
    const failure = client.getJson("/userprofile-service/userprofile/settings");
    await expect(failure).rejects.toBeInstanceOf(GarminApiError);
    await expect(failure).rejects.toThrow(/Personal API key/);
  });

  it("maps rate limiting to an actionable message", async () => {
    const { client } = clientWith((url) =>
      isTokenRequest(url) ? new Response(fakeJwt()) : new Response("slow down", { status: 429 }),
    );
    await expect(client.getJson("/usersummary-service/usersummary/daily")).rejects.toThrow(/rate limiting/);
  });

  it("uses the China endpoint for the cn region", () => {
    const client = new GarminClient({ apiKey: "k", region: "cn", kv: env.OAUTH_KV });
    expect(client.baseUrl).toBe("https://personal.connectapi.garmin.cn");
  });

  it("retries once on 429 or 503 when Retry-After is 0, and does not retry when Retry-After is 5", async () => {
    for (const status of [429, 503] as const) {
      let dataCalls = 0;
      const { client } = clientWith((url) => {
        if (isTokenRequest(url)) return new Response(fakeJwt());
        dataCalls += 1;
        return dataCalls === 1
          ? new Response("busy", { status, headers: { "retry-after": "0" } })
          : Response.json({ ok: true });
      });
      expect(await client.getJson("/a")).toEqual({ ok: true });
      expect(dataCalls).toBe(2);

      let longRetryDataCalls = 0;
      const longRetry = clientWith((url) => {
        if (isTokenRequest(url)) return new Response(fakeJwt());
        longRetryDataCalls += 1;
        return new Response("busy", { status, headers: { "retry-after": "5" } });
      });
      await expect(longRetry.client.getJson("/a")).rejects.toMatchObject({ name: "GarminApiError", status });
      expect(longRetryDataCalls).toBe(1);
    }
  });

  it("retries transient 503 on token exchange when Retry-After is 0", async () => {
    let tokenCalls = 0;
    const { client, calls } = clientWith((url) => {
      if (isTokenRequest(url)) {
        tokenCalls += 1;
        return tokenCalls === 1
          ? new Response("unavailable", { status: 503, headers: { "retry-after": "0" } })
          : new Response(fakeJwt());
      }
      return Response.json({ ok: true });
    });
    expect(await client.getJson("/a")).toEqual({ ok: true });
    expect(calls.filter(({ url }) => isTokenRequest(url))).toHaveLength(2);
  });

  it("throws GarminApiError 502 on non-JSON 200 body and malformed token JSON", async () => {
    const htmlClient = clientWith((url) =>
      isTokenRequest(url) ? new Response(fakeJwt()) : new Response("<html>maintenance</html>", { status: 200 }),
    );
    await expect(htmlClient.client.getJson("/a")).rejects.toMatchObject({ name: "GarminApiError", status: 502 });

    const badTokenClient = clientWith(() => new Response("{bad", { status: 200 }));
    await expect(badTokenClient.client.getJson("/a")).rejects.toMatchObject({ name: "GarminApiError", status: 502 });
  });

  it("rejects getBytes responses exceeding 12 MiB by Content-Length or streamed size", async () => {
    const limit = 12 * 1024 * 1024;
    const declared = clientWith((url) => {
      if (isTokenRequest(url)) return new Response(fakeJwt());
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(1));
          controller.close();
        },
      });
      return new Response(body, { status: 200, headers: { "content-length": String(limit + 1) } });
    });
    await expect(declared.client.getBytes("/download-service/files/activity/1")).rejects.toMatchObject({
      name: "GarminApiError",
      status: 413,
    });

    const streamed = clientWith((url) => {
      if (isTokenRequest(url)) return new Response(fakeJwt());
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent < 12) {
            sent += 1;
            controller.enqueue(chunk);
          } else if (sent === 12) {
            sent += 1;
            controller.enqueue(new Uint8Array([1]));
          } else {
            controller.close();
          }
        },
      });
      return new Response(body, { status: 200 });
    });
    await expect(streamed.client.getBytes("/download-service/files/activity/2")).rejects.toMatchObject({
      name: "GarminApiError",
      status: 413,
    });
  });

  it("evicts the stale in-memory token on 401 even if renewal fails transiently", async () => {
    // Expiry 630s sits inside the 600s freshness margin (<60s KV TTL), so only memoryTokens caches it.
    const revoked = fakeJwt(630);
    const fresh = fakeJwt();
    let tokenCalls = 0;
    let dataCalls = 0;
    const authHeaders: Array<string | null> = [];

    const { client } = clientWith((url, init) => {
      if (isTokenRequest(url)) {
        tokenCalls += 1;
        if (tokenCalls === 1) return new Response(revoked);
        if (tokenCalls === 2) return new Response(null, { status: 500 });
        return new Response(fresh);
      }
      dataCalls += 1;
      authHeaders.push(new Headers(init?.headers).get("Authorization"));
      return dataCalls === 1 ? new Response(null, { status: 401 }) : Response.json({ ok: true });
    });

    await expect(client.getJson("/a")).rejects.toMatchObject({ name: "GarminApiError", status: 500 });
    expect(await client.getJson("/a")).toEqual({ ok: true });
    expect(tokenCalls).toBe(3);
    expect(authHeaders).toEqual([`Bearer ${revoked}`, `Bearer ${fresh}`]);
  });
});
