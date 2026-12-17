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

The local IndexedDB supplement survives cache clears. New searches also
contribute samples. Background updates sample the latest 32 complete slots,
then bisect the largest gap with newer gaps first. The alarm runs each minute
while catching up and every 30 minutes when caught up or after an error.
Disable background updates in Options to use search-driven learning alone.
Browser suspension can delay collection.

Out-of-order samples are skipped to preserve binary search ordering. IDs
and dates can be out of order, particularly around historical bulk imports.
A timestamp lookup is approximate and cannot guarantee exhaustive results.
Deleting an anchor post does not invalidate its ID as a range boundary.
