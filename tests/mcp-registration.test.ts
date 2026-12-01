import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "~/lib/auth/auth.server";
import type { Db } from "~/lib/db/client.server";
import { oauthClient, oauthConsent, rateLimits } from "~/lib/db/schema";
import { DCR_JWKS_DISCOVERY_ID } from "~/lib/mcp/cimd.server";
import { action, loader } from "~/routes/api.auth";
import { addMember, createTestDb } from "./helpers/db";

const baseURL = "https://forum.example.org";
const redirectURI = "https://client.example.org/callback";
const now = new Date("2026-06-04T10:10:00Z");
const registration = { client_name: "Registration fixture", redirect_uris: [redirectURI], token_endpoint_auth_method: "none" };
const authOptions = { baseURL, secret: "registration-fixture-0123456789abcdef0123456789", sendMagicLink: async () => {} };
const globals = globalThis as { __tomolaDb?: Promise<Db>; __tomolaAuth?: Promise<ReturnType<typeof createAuth>> };
let saved: typeof globals;
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  saved = { __tomolaDb: globals.__tomolaDb, __tomolaAuth: globals.__tomolaAuth };
  globals.__tomolaDb = Promise.resolve(db);
  globals.__tomolaAuth = Promise.resolve(createAuth(db, authOptions));
  vi.stubEnv("BETTER_AUTH_URL", baseURL);
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
  vi.setSystemTime(now);
});

afterEach(() => {
  Object.assign(globals, saved);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function register(metadata: object = {}, ip = "192.0.2.12") {
  return action({ request: new Request(`${baseURL}/api/auth/oauth2/register`, {
    method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip },
    body: JSON.stringify({ ...registration, ...metadata }),
  }) } as never);
}

const storedClient = (id: string, createdAt = now) => ({ id, clientId: id, redirectUris: [redirectURI], createdAt });

describe("OAuth client registration", () => {
  it("allows 20 registrations per address per hour", async () => {
    for (let i = 0; i < 20; i++) expect((await register()).status).toBe(201);
    vi.setSystemTime(new Date("2026-06-04T10:25:00Z"));
    const limited = await register();
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("Retry-After")).toBe("2100");
    expect((await register({}, "192.0.2.13")).status).toBe(201);
    vi.setSystemTime(new Date("2026-06-04T11:00:00Z"));
    expect((await register()).status).toBe(201);
  });

  it("counts recent clients without a consent across addresses", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await addMember(db, "member", "member");
    const cutoff = new Date("2026-06-03T10:10:00Z");
    await db.insert(oauthClient).values([
      ...Array.from({ length: 199 }, (_, i) => storedClient(`fixture-${i}`)),
      storedClient("at-cutoff", cutoff),
      storedClient("before-cutoff", new Date(cutoff.getTime() - 1)),
      storedClient("with-consent"),
    ]);
    await db.insert(oauthConsent).values({ id: "fixture-consent", clientId: "with-consent", userId: "member", scopes: ["read"], createdAt: now, updatedAt: now });
    const responses = await Promise.all([register(), register({}, "192.0.2.13")]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 429]);
    const limited = responses.find(response => response.status === 429)!;
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("Retry-After")).toBe("3600");
    expect(warn.mock.calls).toEqual([["[http] OAuth client registration rate limited (limit=200)"]]);
    expect(await db.$count(oauthClient)).toBe(203);
    vi.setSystemTime(new Date(now.getTime() + 1));
    expect((await register()).status).toBe(201);
  });

  it("counts remote-JWKS registrations and excludes metadata-document clients", async () => {
    await db.insert(oauthClient).values([
      ...Array.from({ length: 199 }, (_, i) => storedClient(`fixture-${i}`)),
      { ...storedClient("remote-jwks"), clientDiscoveryId: DCR_JWKS_DISCOVERY_ID },
      { ...storedClient("https://client.example.org/metadata.json"), clientDiscoveryId: "cimd" },
    ]);
    expect((await register()).status).toBe(201);
    expect((await register()).status).toBe(429);
  });

  it("rejects a registration body over 16 KiB", async () => {
    const padding = "x".repeat(16 * 1024 - Buffer.byteLength(JSON.stringify({ ...registration, padding: "" })));
    expect((await register({ padding })).status).toBe(201);
    const oversized = await register({ padding: `${padding}x` });
    expect(oversized.status).toBe(413);
    expect(await oversized.json()).toEqual({ error: "request_too_large" });
  });

  it("bounds text, URI length and redirect count", async () => {
    const uri = `https://client.example.org/${"x".repeat(2000 - "https://client.example.org/".length)}`;
    const redirects = Array.from({ length: 10 }, (_, i) => `${redirectURI}/${i}`);
    expect((await register({ client_name: "名".repeat(200), client_uri: uri, redirect_uris: redirects })).status).toBe(201);
    for (const metadata of [{ client_name: "名".repeat(201) }, { client_uri: `${uri}x` }]) {
      const response = await register(metadata);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: "invalid_client_metadata" });
    }
    const response = await register({ redirect_uris: [...redirects, redirectURI] });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_redirect_uri" });
    expect(await db.$count(oauthClient)).toBe(1);
  });
});

describe("OAuth metadata-document client registration", () => {
  it.each(["token", "revoke"])("returns a retryable response when the metadata-document quota is exhausted (%s)", async (endpoint) => {
    const ip = "192.0.2.12";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metadataFetch = vi.fn(async () => new Response(null, { status: 404 }));
    globals.__tomolaAuth = Promise.resolve(createAuth(db, { ...authOptions, metadataFetch }));
    await db.insert(rateLimits).values({ key: `oauth:cimd:ip:${ip}`, count: 20,
      windowStart: new Date("2026-06-04T10:00:00Z"), expiresAt: new Date("2026-06-04T11:00:00Z") });
    const request = (address: string) => action({ request: new Request(`${baseURL}/api/auth/oauth2/${endpoint}`, {
      method: "POST", headers: { "x-forwarded-for": address },
      body: new URLSearchParams({ client_id: "https://client.example.org/unavailable.json",
        ...(endpoint === "token" ? { grant_type: "refresh_token", refresh_token: "fixture" } : { token: "fixture" }) }),
    }) } as never);

    const limited = await request(ip);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "temporarily_unavailable" });
    expect(limited.headers.get("Retry-After")).toBe("3000");
    expect(metadataFetch).not.toHaveBeenCalled();
    expect(await db.$count(oauthClient)).toBe(0);
    expect(warn.mock.calls).toEqual([["[http] OAuth new metadata-document client rate limited (limit=20)"]]);

    expect((await request("192.0.2.13")).status).not.toBe(429);
    expect(metadataFetch).toHaveBeenCalledOnce();
    expect(await db.select({ key: rateLimits.key, count: rateLimits.count }).from(rateLimits)).toContainEqual({
      key: "oauth:cimd:ip:192.0.2.13", count: 1,
    });
  });

  it("shares the new-client quota before and after sign-in and refreshes known clients", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const metadataFetch = vi.fn(async (input: RequestInfo | URL) => Response.json({
      ...registration, client_id: String(input), grant_types: ["authorization_code"], response_types: ["code"], scope: "read",
    }, { headers: { "cache-control": "no-store" } }));
    let mailToken = "";
    const auth = createAuth(db, { ...authOptions, metadataFetch, sendMagicLink: async ({ token }) => { mailToken = token; } });
    globals.__tomolaAuth = Promise.resolve(auth);
    await addMember(db, "member", "member");
    await auth.api.signInMagicLink({ body: { email: "member@example.com" }, headers: new Headers() });
    const signIn = await auth.api.magicLinkVerify({ query: { token: mailToken }, headers: new Headers(), asResponse: true });
    const cookie = signIn.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
    const clientId = (id: number) => `https://client.example.org/client-${id}.json`;
    const authorize = (id: number, sessionCookie?: string, ip = "192.0.2.12", responseType = "code") => {
      const query = new URLSearchParams({ client_id: clientId(id), redirect_uri: redirectURI, response_type: responseType, scope: "read",
        code_challenge_method: "S256", code_challenge: createHash("sha256").update("a".repeat(64)).digest("base64url") });
      return loader({ request: new Request(`${baseURL}/api/auth/oauth2/authorize?${query}`, {
        headers: { accept: "text/html", ...(ip ? { "x-forwarded-for": ip } : {}), ...(sessionCookie ? { cookie: sessionCookie } : {}) },
      }) } as never);
    };
    const destination = (response: Response) => new URL(response.headers.get("location")!, baseURL).pathname;

    expect(destination(await authorize(1, cookie))).toBe("/mcp/consent");
    for (let id = 2; id <= 20; id++) expect(destination(await authorize(id))).toBe("/mcp/login");
    expect(await db.$count(oauthClient)).toBe(20);
    expect(metadataFetch).toHaveBeenCalledTimes(20);
    const limited = await authorize(21);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expect(limited.headers.get("Retry-After")).toBe("3000");
    expect(warn.mock.calls).toEqual([["[http] OAuth new metadata-document client rate limited (limit=20)"]]);
    expect(await db.$count(oauthClient)).toBe(20);
    expect(metadataFetch).toHaveBeenCalledTimes(20);

    expect(destination(await authorize(2))).toBe("/mcp/login");
    expect(metadataFetch).toHaveBeenCalledTimes(21);
    expect((await authorize(21, cookie)).status).toBe(429);
    expect((await authorize(21, undefined, "192.0.2.12", "")).status).toBe(429);
    expect(await db.$count(oauthClient)).toBe(20);
    expect(metadataFetch).toHaveBeenCalledTimes(21);
    expect(destination(await authorize(22, undefined, "192.0.2.13"))).toBe("/mcp/login");
    expect(destination(await authorize(23, undefined, ""))).toBe("/mcp/login");
    expect(await db.$count(oauthClient)).toBe(22);
  });
});
