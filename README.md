# Melair Assistant (Melbourne Airport Intelligence Tool)

Two top-level tabs in one deployed app: **Mentions & Sentiment** (tracks public mentions of Melbourne Airport — this is the original dashboard, unchanged below) and **Website Intelligence** (full-text search over the airport's own website content — see §6).

Tracks mentions of "Melbourne Airport" and stores them in Postgres, refreshed once a day. Sources:

| Source | What it finds | Access needed |
|---|---|---|
| Reddit | Posts (not comments) from specific communities only — `APIFY_REDDIT_SUBREDDITS`, defaults to r/melbourne + r/australia — filtered locally by keyword | Apify token + `APIFY_REDDIT_SESSION_TOKEN` (see below) |
| YouTube | Videos matching the search term | Apify token |
| Web / Facebook / Instagram / LinkedIn search | Public, Google-indexed posts/pages matching `site:facebook.com`, `site:instagram.com`, `site:linkedin.com`, and general web results | Apify token |
| News | Articles from Google News' RSS feeds (business/press coverage) — broader and more reliable than trying to force Google's News tab through the general web-search actor, which can't parse it | Apify token |
| Facebook (direct) | Public posts whose text matches the search phrase, found via Facebook's own search (logged-out) | Apify token |
| Instagram (hashtag) | Public posts tagged with the configured hashtag(s) — Instagram has no free-text post search, hashtag is the closest real capability | Apify token |
| Google reviews | New reviews (rating, text, translated text) across MelAir's Google Business Profile car park listings (currently 6 configured), one row per listing per review | Apify token + Place IDs |
| Facebook (MelAir's own Page) | All comments on MelAir's own Facebook posts | Page access token from MelAir |
| Instagram (MelAir's own account) | All comments on MelAir's own Instagram posts | Business account access token from MelAir |

Reddit, YouTube, and the search sources run through [Apify](https://apify.com) actors (third-party scrapers) rather than each platform's own official API. Worth knowing: these are community-maintained scrapers, not a versioned platform contract — the specific actor an integration uses could get renamed, change its input/output fields, or be deprecated by its maintainer with little notice. Each actor ID is a one-line env var override (see §2) precisely so a swap doesn't require touching the ingestion pipeline, just the field-mapping in that one source file if the replacement's output shape differs. If a source suddenly starts returning zero results, check the actor's Apify Store page first.

**On the direct Facebook/Instagram sources specifically:** these scrape the platforms directly rather than going through Google's index or an official API. Legally this is on firmer ground than it used to be — *Meta v. Bright Data* (Jan 2024) found Meta's Terms only bind an actively logged-in account, so logged-out scraping of public data (how these actors work — no login) isn't a contract breach; Meta dropped the case and waived appeal. That's one court's ruling, not a blanket guarantee, and it doesn't stop Meta from blocking or rate-limiting at the technical level. In practice, expect these two to be the **least reliable** sources in the pipeline — Meta runs some of the most aggressive anti-bot defenses of any platform, and open-ended keyword/hashtag search is the most fragile category of request (versus scraping one known Page or post). Runs may come back empty or partial sometimes; that's expected, not necessarily broken.

**Only new content is ever stored.** Each daily run looks at roughly the last 24 hours; nothing is backfilled. Search-engine results are deduped by URL, so once we've stored a link it won't reappear even if it keeps showing up in later searches — matching "first time we saw it" rather than "when it was actually posted" for sources where Google doesn't reliably expose a post date.

## What this does *not* cover (by platform policy, not something more dev time fixes)
- Comments on **other people's or other Pages'** Facebook/Instagram/LinkedIn posts about the airport — only MelAir's own posts are reachable for comment-level data.
- Instagram posts that mention the airport in text/caption but aren't tagged with a tracked hashtag — there's no free-text post search on Instagram to fall back on.
- LinkedIn posts from personal (non-professional) accounts — only what Google has indexed, which skews toward Pages/professional content.
- Anything older than when this dashboard went live — by design, per your "no old data" requirement.

## 1. Local setup

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL and whichever API keys you have
npm start               # runs the dashboard at http://localhost:3000
npm run ingest           # runs one ingestion pass manually
```

You need a local or hosted Postgres instance for `DATABASE_URL`. Tables are created automatically on first run — no migration step.

## 2. Getting each API key

**Apify** (powers Reddit, YouTube, all the `site:` searches, the direct Facebook/Instagram sources, and Google reviews) — sign up at https://apify.com, go to Settings → Integrations, copy the API token → put it in `APIFY_TOKEN`. One token covers all six actors. Apify bills per actor run (compute + result volume); at this scale (a handful of keywords/hashtags/place IDs checked once a day) this should land in the low tens of dollars a month, but check current pricing on each actor's Store page before committing — community actor pricing isn't fixed the way an official API's is, and the Facebook search actor specifically caps free-tier results at 20/run (see its Store page for paid tiers). One operational note from getting this running: some actors require a one-time "rent"/subscribe click on their Store page before API access works, even with a valid token — if a source fails with `actor-is-not-rented`, that's what's happening.

Default actors used (overridable via `APIFY_REDDIT_ACTOR_ID`, `APIFY_YOUTUBE_ACTOR_ID`, `APIFY_GOOGLE_SEARCH_ACTOR_ID`, `APIFY_GOOGLE_NEWS_ACTOR_ID`, `APIFY_FACEBOOK_ACTOR_ID`, `APIFY_INSTAGRAM_ACTOR_ID`, `APIFY_GOOGLE_REVIEWS_ACTOR_ID` — see `.env.example`):
- Reddit: [`trudax/reddit-scraper-lite`](https://apify.com/trudax/reddit-scraper-lite), pay-per-result (~$3.40/1,000). Scoped to `APIFY_REDDIT_SUBREDDITS` (default `melbourne,australia`) rather than a site-wide search — pulls each community's newest posts and filters by keyword locally, which keeps cost bounded and predictable. Add more communities anytime, comma-separated, no code change needed. **As of its Nov 2026 rebuild, this actor requires a logged-in Reddit session** — set `APIFY_REDDIT_SESSION_TOKEN` to the `reddit_session` cookie value from a dedicated Reddit account (DevTools → Application → Cookies → reddit.com while logged in; don't use a personal account, and don't log that account out afterward or the cookie stops working). The source skips itself (logs and returns no results, doesn't error) if this isn't set. The cookie isn't permanent — expect to refresh it occasionally.
- YouTube: [`streamers/youtube-scraper`](https://apify.com/streamers/youtube-scraper)
- Google search: [`apify/google-search-scraper`](https://apify.com/apify/google-search-scraper) (official Apify actor, not a community one — the most stable of the seven)
- Google News: [`automation-lab/google-news-scraper`](https://apify.com/automation-lab/google-news-scraper) — built on Google News' RSS feeds, not a scrape of the news.google.com page (tested: feeding that URL, or Google's News-tab parameter, into the general search actor above doesn't work — it either treats the URL as literal search text or returns nothing, since that actor can't parse either page's layout).
- Facebook direct search: [`scrapeforge/facebook-search-posts`](https://apify.com/scrapeforge/facebook-search-posts)
- Instagram hashtag search: [`instaprism/instagram-hashtag-posts`](https://apify.com/instaprism/instagram-hashtag-posts) — set `APIFY_INSTAGRAM_HASHTAGS` (comma-separated, no `#`) to whichever hashtags are actually worth tracking; it defaults to a slugified `SEARCH_QUERY` (`melbourneairport`) if unset, which may not match what people actually tag posts with.
- Google reviews: [`compass/google-maps-reviews-scraper`](https://apify.com/compass/google-maps-reviews-scraper), very cheap (~$0.05/1,000 reviews).

**Google Business Profile reviews** need `APIFY_GOOGLE_PLACE_IDS` — a comma-separated identifier per car park listing (6 currently configured for MelAir). This works entirely off public identifiers, no Google approval needed, which is why it's the primary path here rather than Google's official Business Profile API. That official API does exist and would let you *reply* to reviews (this Apify path is read-only), but requires applying for access — Google's own approval process typically takes days to weeks and needs each listing to be a verified profile active 60+ days. Worth applying for in parallel if a reply workflow becomes a requirement later, but too slow to gate this dashboard on.

The env var accepts either identifier type, auto-detected:
- **A numeric CID** — the easiest source if you already manage the listing: open it in [Business Profile Manager](https://business.google.com/), the URL is `business.google.com/n/.../profile?fid=NNNNN` — that `fid` number *is* the CID. Verified working this way. (A Maps "Share" link did **not** work with this actor — its short-URL redirect isn't followed, so don't use those.)
- **A standard Place ID** (`ChIJ...`) — from [Google's Place ID Finder](https://developers.google.com/maps/documentation/places/web-service/place-id), if you'd rather not need Business Profile Manager access for a listing.

Each review in the dashboard shows which listing it's for (`title` includes the business name + star rating) since MelAir has multiple car park products under separate profiles.

**Facebook (MelAir's own Page comments)** — this needs someone who administers MelAir's Facebook Page. Steps to hand to the MelAir team:
1. In [Meta Business Suite](https://business.facebook.com/) → Business Settings, add the developer (you) as a **Partner** with access to the Page, or create a **System User** with access to the Page if MelAir already uses Business Manager.
2. Create a Meta App at https://developers.facebook.com/apps (type: Business).
3. Generate a **Page Access Token** for the airport's Page with the `pages_read_engagement` permission (Graph API Explorer, or via the System User).
4. Send you the Page ID and the access token → put them in `FB_PAGE_ID` / `FB_PAGE_ACCESS_TOKEN`.

Note: short-lived tokens expire quickly — ask for (or generate) a **long-lived Page token**, or use a System User token, which doesn't expire on a fixed schedule.

**Instagram (MelAir's own account comments)** — only works if their Instagram is a **Business or Creator account** linked to their Facebook Page (almost certainly already true for an official airport account).
1. Same Meta App as above, add the `instagram_basic` and `instagram_manage_comments` permissions.
2. Get the Instagram Business Account ID (via Graph API Explorer: `GET /{page-id}?fields=instagram_business_account`) and an access token with those permissions.
3. Send you both → put them in `IG_BUSINESS_ACCOUNT_ID` / `IG_ACCESS_TOKEN`.

Until these two are provided, those two sources just log a skip message and the rest of the dashboard works fine.

**LinkedIn** — the public `site:linkedin.com` search is already included via the Apify Google search actor, no separate setup needed. Pulling comments from MelAir's own LinkedIn Company Page is not built in this version: LinkedIn's Community Management API requires applying to their Marketing Developer Program, which has a slower, less predictable approval process than Meta's. Worth adding later if it's approved, but not assumed here.

## 3. Deploy to Render

This repo includes `render.yaml`, so Render can provision everything from one Blueprint:

1. Push this repo to GitHub (already done if you're reading this from the branch).
2. In Render, choose **New → Blueprint**, point it at this repo/branch. It will create:
   - a **web service** (the dashboard, `melair-mentions-dashboard`)
   - a **cron job** (`melair-mentions-ingest`, runs 3x/day — 9am, 1pm, 5pm Melbourne time)
   - a **Postgres database** (`melair-mentions-db`), wired to both automatically via `DATABASE_URL`
3. Render will prompt you for the values in the `melair-mentions-secrets` group (`APIFY_TOKEN`, `APIFY_GOOGLE_PLACE_IDS`, and the Facebook/Instagram keys) — fill in what you have now, add the rest later once you have them (Environment → edit the group → redeploy, no code changes needed).
4. Once deployed, open the web service's URL to see the dashboard.

**Cron schedule:** `render.yaml`'s `schedule` field is UTC-only — Render has no timezone/DST awareness. The current value (`0 23,3,7 * * *`) hits 9am/1pm/5pm Melbourne time during AEST (UTC+10, roughly Apr-Oct). During AEDT (UTC+11, roughly Oct-Apr) it'll fire an hour early local time unless shifted to `0 22,2,6 * * *` — worth updating at each daylight-saving change, there's a comment in the file with both values.

**Running 3x/day roughly triples the Apify actor spend** versus once/day — most of these actors bill per run or per result regardless of whether anything new turns up, so three checks means paying for three fetches even on runs that find nothing. Worth keeping an eye on Apify's usage dashboard after the first week at this cadence.

**Email behavior at this cadence:** the dashboard/database refresh on all three daily runs, but email volume is intentionally decoupled from that:
- **Urgent alert** — real-time, sent on *any* run (9am, 1pm, or 5pm) that finds a high-severity negative mention.
- **Daily digest** — genuinely once/day, sent only on the last (5pm-ish) run, aggregating every negative mention first seen anywhere across *all* of that day's runs — not just the triggering run's own findings. Determined by checking the current Melbourne wall-clock hour (`isDigestRun()` in `ingest.js`), since Render doesn't pass any run-identifying info to the script. Known limitation: if that specific run fails outright, no digest goes out that day (it doesn't fall back to an earlier run).

## 4. Sentiment classification and email alerts

Every newly-inserted mention (never re-classified once done, matching the "only new content" rule elsewhere) is classified by Claude into two things:

1. **Relevance** — is the text itself genuinely about Melbourne Airport, Australia? Search-based sources can return real false positives: a different "Melbourne" (e.g. Melbourne, Florida's own airport), a different airport entirely (an Instagram post about a Sydney Airport incident that happened to also carry unrelated tags), or a hashtag/keyword match with no real substance behind it. The prompt explicitly asks the model to judge this only from the given text, with worked examples of what doesn't count — never to assume relevance just because a search returned it. Irrelevant items are kept in the DB (so the dedupe constraint still works if the same off-topic item resurfaces) but hidden from the dashboard, stats, and digest/alerts. Audit what's been filtered, and why, via `GET /api/mentions?discarded=1`.
2. **Sentiment** — `negative` / `neutral` / `positive`, with a `low` / `medium` / `high` severity and a one-line reason for negatives, judged by meaning rather than a keyword list (e.g. "kind of a hassle now" is negative with no explicit negative word). Critically, this is scored **specifically toward the airport**, not overall post tone — a post grumbling about the weather while praising the airport is positive, not negative, even though the model is told not to just skip past an unrelated sad emoji or downbeat word without checking whether it's actually about the airport experience.

Both of these came from real false positives found during tuning — worth knowing the prompt is calibrated against actual cases, not just written from first principles.

Two emails come out of this pipeline, both via [Resend](https://resend.com):
- **Urgent alert** — real-time, sent on *any* of the day's runs that finds a `high` severity negative (and relevant) mention. Marks each as alerted (`alerted_at`) so it's never re-sent for the same mention.
- **Daily digest** — genuinely once/day, sent only on the ~5pm Melbourne run, aggregating every negative-and-relevant mention first seen across *all* of that day's runs (see `getTodaysNegativeMentions()` in `db.js`), not just that run's own findings. Sent even when there's nothing negative (says so explicitly) — doubles as a quiet confirmation the pipeline ran, not just a complaints feed.

**Setup:**
1. **Anthropic** — get a key at https://console.anthropic.com → `ANTHROPIC_API_KEY`. Uses Haiku by default (`ANTHROPIC_MODEL` to override); cheap at this volume — classification is batched (20 mentions/request), typically a few requests per day.
2. **Resend** — sign up at https://resend.com **using `nitin@alleygroup.com.au` as the account email** (or whichever address should receive the first test) → `RESEND_API_KEY`. This matters: Resend's sandbox sender (`onboarding@resend.dev`, the default `EMAIL_FROM`) only delivers to the address the account signed up with until a domain is verified — sending to a different address will silently go nowhere. `ALERT_EMAIL_TO` accepts a comma-separated list; currently defaults to `nitin@alleygroup.com.au` per the initial test request.
3. **For production** (multiple recipients, e.g. MelAir's ops team, and a proper sender address) — verify a domain under Resend → Domains (adds SPF/DKIM/DMARC DNS records to a domain you control, e.g. the agency's), then set `EMAIL_FROM` to an address on that domain and add every real recipient to `ALERT_EMAIL_TO`.

Both are skipped gracefully without their keys set — same pattern as every other source in this pipeline — so the rest of the dashboard keeps working either way.

The dashboard itself shows a sentiment badge per mention, sentiment summary tiles, and a sentiment filter (including "Negative only") on top of the existing source/date filters.

## 5. Resetting data

`POST /admin/reset-mentions` (with header `Authorization: Bearer <ADMIN_TOKEN>`) truncates `mentions` and `ingest_runs` — useful while still tuning the pipeline (query phrasing, source list, etc.) and old data no longer matches the current setup. `ADMIN_TOKEN` is auto-generated by Render (`generateValue: true` in `render.yaml`) — find it under the web service's Environment tab, or set your own for local testing.

This exists as an HTTP endpoint rather than "just run a SQL command" because Render's Postgres is only reachable via direct TCP connection from inside Render's network or a machine with `psql`/a DB GUI — there's no browser-based SQL console for it. Going through the already-deployed web service (which does have DB access) over plain HTTPS sidesteps needing either.

```bash
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" https://<your-web-service>.onrender.com/admin/reset-mentions
```

## 6. Website Intelligence (melbourneairport.com.au search)

A separate feature in this same app, under its own top-level tab: full-text search over the airport's own website content, built from a Screaming Frog-style crawl. This is unrelated to the mentions-tracking above — it indexes the airport's own pages, not public mentions of it — but lives in the same deployed service and reuses its admin-token auth (the same `ADMIN_TOKEN` and `sessionStorage` sign-in pattern as Settings elsewhere in the dashboard).

It uses its **own** Postgres database (`AIRPORT_INTEL_DATABASE_URL`, a separate connection string from the mentions dashboard's `DATABASE_URL`), in its own `airport_search` schema. If `AIRPORT_INTEL_DATABASE_URL` is unset, this feature's routes return `400` and the rest of the dashboard is unaffected.

### Crawl generations: staged, published, superseded

Every upload becomes a **crawl generation**, tracked in `airport_search.crawls`:

- **staged** — uploaded and validated, not yet live. At most one at a time; uploading again before publishing replaces it (a retry, not a second pending crawl).
- **published** — what search actually reads. At most one at a time.
- **superseded** — a previously published crawl, demoted when a newer one is published. Its pages stay in the database (crawl history is retained, per-row), just no longer searched.
- **failed** — staging hit an error partway through.

The currently published crawl stays fully searchable for the entire time a new one is being uploaded, reviewed, and decided on — publishing is a separate, explicit step from uploading.

### The admin Upload Crawl page

In the **Website Intelligence** tab, the **Admin: Upload Crawl** link (top-right) asks for the `ADMIN_TOKEN` (found under the web service's Environment tab in Render), then:

1. **Upload** — click or drag a prepared `.zip` onto the dropzone. It's parsed and validated immediately.
2. **Review** — a validation summary shows pages accepted, rows skipped (with reasons), and unresolved associations, plus the crawl date.
3. **Publish** — click "Publish this crawl" to make it the live, searched crawl. Until you do, the previous crawl keeps serving search.

The crawl history table below shows every past crawl generation (status, page/skip/unresolved counts, upload time) — nothing is deleted when a newer crawl is published.

For scripting instead of the browser:
```bash
# stage (validate + review, does not go live)
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" -H "Content-Type: application/zip" \
  --data-binary @your-upload.zip https://<your-web-service>.onrender.com/admin/airport-search/crawls
# -> {"ok":true,"crawlId":7,"pagesAccepted":1918,"rowsSkipped":3,"unresolvedRecorded":327,...}

# publish once you're happy with the summary
curl -X POST -H "Authorization: Bearer <ADMIN_TOKEN>" \
  https://<your-web-service>.onrender.com/admin/airport-search/crawls/7/publish
```

### Uploading content: the versioned ZIP format

Both the initial crawl load and every monthly content refresh go through the **same** staging pipeline and the **same** ZIP format — one set of rules to document and trust. **File-level** problems (bad JSON, missing columns, wrong site, a declared file-inventory count that doesn't match) reject the **whole ZIP**, nothing is staged. **Row-level** problems (a blank `url`, a blank `body_text`, a `url` repeated later in the file) **skip just that row** — the rest of the file still stages, and the skip is counted and explained in the validation summary.

A valid ZIP contains, at its top level:

- **`manifest.json`** (required) — a JSON object with:
  - `site` — must be exactly `"melbourneairport.com.au"` (case-insensitive) — anything else is rejected outright, so a wrong-client file can't get indexed here by mistake
  - `crawl_date` — the date the crawl was taken, as `"YYYY-MM-DD"`
  - `files` — the file inventory, an object with:
    - `pages_csv` — must be exactly `"pages.csv"`
    - `pages_count` (optional) — the number of data rows your `pages.csv` has; if present, it's cross-checked against the actual row count and the upload is rejected on a mismatch (catches a truncated or wrong-version file before it's staged)
    - `unresolved_csv` (optional) — must be exactly `"unresolved.csv"` if your ZIP includes one
    - `unresolved_count` (optional) — same cross-check, for `unresolved.csv`
- **`pages.csv`** (required) — UTF-8, comma-separated, one row per crawled URL, with a header row containing at least these columns:
  - `url` — the crawled page's URL, exactly as crawled, i.e. the page identifier *within this crawl* (required, non-empty, must be unique — a repeat is skipped, not rejected)
  - `canonical_url` — the page's own canonical URL, kept as a **separate** field from `url` (may be blank)
  - `title` — the page's `<title>` text (may be blank)
  - `headings` — the page's heading text (e.g. H1/H2s), however you choose to join them (may be blank)
  - `body_text` — the page's visible text content to search — **use rendered page text where available** (post-JavaScript), since that's what a visitor actually sees (required, non-empty)
- **`unresolved.csv`** (optional) — for content you have but can't yet link to a confirmed URL. Columns:
  - `candidate_path` (required) — whatever identifies this content (e.g. the original crawl filename)
  - `reason` (required) — why it isn't a verified `pages.csv` row (e.g. "filename hash suffix could not be reconstructed")
  - `body_text` (optional) — the content itself, kept for manual review
- **`internal_all.csv`** (optional) — Screaming Frog's own "Internal All" export, included **verbatim**, no column renaming needed. Powers Website Architecture and Content Inventory (§6a) with technical metadata (status code, indexability, word count, crawl depth, inlinks, ...) for every URL Screaming Frog crawled — a much broader set than `pages.csv` alone, which only covers URLs with verified, searchable content. Declare it in `manifest.json`'s `files.internal_all_csv` (must be exactly `"internal_all.csv"`), with an optional `files.internal_all_count` row-count cross-check, same as the other two files. Only the `Address` column is strictly required; any other column Screaming Frog's export happens not to include that crawl just means that field is unavailable for every row, not a rejected upload.

Rows in `unresolved.csv` are stored but **never appear in search results** — they're excluded until someone confirms the URL and moves them into a future `pages.csv`.

A small worked example, `airport-search-example.zip`, contains a valid `manifest.json` (with `files`), a 3-row `pages.csv`, and a 1-row `unresolved.csv`. Use it as a template for the exact format (correct CSV quoting for fields containing commas, headers spelled exactly as above, etc.).

**On ranking and duplicates, so whoever prepares the file knows what the server already handles:** results rank title/heading matches strictly ahead of body-only matches, and group pages that share a `canonical_url` into one result (retaining every source URL underneath) — you don't need to de-duplicate bare-domain/`www.` copies yourself. You **should**, however, try to put real page content ahead of repeated site navigation/footer boilerplate within `body_text` if your extraction captures both — the search ranking can't tell the difference between "this page says 'parking' once in real content" and "this page says 'parking' eleven times in a repeated nav menu."

### Searching

```
GET /api/airport-search/search?q=<query>
```

No auth required. `q` is parsed as a natural search-box query — plain words (case-insensitive), or an exact phrase in double quotes (e.g. `q="15 minutes free"`), numbers included either way. An empty `q` is also valid — it's how the page asks "is anything published yet?" without erroring. Each result includes `url`, `canonicalUrl`, `title`, `site`, `crawlDate`, `matchedInTitle`, `snippet` (with `<mark>` around matched text), and `groupUrls` (every source URL sharing this result's canonical URL).

`limit` (default 20, max 10000) caps how many of the matching (post-grouping) pages come back; `totalCount` in the response is always the true number of matches, regardless of `limit` — that's what lets the UI show "Showing 20 of 143 matching pages" and offer a "Load More Results" button (which just re-requests with a bigger `limit`) and an "Export Search Results" button (which requests `limit=totalCount` to get everything in one call, not just what's on screen).

### 6a. Website Architecture and Content Inventory

Two more sub-tabs alongside Content Search, under the same **Website Intelligence** top-level tab, reading the same published crawl:

**Website Architecture** — a directory hierarchy built purely from the published crawl's URL *paths* (`src/airportSearch/siteArchitecture.js`, unit-tested independently of any database). Tree / Directory Size / Table views, directory search and filtering, drill-down to a directory's own URL list, and a per-directory CSV export (or "Export All URLs" for everything). Stats shown: total crawled URLs, unique canonical page groups, directory count, and max **folder depth** — deliberately never conflated with a page's own **crawl depth** (Screaming Frog's link-distance-from-start figure, shown per-page instead): different numbers, different meanings, kept visually and semantically separate throughout. Nothing here infers an internal-linking relationship — URL path nesting is just URL nesting, not a link graph.

**Content Inventory** — a searchable, sortable, paginated table of every URL in the crawl, with whatever technical metadata is available: title, H1, meta description, directory, HTTP status code, indexability (+ status), canonical URL, word count, crawl depth, internal inlinks, content type, crawl date. Filterable by directory, status code, and indexability; configurable visible columns; "Export CSV (all filtered)" exports every matching row, not just the current page. A field with no data (no `internal_all.csv` ingested that crawl, or Screaming Frog didn't export that column) renders as *Not available* — never blank, never guessed.

Both read `db.getCrawlUrlUniverse(crawlId)` — a `FULL OUTER JOIN` of `pages` (content search's table) and the new `page_metadata` table (below), each pre-filtered to one crawl generation before joining, so a URL present in only one of the two still shows up with the other side's fields genuinely null.

#### The `page_metadata` table and coverage reporting

`airport_search.page_metadata` is a new table, not new columns on `pages` — metadata coverage is independent of content coverage (a crawl can have one without the other), and most `page_metadata` rows (JS/JSON assets, redirects, 404s — everything Screaming Frog crawled that isn't a searchable page) will never have a matching `pages` row at all. Each row also keeps the full original CSV row as a `raw` JSONB column, so a future module can use a Screaming Frog column this one doesn't explicitly model yet without re-ingesting anything.

Staging a crawl with `internal_all.csv` included reports:
- `metadataIngested` — rows read from `internal_all.csv`
- `metadataMatched` / `metadataUnmatched` — how many of those rows do / don't have a matching `pages` row for the same URL (unmatched is expected and large — most of Screaming Frog's crawl isn't searchable content)
- `contentWithoutMetadata` — `pages` rows with **no** matching metadata row; this is the one worth checking, since it means a real content page has no technical data behind it
- `metadataCrawlDateWarning` — set if `internal_all.csv`'s own `Crawl Timestamp` column disagrees with `manifest.json`'s `crawl_date`, so a stale or mismatched file never gets silently treated as same-crawl data

Crawl generations, staging, and publishing work exactly as described above — `internal_all.csv` is just one more optional file in the same ZIP, validated and staged alongside `pages.csv`/`unresolved.csv`, carried forward by the same supersede-not-delete retention when a newer crawl is published.

### Instructions for whoever prepares each month's file

1. Run the site crawl (e.g. Screaming Frog) for melbourneairport.com.au and export its data, however you normally do that. Use the rendered (post-JavaScript) export for `body_text` where your tool produces both an original and a rendered version.
2. For every crawled HTML page whose URL you're confident about, add one row to `pages.csv` with its `url`, `canonical_url` (from the page's `<link rel="canonical">`, if present), `title`, `headings`, and `body_text`.
3. For any page file whose URL you *can't* confidently confirm (e.g. a filename that's been truncated or hashed and no longer clearly maps to one page), do **not** guess — put it in `unresolved.csv` instead with a short `reason`, and leave it out of `pages.csv`.
4. Include Screaming Frog's own `internal_all.csv` export from the same crawl, unmodified, if you want Website Architecture/Content Inventory populated with technical metadata this month.
5. Write `manifest.json` with `site: "melbourneairport.com.au"`, `crawl_date` set to the date of this crawl, and a `files` object naming `pages.csv` (and `unresolved.csv`/`internal_all.csv` if used) — include the `*_count` fields if convenient, as a free integrity check.
6. Zip `manifest.json`, `pages.csv`, `unresolved.csv`, and `internal_all.csv` (whichever you're including) together at the top level of the ZIP — no enclosing folder.
7. Hand the finished ZIP to whoever has the `ADMIN_TOKEN` to upload via the **Website Intelligence → Admin: Upload Crawl** page: upload, read the validation summary, publish.

If the upload is rejected outright, the error message says exactly what file-level thing is wrong (missing column, bad site, bad date format, a count mismatch) and nothing was staged — fix that one thing and re-upload the whole ZIP. If it's staged successfully, the summary's skipped-row count/reasons are worth a look before publishing, but don't block it.

### Turning a raw Screaming Frog staging import into this searchable format

Separately from the above, the **initial** crawl for this project arrived as a raw Screaming Frog export (`internal_all.csv`, `all_inlinks.csv`, per-page original/rendered `.html`/`.md`/`.txt` files, a `README.txt`, and `import_airport.py`) loaded by that script into its own dated staging schema (`melbourne_airport_YYYYMMDD`, tables `source_files` and `csv_records`) — a different, standalone Postgres database/schema from `airport_search` above, and `import_airport.py` deliberately refuses to run if its dated schema already exists, so this app's code never creates or touches it.

Converting that kind of raw staging dump into a `pages.csv`/`manifest.json` ZIP this admin page can ingest is a one-time, per-dump job, not a built-in feature (a monthly file should arrive already in the versioned-ZIP format above). The method used for the 27 Nov 2026 crawl, reusable for any future raw Screaming Frog dump handed over the same way:

1. Reconcile each crawled URL (`internal_all.csv`'s `Address` column) against the exported `rendered_*.html` filenames, using the crawler's own filename-encoding scheme (scheme + host + path, URL-quoted) to compute the expected filename per URL and match it back. Anything that doesn't match — usually filenames truncated/hash-suffixed past Windows' path-length limit — goes to `unresolved.csv` with a reason, never guessed into `pages.csv`.
2. For each resolved URL, pull `Title 1`, `H1-1`/`H2-1`/`H2-2`, and `Canonical Link Element 1` directly from `internal_all.csv` for `title`/`headings`/`canonical_url`, and extract `body_text` from the matching rendered `.txt` export, trimmed to start at the page's own `H1-1` text (so the output doesn't carry the site's repeated navigation menu ahead of the real content — see the ranking note above).
3. Write `manifest.json` (`site`, `crawl_date` from the crawl, `files` inventory) + `pages.csv` + `unresolved.csv`, zip them, and upload/publish exactly like any monthly file.

That conversion has already been done for the 27 Nov 2026 crawl (1,918 pages, 327 unresolved) — its output is the ZIP referenced above and is what's live in `airport_search` today; see §7 for the migration note on how existing data carries forward. This section exists so the same approach can be repeated if another raw Screaming Frog dump needs converting later, without re-deriving the method from scratch.

## 7. Deploying Website Intelligence: environment variables and migration

**Environment variable:** `AIRPORT_INTEL_DATABASE_URL`, in the `melair-mentions-secrets` group in `render.yaml` (`sync: false` — set once in Render's dashboard, not in this repo). Get it from the `melbourne-airport-intel-db` Postgres instance's **Connect → Internal Database URL** (not External — this service and that database are in the same Render account/region, so the internal URL works with no IP allowlisting, unlike the external one). If this was already set up in an earlier session, no further action is needed here.

**Migration:** there is no separate migration tool in this project (schema is created and evolved with idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` at boot, same as the main dashboard's own `src/db.js`) — so the schema change for crawl generations (a new `airport_search.crawls` table, `pages`/`unresolved_pages` gaining a `crawl_id` column) runs automatically the moment this code is deployed and `src/airportSearch/db.js`'s `initSchema()` executes.

If `airport_search.pages` already has data from before crawl generations existed (a flat table, upserted by URL, no `crawl_id`), `initSchema()` detects that old shape and migrates it in one transaction: it creates a single `published` crawl row (dated from the most recent prior upload) and attributes every existing page/unresolved row to it, then drops the now-redundant old columns. Nothing is deleted — every row that was searchable before stays searchable, just reorganized under a crawl generation. This was tested against a local Postgres instance seeded with the old flat shape before being written; see `test/airportSearchDb.test.js`'s `migrateLegacyFlatSchema` test.

This migration runs automatically on deploy — it is **not** a separate step to approve beyond approving the deploy itself.

**V2 (Website Architecture / Content Inventory) migration:** purely additive — a new `airport_search.page_metadata` table and five new nullable/defaulted columns on `airport_search.crawls` (`metadata_count`, `metadata_unmatched_count`, `content_without_metadata_count`, `metadata_crawl_date`, `metadata_warnings`). No existing table is altered destructively and nothing is dropped. Rehearsed against a local restore of the real production backup (1,918 pages / 327 unresolved) with production's *current* schema shape (crawl generations, no `page_metadata` yet) as the starting point: the upgrade added the new table/columns, left every existing row untouched, and content search kept working immediately afterward — see the `metadata coverage` tests in `test/airportSearchDb.test.js`. **Rollback:** since nothing existing is altered or dropped, a plain code revert is safe at any point, before or after this deploys — unlike the crawl-generations migration, there's no one-way schema transformation here to roll back from.

## 8. Extending later
- Issue-category tagging (signage, pricing, shuttle, staff, accessibility) could be added to the same classification pass with one more field in the prompt — `raw_data` JSONB is kept on every row either way, so nothing needs re-pulling to add this.
- Slack alerting is a small addition alongside the Resend call in `ingest.js` if email turns out to be too slow for urgent alerts.
