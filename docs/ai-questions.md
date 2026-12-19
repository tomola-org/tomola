# Private Nushi questions and writing discussions

Eligible signed-in members can follow **Ask Nushi privately** on a readable post, or in an eligible public or personal village. The separate question pages answer with citations from public materials. The browser-only POST handlers are `/t/:id/ask/action`, `/v/:slug/ask/action` and `/v/personal/:handle/ask/action`. Writing tools submit a draft excerpt only when explicitly requested. Markdown twins, API and MCP interfaces do not generate private answers.

The existing member and writing-eligibility gates apply to sending questions, reporting errors and saving reply drafts, including current participation consent and suspension restrictions. Anonymous readers never receive an entry link or an answer. The feature is disabled by default. Enabling it requires an operator to review the new data use and publish appropriate privacy information first.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `POST_ASK_AI` | unset | Set `1` to enable the entry, question page and POST handler. Unset or `0` disables them. |
| `POST_ASK_AI_MODEL` | Primary translation model | Use a model from the configured primary translation provider. Its existing key is reused. |
| `POST_ASK_AI_LLM_MONTHLY_BUDGET_USD` | `10` | Independent application-accounted monthly budget for private questions, writing discussions and their search embeddings. `0` stops calls. |
| `ASK_AI_MEMBER_DAILY_LIMIT` | `10` | Question attempts per member per UTC day, shared by question entry points. |
| `ASK_AI_IP_LIMIT` | `6` | Requests to generate answers per trusted client address in a fixed window. |
| `ASK_AI_IP_WINDOW_SECONDS` | `600` | Length of that fixed IP window. Proxy handling follows `TRUSTED_PROXY_HOPS`. |

Rate settings must be positive integers, at most 1,000,000. Budget settings must be non-negative finite decimal numbers representable as integer microdollars. Invalid enabled settings fail startup. Configuration is read on the server; never put model keys in browser code.

Ledger purpose `ask` has its own budget group, independent of public translation/moderation and chat. Admission and settlement use the existing atomic reservations. These are application accounting limits with conservative estimates, not a provider-enforced billing cap. Failed requests can still consume the daily allowance; a returned refusal or truncated output with reported usage is charged. No automatic paid answer retry is made. Public Nushi uses `ask_village` and a separate budget.

## Materials and verified quotations

Materials contain the post's original title/body, its selected translation into the reader's display language when available, and up to forty oldest readable replies with those translations. The shared visibility policy excludes deleted/hidden entries, deleted/hidden roots and unavailable places, including when the reader could otherwise review hidden content. When enabled for an eligible village, retrieval also includes related readable public posts, their public author supplements and the village knowledge shelf. Literal ranking of a recent public candidate set runs in memory, and semantic search sends only a transient query embedding to the database. Cross-village retrieval in a personal village is opt-in and limited to the current owner’s own topics and supplements in active shared public villages. Private drafts are supplied only by an explicit writing discussion request. Images and linked pages are not fetched. The total text limit is 24,000 UTF-16 units, with an 8,000-unit limit per original or translated field. Unicode boundaries are preserved. Omitted text or replies produce an explicit range warning; a limited range cannot establish absence from the whole discussion.

Public author supplements are included as separate evidence; see [Public AI supplements](ai-supplements.md) for their visibility, text normalization and citation translations.

A fixed system instruction is separate from a JSON envelope containing the question and untrusted materials. The provider has no browsing, publishing or delivery tools. JSON output must use supplied source IDs and exact original quotations; a supplied translation requires a checked quotation from that same translated field. The server normalizes whitespace and canonical Unicode, then checks substring existence. Unknown sources, invented/missing translations, arbitrary URLs, unknown handles, extra output fields and quotations outside the structured citation fields withhold the whole answer and increment verification-failure counts. Word-internal apostrophes in prose are allowed.

The server supplies author labels, post/reply/supplement categories and local source links. Model output supplies none of these destinations. The page separates literal passages from the post, author-attributed reply passages, and generated **AI's reading**. Text is rendered as text, without model-supplied HTML, Markdown images or active links. Source placement, current author, visibility and AI eligibility are checked before and after generation. A changed or withdrawn source withholds the answer. Unrelated new replies or translations do not invalidate unchanged citations. Quotation existence does not establish semantic correctness, accurate interpretation or the absence of all prompt-injection effects. Evaluation still needs people reading across languages.

## Storage and error reports

Normal questions and answers live only in the requesting browser's transient component state and the in-flight request. They are not written to conversation records, jobs, application logs, browser storage or shared caches. Up to three recent verified question-answer pairs remain in component state and may be sent as untrusted conversation context. They cannot serve as citations. Clearing the conversation or leaving the target clears that state. There is no history lookup. Responses are private and not cacheable. POST forms also keep question text out of URLs before hydration. Provider and content-bearing database errors are converted to fixed error codes without logging their detail.

Choosing **Ask the writer this question in a reply** explicitly saves the question text as the member's own ordinary reply draft. Village questions use a topic draft when the member can post to that village. Otherwise the site offers a reply to an eligible public topic or a topic draft with the destination to be selected by the member. The page shows the destination and exact question before saving. The member reviews and publishes the draft. Writing discussions provide prompts to articulate assumptions in the existing editor.

Choosing **Report an error in this answer** first reveals an unchecked consent box. Only an agreed submission stores the question, verified answer, source target and reporting account in `ai_question_reports`. A signed, hour-lived receipt binds the transient answer to its member, target, question, model, language and range; it is not a server-side conversation identifier. Other members cannot reuse it. Reporting neither sends email nor publishes content.

Operators can open the report page from `/admin/metrics` at `/admin/ai-question-reports`. It shows the latest fifty reports within the retention period and aggregate operational counts. It remains available to operators when generation is switched off. Ordinary members receive no report listing. Reports become eligible for deletion after ninety days in the existing bounded maintenance cleanup; preservation holds pause deletion as they do for other retained records. Account or target deletion can remove reports sooner.

Question sends, verification failures, draft creation and actual reply publication use anonymous daily numeric counters in the existing expiring counter store. Member allowances use a purpose-independent keyed hash with no post identifier. IP allowances also use a keyed hash, derived separately from member allowances, and expire after their configured window. Raw IP addresses are not stored in these allowance keys. The cost ledger contains model, purpose and token/cost numbers. A numeric draft marker supports publication counts without storing question or answer content in analytics. Counters and markers expire after the cost-ledger retention period, currently thirteen months; publication attribution ends when its marker is removed. These are operational observations, not success or answer-quality measures.

Use fake primary engines, fake embeddings, local mail fixtures and an isolated test database for verification, as described in [Development and verification](development.md). Never point feature tests at a member database or call real model APIs without separate approval.
