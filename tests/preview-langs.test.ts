import { LANGS } from "~/lib/languages";
import { shellLabels } from "~/lib/shell-labels.server";
import { SHELL_LABEL_KEYS } from "~/lib/shell-labels";
import { AI_USE_DEFINITIONS } from "~/lib/ai-use-registry.server";
import { footerNotices } from "~/lib/notices.server";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createElement } from "react";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewLangs, assertEnabledLangsConfigured, assertEnabledLangsReviewed } from "~/lib/enabled-langs.server";
import { computeReviewCounts, parseReviewCounts } from "~/lib/i18n/review-counts";
import { OPERATOR_ONLY_KEYS } from "~/lib/i18n/operator-keys";
import { initialHashes } from "~/lib/i18n/source-hashes";
import { markVerified } from "~/lib/i18n/verification";
import { SiteFooter } from "~/components/site-footer";
import { setTestLocale } from "./stubs/paraglide-runtime";
import { renderInRouter } from "./helpers/render-in-router";

vi.mock("~/paraglide/messages.js", async () => ({ m: (await import("./helpers/messages-json")).jsonMessages() }));

const clean = { unverified: 0, unverifiedPublic: 0, missing: 0, stale: 0 };
const env = { NODE_ENV: "production", ENABLED_LANGS: "ja,en,fr", PREVIEW_LANGS: "fr" };
afterEach(() => setTestLocale("en"));

describe("preview configuration and release gate", () => {
  it("parses case, whitespace and duplicates; absent or blank means no previews", () => {
    expect(previewLangs({ ENABLED_LANGS: "fr,zh-Hant", PREVIEW_LANGS: " FR,zh-hant,fr, " })).toEqual(["fr", "zh-Hant"]);
    expect(previewLangs({})).toEqual([]);
    expect(previewLangs({ PREVIEW_LANGS: " " })).toEqual([]);
  });
  it.each(["ja", "en", "de", "xx", ",", "fr,ja"])("refuses %s at startup in every environment", PREVIEW_LANGS => {
    for (const NODE_ENV of ["production", "development", "test"]) expect(() => assertEnabledLangsConfigured({ ...env, NODE_ENV, PREVIEW_LANGS })).toThrow(/PREVIEW_LANGS/);
  });
  it("retains missing counts but exempts only operator-only keys in a preview", () => {
    const source = { nav_usage: "Usage", field_body: "Body", mod_heading: "Moderation" };
    const countsFor = (fr: Record<string, string>) => {
      const files = { ja: source, en: source, fr };
      return parseReviewCounts(computeReviewCounts(source, files, initialHashes(source, files), {}, {}))!;
    };
    const operator = countsFor({ field_body: "Texte", mod_heading: "Modération" });
    expect(operator.fr).toMatchObject({ missing: 1, missingPublic: 0 });
    expect(() => assertEnabledLangsReviewed(env, operator)).not.toThrow();
    expect(() => assertEnabledLangsReviewed({ ...env, PREVIEW_LANGS: "" }, operator)).toThrow("1 missing");
    for (const counts of [countsFor({ field_body: "Texte" }), countsFor({ mod_heading: "Modération" })]) {
      expect(counts.fr).toMatchObject({ missing: 2, missingPublic: 1 });
      expect(() => assertEnabledLangsReviewed(env, counts)).toThrow("missing");
    }
    const files = { ja: source, en: source, fr: source };
    const hashes = initialHashes(source, files);
    hashes.fr.nav_usage = "obsolete";
    expect(() => assertEnabledLangsReviewed(env, computeReviewCounts(source, files, hashes, {}, {}))).toThrow("stale");
    for (const missingPublic of [-1, 0.5, 2, null]) {
      expect(parseReviewCounts({ fr: { ...operator.fr, missingPublic } })).toBeNull();
    }
  });
  it("permits unchecked public translations only with an explicit preview", () => {
    const counts = { ja: clean, en: clean, fr: { ...clean, unverified: 30, unverifiedPublic: 10 } };
    expect(() => assertEnabledLangsReviewed(env, counts)).not.toThrow();
    expect(() => assertEnabledLangsReviewed({ ...env, PREVIEW_LANGS: "" }, counts)).toThrow("10 unchecked public");
    expect(() => assertEnabledLangsReviewed({ ...env, PREVIEW_LANGS: "" }, { ...counts, fr: { ...counts.fr, unverifiedPublic: 0 } })).not.toThrow();
    expect(() => assertEnabledLangsReviewed(env, { ...counts, fr: { ...counts.fr, missing: 1 } })).toThrow("1 missing");
    for (const field of ["missing", "stale"] as const) expect(() => assertEnabledLangsReviewed(env, { ...counts, fr: { ...counts.fr, [field]: 1 } })).toThrow(field);
    expect(parseReviewCounts({ fr: { ...clean, unverifiedPublic: 1 } })).toBeNull();
    expect(parseReviewCounts({ fr: { unverified: 0, missing: 0, stale: 0 } })).toBeNull();
  });
});

it("the operator-only set matches actual screen uses and excludes shared or moderator messages", () => {
  const routes = new Set(["connection", "usage", "metrics", "metrics-articles", "observation", "invitations", "roles", "ai-question-reports"].map(name => `app/routes/admin-${name}.tsx`));
  routes.add("app/components/quality-metrics.tsx");
  routes.add("app/components/reading-metrics.tsx");
  routes.add("app/components/operator-metrics.tsx");
  routes.add("app/components/shared-invitation-uses-table.tsx");
  // The registrations table counts as an operator screen only while operator-only pages render it.
  const usesTablePages = fs.readdirSync("app", { recursive: true }).map(String)
    .filter(file => /\.tsx?$/.test(file) && fs.readFileSync(`app/${file}`, "utf8").includes("~/components/shared-invitation-uses-table"));
  expect(usesTablePages.sort()).toEqual(["routes/admin-invitations.tsx", "routes/invites-shared.tsx"]);
  // Only listed operators see these controls on otherwise shared screens.
  const operatorControls = new Set(["invites_tab_bulk", "invites_tab_one", "operator_contact_admin", "operator_last_method", "reauth_for_operator", "nav_connection", "nav_usage", "nav_metrics", "nav_observation", "nav_invitations", "nav_roles"]);
  const admin = new Set<string>(); const other = new Set<string>();
  for (const file of fs.readdirSync("app", { recursive: true }).map(String).filter(file => /\.tsx?$/.test(file) && !file.startsWith("paraglide/"))) {
    const name = `app/${file}`;
    const ast = ts.createSourceFile(name, fs.readFileSync(name, "utf8"), ts.ScriptTarget.Latest, true);
    const importsMessages = ast.statements.some(node => ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "~/paraglide/messages.js");
    if (!importsMessages) continue;
    const visit = (node: ts.Node) => {
      if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "m") (routes.has(name) ? admin : other).add(node.name.text);
      if (ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "m") {
        if (name === "app/lib/shell-labels.server.ts") {
          for (const key of SHELL_LABEL_KEYS) other.add(key);
        } else if (name === "app/lib/ai-use-page.server.ts") {
          for (const definition of Object.values(AI_USE_DEFINITIONS)) {
            other.add(definition.label);
            other.add(definition.sent);
          }
        } else throw new Error(`Computed message key requires an explicit use analysis: ${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  const expected = new Set([...admin].filter(key => !other.has(key)).concat([...operatorControls]));
  expect([...OPERATOR_ONLY_KEYS].sort()).toEqual([...expected].sort());
  expect(OPERATOR_ONLY_KEYS.has("stance_agree")).toBe(false);
  expect(OPERATOR_ONLY_KEYS.has("mod_heading")).toBe(false);
  expect(OPERATOR_ONLY_KEYS.has("quality_eval_title")).toBe(true);
  expect(OPERATOR_ONLY_KEYS.has("quality_eval_config_changed")).toBe(true);
  expect(OPERATOR_ONLY_KEYS.has("metrics_col_rate")).toBe(false);
  expect(OPERATOR_ONLY_KEYS.has("metrics_unobserved")).toBe(true);
  expect(OPERATOR_ONLY_KEYS.has("ai_use_post_ask")).toBe(false);
  expect(OPERATOR_ONLY_KEYS.has("post_ask_reports_title")).toBe(true);
});

it("counts both review totals and lets the CLI pass when only operator strings are unchecked", () => {
  const source = { $schema: "s", nav_usage: "Usage", field_body: "Body" };
  const files = { en: source, ja: source, fr: { ...source, nav_usage: "Utilisation", field_body: "Texte" } };
  const hashes = initialHashes(source, files);
  const verified = markVerified({}, "fr", source, files.fr, ["field_body"]).verified;
  const counts = computeReviewCounts(source, files, hashes, verified, {});
  expect(counts.fr).toMatchObject({ unverified: 1, unverifiedPublic: 0 });
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "i18n-preview-"));
  try {
    for (const lang of LANGS) fs.writeFileSync(path.join(dir, `${lang}.json`), JSON.stringify(files[lang as keyof typeof files] ?? source));
    const allFiles = Object.fromEntries(LANGS.map(lang => [lang, files[lang as keyof typeof files] ?? source]));
    fs.writeFileSync(path.join(dir, ".source-hashes.json"), JSON.stringify(initialHashes(source, allFiles)));
    fs.writeFileSync(path.join(dir, ".verified.json"), JSON.stringify(verified));
    const result = spawnSync("pnpm", ["exec", "tsx", "scripts/i18n-translate.ts", "--check", "--require-verified", "--lang", "fr"], { env: { ...process.env, GEMINI_API_KEY: "", ANTHROPIC_API_KEY: "", I18N_MESSAGES_DIR: dir }, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("fr 1");
    expect(result.stdout).toContain("unverified excluding operator-only strings: fr 0");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

it("shows the notice on the login footer only for the current preview locale", async () => {
  setTestLocale("fr");
  const render = (langs: readonly ("fr" | "de")[]) => renderInRouter(() => createElement(SiteFooter, { labels: shellLabels(), sourceUrl: null, ...footerNotices("fr", langs) }), "/login");
  expect(await render(["fr"])).toContain('role="note"');
  expect(await render([])).not.toContain('role="note"');
  expect(await render(["de"])).not.toContain('role="note"');
});
