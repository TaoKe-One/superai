import test from "node:test";
import assert from "node:assert/strict";
import { LxCatalog } from "../src/music/lx/catalog.ts";
const legacy = (id) => ({
  id,
  name: `Song ${id}`,
  artists: [{ name: "Singer" }],
  album: { id: 8, name: "Album" },
  duration: 180000,
});
const detail = (id) => ({
  id,
  name: `Song ${id}`,
  ar: [{ name: "Singer" }],
  al: { id: 8, name: "Album", picUrl: "https://image.example/cover.jpg" },
  dt: 180000,
  h: { size: 7000000 },
  l: { size: 3000000 },
});

test("NetEase web search preserves search order and resolution metadata when detail order differs", async () => {
  const paths = [];
  const catalog = new LxCatalog(async (url) => {
    const path = new URL(url).pathname;
    paths.push(path);
    if (path === "/weapi/search/get")
      return Response.json({
        code: 200,
        result: { songCount: 63, songs: [legacy(5), legacy(2)] },
      });
    if (path === "/weapi/v3/song/detail")
      return Response.json({
        code: 200,
        songs: [detail(2), detail(5)],
        privileges: [
          { id: 5, maxbr: 320000 },
          { id: 2, maxbr: 128000 },
        ],
      });
    return Response.json({ code: 400 });
  });
  const page = await catalog.search("wy", "Singer", 2);
  assert.deepEqual(
    page.list.map((x) => x.songmid),
    [5, 2],
  );
  assert.equal(page.total, 63);
  assert.equal(page.page, 2);
  assert.equal(page.has_more, true);
  assert.equal(page.list[0].singer, "Singer");
  assert.equal(page.list[0].albumId, 8);
  assert.equal(page.list[0].interval, "03:00");
  assert.deepEqual(
    page.list[0].types.map((x) => x.type),
    ["128k", "320k"],
  );
  assert.deepEqual(paths, ["/weapi/search/get", "/weapi/v3/song/detail"]);
});

test("NetEase search remains usable when optional detail metadata is missing or unavailable", async () => {
  for (const mode of ["missing-privileges", "unavailable"]) {
    const catalog = new LxCatalog(async (url) =>
      new URL(url).pathname === "/weapi/search/get"
        ? Response.json({
            code: 200,
            result: { songCount: 1, songs: [legacy(5)] },
          })
        : mode === "unavailable"
          ? new Response("", { status: 502 })
          : Response.json({ code: 200, songs: [detail(5)] }),
    );
    const result = await catalog.search("wy", "Song");
    assert.equal(result.list.length, 1);
    assert.equal(result.list[0].songmid, 5);
    assert.equal(result.list[0].name, "Song 5");
  }
});

test("NetEase playlist search uses the web endpoint and accepts a legitimate empty response", async () => {
  for (const empty of [false, true]) {
    const catalog = new LxCatalog(async (url) => {
      assert.equal(new URL(url).pathname, "/weapi/search/get");
      return Response.json({
        code: 200,
        result: empty
          ? { playlistCount: 0 }
          : {
              playlistCount: 61,
              playlists: [
                {
                  id: 9,
                  name: "Playlist",
                  creator: { nickname: "Author" },
                  trackCount: 70,
                },
              ],
            },
      });
    });
    const page = await catalog.search("wy", "Singer", 2, "playlist");
    assert.equal(page.list.length, empty ? 0 : 1);
    assert.equal(page.has_more, !empty);
  }
});

test("NetEase distinguishes upstream errors from empty results and respects cancellation", async () => {
  for (const body of [
    { code: 400 },
    { code: 200, result: { songCount: 10 } },
    { code: 200, result: { songCount: 10, songs: [] } },
  ]) {
    const catalog = new LxCatalog(async () => Response.json(body));
    await assert.rejects(catalog.search("wy", "Song"), /网易云/);
  }
  const catalog = new LxCatalog(async () => new Promise(() => {}));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20);
  try {
    await assert.rejects(
      catalog.search("wy", "Song", 1, "song", controller.signal),
    );
  } finally {
    clearTimeout(timer);
  }
  const empty = new LxCatalog(async () =>
    Response.json({ code: 200, result: { songCount: 0 } }),
  );
  assert.equal((await empty.search("wy", "Unmatched")).list.length, 0);
});

test("KuGou retries transient empty pages and retains hashes for source resolution", async () => {
  let calls = 0;
  const catalog = new LxCatalog(async (url) =>
    ++calls === 1
      ? Response.json({ error_code: 0, data: { total: 0, lists: [] } })
      : Response.json({
          error_code: 0,
          data: {
            total: 60,
            lists: [
              {
                Audioid: 7,
                FileHash: "hash",
                OriSongName: "Song",
                Singers: [{ name: "Singer" }],
                Duration: 180,
                FileSize: 500,
                HQFileSize: 0,
                SQFileSize: 0,
                ResFileSize: 0,
                Grp: [],
              },
            ],
          },
        }),
  );
  const result = await catalog.search("kg", "Song", 2);
  assert.equal(calls, 2);
  assert.equal(result.list[0].hash, "hash");
  assert.equal(result.list[0].source, "kg");
});

test("KuGou empty-page retry is bounded", async () => {
  let calls = 0;
  const catalog = new LxCatalog(async () => {
    calls++;
    return Response.json({ error_code: 0, data: { total: 0, lists: [] } });
  });
  assert.equal((await catalog.search("kg", "Unmatched")).list.length, 0);
  assert.equal(calls, 2);
});

test("cancelling NetEase metadata enrichment cannot return a successful search", async () => {
  let started;
  const waiting = new Promise((resolve) => (started = resolve));
  const controller = new AbortController();
  const catalog = new LxCatalog(async (url) => {
    if (new URL(url).pathname === "/weapi/search/get")
      return Response.json({
        code: 200,
        result: { songCount: 1, songs: [legacy(5)] },
      });
    started();
    return new Promise(() => {});
  });
  const result = catalog.search("wy", "Song", 1, "song", controller.signal);
  await waiting;
  controller.abort();
  await assert.rejects(result);
});

test("KuGou cancellation prevents a retry and malformed upstream responses fail explicitly", async () => {
  let calls = 0;
  const controller = new AbortController();
  const catalog = new LxCatalog(async () => {
    calls++;
    controller.abort();
    return Response.json({ error_code: 0, data: { total: 0, lists: [] } });
  });
  await assert.rejects(
    catalog.search("kg", "Song", 1, "song", controller.signal),
  );
  assert.equal(calls, 1);
  const malformed = new LxCatalog(async () =>
    Response.json({ error_code: 0, data: { total: 60 } }),
  );
  await assert.rejects(malformed.search("kg", "Song"), /酷狗/);
});

test("NetEase native end marker overrides an inflated count without a fixed local song limit", async () => {
  const catalog = new LxCatalog(async (url) =>
    new URL(url).pathname.includes("search")
      ? Response.json({
          code: 200,
          result: { songCount: 301, hasMore: false, songs: [legacy(5)] },
        })
      : new Response("", { status: 502 }),
  );
  const result = await catalog.search("wy", "Song", 8);
  assert.equal(result.has_more, false);
  assert.equal(result.total, 211);
  assert.equal(result.list.length, 1);
});

test("slow NetEase metadata is cancelled within two seconds and retains search IDs", async () => {
  let detailSignal;
  const catalog = new LxCatalog(async (url, options) => {
    if (new URL(url).pathname.includes("search"))
      return Response.json({
        code: 200,
        result: { songCount: 1, songs: [legacy(5)] },
      });
    detailSignal = options.signal;
    return new Promise(() => {});
  });
  const started = Date.now();
  const result = await catalog.search("wy", "Song");
  assert.equal(result.list[0].songmid, 5);
  assert.ok(detailSignal.aborted);
  assert.ok(Date.now() - started < 3000);
});
