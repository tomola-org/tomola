import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { expect, it } from "vitest";
import { routeRuntime, runtimeProcess } from "../server/runtime";
import { bodyLimit } from "../server/body-limit";

const split = { TOMOLA_REVIEW_EVIDENCE: "isolated", TRUSTED_PROXY_HOPS: "1" };
const web = {
  ...split, TOMOLA_PROCESS: "web", TOMOLA_REVIEW_URL: "http://reviewer-blue:3000",
  DATABASE_URL: "postgres://tomola_runtime@db/tomola",
};

it("accepts legacy startup and requires a single matching database login after separation", () => {
  expect(runtimeProcess({})).toEqual({ kind: "combined" });
  expect(runtimeProcess(web).kind).toBe("web");
  for (const kind of ["reviewer", "worker", "cleaner"]) {
    const role = { ...split, TOMOLA_PROCESS: kind, DATABASE_URL: `postgres://tomola_${kind}@db/tomola` };
    expect(runtimeProcess(role).kind).toBe(kind);
    expect(() => runtimeProcess({ ...role, DATABASE_URL: web.DATABASE_URL })).toThrow();
    expect(() => runtimeProcess({ ...role, TOMOLA_REVIEW_URL: web.TOMOLA_REVIEW_URL })).toThrow();
    expect(() => runtimeProcess({ ...role, WORKER_ENABLED: "false", TRUSTED_PROXY_HOPS: "0" })).toThrow();
  }
  for (const mismatch of [
    { TOMOLA_PROCESS: "combined" }, { TOMOLA_REVIEW_EVIDENCE: "" }, { TOMOLA_REVIEW_URL: "" },
    { TOMOLA_REVIEW_URL: "http://reviewer-blue:3000@untrusted.invalid" },
    { DATABASE_URL: "postgres://tomola_owner@db/tomola" }, { DATABASE_URL: web.DATABASE_URL + "?user=tomola_reviewer" },
    { MIGRATION_DATABASE_URL: "postgres://tomola_migrator@db/tomola" }, { POSTGRES_PASSWORD: "unused" },
  ]) expect(() => runtimeProcess({ ...web, ...mismatch })).toThrow();
});

async function listen(app: express.Express) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  return { url, close: async () => { if (server.listening) await new Promise<void>(done => server.close(() => done())); } };
}

it("forwards only review screens and preserves session, origin, forms and response cookies", async () => {
  const reviewer = express();
  reviewer.set("trust proxy", 1);
  reviewer.use(routeRuntime({ kind: "reviewer" }));
  reviewer.use(express.urlencoded({ extended: false }));
  reviewer.use((req, res) => {
    res.setHeader("Set-Cookie", ["one=1; HttpOnly", "two=2; HttpOnly"]);
    res.set("Cache-Control", "private, no-store").status(201).json({
      url: req.originalUrl, method: req.method, ip: req.ip, protocol: req.protocol, host: req.host,
      cookie: req.headers.cookie, origin: req.headers.origin, actor: req.headers["x-actor"], body: req.body,
    });
  });
  const service = await listen(reviewer);
  const app = express();
  app.use(bodyLimit(120));
  app.use(routeRuntime({ kind: "web", reviewer: service.url }));
  app.use((_req, res) => { res.send("web"); });
  const publicApp = await listen(app);
  try {
    for (const path of ["/", "/mod/chat/report/1", "/t/7/history.md", "/c/8/history/9.txt", "/mod/%61ppeals", "/mod/appeals/more"]) {
      expect((await fetch(new URL(path, service.url))).status).toBe(404);
      expect(await (await fetch(new URL(path, publicApp.url))).text()).toBe("web");
    }
    for (const path of ["/mod/appeals", "/mod/appeals.data", "/t/7/history", "/c/8/history/9.data", "/c/8/history/current"]) {
      expect((await fetch(new URL(path, publicApp.url))).status).toBe(201);
    }
    const history = "/t/7/history/8";
    expect((await fetch(new URL(history, service.url), { method: "POST" })).status).toBe(404);
    expect(await (await fetch(new URL(history, publicApp.url), { method: "POST" })).text()).toBe("web");
    const path = "/mod/appeals.data?_routes=routes%2Fmod-appeals";
    const response = await fetch(new URL(path, publicApp.url), {
      method: "POST", body: new URLSearchParams({ intent: "uphold" }),
      headers: { cookie: "signed=browser", origin: publicApp.url.origin, "x-actor": "operator",
        "x-forwarded-for": "192.0.2.1", "x-forwarded-proto": "https", "x-forwarded-host": "untrusted.invalid" },
    });
    expect(await response.json()).toEqual({
      url: path, method: "POST", ip: "127.0.0.1", protocol: "http", host: publicApp.url.host,
      cookie: "signed=browser", origin: publicApp.url.origin, body: { intent: "uphold" },
    });
    expect(response.headers.getSetCookie()).toEqual(["one=1; HttpOnly", "two=2; HttpOnly"]);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await fetch(new URL(path, publicApp.url), { method: "POST", body: "x".repeat(121) })).status).toBe(413);
    app.set("trust proxy", 2);
    const forwarded = (chain: string) => fetch(new URL(path, publicApp.url), {
      headers: { "x-forwarded-for": chain, "x-forwarded-host": "forum.example.org", "x-forwarded-proto": "https" },
    }).then(r => r.json());
    expect(await forwarded("192.0.2.1, 192.0.2.2, 192.0.2.3")).toMatchObject({ ip: "192.0.2.2", host: "forum.example.org", protocol: "https" });
    expect(await forwarded("192.0.2.1")).toMatchObject({ ip: "127.0.0.1" });
    await service.close();
    expect((await fetch(new URL(path, publicApp.url))).status).toBe(503);
  } finally { await publicApp.close(); await service.close(); }
});

it.each(["worker", "cleaner"] as const)("denies all application routes in %s", async kind => {
  const app = express();
  app.get("/readyz", (_req, res) => { res.send("ready"); });
  app.use(routeRuntime({ kind }));
  app.use((_req, res) => { res.send("application"); });
  const background = await listen(app);
  try {
    expect(await (await fetch(new URL("/readyz", background.url))).text()).toBe("ready");
    for (const path of ["/", "/mod/appeals", "/t/7/history", "/api/auth"]) {
      expect((await fetch(new URL(path, background.url))).status).toBe(404);
    }
  } finally { await background.close(); }
});
