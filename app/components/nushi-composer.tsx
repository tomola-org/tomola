import { useEffect, useRef, useState, type ReactNode } from "react";
import { m } from "~/paraglide/messages.js";

export function NushiComposerNotice({ children, threadId }: { children?: ReactNode; threadId?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<"none" | "calling" | "village" | "topic">("none");
  useEffect(() => {
    const form = ref.current?.closest("form");
    if (!form) return;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    const inspect = () => {
      clearTimeout(timer); controller?.abort();
      const data = new FormData(form), body = String(data.get("body") ?? "");
      if (!/[@＠](?:nushi|village-ai)/iu.test(body)) { setNotice("none"); return; }
      timer = setTimeout(async () => {
        controller = new AbortController();
        const signal = controller.signal;
        const thread = threadId ? String(threadId) : /\/t\/(\d+)/.exec(window.location.pathname)?.[1];
        const params = new URLSearchParams(thread ? { thread } : { village: String(data.get("village") ?? "") });
        try {
          const place = await fetch(`/nushi/availability?${params}`, { signal });
          const availability = place.ok ? await place.json() : null;
          const next = availability?.available === true ? "calling"
            : availability?.available === false && (availability.reason === "village" || availability.reason === "topic") ? availability.reason : "none";
          if (next === "none") { if (!signal.aborted) setNotice("none"); return; }
          const parsed = await fetch("/nushi/availability", { method: "POST", body: data, signal });
          const calls = parsed.ok && (await parsed.json()).calls === true;
          if (!signal.aborted) setNotice(calls ? next : "none");
        } catch { if (!signal.aborted) setNotice("none"); }
      }, 250);
    };
    form.addEventListener("input", inspect); form.addEventListener("change", inspect); inspect();
    return () => { clearTimeout(timer); controller?.abort(); form.removeEventListener("input", inspect); form.removeEventListener("change", inspect); };
  }, [threadId]);
  return <div ref={ref}>{notice !== "none" ? <div role="status" className="space-y-1 rounded border p-2 ui-help"><p>{notice === "calling" ? m.nushi_call_notice() : notice === "village" ? m.nushi_unavailable_village() : m.nushi_unavailable_topic()}</p></div> : children}</div>;
}
