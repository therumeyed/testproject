# Melbourne Airport Mentions Dashboard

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

## 7. Melbourne Airport website-content search

A separate feature in this same app: full-text search over the airport's own website content (melbourneairport.com.au), built from a Screaming Frog-style crawl. This is unrelated to the mentions-tracking above — it indexes the airport's own pages, not public mentions of it — but lives in the same deployed service and reuses its admin-token auth.

It uses its **own** Postgres database (`AIRPORT_INTEL_DATABASE_URL`, a separate connection string from the mentions dashboard's `DATABASE_URL`), in its own `airport_search` schema. Both the main dashboard and this feature run in the one web service; if `AIRPORT_INTEL_DATABASE_URL` is unset, this feature's routes return `400` and the rest of the dashboard is unaffected.

### Uploading content: the versioned ZIP format

Both the initial crawl load and every monthly content refresh go through the **same** upload pipeline and the **same** ZIP format — one set of rules to follow, not two. A ZIP is accepted whole or rejected whole: if anything in it fails validation, nothing is imported.

A valid ZIP contains, at its top level:

- **`manifest.json`** (required) — a JSON object with:
  - `site` — a non-empty string identifying the site (e.g. `"melbourneairport.com.au"`)
  - `crawl_date` — the date the crawl was taken, as `"YYYY-MM-DD"`
- **`pages.csv`** (required) — UTF-8, comma-separated, one row per crawled URL, with a header row containing at least these columns:
  - `url` — the crawled page's URL (required, non-empty, must be unique across all rows in the file)
  - `canonical_url` — the page's canonical URL, if different from `url` (may be blank)
  - `title` — the page's `<title>` text (may be blank)
  - `headings` — the page's heading text (e.g. H1/H2s), however you choose to join them (may be blank)
  - `body_text` — the page's visible text content to search (required, non-empty)
- **`unresolved.csv`** (optional) — for content you have but can't yet link to a confirmed URL. Columns:
  - `candidate_path` (required) — whatever identifies this content (e.g. the original crawl filename)
  - `reason` (required) — why it isn't a verified `pages.csv` row (e.g. "filename hash suffix could not be reconstructed")
  - `body_text` (optional) — the content itself, kept for manual review

Rows in `unresolved.csv` are stored but **never appear in search results** — they're excluded until someone confirms the URL and moves them into a future `pages.csv`.

A small worked example, `airport-search-example.zip`, contains a valid `manifest.json`, a 3-row `pages.csv`, and a 1-row `unresolved.csv`. Use it as a template for the exact format (correct CSV quoting for fields containing commas, headers spelled exactly as above, etc.).

### Uploading

```bash
curl -X POST \
  -H "Authorization: Bearer <ADMIN_TOKEN>" \
  -H "Content-Type: application/zip" \
  --data-binary @your-upload.zip \
  https://<your-web-service>.onrender.com/admin/airport-search/upload
```

Re-uploading a `url` that's already indexed updates that row in place (title, body text, etc.) rather than duplicating it — so a monthly re-crawl of the same site naturally refreshes existing pages as well as adding new ones.

### Searching

```
GET /api/airport-search/search?q=<query>
```

No auth required (same as the dashboard's other public read endpoints). `q` is parsed as a natural search-box query — plain words, or an exact phrase in double quotes (e.g. `q="15 minutes free"`). Each result includes the page's `url`, `canonicalUrl`, `title`, `site`, `crawlDate`, and a `snippet` with `<mark>` around the matched text.

### Instructions for whoever prepares each month's file

1. Run the site crawl (e.g. Screaming Frog) for melbourneairport.com.au and export its data, however you normally do that.
2. For every crawled HTML page whose URL you're confident about, add one row to `pages.csv` with its `url`, `canonical_url` (from the page's `<link rel="canonical">`, if present), `title`, `headings`, and `body_text` (the page's visible text).
3. For any page file whose URL you *can't* confidently confirm (e.g. a filename that's been truncated or hashed and no longer clearly maps to one page), do **not** guess — put it in `unresolved.csv` instead with a short `reason`, and leave it out of `pages.csv`.
4. Write `manifest.json` with `site` (same value each month: `"melbourneairport.com.au"`) and `crawl_date` set to the date of this crawl.
5. Zip `manifest.json`, `pages.csv`, and `unresolved.csv` (if used) together at the top level of the ZIP — no enclosing folder.
6. Hand the finished ZIP to whoever has the `ADMIN_TOKEN`, to upload per the `curl` command above (or ask them to do it).

If the upload is rejected, the error message says exactly what's wrong (missing column, duplicate URL, bad date format, etc.) and nothing was imported — fix that one thing and re-upload the whole ZIP.

## 8. Extending later
- Issue-category tagging (signage, pricing, shuttle, staff, accessibility) could be added to the same classification pass with one more field in the prompt — `raw_data` JSONB is kept on every row either way, so nothing needs re-pulling to add this.
- Slack alerting is a small addition alongside the Resend call in `ingest.js` if email turns out to be too slow for urgent alerts.
