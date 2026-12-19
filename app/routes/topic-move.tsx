import { data, Form, Link, redirect, useNavigation, type ShouldRevalidateFunctionArgs } from "react-router";
import type { Route } from "./+types/topic-move";
import { Button } from "~/components/ui/button";
import { NativeSelect, NativeSelectOption } from "~/components/ui/native-select";
import { requireWriter } from "~/lib/auth/session.server";
import { villageReaderFor } from "~/lib/display-lang.server";
import { assertSameOrigin } from "~/lib/http/csrf.server";
import { enforceMemberLimit } from "~/lib/http/limits.server";
import { privateCacheMiddleware } from "~/lib/http/private-cache.server";
import { nushiEnabled } from "~/lib/nushi-config.server";
import { failure, parseId } from "~/lib/params.server";
import { moveTopic, topicMoveOptions } from "~/lib/topic-move.server";
import { villagesEnabled } from "~/lib/villages-enabled.server";
import { m } from "~/paraglide/messages.js";

export const middleware = [privateCacheMiddleware];
export function meta() { return [{ title: m.topic_move() }, { name: "robots", content: "noindex" }]; }

export async function loader({ request, params }: Route.LoaderArgs) {
  if (!villagesEnabled()) failure("not_found");
  const { db, user, profile } = await requireWriter(request);
  const id = parseId(params.id);
  const options = await topicMoveOptions(db, user.id, id, villageReaderFor(request, profile));
  if (!options) failure("not_found");
  return { ...options, id, nushi: nushiEnabled() };
}

export async function action({ request, params }: Route.ActionArgs) {
  assertSameOrigin(request);
  if (!villagesEnabled()) failure("not_found");
  if (request.method !== "POST") throw data("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  const { db, user } = await requireWriter(request);
  const id = parseId(params.id);
  await enforceMemberLimit(db, "edit", user.id);
  const form = await request.formData();
  const version = form.get("version");
  const village = form.get("village");
  if (form.getAll("confirm").length !== 1 || form.get("confirm") !== "1" ||
      form.getAll("version").length !== 1 || typeof version !== "string" || !version ||
      form.getAll("village").length !== 1 || typeof village !== "string" || !village.trim()) {
    throw data("Bad request", { status: 400 });
  }
  const result = await moveTopic(db, user.id, id, version, village);
  if (result.ok) return redirect(`/t/${id}`, 303);
  if (result.error === "forbidden" || result.error === "not_found") failure(result.error);
  return data({ error: result.error }, { status: result.error === "conflict" ? 409 : 400 });
}

// A move in another tab or a revoked membership can invalidate the form.
export function shouldRevalidate({ actionResult, defaultShouldRevalidate }: ShouldRevalidateFunctionArgs) {
  return actionResult?.error === "conflict" || actionResult?.error === "village_required" || defaultShouldRevalidate;
}

export default function TopicMove({ loaderData, actionData }: Route.ComponentProps) {
  const { id, title, current, choices, version, nushi } = loaderData;
  const back = `/t/${id}`;
  const pending = useNavigation().state !== "idle";
  // Reset the selection if a destination disappeared while this form was open.
  const formKey = JSON.stringify([version, ...choices.map(choice => choice.slug)]);
  return <main className="max-w-2xl space-y-5 wrap-anywhere">
    <h1 className="text-2xl font-bold">{m.topic_move()}</h1>
    <p><Link to={back} dir="auto" className="font-medium underline">{title ?? back}</Link></p>
    <dl><dt className="ui-meta">{m.topic_move_current()}</dt><dd dir="auto">{current}</dd></dl>
    {actionData?.error && <p role="alert" className="text-destructive">
      {actionData.error === "conflict" ? m.topic_move_conflict() : m.topic_move_unavailable()}
    </p>}
    {choices.length ? <Form method="post" key={formKey} className="space-y-4">
      <input type="hidden" name="version" value={version} />
      <div className="space-y-1">
        <label htmlFor="move-village" className="block font-medium">{m.topic_move_destination()}</label>
        <NativeSelect id="move-village" name="village" className="max-w-full" required defaultValue="">
          <NativeSelectOption value="" disabled>{m.village_choose()}</NativeSelectOption>
          {choices.map(({ slug, name }) => <NativeSelectOption key={slug} value={slug} dir="auto">
            {name}{!slug.startsWith("@") && ` (/v/${slug})`}
          </NativeSelectOption>)}
        </NativeSelect>
      </div>
      <p className="ui-help">{m.topic_move_help()}{nushi && <> {m.topic_move_nushi()}</>}</p>
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" name="confirm" value="1" pending={pending}>{m.topic_move_confirm()}</Button>
        <Link to={back} className="underline">{m.cancel()}</Link>
      </div>
    </Form> : <>
      <p>{m.topic_move_empty()}</p>
      <p className="flex flex-wrap gap-4"><Link to="/villages" className="underline">{m.villages_title()}</Link><Link to={back} className="underline">{m.history_back()}</Link></p>
    </>}
  </main>;
}
