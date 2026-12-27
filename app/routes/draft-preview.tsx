import { data, Link, redirect, type ShouldRevalidateFunctionArgs } from "react-router";
import { useEffect, useState } from "react";
import type { Route } from "./+types/draft-preview";
import { ArticleByline, ArticleSignature, ArticleVillageLink } from "~/components/article-byline";
import { DraftTranslationControls, DraftTranslationMenu, type DraftTranslationRequestFeedback } from "~/components/draft-translation-controls";
import { DraftTranslationTerms, termBaselineField, type TermFeedback } from "~/components/draft-translation-terms";
import { DraftTranslationReports } from "~/components/draft-translation-reports";
import { changeDraftTranslationReport } from "~/lib/draft-translation-reports.server";
import { RouteError } from "~/components/route-error";
import { SendButton, EntryForm } from "~/components/entry-form";
import { SigningChanges, SigningLastEditor } from "~/components/signing-changes";
import { StanceChoices } from "~/components/stance-panel";
import { TranslatedEntry, initialReportedTranslation } from "~/components/translated-entry";
import { Badge } from "~/components/ui/badge";
import { buttonVariants } from "~/components/ui/button";
import { requireMember, requireWriter } from "~/lib/auth/session.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { drafts } from "~/lib/db/schema";
import { selectDisplayNamePresentation } from "~/lib/display-names.server";
import { draftTranslationPreviewEnabled } from "~/lib/draft-translation-config.server";
import { draftPreviewTranslationView } from "~/lib/draft-preview-translation-view.server";
import { draftTranslationTarget, requestDraftTranslation, topicDraftForTranslation, updateDraftTranslationTerm } from "~/lib/draft-translations.server";
import { enabledTargetLangs } from "~/lib/enabled-langs.server";
import { villageReaderFor } from "~/lib/display-lang.server";
import { draftAction } from "~/lib/draft-action.server";
import { clearPreviousDraftView, previousDraftView } from "~/lib/draft-preview-submit";
import { useDraftPreviewBackState } from "~/lib/draft-preview-position";
import { entryErrorMessage } from "~/lib/entry-error-message";
import { renderEntryHtml } from "~/lib/entries.server";
import { prepareVideoCardDisplay } from "~/lib/video-cards.server";
import type { SourceLang } from "~/lib/languages";
import { headlineFromBody } from "~/lib/headline.server";
import { withMarkdownPersistedRead } from "~/lib/markdown-budget.server";
import { getWriter } from "~/lib/members.server";
import { resolveMentionTargets } from "~/lib/mentions.server";
import { parseIdOrNull } from "~/lib/params.server";
import { readingVersions } from "~/lib/reading.server";
import { DRAFT_CONFIRMATION_FIELD, isDraftConfirmationError, needsDraftConfirmation } from "~/lib/signing";
import { confirmationForDraftPreview, signingViewToken } from "~/lib/signing.server";
import { titleOrNull } from "~/lib/text";
import { postingVillageName } from "~/lib/village-name";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { postingVillages, villageSlug } from "~/lib/villages.server";
import { m } from "~/paraglide/messages.js";

export function headers() {
  return { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  return <RouteError error={error} showSite={false} />;
}

const original = { shown: "original", pending: false, translation: null } as const;

export async function loader({ request, params }: Route.LoaderArgs) {
  const { user, profile, db } = await requireMember(request);
  const id = parseIdOrNull(params.id);
  const [row] = id === null ? [] : await db.select().from(drafts)
    .where(topicDraftForTranslation(id, user.id));
  if (!row) throw data("Not found", { status: 404, headers: headers() });
  const { body, version, asksStance } = row;
  const title = titleOrNull(row.title);
  const lang = row.lang as SourceLang;
  const { html: cached, headline } = await withMarkdownPersistedRead(async () => {
    const mentions = await resolveMentionTargets(db, body);
    return { ...(await renderEntryHtml("topic", row.id, body, lang, mentions)), headline: title ? "" : await headlineFromBody(body) };
  });
  const html = (await prepareVideoCardDisplay(db, [cached]))(cached, lang);
  const posting = villagesEnabled() ? await postingVillages(db, user.id, await villageSlug(db, row.villageId),
    { repair: false, reader: villageReaderFor(request, profile) }) : null;
  const village = posting?.choices.find(choice => choice.slug === posting.selected) ?? null;
  const author = { handle: profile.handle, ...selectDisplayNamePresentation(profile) };
  const content = { title, body, lang };
  const requiresReview = needsDraftConfirmation(row);
  const confirmation = requiresReview && (await getWriter(db, user.id, { profile })).ok
    ? await confirmationForDraftPreview(db, row, posting)
    : undefined;
  const signingView = signingViewToken({ userId: user.id, kind: "draft", id: row.id, version: String(version), ...content });
  const editor = {
    id: row.clientId ?? (row.via === "api" ? `token:${row.tokenId ?? "deleted"}` : null),
    name: row.clientName,
    uri: row.clientUri,
    at: (row.clientUpdatedAt ?? (row.via === "api" ? row.updatedAt : null))?.toISOString() ?? null,
  };
  const query = new URL(request.url).searchParams;
  const langs = draftTranslationPreviewEnabled() ? enabledTargetLangs(row.lang) : [];
  const target = langs.length ? draftTranslationTarget(row, query.get("translation")) : null;
  const preview = target ? await draftPreviewTranslationView(db, row, target, query) : null;
  return data({
    langs, preview,
    id: row.id, version, asksStance, asIntroduction: row.asIntroduction, content, headline, html, author, village,
    reading: readingVersions(html, lang, preview?.display ?? original),
    posting: posting && { selected: posting.selected, explicit: posting.explicit },
    signingView, editor, requiresReview, confirmation,
    baseline: row.aiBaseline ? { ...row.aiBaseline, lang } : null,
    tabTitle: m.draft_preview_title({ title: title ?? (headline || m.draft_untitled()) }),
  }, { headers: headers() });
}

export async function action(args: Route.ActionArgs) {
  assertSameOrigin(args.request);
  const url = new URL(args.request.url);
  if (url.searchParams.has("translationAction")) {
    if (!draftTranslationPreviewEnabled()) throw data("Not found", { status: 404, headers: headers() });
    const id = parseIdOrNull(args.params.id);
    const { db, user } = await requireWriter(args.request);
    const intent = url.searchParams.get("translationAction");
    const lang = url.searchParams.get("translation");
    if (id === null) throw data("Not found", { status: 404, headers: headers() });
    if (intent === "set-term" || intent === "remove-term") {
      const form = await args.request.formData();
      const source = String(form.get("source") ?? "");
      const translation = intent === "set-term" ? String(form.get("term") ?? "") : null;
      const baseline = form.get(termBaselineField(source)) ?? form.get("expected");
      // An empty baseline means the term was absent. Older forms sent no baseline.
      const expected = typeof baseline === "string" ? baseline || null : undefined;
      const result = await updateDraftTranslationTerm(db, user.id, id, lang, { source, translation, expected });
      if (result.status === "not_found") throw data("Not found", { status: 404, headers: headers() });
      if (result.status !== "saved") {
        const termFeedback: TermFeedback = { ...result, source: source.slice(0, 4096), translation: translation?.slice(0, 4096) ?? "" };
        return data({ termFeedback }, { status: result.status === "limited" ? 429 : result.status === "term_conflict" ? 409 : 400, headers: headers() });
      }
      url.searchParams.delete("translationAction");
      url.searchParams.set("terms", "open");
      return redirect(`/drafts/${id}/preview${url.search}#draft-translation-terms`, { status: 303, headers: headers() });
    }
    if (intent === "report") {
      const form = await args.request.formData();
      const type = form.get("intent");
      const field = String(form.get("field") ?? "");
      if (type !== "report" && type !== "report-details" && type !== "withdraw") throw data("Not found", { status: 404, headers: headers() });
      const result = await changeDraftTranslationReport(db, user.id, id, lang, {
        intent: type, field, reportId: parseIdOrNull(String(form.get("reportId") ?? "")),
        excerpt: String(form.get("excerpt") ?? ""), note: String(form.get("note") ?? ""),
        fingerprint: { sourceHash: String(form.get("sourceHash") ?? ""), termsHash: String(form.get("termsHash") ?? "") },
        generation: parseIdOrNull(String(form.get("generation") ?? "")),
      });
      if (result.error === "not_found") throw data("Not found", { status: 404, headers: headers() });
      if (!result.error && type === "withdraw") {
        url.searchParams.delete("translationAction");
        return redirect(`/drafts/${id}/preview${url.search}#draft-translation-reports`, { status: 303, headers: headers() });
      }
      return data({ intent: "report", entryId: id, lang: lang ?? "", field, reported: !result.error, error: result.error, reportId: result.id }, {
        status: result.error === "rate_limited" ? 429 : result.error ? 400 : 200, headers: headers(),
      });
    }
    if (intent !== "request") throw data("Not found", { status: 404, headers: headers() });
    const result = await requestDraftTranslation(db, user.id, id, lang);
    if (result.status === "not_found" || result.status === "invalid_language") throw data("Not found", { status: 404, headers: headers() });
    if (result.status === "budget" || result.status === "limited" || result.status === "invalid_body") {
      return data({ translationFeedback: result satisfies DraftTranslationRequestFeedback }, { status: result.status === "limited" ? 429 : result.status === "budget" ? 503 : 400, headers: headers() });
    }
    url.searchParams.delete("translationAction");
    return redirect(`/drafts/${id}/preview${url.search}`, { status: 303, headers: headers() });
  }
  return draftAction(args, await requireWriter(args.request), true);
}

export function shouldRevalidate({ actionResult, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  if (actionResult?.termFeedback?.status === "term_conflict") return true;
  return actionResult?.error ? false : defaultShouldRevalidate;
}

export function meta({ loaderData }: Route.MetaArgs) {
  return [{ title: loaderData?.tabTitle ?? m.draft_title() }, { name: "robots", content: "noindex" }];
}

export default function DraftPreview({ loaderData, actionData }: Route.ComponentProps) {
  const { id, content, headline, html, version, asksStance, reading, author, village, posting, signingView, editor, baseline, requiresReview, confirmation } = loaderData;
  const [prior] = useState(() => ({ id, version, content: previousDraftView(id) }));
  useEffect(() => { clearPreviousDraftView(id); }, [id]);
  const viewed = prior.id === id && prior.version === version && prior.content?.lang === content.lang ? prior.content : baseline;
  const editPath = `/drafts/${id}`;
  const backState = useDraftPreviewBackState(id);
  const place = village ? postingVillageName(village, author.handle) : m.village_target_unavailable();
  const preview = loaderData.preview;
  const [shownTranslation, setShownTranslation] = useState(() => preview ? initialReportedTranslation(preview.display) : null);
  const publication = actionData && "error" in actionData && !("reported" in actionData) ? actionData : undefined;
  const feedback = actionData && "translationFeedback" in actionData ? actionData.translationFeedback : undefined;
  const termFeedback = actionData && "termFeedback" in actionData ? actionData.termFeedback : undefined;
  const error = publication?.error;
  const conflictMessage = m.draft_preview_conflict();
  const stale = error === "draft_conflict" || error === "not_found" || error === "village_changed" || (actionData && "saved" in actionData && actionData.saved);
  return <>
    <EntryForm method="post" action={`${editPath}/preview`} confirmAiDraft={requiresReview} fixedContent draftConflictMessage={conflictMessage}
      className="sticky top-0 z-10 mb-6">
      <input type="hidden" name="version" value={version} />
      <input type="hidden" name="title" value={content.title ?? ""} />
      <input type="hidden" name="body" value={content.body} />
      <input type="hidden" name="lang" value={content.lang} />
      {asksStance && <input type="hidden" name="asksStance" value="1" />}
      {loaderData.asIntroduction && <input type="hidden" name="intro" value="1" />}
      <input type="hidden" name="signingView" value={signingView} />
      {confirmation && <input type="hidden" name={DRAFT_CONFIRMATION_FIELD} value={confirmation} />}
      {posting && <>
        <input type="hidden" name="village" value={posting.explicit ? posting.selected : ""} />
        <input type="hidden" name="villageExplicit" value={posting.explicit ? "1" : "0"} />
        <input type="hidden" name="villageDisplayed" value={posting.selected} />
      </>}
      <aside className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded border border-notice-border bg-notice-soft p-3 text-notice-foreground" aria-label={m.draft_preview_banner()}>
        <div>
          <p className="font-semibold">{m.draft_preview_banner()}</p>
          {posting && <p className="ui-meta">{m.draft_preview_destination({ place })}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link to={editPath} state={backState} className={buttonVariants({ variant: "outline" })}>{m.draft_preview_back()}</Link>
          <SendButton intent="publish" disabled={stale || !content.body.trim() || posting !== null && !village}>{m.draft_preview_publish()}</SendButton>
        </div>
      </aside>
    </EntryForm>
    <main className="reading-column reading-topic space-y-6">
      {error && <p role="alert" className="text-destructive">{error === "draft_conflict" ? conflictMessage : error === "not_found" ? m.ai_write_gone() : entryErrorMessage(error)}</p>}
      {isDraftConfirmationError(error) && <noscript><a className="underline" href={`${editPath}/preview`}>{m.draft_confirmation_reload()}</a></noscript>}
      {(editor.id || requiresReview && viewed) && <div className="space-y-2 ui-help">
        <SigningLastEditor editor={editor} />
        <SigningChanges preview={{ viewed, current: null, content }} />
      </div>}
      <article id={`p-${id}`} className="space-y-2">
        <div className="reading-article-content space-y-2">
          <TranslatedEntry key={`${loaderData.preview?.lang ?? ""}:${loaderData.preview?.display.shown ?? "original"}`}
            id={id} kind="topic" {...content} headline={headline} html={html} reading={reading}
            display={preview?.display ?? original} standaloneVersionLinks={!!preview} onReportedChange={setShownTranslation}
            toolsBefore={(asksStance || !!preview) && <>
              {asksStance && <Badge variant="secondary" className="bg-info text-info-foreground">{m.question_badge()}</Badge>}
              {preview && <DraftTranslationControls preview={{ ...preview, canCarry: preview.canCarry && !!shownTranslation && !preview.beforeReport }} feedback={feedback} />}
              {preview?.beforeReport && <p role="status">{m.label_older()}</p>}
              {loaderData.preview && <DraftTranslationTerms lang={loaderData.preview.lang} sourceLang={content.lang}
                {...loaderData.preview.terms} feedback={termFeedback} />}
            </>}
            meta={(_info, controls, view) => <ArticleByline {...author} details={<>
              <ArticleVillageLink village={village} />
              <span>{m.draft_preview_unpublished()}</span>
              <DraftTranslationMenu langs={loaderData.langs} selected={preview?.lang} />
            </>} more={controls && <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 ui-meta text-muted-foreground" data-reading-language="">
              {view.aiUse && <Link to="/ai-use" title={view.title} className="link-ui underline">{view.text}</Link>}
              {controls}
            </div>} />}
            footer={() => <ArticleSignature handle={author.handle} name={author.name} latin={author.latin} />}
          />
        </div>
        {preview?.state === "current" && preview.reportTarget && <DraftTranslationReports id={id} lang={preview.lang} hasTitle={!!content.title}
          showForm={!!shownTranslation && !preview.beforeReport} target={preview.reportTarget} canCarry={preview.canCarry}
          reports={preview.reports} retrying={preview.retrying} hasPrevious={preview.hasPrevious} beforeReport={preview.beforeReport} />}
      </article>
      {asksStance && <section id="stance" className="space-y-2 rounded border p-3">
        <h2 className="text-lg font-semibold">{m.stance_title()}</h2>
        <div role="group" aria-label={m.stance_title()} className="flex flex-wrap items-center gap-2"><StanceChoices disabled /></div>
      </section>}
      {village && village.kind !== "personal" && !village.language && <section data-article-end="" className="space-y-3">
        <div data-article-details="" className="relative flex flex-wrap items-center gap-x-4 gap-y-2 ui-meta text-muted-foreground">
          <ArticleVillageLink village={village} className="ui-meta underline" />
        </div>
      </section>}
    </main>
  </>;
}
