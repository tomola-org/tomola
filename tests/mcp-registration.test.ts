import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "~/lib/auth/auth.server";
import type { Db } from "~/lib/db/client.server";
import { oauthClient, oauthConsent } from "~/lib/db/schema";
import { DCR_JWKS_DISCOVERY_ID } from "~/lib/mcp/cimd.server";
import { action } from "~/routes/api.auth";
import { addMember, createTestDb } from "./helpers/db";

const baseURL = "https://forum.example.org";
const redirectURI = "https://client.example.org/callback";
const now = new Date("2026-06-04T10:10:00Z");
const registration = { client_name: "Registration fixture", redirect_uris: [redirectURI], token_endpoint_auth_method: "none" };
const globals = globalThis as { __tomolaDb?: Promise<Db>; __tomolaAuth?: Promise<ReturnType<typeof createAuth>> };
let saved: typeof globals;
let db: Db;

beforeEach(async () => {
  db = await createTestDb();
  saved = { __tomolaDb: globals.__tomolaDb, __tomolaAuth: globals.__tomolaAuth };
  globals.__tomolaDb = Promise.resolve(db);
  globals.__tomolaAuth = Promise.resolve(createAuth(db, { baseURL, secret: "registration-fixture-0123456789abcdef0123456789", sendMagicLink: async () => {} }));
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
