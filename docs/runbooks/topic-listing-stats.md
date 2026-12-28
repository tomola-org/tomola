# Rebuild topic listing statistics

Use the configured, migrated database. Stop a PGlite web/worker process before opening its directory with this command.

Preview missing, stale and unexpected derived rows without changing data:

```sh
pnpm exec tsx scripts/rebuild-topic-listing-stats.ts
```

Apply the repair explicitly:

```sh
pnpm exec tsx scripts/rebuild-topic-listing-stats.ts --write
```

The JSON result reports two comparisons before repair.

- `topicDifferent` counts topics whose reply count or last activity time disagrees with the replies. Hidden replies count. Deleted replies do not. Activity starts at the topic’s creation time.
- `missing`, `different` and `unexpected` compare listing rows with the stored topics and eligible votes. A stale topic can have a matching listing, so check both comparisons.

A write corrects the topic counters first, then the listing. It preserves post content and all votes, including votes excluded from counted totals. It blocks changes to profiles, posts, votes and listing statistics until the repair commits. Run during a quiet period. Lock acquisition fails after five seconds, allowing a later retry. Preview again to confirm all four difference counts are zero.
