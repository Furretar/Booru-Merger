# Booru Merger

Firefox extension (desktop and Android) that inserts Gelbooru-only posts into Danbooru search results,
ordered by upload date. Clicking an inserted post (blue **G** badge) opens it on Gelbooru.

## Setup
1. `about:debugging` → Load Temporary Add-on → `manifest.json` (or `npm run build` and install the zip).
   Android: `npm run android -- <adb-device-id>` (Firefox Nightly, USB/remote debugging on).
2. Add-on options: enter your Gelbooru **user ID** and **API key** (Gelbooru → My Account → Options),
   or run `scripts/local-config.sh` before loading to pre-fill them from the NixOS secrets
   (writes the git-ignored `config.local.json`; don't publish a build containing it).
   Press **Test Gelbooru**. If it reports "Not JSON", open gelbooru.com once to pass Cloudflare.

## How it works
- **Duplicate removal by md5.** Danbooru and Gelbooru both publish the md5 of the original file, and the
  Danbooru mirror bot uploads the same file, so the md5 is a perfect content hash for free. No image
  download or pixel/perceptual hashing is needed. Each check is a hash-set lookup: 10k vs 10k posts
  takes about 2 ms (all-pairs comparison takes about 160 ms; `npm run bench`).
- **Hidden posts are kept.** Gelbooru posts whose md5 is not on the Danbooru page are looked up on Danbooru
  100 at a time (`md5:a,b,…`; deleted posts are returned too). Active on Danbooru → duplicate. Deleted, banned,
  or missing → inserted. Results are cached in IndexedDB.
- **Placement.** A post deleted on Danbooru goes where Danbooru had it (its Danbooru upload time).
  A post uploaded to Gelbooru by a user goes at its Gelbooru upload time. A post from the bot that
  Danbooru doesn't know goes at the Gelbooru upload time minus the median lag.
- **Mirror lag is measured, not guessed.** Every md5 match gives one sample (Gelbooru time − Danbooru time).
  The rolling p99 sets how far ahead of a Danbooru page's dates Gelbooru is searched (measured Dec 2026:
  median 10–30 min, max ~50 min; 98% md5 match, ~3% deleted on Danbooru). Until there are
  50 samples it assumes 6 h, and the first page load calibrates from the newest 100 Gelbooru posts.
  The options page (**Stats**) shows median/p90/p99.
- **Deep pages.** The Gelbooru post id for a given time is found by interpolation search over sampled
  (id, time) points, then the tagged search walks down with `id:<cursor` (no `pid` depth limit). Fetched
  ranges are cached per search.
- **Prefetch.** After each page, the next *N* pages (default 2) are computed in the background, along with
  their thumbnails, so the next page inserts instantly.
- Thumbnails go through the background script as blobs, because Danbooru's CSP blocks foreign images.
- Your Danbooru blacklist is also applied to Gelbooru posts.

## Limits
- Only searches in upload order are merged. `order:` (other than `order:id_desc`), `fav:`, `pool:`, `status:`,
  `date:` and other metatags that only Danbooru has turn merging off for that search (the status chip
  shows why).
- `maxGelBatches` (default 40 requests of 100 posts) caps the work per page for searches with no tags.

## Dev
`npm test` · `npm run bench` · `npm run lint` · `npm run build`
