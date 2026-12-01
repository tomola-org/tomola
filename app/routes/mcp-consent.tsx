import { withMarkdownRead } from "~/lib/markdown-budget.server";
import { Field, FieldLabel } from "~/components/ui/field";
import { Checkbox } from "~/components/ui/checkbox";
import { Button } from "~/components/ui/button";
import { data, Form, redirect, redirectDocument } from "react-router";
import { authMetadataSources, bindAuthToDatabase, getAuth } from "~/lib/auth/auth.server";
import { eq } from "drizzle-orm";
import { oauthClient } from "~/lib/db/schema";
import { requireMember, getSessionUser, getCredentialSessionFresh } from "~/lib/auth/session.server";
import { getDb, type Tx } from "~/lib/db/client.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { getWriter } from "~/lib/members.server";
import { authorizationRedirect, consentRequestValid, loadConsentRequest } from "~/lib/mcp/consent.server";
import { AUTHORIZE_PATH, scopeWithOfflineAccess } from "~/lib/mcp/authorization-scopes.server";
import { AuthorizationExpired } from "~/components/mcp-expired";
import { m } from "~/paraglide/messages.js";
import { GuestHeader } from "~/components/guest-header";
import type { Route } from "./+types/mcp-consent";
import { reauthenticationUrl, withCredentialSession } from "~/lib/auth/credential-session.server";
import { MetadataFetchBusy, withPreparedMetadata } from "~/lib/mcp/cimd.server";
import { MetadataClientRateLimited, withMetadataClientAdmission } from "~/lib/mcp/registration-limits.server";
export const headers = () => ({ "Cache-Control": "private, no-store" });
export function meta() { return [{ title: m.mcp_connect_title() }]; }
async function loaderImplementation({ request }: Route.LoaderArgs) {
  const query = new URL(request.url).searchParams.toString();
  const auth = await getAuth();
  const signedIn = Boolean(await getSessionUser(request));
  // A request that no longer verifies is the usual end of a slow connection, not a bad one: say so, and say that the login stands.
  if (!(await consentRequestValid(auth, query))) return { expired: true as const, signedIn };
  const consent = await loadConsentRequest(await getDb(), auth, query);
  if (!signedIn) throw redirect(`/mcp/login?${query}`);
  const { db, profile } = await requireMember(request);
  // A login older than 24 hours is checked before the allow button, not after it: the person confirms their address first and then allows once (the address is filled in).
  if (!(await getCredentialSessionFresh(request))) throw redirect(reauthenticationUrl(`/mcp/consent?${query}`));
  const params = new URLSearchParams(consent.query);
  const scope = await scopeWithOfflineAccess(db, params);
  if (scope !== undefined) {
    // The provider verified the entire query. Start a fresh authorization without its signature and continuation fields.
    for (const name of ["sig", "exp", "ba_iat", "ba_param", "ba_pl"]) params.delete(name);
    params.set("scope", scope);
    // A document load: the authorization endpoint is not a route that a client-side navigation can fetch data from.
    throw redirectDocument(`${AUTHORIZE_PATH}?${params}`, { status: 303, headers: { "Cache-Control": "private, no-store" } });
  }
  return { ...consent, who: `@${profile.handle}` };
}
export async function action({ request }: Route.ActionArgs) {
  assertSameOrigin(request);
  const { db, user } = await requireMember(request);
  const auth = await getAuth();
  const form = await request.formData();
  const signed = String(form.get("oauth_query") ?? "");
  if (!(await consentRequestValid(auth, signed))) return { expired: true as const, signedIn: true };
  const consent = await loadConsentRequest(db, auth, signed);
  const accept = form.get("accept") === "yes";
  let scope = form.getAll("scope").map(String);
  // Keeping the connection (a refresh token) is not a choice: without it the connection ends after 15 minutes. It is given whenever it was asked for.
  if (accept && consent.scopes.includes("offline_access") && !scope.includes("offline_access")) scope = [...scope, "offline_access"];
  if (scope.some((item) => !consent.scopes.includes(item))) throw data("Invalid scope", { status: 400 });
  // Keeping the connection alone is not a permission: read, draft or media must be chosen.
  if (accept && scope.every((item) => item === "offline_access")) throw data("Select a permission", { status: 400 });
  if (accept && scope.some(item => item === "draft" || item === "media") && !(await getWriter(db, user.id)).ok) throw data("Writing permission unavailable", { status: 403 });
  const body = { accept, ...(accept ? { scope: scope.join(" ") } : {}), oauth_query: consent.query };
  try {
    const result = await withPreparedMetadata(authMetadataSources(auth), request.signal, (metadataSources, requirePrepared) => {
      const submit = async (tx: Tx, transactional: typeof auth) => {
        await tx.select({ id: oauthClient.id }).from(oauthClient).where(eq(oauthClient.clientId, consent.clientId)).for("no key update");
        try {
          return await withMetadataClientAdmission(() => transactional.api.oauth2Consent({ request, headers: request.headers, body }));
        } finally {
          requirePrepared();
        }
      };
      return accept
        ? withCredentialSession(db, user.id, request, `/mcp/consent?${consent.query}`, submit, metadataSources)
        : db.transaction(tx => submit(tx, bindAuthToDatabase(auth, tx, metadataSources)));
    });
    const next = await authorizationRedirect(result);
    if (!next) throw data("Authorization failed", { status: 400 });
    throw redirect(next);
  } catch (error) {
    if (error instanceof MetadataClientRateLimited) return data({ error: error.oauthError }, { status: error.statusCode, headers: error.headers });
    if (!(error instanceof MetadataFetchBusy)) throw error;
    return data({ error: "temporarily_unavailable" as const }, { status: 429 });
  }
}
export default function McpConsent({ loaderData, actionData }: Route.ComponentProps) {
  if ("expired" in loaderData) return <AuthorizationExpired signedIn={loaderData.signedIn === true} />;
  if (actionData && "expired" in actionData) return <AuthorizationExpired signedIn={actionData.signedIn === true} />;
  const keeps = loaderData.scopes.includes("offline_access");
  const hasPermissions = loaderData.scopes.some(scope => scope !== "offline_access");
  return <><GuestHeader /><main className="space-y-4"><h1 className="text-2xl font-bold">{m.mcp_connect_title()}</h1><p>{m.mcp_consent_intro({ who: loaderData.who, client: loaderData.name })}</p>
    <Form method="post" className="space-y-3"><input type="hidden" name="oauth_query" value={loaderData.query} />
      {loaderData.scopes.filter((scope) => scope !== "offline_access").map((scope) => <div key={scope}><Field orientation="horizontal" className="min-w-0 w-auto"><FieldLabel className="flex items-center gap-2 "><Checkbox name="scope" value={scope} defaultChecked />{scope === "media" ? m.media_upload_permission() : scope === "read" ? m.mcp_scope_read() : m.mcp_scope_draft()}</FieldLabel></Field>{scope === "media" && <p className="ui-help text-muted-foreground">{m.media_upload_help()}</p>}</div>)}
      {hasPermissions && keeps && <><input type="hidden" name="scope" value="offline_access" /><p>{m.mcp_scope_offline({ settings: m.settings_connections_link() })}</p></>}
      {!hasPermissions && <p role="alert">{m.mcp_no_permissions()}</p>}
      {actionData && "error" in actionData && <p role="alert">{m.error_unavailable()}</p>}
      <div className="mt-4 flex flex-wrap gap-3">{hasPermissions && <Button name="accept" value="yes" type="submit">{m.mcp_allow()}</Button>}<Button variant="outline" name="accept" value="no" type="submit">{m.mcp_deny()}</Button></div>
      {hasPermissions && <p className="ui-help text-muted-foreground">{m.mcp_after_allow()}</p>}
    </Form>
    <p className="ui-help text-muted-foreground">{m.mcp_wait_note()}</p>
    <p>{m.mcp_disclosure()}</p><p>{m.mcp_private_records()}</p>
    <details className="ui-help"><summary className="cursor-pointer ui-meta">{m.mcp_details_summary()}</summary>
      <div className="mt-2 space-y-2"><p>{m.mcp_client_warning()}</p>
        <dl><dt>{m.mcp_client_identity()}</dt><dd className="break-all">{loaderData.clientId}</dd><dt>{m.mcp_client_website()}</dt><dd>{loaderData.uri ?? (loaderData.registration === "dcr" ? m.mcp_no_website() : m.mcp_no_website_declared())}</dd>
          <dt>{m.mcp_redirect_origin()}</dt><dd className="break-all">{loaderData.redirectOrigin}</dd><dt>{m.mcp_registration()}</dt><dd>{loaderData.registration === "cimd" ? m.mcp_registration_cimd() : m.mcp_registration_dcr()}</dd></dl>
      </div>
    </details>
    <Form method="post" action="/logout" className="ui-help text-muted-foreground"><input type="hidden" name="next" value={`/mcp/login?${loaderData.query}`} /><p>{m.mcp_switch_account({ who: loaderData.who })} <Button type="submit" variant="link" className="h-auto p-0 align-baseline">{m.mcp_switch_account_button()}</Button></p></Form>
  </main></>;
}

// Native POSTs revalidate loaders inside the original write middleware.
export function loader(...args: Parameters<typeof loaderImplementation>) {
  return withMarkdownRead(() => loaderImplementation(...args));
}
