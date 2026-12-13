import { eq } from "drizzle-orm";
import { jobs } from "~/lib/db/schema";
import { defaultUiLocale } from "~/lib/enabled-langs.server";
import { getMailer, type Mailer } from "~/lib/mail/mail.server";
import { mailLocale } from "~/lib/mail/magic-link.server";
import { operatorConfig } from "~/lib/operator-config.server";
import { daysBefore, RETENTION } from "~/lib/retention";
import { m } from "~/paraglide/messages.js";
import { SEND_EMAIL_CHANGE_NOTICE_JOB, SEND_EMAIL_REASSIGNMENT_NOTICE_JOB } from "./mail-kinds";
import { defineJobHandlers, type TypedJobHandler } from "./queue.server";

export function createEmailChangeHandlers(mailer: () => Mailer = getMailer) {
  const send: TypedJobHandler<typeof SEND_EMAIL_CHANGE_NOTICE_JOB | typeof SEND_EMAIL_REASSIGNMENT_NOTICE_JOB> = async (job, { db, now }) => {
    const { to, at, locale: requestedLocale, ...record } = job.payload;
    if (!to) return;
    const erase = () => db.update(jobs).set({ payload: { at, ...record } }).where(eq(jobs.id, job.id));
    if (job.createdAt < daysBefore(now, RETENTION.finishedJobDays)) { await erase(); return; }
    const locale = mailLocale(requestedLocale) ?? defaultUiLocale();
    const values = { date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" }).format(new Date(at)), contact: operatorConfig().privacyEmail };
    const render = "kind" in record ? m.email_change_notice_body : record.recipient === "previous" ? m.email_change_reassign_previous : m.email_change_reassign_new;
    try {
      await mailer().send({ to, locale, sensitive: true, subject: m.email_change_notice_subject({}, { locale }),
        text: render(values, { locale }) });
      await erase();
    } catch {
      if (job.attempts >= job.maxAttempts) await erase();
      throw new Error("Email change notice delivery failed");
    }
  };
  return defineJobHandlers({ [SEND_EMAIL_CHANGE_NOTICE_JOB]: send, [SEND_EMAIL_REASSIGNMENT_NOTICE_JOB]: send });
}
