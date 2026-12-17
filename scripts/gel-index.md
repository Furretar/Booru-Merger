# Gelbooru creation-time index

The browser ships `src/gel-times.bin`. Slot k represents IDs 100k+1 through
100k+100. Four bytes of little-endian Unix seconds and a one-byte offset
(1–100, zero for missing) identify an observed post. The offset preserves the
real ID when a boundary post is absent. This is a search hint. Tags, visibility
and image URLs are always taken from search results.

## Seed provenance

* [agentlans metadata](https://huggingface.co/datasets/agentlans/deepghs-gelbooru_full-metadata/tree/6ed982fce66ee000342e62f89d02f72ddc9172ba)
  supplies ID and created_at through ID 12575222. Parse the numeric UTC offset.
* [Nyanko Devs Gelbooru2026](https://huggingface.co/datasets/nyanko-devs/gelbooru2026/tree/3dd3a561e35cca9fc2603b84c0c854b5a029cf5e/metadata)
  (MIT) supplies image_id and image_created_at from its metadata parquet above
  that ID through 14670491 (2026-08-10 UTC). Prefer the first source where
  they overlap. Some times in the second snapshot are one hour earlier.
* Gelbooru DAPI samples from December 17, 2026 provide sparse coverage of the
  tail every 2,000 IDs and the then-latest ID. No media is needed.

## Rebuilding

Select the largest available ID in each group of 100 IDs, using integer
division of (id - 1) by 100. Write tab-separated ID and Unix seconds without
a header. Run `node scripts/gel-index.mjs import anchors.tsv`, then
`node scripts/gel-index.mjs update 2000` to fill sparse gaps with the local
Gelbooru credentials. The latter command checkpoints every 50 requests. A
stride of 100 checks every missing slot and can take hours. When switching
historical snapshots, update FIRST_DYNAMIC in src/time-index.js to the first
slot after the historical snapshot. Rebuild Chrome after changing the seed.

## Browser updates

The extension reads the updated table from
`https://raw.githubusercontent.com/Furretar/Booru-Merger/main/src/gel-times.bin`
on startup and every 30 minutes, using a conditional request (ETag) so an
unchanged file costs no body download. The downloaded table is cached in
IndexedDB. Commit an updated `src/gel-times.bin` to `main` to publish it.

Offline fallback (GitHub unreachable or returning an error): the extension
skips background collection while searches only contribute local samples and
warms the two 100-ID-spaced anchors either side of each opened search. Once
per minute it samples at most five points on a 1000-ID stride between the
newest Gelbooru post and the newest point in the last shared table, and keeps
retrying GitHub each minute. A successful sync returns to 30-minute checks.
Disable the sync in Options to use search-driven learning alone. Browser
suspension can delay fallback collection.

Out-of-order samples are skipped to preserve binary search ordering. IDs
and dates can be out of order, particularly around historical bulk imports.
A timestamp lookup is approximate and cannot guarantee exhaustive results.
Deleting an anchor post does not invalidate its ID as a range boundary.
