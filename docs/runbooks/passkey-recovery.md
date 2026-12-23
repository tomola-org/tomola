# Manual passkey recovery

Use this procedure when a member who uses passkey-only sign-in has lost all usable passkeys. For a listed operator, first follow [Restoring operator access](#restoring-operator-access). Other members can sign in through an available method and register a replacement in settings.

1. Verify the member through a separate contact channel known before the request, or document the basis on which you personally know the member. A reply from the member’s email address alone is insufficient. Record the method, time, and operator who verified the identity. Omit sensitive evidence such as identity document numbers or answers to secret questions.
2. Confirm the database, `BETTER_AUTH_URL` and `OPERATOR_EMAILS` for the intended environment. Run the command as a registered operator using an account other than the member’s. Both the reason and the verification method are required and kept in the recovery audit record.

```sh
pnpm exec tsx --env-file-if-exists=.env scripts/recover-passkeys.ts operator@example.org member@example.org \
  'Member reported losing access to all passkeys' 'Verified in a call to the previously recorded number. Operator and time recorded.'
```

For Docker Compose, run the command in the app container:

```sh
docker compose exec app pnpm exec tsx scripts/recover-passkeys.ts operator@example.org member@example.org \
  'Member reported losing access to all passkeys' 'Verified in a call to the previously recorded number. Operator and time recorded.'
```

3. The command revokes the member’s old passkeys, challenges, previous recovery permit, outstanding email sign-in codes and links, sessions, API tokens, MCP connections, and Open in AI links. The worker sends a dedicated registration link to the account’s email address. The link permits one registration with user verification within 30 minutes of issuance. A successful registration consumes the permit, records the completion time in the recovery log, and opens a passkey session while preserving the login preference.
4. Ask the member to try logging in with the new key. If the permit expires, check the identity evidence before issuing a new one. Verify delivery through the job status if the member does not receive the link.

Historical signatures and their public keys remain available through the personal export. Use the device or credential provider’s backup options to establish a second working way to use a passkey.

## Restoring operator access

If another usable method remains, the operator can verify with it and register a replacement in Settings. For a listed operator, email cannot authorize a change, even with zero registered methods. Both Settings and the server removal commands preserve at least one usable method. A linked Google account counts only while Google sign-in is enabled and the member allows it. Every removal clears verification in all of the listed operator's sessions. It leaves the sessions signed in.

If no method works, the server administrator must coordinate recovery.

1. Verify the person's identity independently, as in step 1 above. Confirm control of the mailbox before using email for recovery.
2. Remove the address from `OPERATOR_EMAILS` on every serving process and confirm the member no longer has operator access. Keep access to the server configuration. Arrange a separate verified operator if a server command is needed.
3. Revoke old access and review the registered methods with the member. Remove lost or unfamiliar methods. For passkey-only accounts use the recovery command above. Otherwise have the ordinary member sign in, register a replacement passkey or link Google in Settings, and test sign-in.
4. Confirm independently that the new registration and any remaining methods belong to the intended person. Only then [restore the appointment](../deploy.md#operator-access) on all processes. Check operator access with the replacement method.

## List or remove a member’s sign-in methods

Use a registered operator account other than the member’s. Check the environment and the member’s address before running a command. To remove a particular passkey, use the ID shown by the list command. Each removal requires a reason and `--confirm`.

```sh
pnpm exec tsx --env-file-if-exists=.env scripts/recover-passkeys.ts list-passkeys operator@example.org member@example.org
pnpm exec tsx --env-file-if-exists=.env scripts/recover-passkeys.ts remove-passkey operator@example.org member@example.org '<passkey-id>' 'Member confirmed the device was lost' --confirm
pnpm exec tsx --env-file-if-exists=.env scripts/recover-passkeys.ts remove-all-passkeys operator@example.org member@example.org 'Member asked to replace all keys' --confirm
pnpm exec tsx --env-file-if-exists=.env scripts/recover-passkeys.ts unlink-google operator@example.org member@example.org 'Member asked to disconnect Google' --confirm
```

For Docker Compose, run the same commands with `docker compose exec app` and omit `--env-file-if-exists=.env`. Store the removal receipt in the private incident record. It contains the operator and member IDs, the affected record IDs, the reason, and the time. The worker emails the member about each removed passkey or Google disconnection.

A member who uses passkey-only sign-in must keep at least one passkey. To replace all their keys, follow the recovery procedure above. Use the credential revocation action in the operator’s member search when you also need to end sessions and other active access.
