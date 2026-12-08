import { useEffect, useEffectEvent } from "react";
import { useRevalidator } from "react-router";
import { BODY_TRANSLATION_WAIT_MS, bodyTranslationPollDelay } from "~/lib/body-translation-poll";

export default function DraftTranslationWait({ statusUrl }: { statusUrl: string }) {
  const { revalidate } = useRevalidator();
  const refresh = useEffectEvent(() => void revalidate());
  useEffect(() => {
    const controller = new AbortController();
    const deadline = Date.now() + BODY_TRANSLATION_WAIT_MS;
    let timer: ReturnType<typeof setTimeout>;
    let round = 0;
    const poll = async () => {
      try {
        const response = await fetch(statusUrl, { signal: controller.signal });
        if (response.ok && (await response.json()).state !== "pending") {
          if (!controller.signal.aborted) refresh();
          return;
        }
        if (response.status === 404) return;
      } catch {
        if (controller.signal.aborted) return;
      }
      if (!controller.signal.aborted) schedule();
    };
    function schedule() {
      const remaining = deadline - Date.now();
      if (remaining > 0) timer = setTimeout(() => void poll(), bodyTranslationPollDelay(round++, remaining));
    }
    schedule();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [statusUrl]);
  return null;
}
