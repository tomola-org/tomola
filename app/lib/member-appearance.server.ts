import { getSessionCookie } from "better-auth/cookies";
import { getSessionProfile, getSessionUser } from "~/lib/auth/session.server";

export async function pageAppearance(request: Request) {
  // Guests need no session lookup. Members reuse the profile read by locale
  // negotiation and route gates, including when a locale cookie takes priority.
  if (!getSessionCookie(request) || !await getSessionUser(request)) return { guest: true, colorScheme: null };
  return { guest: false, colorScheme: (await getSessionProfile(request))?.colorScheme ?? null };
}
