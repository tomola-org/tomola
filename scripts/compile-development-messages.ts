import { spawnSync } from "node:child_process";
import { paraglideOutputStructure } from "./paraglide-output.ts";

export const developmentMessageCompileArgs = [
  "exec", "paraglide-js", "compile",
  "--project", "./project.inlang",
  "--outdir", "./app/paraglide",
  "--emit-ts-declarations",
  "--output-structure", paraglideOutputStructure.serve,
  "--strategy", "custom-htmlLang", "baseLocale",
];

if (import.meta.main) {
  const generated = spawnSync("pnpm", developmentMessageCompileArgs, { stdio: "inherit" });
  if (generated.error) throw generated.error;
  process.exitCode = generated.status ?? 1;
}
