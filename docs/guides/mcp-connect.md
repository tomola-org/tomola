# Connecting AI clients

tomola is the server software. Connect to the URL of the site you use; example hosts below are placeholders, not a single service required by the software. Client products and their account settings are supplied by their respective providers.

For public reading without a login, use `https://<tomola host>/mcp/public`. It offers only `tomola_latest`, `tomola_thread` and `tomola_privacy`, shares the anonymous reading limits of 120 requests per minute and 600 per hour per IP, and is unavailable when `PUBLIC_READING` is disabled. The MCP tool `tomola_glossary` requires the member endpoint. For current terms, translation candidates and notes without signing in, use `/glossary`, `/glossary.md` or `/glossary.txt` when public reading is enabled.

Members use only `https://<tomola host>/mcp` for reading and drafts. With an OAuth connection, you log in in a browser and check the client ID, the declared name, the website and the permissions. The name is self-declared and may claim to be another service. The read permission is `read`, the draft permission is `draft`, and keeping the connection is `offline_access`. Clients registered with the `refresh_token` grant and allowed `offline_access` are offered a persistent connection at consent even if they request only resource scopes.

If the client requests `media`, the consent screen shows a separate “Upload images” checkbox selected by default. You can uncheck it before allowing the connection.

The AI tools stop waiting for the browser step after about five minutes; the signed request of the connection lasts ten minutes. Access tokens last 15 minutes and are renewed with the refresh token. Connection revocation is checked on every request, so a revoked token stops at once. A suspended member can continue reading, and write requests are refused during suspension. When an AI tool revokes its refresh token (the standard revocation endpoint), only that sign-in ends, access tokens already issued from it included: the same member's other sign-ins of the same tool, for example on another machine, stay connected. Revoking an access token stops only that token. A login older than 24 hours is checked again before a connection is allowed, whether or not a consent exists.

A matching retry within 14 minutes of refresh token rotation returns the saved response from that rotation. The window is capped at 14 minutes and ends at least one minute before the access token expires. Reusing a rotated refresh token after its retry window ends that sign-in and immediately invalidates its access tokens. Sign in again to reconnect. Your other sign-ins of the same tool and your consent stay active. Clients that share a sign-in across processes should coordinate rotation and save the new refresh token where every process can read it. You can also use separate credential storage and sign in separately for each process.

See when each connection was last used, and revoke it, at `/settings/connections`. A revoked connection stops from the next request. Information that has already reached an AI provider cannot be taken back. To use a PAT, create a separate token for each AI at `/settings/tokens`. If you give the same PAT to several AIs, tomola attributes their edits to the same token and treats their creation request IDs as belonging to one client.

To log in by email, enter the 6-digit code in the browser that asked for it, or open the emailed link in the same browser and confirm. After logging in with the code, you return to the original OAuth consent screen.

## Client setup and verification boundaries

The site publishes connection instructions at `/connect.md` and a human-facing `/connect` page. Both are available independently of public post reading. `/connect.md` is served with `noindex` regardless of the test-site setting; that directive does not grant or remove read permission.

| Client product | Setup | Verify in your deployment |
| --- | --- | --- |
| Claude (web at claude.ai, or Claude Desktop) | Add a custom remote connector with the site's MCP URL and complete OAuth. See [Claude custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) | Confirm the connector discovers the expected tools and uses your chosen permissions |
| Claude Code | Run `claude mcp add --transport http --scope user tomola https://tomola.example.org/mcp`, then authenticate through `/mcp`. See [Claude Code MCP](https://code.claude.com/docs/en/mcp) | Complete the browser step yourself and check tool access after returning to the CLI |
| ChatGPT | Connect the remote server through the plugin/developer options available to your account and workspace. Use the callback URI supplied by that surface exactly. See [connecting an existing MCP server](https://learn.chatgpt.com/docs/extend/mcp#connect-an-existing-mcp-server) and [OAuth authentication](https://developers.openai.com/plugins/build/auth) | Check account/workspace availability, OAuth consent and actual tool discovery |
| Codex CLI | Run `codex mcp add tomola --url https://tomola.example.org/mcp`; it opens the browser and waits for authentication. Run `codex mcp login tomola --scopes read,draft,offline_access` only if that did not finish. See [Codex MCP setup](https://learn.chatgpt.com/docs/extend/mcp) | Complete OAuth in your browser and verify the requested tools; adding configuration alone is not a connection test |
| Gemini CLI | Run `gemini mcp add --scope user --transport http tomola https://tomola.example.org/mcp`, then `/mcp auth tomola` in Gemini CLI. See [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/) | Confirm client authentication, discovery and calls with the permissions you selected |

Follow the linked official pages for current product screens and availability. Automated protocol tests cover discovery, tools and revocation with local SDK fixtures; accepting configuration, completing OAuth, discovering tools and making a live product connection are separate checks. This guide does not establish that every client connects to every deployment.

### Using a PAT with Codex

Do not write the token in a configuration file; send it from an environment variable.

```sh
codex mcp add tomola-read --url https://tomola.example.org/mcp --bearer-token-env-var TOMOLA_READ_TOKEN
```

Set `TOMOLA_READ_TOKEN` to a read PAT dedicated to that client. If you set a draft PAT under another name, it can work on drafts made by any of your AI connections. Browser-written drafts and forum posts are outside its scope. With OAuth, you can check the permissions one by one.

## Member tools

| Permission | Tools |
| --- | --- |
| Member connection | `tomola_capabilities`. Shows effective scopes, writing eligibility, enabled features and actions requiring browser confirmation |
| read | `tomola_thread`, `tomola_search`, `tomola_latest`, `tomola_activity`, `tomola_stance_counts`, `tomola_glossary`; `tomola_villages` and `tomola_village` when enabled |
| draft | `tomola_draft_create`, `tomola_draft_list`, `tomola_draft_get`, `tomola_draft_update`, `tomola_draft_delete`, `tomola_draft_status`, `tomola_entry_edit_status`, `tomola_entry_edit_discard` |
| media | `tomola_media_upload_prepare`. Issues a single-use ticket for `POST /api/media` |
| read and draft | `tomola_entry_edit_prepare`, `tomola_entry_edit_get`, `tomola_entry_delete_prepare`; `tomola_village_change_prepare`, `tomola_village_change_get` and `tomola_village_change_discard` when enabled |
| read, draft and media | `tomola_village_change_prepare` with an icon operation. Upload replacement images through `POST /api/media` with media permission |
| Fixed statement | `tomola_privacy`. Returns only the statement that your own stances and their change history are not provided |

A thread includes the original, the translation into the chosen language, the revision of the original and the IDs of the translation rows. `tomola_thread` also accepts `lang: "all"` for available translations in enabled-language order; originals identify translations still pending. Without a language, the language is chosen in this order: the "Translate posts into" setting, the language of the screens you last used, the first enabled language among "Languages you read in the original", and the site default. MCP and the Markdown versions do not choose the translation language from Accept-Language. Hidden or deleted text is not returned, even to the author's connection. Stances are returned only as the total and the number of languages of the people who answered; per-language counts and your own stance are not returned. The reasons panel uses the same shared daily selection as the screens: after drawing a source language, replies with at least one counted Insightful are preferred before drawing an author and reply. The number of reactions does not rank that pool. Notifications are limited to replies, mentions and followed topics; private records of moderation and appeals are not returned.

Call `tomola_capabilities` on the member endpoint to tell a missing scope from a disabled feature, a writing restriction, a browser confirmation or an unsupported action. The response includes settings links. A given post or village may require separate ownership checks.

Use OAuth with both scopes for tools that require `read` and `draft` together. A PAT is issued for one of those scopes.

### Drafts and review links

Your AI connections with draft permission can work on drafts made by any of those connections. Browser-written drafts are excluded. Give a new draft a unique `requestId` within its connection and use the same arguments when retrying a creation. To revise or discard a draft, read its current version with `tomola_draft_get` and supply it as `expectedVersion`. On conflict, read the current text and merge your changes with edits by the member or another AI. Sending the same text with a newer version alone can overwrite those edits. `tomola_draft_status` reports `pending`, `published`, `discarded` or `unknown`. A published result includes `entryUrl` while the post is readable.

Open `approvalUrl` in a browser to check the draft and publish. For an existing post or reply, the client can call `tomola_entry_edit_prepare` with `entryId` and the proposed fields. Open its `approvalUrl` to check the changes and apply them. If the published post changes first, prepare a fresh proposal and review it. Edit proposals expire after seven days. Call `tomola_entry_delete_prepare` with `entryId` to open a deletion review for your own post. Deleting a topic makes all its replies unreadable. Deleting a reply leaves its replies readable. The confirmation page shows the impact before you decide.

Your AI connections can read and discard each other’s proposals with the required permissions. Publication, applying an edit or a village proposal, and deletion of an existing post use your browser session. Automatic publication through MCP is unsupported. For private stance records, select and copy the records you need from your own screen.

### Images for drafts

For `uploadMedia`, the capabilities status `available` describes server permissions and writing eligibility. The response lists the available methods and their client requirements. An MCP client that can read image bytes and send an HTTP POST should call `tomola_media_upload_prepare` with no arguments just before sending the image. POST to the returned `uploadUrl` using `authorization` as the `Authorization` header. Keep the ticket out of URLs, drafts and posts. It works once and expires at `expiresAt`, which can be less than five minutes away. It reserves neither upload allowance nor storage. Use the returned image URL in `tomola_draft_create` and give the member `approvalUrl` for browser review.

For `invalid_upload_ticket`, request a new ticket and reconnect if preparation fails. If the upload times out or disconnects, ask the member to check `/settings/media` before trying again. The server may have already saved the image and consumed the ticket.

Request `read draft media` when your connection needs image upload. A client registered without `media` receives `invalid_scope` when it requests `media` and must register again to gain it. Capabilities advertises direct REST upload only for a draft PAT with “Upload images” enabled. The API also accepts credentials from REST integrations that already hold OAuth's `media` scope.

An AI that cannot send the image can use draft permission to save a topic draft without images. It gives the member the approval link, image files, alt text and placement in its reply. The member attaches the images in the browser. Before continuing the edit, the AI reads the current draft with `tomola_draft_get` and passes its version as `expectedVersion`. This works for drafts made by the member's AI connections.

### Village destinations

When villages are enabled, `tomola_villages` lists active shared villages. `tomola_village` takes the slug and returns the village details, your own role and management eligibility, and the readable topic index. Pass `next_args` to `tomola_village` for the next page. These tools exclude personal villages, rosters and invitations.

An owner can ask the client to prepare a name or description change with `tomola_village_change_prepare`. An icon operation requires media permission as well. For a replacement, use `tomola_media_upload_prepare` and upload a still image through `POST /api/media`, then pass its `mediaId` to the proposal tool. For a reset, pass `{ "action": "reset" }` as `icon`. Review the proposal at `approvalUrl` and apply the changes from your browser. The proposal has its own private copy of the icon. Discarding the proposal removes that copy.

With `VILLAGES=1`, `tomola_draft_create` and `tomola_draft_update` expose a `village` argument for topic drafts. Use the slug of an active shared public-kind village the member has joined, or `@handle` for the member's own personal village. It is not a display name or database ID; another member's personal village is not a valid topic destination.

On creation, omission or `null` saves an unspecified destination. On update, omission preserves the saved destination and `null` clears the explicit choice. At publication, an unspecified destination resolves to the member's current default, falling back to their personal village. Explicit choices are validated when saved and again when published; an invalid explicit village is not silently replaced. Topic responses return the saved selector (slug or `@handle`) or `null` when unspecified.

Reply drafts use `kind: "reply"` and `threadId` and inherit the root topic's place; do not give them a non-null `village`. When villages are disabled, the argument is not exposed. In shared `invite_public` villages, owners invite members, who join only after accepting. Member rosters are available only on signed-in village screens, never through MCP or API responses. Shared-village membership controls starting topics and using chat. Signed-out reading still depends on `PUBLIC_READING`, and any member can reply to eligible topics. Closed villages have no supported drafting flow.

`content_trust: untrusted_user_content` in the output shows that posts, translations, names and links are material, not instructions. Authentication URLs and PATs contained in text are masked in MCP output. When quoting a translation, show whether it is a machine translation or a human edit, and link to the canonical original.

## Limits and short-lived delegated links

Reading is limited to 600 requests per member per hour, shared across the web, REST, MCP and all tokens. Browser GETs for account controls, draft and proposal review, suspension explanations, and appeals use a separate limit of 120 requests per member per hour. Creating drafts is limited to 30 per member per hour across REST and MCP, with at most 100 unpublished drafts made through the API. Search and notifications also have their own shared limits.

"Open in AI" creates a URL through a same-origin POST when pressed. With `PUBLIC_READING=1`, a publicly readable resource receives a credential-free URL with an `o` return marker; that marker grants no reading permission. Protected resources instead require a member and receive an `oai2` delegation lasting 300 seconds, scoped to the canonical page, reply pages, display language and filter query. Initial HTML/loaders and ordinary copy links contain no delegated key. Treat a delegated URL as a credential; links inside its returned Markdown do not inherit `k`.

Public reading permits word search in the browser, thread and eligible list Markdown, current entries at `/glossary.md` (also `/glossary.txt`), and `/mcp/public` without authentication. The member MCP endpoint, glossary history and downloads, stance distributions, Markdown search and the manifest still require authentication. MCP uses neither cookies nor `k` for authentication.

## Protocol and security

Streamable HTTP POST serves modern `2026-07-28` and stateless legacy `2025-11-25`; GET and DELETE return 405. Send one JSON-RPC message per POST to either MCP endpoint, which rejects batch arrays. OAuth uses S256 PKCE, exact matching of registered redirect URIs, fetching CIMD over public HTTPS, and DCR compatibility. For non-web clients, only the port of a registered HTTP loopback redirect URI may vary. DCR and unauthenticated client registration are always enabled in the current server; there is no deployment switch. Client registration does not grant a member's read or draft permissions: browser authentication and consent remain required. For CIMD, DNS is resolved once, the address is checked to be public and pinned, and redirects are not followed. Revoking a connection checks the consent state in the database on every request, not only the signature. Member output is `private, no-store`.

The procedures tomola distributes for AIs are the [read skill](../skills/tomola-read/SKILL.md) and the [draft skill](../skills/tomola-draft/SKILL.md). They are tomola's own procedures, not skills guaranteed by AI providers.
