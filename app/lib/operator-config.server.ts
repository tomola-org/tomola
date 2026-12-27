import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isCountryCode } from "./trial-consent";
import { operatorCopy, participationCopy, type PublicOperatorSettings } from "./operator-settings";
import { AI_USE_PURPOSES, PUBLIC_MODEL_NAME } from "./ai-use-registry.server";

type Env = Record<string, string | undefined>;
const text = z.string().trim().min(1);
const localized = <T extends z.ZodType>(value: T) => z.object({ en: value, ja: value }).catchall(value);
const publicLink = text.refine(value => {
  if (/[\s\\\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.startsWith("/")) return !value.startsWith("//");
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch { return false; }
}, "Use a site-relative path or a credential-free HTTPS URL");
const aiUseSchema = z.object({
  history: z.array(z.object({
    date: z.iso.date(),
    purpose: z.enum(AI_USE_PURPOSES),
    fromModel: text.regex(PUBLIC_MODEL_NAME).nullable(),
    toModel: text.regex(PUBLIC_MODEL_NAME).nullable(),
    reason: localized(text),
    evidenceUrl: publicLink.nullable(),
  }).strict()),
  humanReview: localized(text).nullable(),
  objectionsUrl: publicLink.nullable(),
}).strict();
const copyText = (allowed: string[] = [], required: string[] = []) => text.refine(value => {
  const tokens = [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]);
  return tokens.every(token => allowed.includes(token)) && required.every(token => tokens.filter(found => found === token).length === 1)
    && !/[{}]/.test(value.replace(/\{\w+\}/g, ""));
}, "Use only the documented placeholders, each required placeholder exactly once");
const schema = z.object({
  status: z.literal("configured"),
  name: localized(text),
  contactEmail: z.email(),
  privacyEmail: z.email(),
  aiUse: aiUseSchema,
  copy: localized(z.object({
    aiRecipient: copyText(),
    stanceDisclosure: copyText(),
    stanceConsent: copyText(),
    trainingPolicy: copyText(),
    chatProvider: copyText(["privacy"], ["privacy"]),
    chatProviderChange: copyText(),
    termsLabel: copyText().nullable(),
    countryHelp: copyText().nullable(),
    adultError: copyText(["age"], ["age"]).nullable(),
    agreementLabel: copyText().nullable(),
    agreementError: copyText().nullable(),
    reviewTitle: copyText().nullable(),
    reviewHelp: copyText().nullable(),
    testSiteNotice: copyText().nullable(),
  }).strict()),
  participation: z.object({
    minimumAge: z.number().int().min(0).max(150),
    excludedResidenceCountries: z.array(text.refine(isCountryCode, "Expected an ISO 3166-1 alpha-2 country code")),
    requireTrialConsent: z.boolean(),
    trialConsentVersion: z.number().int().positive(),
    stanceConsentVersion: z.number().int().positive(),
    copy: localized(z.object({ countryExcluded: text, invitationRestriction: text, eligibilitySummary: text }).strict()),
  }).strict(),
}).strict();

export type AiUseSettings = z.infer<typeof aiUseSchema>;
export type OperatorConfig = PublicOperatorSettings & { aiUse: AiUseSettings; documents: Record<string, Record<string, string>>; robotsTxt: string | null };
const placeholders = /【[^】]*】|\{\{[^}]*\}\}|REPLACE_ME|Example Operator|(?:contact|privacy)@example\.org/i;
const documentKinds = ["terms", "privacy", "ai-policy", "principles-footer", "principles-rules-status", "principles-objections-contact", "languages-note"] as const;
type DocumentKind = typeof documentKinds[number];
const ROBOTS_TXT_MAX_BYTES = 64 * 1024;

function read(file: string): string {
  try { return fs.readFileSync(file, "utf8"); }
  catch { throw new Error(`Operator settings: missing or unreadable file ${file}`); }
}

function readRobotsTxt(directory: string): string | null {
  const file = path.resolve(directory, "robots.txt");
  const bytes = Buffer.alloc(ROBOTS_TXT_MAX_BYTES + 1);
  let length = 0;
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
    // A nonblocking open lets us reject a FIFO even when it has no writer.
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("Expected a regular file");
      while (length < bytes.length) {
        const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new Error("Operator settings: robots.txt must be a readable file");
  }
  if (length === 0) throw new Error("Operator settings: robots.txt is empty");
  if (length > ROBOTS_TXT_MAX_BYTES) throw new Error("Operator settings: robots.txt must be at most 64 KiB");
  const content = bytes.subarray(0, length);
  if (content.includes(0)) throw new Error("Operator settings: robots.txt contains a NUL byte");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    throw new Error("Operator settings: robots.txt must be valid UTF-8");
  }
}

// Validate the whole directory before returning any settings. Documents are
// cached with the settings for the lifetime of a server; restart after edits.
export function loadOperatorConfig(env: Env = process.env): OperatorConfig {
  const directory = env.TOMOLA_OPERATOR_DIR?.trim();
  if (!directory) throw new Error("TOMOLA_OPERATOR_DIR is required: set it to a complete operator settings directory");
  const file = path.resolve(directory, "operator.json");
  let raw: unknown;
  try { raw = JSON.parse(read(file)); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error("Operator settings: operator.json must contain valid JSON");
    throw error;
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error(`Operator settings: ${parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  if (placeholders.test(JSON.stringify(parsed.data))) throw new Error("Operator settings: replace all example names, addresses and placeholder values in operator.json");
  const documents: OperatorConfig["documents"] = {};
  for (const kind of documentKinds) {
    const required = kind === "ai-policy" ? ["en"] : ["en", "ja"];
    const folder = path.resolve(directory, kind);
    let editions: string[];
    try {
      if (kind === "languages-note" && !fs.lstatSync(folder, { throwIfNoEntry: false })) continue;
      editions = fs.readdirSync(folder).filter(name => /^[a-z]{2,3}(?:-[A-Za-z]+)?\.md$/.test(name));
    } catch {
      const problem = kind === "languages-note" ? "unreadable" : "missing";
      throw new Error(`Operator settings: ${problem} document directory ${kind}`);
    }
    const sources: Record<string, string> = {};
    for (const name of new Set([...editions, ...required.map(lang => `${lang}.md`)])) {
      const markdown = read(path.join(folder, name));
      const trimmed = markdown.trim();
      if (!trimmed || placeholders.test(markdown)) throw new Error(`Operator settings: ${kind}/${name} is empty or contains a placeholder`);
      if (kind === "languages-note" && (trimmed.includes("\u2029") || trimmed.split(/\r\n|[\r\n\u0085\u2028]/).some(line => !line.trim()))) {
        throw new Error(`Operator settings: ${kind}/${name} must contain a single paragraph of plain text`);
      }
      if ((kind === "privacy" || kind === "terms") && !markdown.startsWith("# ")) throw new Error(`Operator settings: ${kind}/${name} must start with a Markdown title (# )`);
      if (kind === "privacy" || kind === "terms") {
        const sections = [...markdown.matchAll(/^## (\d+)\. /gm)].map(match => Number(match[1]));
        if (!sections.length || sections.some((number, index) => number !== index + 1) || (kind === "privacy" && !sections.includes(6))) {
          throw new Error(`Operator settings: ${kind}/${name} needs consecutive numbered sections (## 1. ...); privacy needs section 6 for contact links`);
        }
      }
      sources[name.slice(0, -3)] = kind === "languages-note" ? trimmed : markdown;
    }
    documents[kind] = sources;
  }
  const { status: _status, ...settings } = parsed.data;
  return { ...settings, documents, robotsTxt: readRobotsTxt(directory) };
}

let cached: { directory: string | undefined; config: OperatorConfig } | undefined;
export function operatorConfig(env: Env = process.env): OperatorConfig {
  if (env !== process.env) return loadOperatorConfig(env);
  const directory = env.TOMOLA_OPERATOR_DIR;
  if (!cached || cached.directory !== directory) cached = { directory, config: loadOperatorConfig(env) };
  return cached.config;
}

export function publicOperatorSettings(locale: string): PublicOperatorSettings {
  const config = operatorConfig();
  const { name, contactEmail, privacyEmail, participation } = config;
  return {
    name: { [locale]: name[locale] ?? name.en },
    contactEmail,
    privacyEmail,
    // The loader and document entry supply the banner only when enabled.
    // Do not duplicate its configured text in metadata on ordinary sites.
    copy: { [locale]: { ...operatorCopy(config, locale), testSiteNotice: null } },
    participation: { ...participation, copy: { [locale]: participationCopy(participation, locale) } },
  };
}

export function operatorDocument(kind: Exclude<DocumentKind, "languages-note">, locale: string): string;
export function operatorDocument(kind: "languages-note", locale: string): string | null;
export function operatorDocument(kind: DocumentKind, locale: string): string | null {
  const editions = operatorConfig().documents[kind];
  return editions?.[locale] ?? editions?.en ?? null;
}
