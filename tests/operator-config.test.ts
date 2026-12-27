import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RouterContextProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { securityHeadersMiddleware } from "~/lib/http/security-headers.server";
import { loadOperatorConfig, operatorDocument, publicOperatorSettings } from "~/lib/operator-config.server";
import { hasStanceConsent, needsTrialConsent, validateTrialInput } from "~/lib/trial-consent";
import { operatorCopy, formatOperatorCopy } from "~/lib/operator-settings";
import { assertStartupConfig } from "~/lib/startup-checks.server";
import { loader as loadRobots } from "~/routes/robots-txt";

const temporary: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const directory of temporary.splice(0)) fs.rmSync(directory, { recursive: true, force: true }); });
function copy() {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "operator-test-"));
  temporary.push(directory);
  fs.cpSync("tests/fixtures/operator", directory, { recursive: true });
  const file = path.join(directory, "operator.json");
  const settings = JSON.parse(fs.readFileSync(file, "utf8"));
  return { directory, file, settings, load: () => loadOperatorConfig({ TOMOLA_OPERATOR_DIR: directory }), save: () => fs.writeFileSync(file, JSON.stringify(settings)) };
}

async function requestRobots(method: "GET" | "HEAD", headers?: HeadersInit) {
  const url = new URL("https://forum.example/robots.txt");
  const request = new Request(url, { method, headers });
  const args = { request, url, pattern: "/robots.txt", params: {}, context: new RouterContextProvider() };
  return await securityHeadersMiddleware(args, async () => loadRobots(args)) as Response;
}

it("serves the operator's exact bytes with public text headers for GET and HEAD", async () => {
  const { directory } = copy();
  const content = Buffer.from("\uFEFF# クロール\r\nContent-Signal: search=yes\r\n");
  fs.writeFileSync(path.join(directory, "robots.txt"), content);
  vi.stubEnv("TOMOLA_OPERATOR_DIR", directory);
  vi.stubEnv("NODE_ENV", "production");
  const expectedHeaders = {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
  };
  for (const reading of ["", "1"]) {
    vi.stubEnv("PUBLIC_READING", reading);
    for (const headers of [undefined, { Cookie: "better-auth.session_token=fixture" }]) {
      for (const method of ["GET", "HEAD"] as const) {
        const response = await requestRobots(method, headers);
        expect(response.status).toBe(200);
        for (const [name, value] of Object.entries(expectedHeaders)) expect(response.headers.get(name)).toBe(value);
        expect(response.headers.get("Content-Security-Policy")).toContain("default-src 'self'");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(method === "GET" ? content : Buffer.alloc(0));
      }
    }
  }
});

it("returns 404 for GET and HEAD when the optional robots.txt is absent", async () => {
  vi.stubEnv("TOMOLA_OPERATOR_DIR", copy().directory);
  expect(() => assertStartupConfig()).not.toThrow();
  expect((await requestRobots("GET")).status).toBe(404);
  const head = await requestRobots("HEAD");
  expect(head.status).toBe(404);
  expect(head.body).toBeNull();
});

it("serves the startup copy even when robots.txt changes before the first request", async () => {
  const fixture = copy();
  const file = path.join(fixture.directory, "robots.txt");
  fs.writeFileSync(file, "# Startup\n");
  vi.stubEnv("TOMOLA_OPERATOR_DIR", fixture.directory);
  assertStartupConfig();
  fs.writeFileSync(file, "# Edited\n");
  expect(await (await requestRobots("GET")).text()).toBe("# Startup\n");
  expect(fixture.load().robotsTxt).toBe("# Edited\n");
});

it.each([
  ["", "is empty"],
  ["é".repeat(32 * 1024) + "x", "must be at most 64 KiB"],
  [Buffer.from([0xc3, 0x28]), "must be valid UTF-8"],
  ["# Text\0", "contains a NUL byte"],
])("rejects invalid robots.txt at startup (%#)", (content, error) => {
  const { directory } = copy();
  fs.writeFileSync(path.join(directory, "robots.txt"), content);
  expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: directory })).toThrow(`Operator settings: robots.txt ${error}`);
});

it("accepts robots.txt of exactly 64 KiB", () => {
  const fixture = copy();
  const content = "é".repeat(32 * 1024);
  fs.writeFileSync(path.join(fixture.directory, "robots.txt"), content);
  expect(fixture.load().robotsTxt).toBe(content);
});

it("rejects an unreadable robots.txt entry at startup", () => {
  const { directory } = copy();
  fs.symlinkSync("missing-target", path.join(directory, "robots.txt"));
  expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: directory })).toThrow("Operator settings: robots.txt must be a readable file");
});

it("requires an explicit directory and readable valid JSON", () => {
  expect(() => loadOperatorConfig({})).toThrow("TOMOLA_OPERATOR_DIR is required");
  const fixture = copy();
  fs.unlinkSync(fixture.file);
  expect(fixture.load).toThrow("operator.json");
  fs.writeFileSync(fixture.file, "{");
  expect(fixture.load).toThrow("valid JSON");
});

it("requires strict AI-use settings, validates history references and accepts an empty public example", () => {
  const fixture = copy();
  const original = structuredClone(fixture.settings.aiUse);
  delete fixture.settings.aiUse; fixture.save();
  expect(fixture.load).toThrow("aiUse");
  fixture.settings.aiUse = JSON.parse(fs.readFileSync("deploy/operator.example/operator.json", "utf8")).aiUse;
  fixture.save();
  expect(fixture.load().aiUse).toEqual({ history: [], humanReview: null, objectionsUrl: null });
  for (const invalid of [
    { ...original, apiKey: "fictional-key" },
    { ...original, history: [{ ...original.history[0], purpose: "unknown-use" }] },
    { ...original, history: [{ ...original.history[0], date: "2026-02-30" }] },
    { ...original, history: [{ ...original.history[0], toModel: "https://example.net/model" }] },
    { ...original, history: [{ ...original.history[0], reason: { en: "Missing Japanese" } }] },
    { ...original, history: [{ ...original.history[0], price: 10 }] },
    { ...original, objectionsUrl: "javascript:alert(1)" },
    { ...original, objectionsUrl: "//example.net/post" },
    { ...original, objectionsUrl: "https://fictional:password@example.net/post" },
    { ...original, history: [{ ...original.history[0], evidenceUrl: "https://fictional:password@example.net/compare" }] },
  ]) {
    fixture.settings.aiUse = invalid; fixture.save();
    expect(fixture.load).toThrow();
  }
});

it.each(["minimumAge", "excludedResidenceCountries", "requireTrialConsent", "trialConsentVersion", "stanceConsentVersion"])("rejects a missing participation.%s instead of relaxing eligibility", field => {
  const fixture = copy();
  delete fixture.settings.participation[field]; fixture.save();
  expect(fixture.load).toThrow(`participation.${field}`);
});

it("rejects invalid types, country codes and unknown fields", () => {
  const fixture = copy();
  Object.assign(fixture.settings.participation, { minimumAge: "18", excludedResidenceCountries: ["cn"], requireTrialConsent: "false", stanceConsentVersion: 0 });
  fixture.settings.ignoredSetting = true; fixture.save();
  for (const field of ["minimumAge", "excludedResidenceCountries", "requireTrialConsent", "stanceConsentVersion", "ignoredSetting"]) expect(fixture.load).toThrow(field);
});

it("rejects the example and leftover placeholders in settings or any document edition", () => {
  expect(() => loadOperatorConfig({ TOMOLA_OPERATOR_DIR: path.resolve("deploy/operator.example") })).toThrow("status");
  const fixture = copy();
  fixture.settings.name.en = "Example Operator"; fixture.save();
  expect(fixture.load).toThrow("placeholder");
  fixture.settings.name.en = "A community"; fixture.save();
  fs.writeFileSync(path.join(fixture.directory, "principles-footer", "fr.md"), "【fill in】");
  expect(fixture.load).toThrow("principles-footer/fr.md");
});

it("requires complete notices and the AI policy before returning any configuration", () => {
  for (const file of ["privacy/ja.md", "terms/en.md", "ai-policy/en.md", "principles-footer/en.md"]) {
    const fixture = copy();
    fs.unlinkSync(path.join(fixture.directory, file));
    expect(fixture.load).toThrow(file);
  }
});

it.each(["principles-rules-status", "principles-objections-contact"] as const)("validates every %s edition at loading and startup, with English fallback", kind => {
  const fixture = copy();
  vi.stubEnv("TOMOLA_OPERATOR_DIR", fixture.directory);
  const english = fs.readFileSync(path.join(fixture.directory, kind, "en.md"), "utf8");
  expect(operatorDocument(kind, "fr")).toBe(english);
  expect(operatorDocument(kind, "ja")).toBe(fs.readFileSync(path.join(fixture.directory, kind, "ja.md"), "utf8"));
  fs.writeFileSync(path.join(fixture.directory, kind, "fr.md"), "French operator information.");
  expect(fixture.load().documents[kind].fr).toBe("French operator information.");
  for (const locale of ["en", "ja", "fr"]) {
    const file = path.join(fixture.directory, kind, `${locale}.md`);
    const original = fs.readFileSync(file, "utf8");
    for (const invalid of ["", " \n", "REPLACE_ME", "【fill in】"]) {
      fs.writeFileSync(file, invalid);
      expect(fixture.load).toThrow(`${kind}/${locale}.md`);
      expect(() => assertStartupConfig({ NODE_ENV: "development", TOMOLA_OPERATOR_DIR: fixture.directory })).toThrow(`${kind}/${locale}.md`);
    }
    fs.writeFileSync(file, original);
    if (locale !== "fr") {
      fs.unlinkSync(file);
      expect(fixture.load).toThrow(`${kind}/${locale}.md`);
      expect(() => assertStartupConfig({ NODE_ENV: "development", TOMOLA_OPERATOR_DIR: fixture.directory })).toThrow(`${kind}/${locale}.md`);
      fs.writeFileSync(file, original);
    }
  }
  fs.rmSync(path.join(fixture.directory, kind), { recursive: true });
  expect(fixture.load).toThrow(`missing document directory ${kind}`);
});

function languagesNoteFixture() {
  const { directory } = copy();
  const folder = path.join(directory, "languages-note");
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, "en.md"), " \n The trial started with two groups. \n\n");
  fs.writeFileSync(path.join(folder, "ja.md"), "試行は二つのグループで始まりました。\n");
  return { directory, folder };
}

it("allows startup without the optional languages note", () => {
  vi.stubEnv("TOMOLA_OPERATOR_DIR", copy().directory);
  expect(() => assertStartupConfig()).not.toThrow();
  expect(operatorDocument("languages-note", "en")).toBeNull();
});

it("loads trimmed languages notes and falls back to English for missing editions", () => {
  const { directory, folder } = languagesNoteFixture();
  fs.writeFileSync(path.join(folder, "fr.md"), "L’essai a commencé\r\navec deux groupes.\r\n");
  vi.stubEnv("TOMOLA_OPERATOR_DIR", directory);
  expect(() => assertStartupConfig()).not.toThrow();
  expect(operatorDocument("languages-note", "ja")).toBe("試行は二つのグループで始まりました。");
  expect(operatorDocument("languages-note", "fr")).toBe("L’essai a commencé\r\navec deux groupes.");
  expect(operatorDocument("languages-note", "ko")).toBe("The trial started with two groups.");
});

it.each(["en", "ja"])("requires the %s languages note edition when the directory exists", locale => {
  const { directory, folder } = languagesNoteFixture();
  fs.unlinkSync(path.join(folder, `${locale}.md`));
  expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: directory })).toThrow(`languages-note/${locale}.md`);
});

it.each([
  [" \n", "is empty or contains a placeholder"],
  ["【fill in】", "is empty or contains a placeholder"],
  ["First paragraph.\r\n \t\r\nSecond paragraph.", "must contain a single paragraph of plain text"],
])("rejects an invalid languages note edition at startup (%#)", (content, error) => {
  const { directory, folder } = languagesNoteFixture();
  fs.writeFileSync(path.join(folder, "fr.md"), content);
  expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: directory })).toThrow(`Operator settings: languages-note/fr.md ${error}`);
});

it.each(["file", "dangling symlink"])("rejects a languages note directory that is a %s", entry => {
  const { directory } = copy();
  const folder = path.join(directory, "languages-note");
  if (entry === "file") fs.writeFileSync(folder, "Trial notes.");
  else fs.symlinkSync("missing-target", folder);
  expect(() => assertStartupConfig({ NODE_ENV: "test", TOMOLA_OPERATOR_DIR: directory })).toThrow("Operator settings: unreadable document directory languages-note");
});

it("rejects participation copy left over from the example after other settings are configured", () => {
  const fixture = copy();
  const example = JSON.parse(fs.readFileSync("deploy/operator.example/operator.json", "utf8"));
  fixture.settings.participation.copy = example.participation.copy;
  fixture.save();
  expect(fixture.load).toThrow("placeholder");
});

it.each(["en", "ja", "fr"])("sends only the %s interface copy and name, with English fallback for missing editions", locale => {
  const config = loadOperatorConfig();
  const settings = publicOperatorSettings(locale);
  expect(settings.name).toEqual({ [locale]: config.name[locale] ?? config.name.en });
  expect(settings.participation.copy).toEqual({ [locale]: config.participation.copy[locale] ?? config.participation.copy.en });
  expect(settings.copy).toEqual({ [locale]: operatorCopy(config, locale) });
  expect(settings.participation.excludedResidenceCountries).toEqual(config.participation.excludedResidenceCountries);
  expect(settings).not.toHaveProperty("documents");
});

it.each(["en", "ja"])("rejects every missing or placeholder operator copy field at loading and startup in %s", locale => {
  const fixture = copy();
  const original = { ...fixture.settings.copy[locale] };
  for (const field of Object.keys(original)) {
    delete fixture.settings.copy[locale][field]; fixture.save();
    expect(fixture.load, field).toThrow(`copy.${locale}.${field}`);
    expect(() => assertStartupConfig({ NODE_ENV: "development", TOMOLA_OPERATOR_DIR: fixture.directory }), field).toThrow(`copy.${locale}.${field}`);
    fixture.settings.copy[locale] = { ...original, [field]: `REPLACE_ME: ${original[field] ?? (field === "adultError" ? "site wording {age}" : "site wording")}` }; fixture.save();
    expect(fixture.load, field).toThrow("placeholder");
    expect(() => assertStartupConfig({ NODE_ENV: "development", TOMOLA_OPERATOR_DIR: fixture.directory }), field).toThrow("placeholder");
    fixture.settings.copy[locale] = { ...original };
  }
});

it("requires complete language editions and validates privacy and age interpolation", () => {
  const fixture = copy();
  for (const field of ["aiRecipient", "stanceDisclosure", "stanceConsent", "trainingPolicy", "chatProvider", "chatProviderChange"]) {
    const original = fixture.settings.copy.en[field];
    fixture.settings.copy.en[field] = null; fixture.save();
    expect(fixture.load, field).toThrow(`copy.en.${field}`);
    fixture.settings.copy.en[field] = original;
  }
  for (const value of ["Missing link", "{privacy} and {privacy}", "{privacy} {other}"]) {
    fixture.settings.copy.en.chatProvider = value; fixture.save();
    expect(fixture.load).toThrow("copy.en.chatProvider");
  }
  fixture.settings.copy.en.chatProvider = "See {privacy}.";
  fixture.settings.copy.en.adultError = "Confirm your age."; fixture.save();
  expect(fixture.load).toThrow("copy.en.adultError");
  fixture.settings.copy.en.adultError = "You must be {age} or older.";
  fixture.settings.copy.fr = { chatProvider: "See {privacy}." }; fixture.save();
  expect(fixture.load).toThrow("copy.fr");
});

it("selects one complete locale with English fallback and formats values without recursive substitution", () => {
  const config = copy().load();
  expect(operatorCopy(config, "ja")).toBe(config.copy.ja);
  expect(operatorCopy(config, "fr")).toBe(config.copy.en);
  expect(formatOperatorCopy("{privacy}: {age}", { privacy: "$& {age}", age: 23 })).toBe("$& {age}: 23");
});

it("keeps a configured test banner out of public settings in both site stages", () => {
  const fixture = copy();
  fixture.settings.copy.en.testSiteNotice = "A site-specific test banner."; fixture.save();
  vi.stubEnv("TOMOLA_OPERATOR_DIR", fixture.directory);
  for (const stage of ["", "test"]) {
    vi.stubEnv("TOMOLA_SITE_STAGE", stage);
    expect(publicOperatorSettings("en").copy.en.testSiteNotice).toBeNull();
    expect(fixture.load().copy.en.testSiteNotice).toBe(fixture.settings.copy.en.testSiteNotice);
  }
});

it("accepts configured documents and explicit zero-age, no-exclusion and no-agreement policies", () => {
  const fixture = copy();
  Object.assign(fixture.settings.participation, { minimumAge: 0, excludedResidenceCountries: [], requireTrialConsent: false }); fixture.save();
  const config = fixture.load();
  expect(config.documents.privacy.ja).toBe(fs.readFileSync(path.join(fixture.directory, "privacy/ja.md"), "utf8"));
  expect(validateTrialInput({ residenceCountry: "CN", adult: false, agree: false, version: config.participation.trialConsentVersion }, config.participation)).toBeNull();
});

it("uses the configured eligibility and independent versions without coupling age or country restrictions to agreement", () => {
  const policy = { ...copy().load().participation, minimumAge: 21, excludedResidenceCountries: ["JP"], requireTrialConsent: false, trialConsentVersion: 8, stanceConsentVersion: 6 };
  const input = { residenceCountry: "US", adult: true, agree: false, version: policy.trialConsentVersion };
  expect(validateTrialInput(input, policy)).toBeNull();
  expect(validateTrialInput({ ...input, residenceCountry: "JP" }, policy)).toBe("country_excluded");
  expect(validateTrialInput({ ...input, adult: false }, policy)).toBe("adult_required");
  expect(validateTrialInput({ ...input, version: 7 }, policy)).toBe("trial_consent_required");
  const accepted = { residenceCountry: "US", adultConfirmedAt: new Date(), trialConsentVersion: 8, trialConsentAt: new Date() };
  expect(needsTrialConsent(accepted, policy)).toBe(false);
  expect(needsTrialConsent({ ...accepted, trialConsentVersion: 7 }, policy)).toBe(true);
  expect(hasStanceConsent({ stanceConsentVersion: 6, stanceConsentAt: new Date() }, policy)).toBe(true);
  expect(hasStanceConsent({ stanceConsentVersion: 5, stanceConsentAt: new Date() }, policy)).toBe(false);
});
