import { eq } from "drizzle-orm";
import { jobs } from "~/lib/db/schema";
import { defaultUiLocale } from "~/lib/enabled-langs.server";
import { getMailer, type Mailer } from "~/lib/mail/mail.server";
import { mailLocale } from "~/lib/mail/magic-link.server";
import { operatorConfig } from "~/lib/operator-config.server";
import { daysBefore, RETENTION } from "~/lib/retention";
import { m } from "~/paraglide/messages.js";
import { SEND_EMAIL_CHANGE_NOTICE_JOB } from "./mail-kinds";
import { defineJobHandlers } from "./queue.server";

export function createEmailChangeHandlers(mailer: () => Mailer = getMailer) {
  return defineJobHandlers({ [SEND_EMAIL_CHANGE_NOTICE_JOB]: async (job, { db, now }) => {
    const { to, at, locale: requestedLocale, kind } = job.payload;
    if (!to) return;
    const erase = () => db.update(jobs).set({ payload: { at, kind } }).where(eq(jobs.id, job.id));
    if (job.createdAt < daysBefore(now, RETENTION.finishedJobDays)) { await erase(); return; }
    const locale = mailLocale(requestedLocale) ?? defaultUiLocale();
    const values = { date: new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "long", timeZone: "UTC" }).format(new Date(at)), contact: operatorConfig().privacyEmail };
    try {
      await mailer().send({ to, locale, sensitive: true, subject: m.email_change_notice_subject({}, { locale }),
        text: m.email_change_notice_body(values, { locale }) });
      await erase();
    } catch {
      if (job.attempts >= job.maxAttempts) await erase();
      throw new Error("Email change notice delivery failed");
    }
  } });
}
