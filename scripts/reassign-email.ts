import { cliOutput, isMain, runCli, type CliOutput } from "./cli";
import { closeDb, getOperatorDb, type Db } from "../app/lib/db/client.server";
import { findPreviousEmail, reassignEmail } from "../app/lib/auth/reassign-email.server";
import { SigningError } from "../app/lib/signing.server";

const usage = `usage: pnpm exec tsx scripts/reassign-email.ts find <previous-email>
       pnpm exec tsx scripts/reassign-email.ts <operator-email> <username> <new-email> '<reason>' '<identity verification method and result>' [--apply]`;

export async function runReassignEmailCli(argv: string[], openDb: () => Promise<Db> = getOperatorDb, output: CliOutput = cliOutput) {
  const find = argv[0] === "find";
  const apply = argv.length === 6 && argv[5] === "--apply";
  if (find ? argv.length !== 2 : argv.length !== 5 && !apply) { output.error(usage); return 1; }
  const db = await openDb();
  try {
    if (find) {
      const matches = await findPreviousEmail(db, argv[1]);
      output.log("An address match only locates possible accounts. Verify identity independently.");
      if (!matches.length) output.log("No current address history matches.");
      for (const match of matches) output.log(`@${match.handle}  ${match.changedAt.toISOString()}`);
      return 0;
    }
    const [operatorEmail, handle, email, reason, identityVerification] = argv;
    const result = await reassignEmail(db, { operatorEmail, handle, email, reason, identityVerification, apply });
    if (result.applied) output.log(`Reassigned @${result.handle} to ${result.email}. Sign-in credentials revoked and notices queued.`);
    else output.log(`Would reassign @${result.handle} to ${result.email}, revoke existing sign-in credentials and API access, and queue notices to both addresses. Use --apply to proceed.`);
    return 0;
  } catch (error) {
    // Do not print driver errors that may contain addresses or audit records.
    output.error(error instanceof SigningError ? `Email reassignment refused (${error.code}).` : "Email reassignment failed.");
    return 1;
  } finally {
    await closeDb(db);
  }
}

if (isMain(import.meta.url)) process.exitCode = await runCli(() => runReassignEmailCli(process.argv.slice(2)));
