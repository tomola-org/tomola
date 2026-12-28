import { request, type OutgoingHttpHeaders } from "node:http";
import type { RequestHandler } from "express";
import { normalizeIp } from "../app/lib/http/client-ip.server.ts";
import { workerDisabledByEnv } from "./background.ts";

const logins = { web: "tomola_runtime", worker: "tomola_worker", reviewer: "tomola_reviewer", cleaner: "tomola_cleaner" };
type Runtime = { kind: "combined" | "reviewer" | "worker" | "cleaner" } | { kind: "web"; reviewer: URL };

// A process has exactly one database login. The deployment entrypoint also
// checks the connected session user, installed grants and activation state.
export function runtimeProcess(env: Record<string, string | undefined>): Runtime {
  const kind = env.TOMOLA_PROCESS;
  if (!kind && !env.TOMOLA_REVIEW_EVIDENCE && !env.TOMOLA_REVIEW_URL) return { kind: "combined" };
  if (env.TOMOLA_REVIEW_EVIDENCE !== "isolated" || (kind !== "web" && kind !== "worker" && kind !== "reviewer" && kind !== "cleaner")) {
    throw new Error("Set TOMOLA_PROCESS and TOMOLA_REVIEW_EVIDENCE=isolated together");
  }
  const db = URL.parse(env.DATABASE_URL ?? "");
  if (!db || !["postgres:", "postgresql:"].includes(db.protocol) || db.username !== logins[kind] ||
      db.searchParams.has("user") || db.searchParams.has("options") || Object.entries(env).some(([key, value]) =>
        key !== "DATABASE_URL" && value && (/^postgres(ql)?:\/\//i.test(value.trim()) ||
          /^(?:PG(?:PASSWORD|PASSFILE|USER|SERVICE|SERVICEFILE|OPTIONS)|.*(?:PG|POSTGRES|DB|DATABASE)_.*(?:PASSWORD|URL|DSN))$/.test(key)))) {
    throw new Error("Expected only the database login for this process");
  }
  if (kind === "web") {
    // The upstream receives the browser session. Never derive it from a
    // request or accept arbitrary destinations, URL credentials or redirects.
    if (!/^http:\/\/reviewer(?:-blue|-green)?:3000$/.test(env.TOMOLA_REVIEW_URL ?? "")) {
      throw new Error("TOMOLA_REVIEW_URL must name the internal reviewer");
    }
    return { kind, reviewer: new URL(env.TOMOLA_REVIEW_URL!) };
  }
  if (env.TOMOLA_REVIEW_URL) throw new Error("Only the web process forwards review requests");
  if (kind === "reviewer") {
    if (env.TRUSTED_PROXY_HOPS !== "1") throw new Error("The reviewer requires one trusted proxy hop");
  } else if (workerDisabledByEnv(env)) throw new Error("A dedicated background process must run its worker");
  return { kind };
}

function reviewRoute(method: string, url: string) {
  const path = url.split("?", 1)[0];
  const read = method === "GET" || method === "HEAD";
  if (/^\/mod\/appeals(?:\.data)?\/?$/.test(path)) return read || method === "POST";
  return read && /^\/[tc]\/[1-9]\d*\/history(?:\/(?:current|[1-9]\d*))?(?:\.data)?\/?$/.test(path);
}

const forwarded = ["accept", "accept-language", "content-length", "content-type", "cookie", "origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "user-agent"];
const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

// Install after the health endpoints. Only the signed browser cookie crosses
// the boundary as proof of identity. The reviewer runs the normal request
// middleware, session, origin, permission and rate limit checks itself.
export function routeRuntime(runtime: Runtime): RequestHandler {
  return (req, res, next) => {
    if (runtime.kind === "combined") return next();
    const review = reviewRoute(req.method, req.originalUrl);
    if (runtime.kind !== "web") {
      if (runtime.kind === "reviewer" && review) return next();
      res.status(404).end();
      return;
    }
    if (!review) return next();
    const headers: OutgoingHttpHeaders = {};
    for (const name of forwarded) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    // Reuse the public proxy trust boundary. In particular, a chain that
    // is shorter than the configured number of hops is not trustworthy.
    const hops = req.app.get("trust proxy");
    const chain = req.get("x-forwarded-for")?.split(",").map(value => value.trim()).filter(Boolean) ?? [];
    const address = typeof hops === "number" && hops > 0 ? chain.at(-hops) : undefined;
    headers["x-forwarded-for"] = address && normalizeIp(address) ? address : req.socket.remoteAddress;
    headers.host = req.host;
    headers["x-forwarded-proto"] = req.protocol;
    const upstream = request(runtime.reviewer, { path: req.originalUrl, method: req.method, headers }, reply => {
      if (res.destroyed || res.writableEnded) return reply.destroy();
      res.statusCode = reply.statusCode ?? 502;
      for (const [name, value] of Object.entries(reply.headers)) {
        if (value !== undefined && !hopHeaders.has(name)) res.setHeader(name, value);
      }
      reply.on("error", () => res.destroy());
      reply.pipe(res);
    });
    upstream.setTimeout(30_000, () => upstream.destroy());
    upstream.on("error", () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else res.status(503).set("Cache-Control", "no-store").end();
    });
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  };
}
