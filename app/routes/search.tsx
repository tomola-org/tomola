import { resolveSearchVillage } from "~/lib/search.server";
import { PendingText } from "~/components/pending-text";
import { Badge } from "~/components/ui/badge";
import { Tooltip, TooltipTrigger, TooltipContent } from "~/components/ui/tooltip";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { data, Form, Link, type ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/search";
import { TranslationLabel } from "~/components/translation-label";
import { ListMeta } from "~/components/list-meta";
import { LocalTime } from "~/components/local-time";
import { PageHeader } from "~/components/page-header";
import { AuthorLink } from "~/components/author-link";
import { getReader } from "~/lib/auth/session.server";
import { displayLangFor, langCarry, screenReadLangsFor, villageReaderFor } from "~/lib/display-lang.server";
import { setCarriedLang } from "~/lib/reading-lang";
import { languageLabel } from "~/lib/language-label";
import { combinedHits, parseLiteralCursor, screenSearch, type CombinedHit } from "~/lib/combined-search.server";
import { hitIpLimit, hitMemberLimit, rateLimitHeaders } from "~/lib/rate-limit.server";
import { checkQuery, MAX_QUERY_LENGTH } from "~/lib/search";
import { searchMembers } from "~/lib/member-search.server";
import { parseVillageCursor, searchVillages } from "~/lib/village-search.server";
import { localizeVillages } from "~/lib/village-translations.server";
import { villageNameTitle, type WithVillageTranslation } from "~/lib/village-translation-view";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { villageName, villagePath } from "~/lib/village-name";
import { m } from "~/paraglide/messages.js";

const PAGE_HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };

export function headers({ loaderHeaders }: Route.HeadersArgs) {
  const out = new Headers(PAGE_HEADERS);
  for (const name of ["Retry-After", "X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset"]) {
    const value = loaderHeaders.get(name);
    if (value !== null) out.set(name, value);
  }
  return out;
}

// Unrelated actions should neither spend a search allowance nor repeat a paid embedding.
export function shouldRevalidate({ currentUrl, nextUrl, formAction, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  if (formAction === "/search") return defaultShouldRevalidate;
  const same = currentUrl.pathname === nextUrl.pathname &&
    ["q", "lang", "rl", "village", "after", "villageAfter"].every(key => currentUrl.searchParams.get(key) === nextUrl.searchParams.get(key));
  return same ? false : defaultShouldRevalidate;
}

export function meta({}: Route.MetaArgs) {
  return [{ title: m.search_title() }, { name: "robots", content: "noindex" }];
}

type SearchState = {
  state: "start" | "results" | "too_long" | "invalid" | "rate_limited";
  q: string;
  hits: CombinedHit[];
  members: Awaited<ReturnType<typeof searchMembers>>;
  villages: Array<Awaited<ReturnType<typeof searchVillages>>["rows"][number] & WithVillageTranslation>;
  villageNext?: string;
  villageOnly?: boolean;
  literalOnly: boolean;
  lang: string;
  carryLang: string | null;
  reader: boolean;
  next: string | null;
  paginated: boolean;
  villageScope?: "unavailable" | { value: string; name: string; title?: string; lang?: string };
  retryMinutes: number;
};
type SearchContext = Pick<SearchState, "lang" | "carryLang" | "reader">;
const view = (state: SearchState["state"], q: string, extra: SearchContext & Partial<SearchState>): SearchState => ({
  state, q, hits: [], members: [], villages: [], literalOnly: false, next: null, paginated: false, retryMinutes: 0, ...extra,
});

export async function loader({ request }: Route.LoaderArgs) {
  const { user, db, profile } = await getReader(request);
  const params = new URL(request.url).searchParams;
  const rawVillage = params.get("village");
  const villageScope = rawVillage?.trim() || null;
  const context = { lang: displayLangFor(request, profile), carryLang: langCarry(request), reader: !user };
  const resolveScope = async () => {
    if (!villageScope) return { context, villageId: undefined };
    const village = await resolveSearchVillage(db, villageScope, { member: !!user, reader: villageReaderFor(request, profile) });
    return {
      context: { ...context, villageScope: village ? { value: villageScope, ...village.label } : "unavailable" as const },
      villageId: village?.id,
    };
  };
  const raw = params.get("q") ?? "";
  if (raw.trim() === "") return view("start", "", (await resolveScope()).context);
  const checked = checkQuery(raw);
  if (!checked.ok) {
    if (checked.error === "too_long") {
      // Return only the allowed prefix to the input field.
      return data(view("too_long", [...raw].slice(0, MAX_QUERY_LENGTH).join(""), context), { status: 400 });
    }
    return data(view("invalid", "", context), { status: 400 });
  }
  const cursor = params.get("after");
  const after = cursor === null ? null : parseLiteralCursor(cursor);
  if (cursor !== null && !after) throw data("Invalid cursor", { status: 400, headers: PAGE_HEADERS });
  const villageToken = params.get("villageAfter");
  const villageAfter = villageToken === null ? null : parseVillageCursor(villageToken);
  if (villageToken !== null && (!villageAfter || after || villageScope !== null)) {
    throw data("Invalid cursor", { status: 400, headers: PAGE_HEADERS });
  }
  const rate = user ? await hitMemberLimit(db, "search", user.id) : await hitIpLimit(db, request, "public-search");
  if (rate && !rate.allowed) {
    return data(view("rate_limited", checked.query, { ...context, retryMinutes: Math.max(1, Math.ceil(rate.retryAfterSeconds / 60)) }), {
      status: 429,
      headers: rateLimitHeaders(rate),
    });
  }
  const { villageId, context: resolved } = await resolveScope();
  if (villageScope && !villageId) return view("results", checked.query, resolved);
  const directory = villageScope === null && !after;
  const page = directory && villagesEnabled() ? await searchVillages(db, checked.query, context.lang, villageAfter) : null;
  const villages = page ? await localizeVillages(db, page.rows, villageReaderFor(request, profile)) : [];
  const query = new URLSearchParams({ q: checked.query });
  setCarriedLang(query, context.carryLang);
  const villageNext = page?.next ? `/search?${query}&villageAfter=${encodeURIComponent(page.next)}` : undefined;
  if (villageAfter) return view("results", checked.query, { ...context, villages, villageNext, villageOnly: true });
  const opts = { ...(villageId ? { villageId } : {}), readLangs: screenReadLangsFor(request, profile), displayLang: context.lang, carryLang: context.carryLang };
  const result = await screenSearch(db, checked.query, opts, !!user, after);
  const hits = await combinedHits(db, checked.query, result, opts);
  const members = directory && user ? await searchMembers(db, checked.query) : [];
  let next = null;
  if (result.next) {
    query.set("after", result.next);
    if (villageScope !== null) query.set("village", villageScope);
    next = `/search?${query}`;
  }
  return view("results", checked.query, { ...resolved, hits, members, villages, villageNext, literalOnly: result.literalOnly, next, paginated: !!(after || next) });
}

export default function Search({ loaderData }: Route.ComponentProps) {
  const { state, q, hits, members, villages, retryMinutes, literalOnly, lang, carryLang, reader, next, paginated } = loaderData;
  const firstHits = next ? hits.filter(hit => hit.matchKind === "literal") : hits;
  const remainingHits = next ? hits.filter(hit => hit.matchKind === "semantic") : [];
  const language = new URLSearchParams();
  setCarriedLang(language, carryLang);
  const scope = loaderData.villageScope;
  const wholeSite = new URLSearchParams(language);
  if (q) wholeSite.set("q", q);
  const [before, after] = m.search_in_village({ name: "\u0000" }).split("\u0000");
  return (
    <main className="space-y-4">
      <PageHeader title={m.search_title()} purpose={reader ? m.search_public_purpose() : m.search_purpose()} />
      <Form method="get" action="/search" role="search" className="flex gap-2">
        {scope && scope !== "unavailable" && <input type="hidden" name="village" value={scope.value} />}
        {[...language].map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
        <Input
          type="search"
          name="q"
          defaultValue={q}
          maxLength={MAX_QUERY_LENGTH}
          required
          aria-label={m.nav_search_label()}
          className="w-full"
        />
        <Button variant="default" type="submit" className="shrink-0 whitespace-nowrap">
          {m.search_button()}
        </Button>
      </Form>
      {scope && <p className="ui-help wrap-anywhere">
        {scope === "unavailable" ? m.search_village_unavailable() : <>
          {before}<bdi dir="auto" lang={scope.lang} title={scope.title}>{scope.name}</bdi>{after}
        </>}{" "}
        <Link className="link-ui" to={wholeSite.size ? `/search?${wholeSite}` : "/search"}>{m.search_clear_village()}</Link>
      </p>}
      {state === "too_long" && <p role="alert">{m.search_error_too_long({ max: MAX_QUERY_LENGTH })}</p>}
      {state === "invalid" && <p role="alert">{m.search_error_invalid()}</p>}
      {state === "rate_limited" && <p role="alert">{m.search_rate_limited({ minutes: retryMinutes })}</p>}
      {state === "results" && (villages.length > 0 || loaderData.villageOnly) && (
        <section aria-labelledby="search-villages-heading" className="space-y-2">
          <h2 id="search-villages-heading" className="heading-2">{m.search_villages()}</h2>
          <ul className="divide-y">
            {villages.map(village => <li key={village.slug} className="topic-row"><Link to={`${villagePath(village.slug)}${carryLang ? `?${language}` : ""}`} title={villageNameTitle(village)} dir="auto" className="link-ui">{villageName(village)}</Link></li>)}
          </ul>
          {loaderData.villageNext && <Link className="link-ui" to={loaderData.villageNext}>{m.list_load_more()}</Link>}
          {loaderData.villageOnly && <p><Link className="link-ui" to={`/search?${new URLSearchParams({ q, ...Object.fromEntries(language) })}`}>{m.search_results_for_query({ q })}</Link></p>}
        </section>
      )}
      {state === "results" && members.length > 0 && (
        <section aria-labelledby="search-members-heading" className="space-y-2">
          <h2 id="search-members-heading" className="heading-2">{m.search_members()}</h2>
          <ul className="divide-y">
            {members.map(member => <li key={member.handle} className="topic-row"><AuthorLink handle={member.handle} name={member.name} byline /></li>)}
          </ul>
        </section>
      )}
      {state === "results" && scope !== "unavailable" && !loaderData.villageOnly && (
        <section className="space-y-2">
          <h2 className="heading-2">{paginated ? m.search_results_for_query({ q }) : m.search_results_for({ q, count: hits.length })}</h2>
          {literalOnly && <p role="status">{m.search_literal_only()}</p>}
          {hits.length === 0 ? <p className="ui-help text-muted-foreground">{m.search_no_results()}</p> : <HitList hits={firstHits} reader={reader} />}
          {next && <p><Link className="link-ui" rel="next" to={next}>{m.search_more_literal()}</Link></p>}
          {remainingHits.length > 0 && <HitList hits={remainingHits} reader={reader} />}
          {!reader && !scope && <a className="link-ui text-sm" href={`/search.md?${new URLSearchParams({ q, ...(carryLang ? { lang } : {}) })}`}>{m.search_markdown()}</a>}
        </section>
      )}
    </main>
  );
}

function HitList({ hits, reader }: { hits: CombinedHit[]; reader: boolean }) {
  return (
    <ul className="divide-y">
      {hits.map((hit) => {
        const translation = hit.excerpt.translation ?? hit.title.translation;
        return (
        <li key={hit.id} className="topic-row space-y-1">
          <Link to={hit.href} dir="auto" lang={hit.title.lang} className="topic-title link-ui" data-translation-pending={hit.title.pending || undefined}>
            {hit.title.text || m.headline_empty()}
          </Link>
          {" "}<LocalTime iso={hit.createdAt.toISOString()} className="topic-date ui-meta text-muted-foreground" />
          <ListMeta items={[
            { key: "match", badge: true, content: <Badge variant="secondary">{hit.matchKind === "literal" ? m.search_match_literal() : m.search_match_semantic()}</Badge> },
            // A post is what is expected; only a reply is marked.
            hit.kind === "reply" && { key: "reply", badge: true, content: <Badge variant="secondary">{m.search_kind_reply()}</Badge> },
            { key: "language", badge: true, content: <Tooltip><TooltipTrigger render={<Badge variant="secondary" />}>
              {languageLabel(hit.lang)}
            </TooltipTrigger><TooltipContent role="tooltip">{m.search_original_lang()}</TooltipContent></Tooltip> },
            !!hit.authorHandle && { key: "author", content: <AuthorLink reader={reader} handle={hit.authorHandle} name={hit.authorName} /> },
            !!translation && { key: "translation", badge: true, content: <TranslationLabel kind={translation.kind} engine={translation.engine} model={translation.model} fallback={translation.fallback} stale={translation.stale} structureMismatch={translation.structureMismatch || hit.title.translation?.structureMismatch} /> },
            (hit.title.pending || hit.excerpt.pending) && { key: "pending", content: <span className="ui-meta"><PendingText short wait={hit.wait} /></span> },
            hit.excerpt.unavailable && { key: "unavailable", content: <span role="status" className="ui-meta">{m.translation_unavailable()}</span> },
          ]} />
          {hit.match ? <div className="space-y-1">
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 ui-meta text-muted-foreground">
              {hit.match.source === "original" ? <><span>{m.search_match_original()}</span>{" "}<span>{languageLabel(hit.match.lang)}</span></> : hit.match.translation && <TranslationLabel {...hit.match.translation} />}
            </div>
            <p dir="auto" lang={hit.match.lang} className="break-words text-sm">{hit.match.text}</p>
          </div> : !(hit.title.fromBody && hit.title.text !== "" && hit.excerpt.text.startsWith(hit.title.text)) && (
            <p dir="auto" lang={hit.excerpt.lang} className="text-sm">
              {hit.excerpt.text}
            </p>
          )}
        </li>
        );
      })}
    </ul>
  );
}
