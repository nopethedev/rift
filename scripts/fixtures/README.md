# Fixture host (test only)

`host-server.mjs` is a small video-host site that runs on `127.0.0.1`. The downloader's browser tests use it to prove the
whole chain on a machine where the real hosts are behind Cloudflare.

- `/v/<id>` — a page that shows "Checking your browser..." for about 900 ms, then plays a real file. A `Continue` button
  is there from the start.
- `/v/<id>?gate=1` — the same page without the button: it plays only when the hidden hot zone (centre at 10% / 20% of the
  1280x720 stage) is clicked.
- `/blocked/<id>` — a page that never clears.
- `/file/<id>` — an 8 MB file with `Accept-Ranges` and real `206` answers.
- `/api/source?imdb=<id>` — one source server row, named `Fixture`.

Run it alone: `node scripts/fixtures/host-server.mjs` (port 8899, prints every URL).

It is not a production host: `src/server/webdl/hosts/fixture.ts` is a test-only adapter. It is never in the production
adapter list, and the downloader still refuses local addresses unless a test passes `allowLocalHosts`.
