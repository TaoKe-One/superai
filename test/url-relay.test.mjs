import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { request } from "node:http";
import { join } from "node:path";
import {
  relayHostFromBrowser,
  SpeakerUrlRelay,
} from "../src/playback/url-relay.ts";
import { createAppServer } from "../src/server.ts";
import { JsonStore } from "../src/storage/store.ts";

const signed =
  "http://stream.example/song.mp3?guid=123&vkey=a%2Bb%2Fc&uin=0&fromtag=93";
async function relayFor(t, options = {}) {
  const relay = await new SpeakerUrlRelay({
    host: "127.0.0.1",
    port: 0,
    ...options,
  }).listen();
  t.after(() => relay.close());
  return relay;
}

test("song-only redirects preserve signed bytes, Range retries and HEAD without placing query parameters in Mina", async (t) => {
  const relay = await relayFor(t);
  const short = relay.issue(signed);
  assert.match(short, /\/audio\/[A-Za-z0-9_-]{43}\.mp3$/);
  assert.equal(new URL(short).search, "");
  // Model the firmware's destructive ampersand handling; the delivered URL survives.
  assert.equal(short.replaceAll("&", " "), short);
  assert.notEqual(signed.replaceAll("&", " "), signed);
  for (const options of [
    {},
    { headers: { range: "bytes=100-200" } },
    { method: "HEAD" },
  ]) {
    const response = await fetch(short, { ...options, redirect: "manual" });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), signed);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(await response.text(), "");
  }
  assert.equal((await fetch(short, { method: "POST" })).status, 405);
  for (const path of [
    "/",
    "/api/status",
    "/api/setup",
    "/audio/guessed.mp3",
    new URL(short).pathname + "?url=https://other.example",
  ])
    assert.equal((await fetch(new URL(path, short))).status, 404);
});

test("tickets expire, cannot be reused after shutdown, and capacity never evicts active playback", async (t) => {
  let now = 1000;
  const relay = await relayFor(t, { now: () => now, ttlMs: 100, capacity: 1 });
  const first = relay.issue(signed);
  assert.throws(() => relay.issue(signed), /上限/);
  assert.equal((await fetch(first, { redirect: "manual" })).status, 302);
  now += 100;
  assert.equal((await fetch(first, { redirect: "manual" })).status, 404);
  const second = relay.issue(signed);
  assert.notEqual(first, second);
  await relay.close();
  assert.throws(() => relay.issue(signed), /未启动/);
  await relay.close();
});

test("relay rejects unsafe targets and unusable advertised bases", async (t) => {
  for (const options of [
    { host: "", port: 0 },
    { host: "127.0.0.1", port: -1 },
    { host: "127.0.0.1", port: 0, baseUrl: "http://0.0.0.0:8788" },
    {
      host: "127.0.0.1",
      port: 0,
      baseUrl: "http://media.example/path?secret=1",
    },
  ])
    assert.throws(() => new SpeakerUrlRelay(options));
  const relay = await relayFor(t);
  for (const target of [
    "file:///etc/passwd",
    "javascript:alert(1)",
    "https://user:pass@media.example/song",
    "invalid",
    signed + "\r\nx-header: bad",
    signed + "\u0000",
    "https://media.example/" + "a".repeat(4096),
  ])
    assert.throws(() => relay.issue(target));
});

test("the HTTP playback route delivers an opaque URL to L05C while retaining encrypted original metadata", async (t) => {
  const relay = await relayFor(t);
  const dataDir = await mkdtemp(join(tmpdir(), "speaker-relay-http-"));
  t.after(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = new JsonStore(dataDir);
  await store.init();
  await store.update((state) => {
    state.config.selectedDeviceId = "fixture";
    state.config.devices = [
      {
        deviceId: "fixture",
        name: "test",
        hardware: "L05C",
        model: "L05C",
        presence: "online",
      },
    ];
    state.config.xiaomi = {
      userId: "fixture",
      passToken: store.encrypt("pass"),
      serviceToken: store.encrypt("service"),
      serviceTokenExpiresAt: Date.now() + 600000,
    };
  });
  const deliveries = [];
  const server = await createAppServer({
    dataDir,
    speakerRelay: relay,
    fetchImpl: async (_input, options) => {
      const method = options.body.get("method");
      if (method === "player_get_play_status")
        return Response.json({
          code: 0,
          data: { info: JSON.stringify({ status: 2 }) },
        });
      assert.equal(method, "player_play_music");
      const music = JSON.parse(JSON.parse(options.body.get("message")).music);
      const delivered = music.payload.audio_items[0].stream.url;
      assert.equal(new URL(delivered).search, "");
      const response = await fetch(delivered.replaceAll("&", " "), {
        redirect: "manual",
      });
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("location"), signed);
      deliveries.push(delivered);
      return Response.json({ code: 0, data: { code: 0 } });
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const base = "http://127.0.0.1:" + server.address().port;
  const setup = await fetch(base + "/api/setup", {
    method: "POST",
    body: JSON.stringify({ password: "correct horse battery staple" }),
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get("set-cookie").split(";", 1)[0];
  const response = await fetch(base + "/api/music/play", {
    method: "POST",
    headers: { cookie },
    body: JSON.stringify({
      track: {
        id: "qingtian",
        sourceId: "test",
        title: "晴天",
        artist: "周杰伦",
        playUrl: signed,
      },
    }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, body);
  assert.equal(body.includes("vkey"), false);
  assert.equal(body.includes("/audio/"), false);
  assert.equal(deliveries.length, 1);
  const saved = await readFile(join(dataDir, "state.json"), "utf8");
  assert.equal(saved.includes("vkey"), false);
  assert.equal(saved.includes(deliveries[0]), false);
  await server.flushLogs();
});

test("browser address detection uses a matching private IPv4 origin", () => {
  for (const host of ["10.0.0.3", "172.16.0.3", "192.168.1.3"]) {
    assert.equal(relayHostFromBrowser(host, "http://" + host + "/"), host);
  }
  for (const host of [
    "localhost",
    "127.0.0.1",
    "0.0.0.0",
    "8.8.8.8",
    "172.32.0.3",
    "198.18.0.1",
    "superai.example",
    "[::1]",
  ]) {
    assert.equal(relayHostFromBrowser(host, "http://" + host + "/"), undefined);
  }
  assert.equal(
    relayHostFromBrowser("192.168.1.3", "http://superai.example/"),
    undefined,
  );
  assert.equal(relayHostFromBrowser("192.168.1.3"), undefined);
});

test("the default relay learns from an authenticated LAN visit and casts after a restart", async (t) => {
  const relay = await relayFor(t, { host: "0.0.0.0" });
  const probeRelay = relay.issue(signed, "192.168.2.20");
  const relayPort = new URL(probeRelay).port;
  assert.equal(relay.issue(signed), undefined);
  assert.equal(
    relay.issue("http://stream.example/song.mp3", "192.168.2.20"),
    undefined,
  );
  const dataDir = await mkdtemp(join(tmpdir(), "speaker-auto-relay-"));
  t.after(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = new JsonStore(dataDir);
  await store.init();
  await store.update((state) => {
    state.config.selectedDeviceId = "fixture";
    state.config.devices = [
      {
        deviceId: "fixture",
        name: "test",
        hardware: "L05C",
        model: "L05C",
        presence: "online",
      },
    ];
    state.config.xiaomi = {
      userId: "fixture",
      passToken: store.encrypt("pass"),
      serviceToken: store.encrypt("service"),
      serviceTokenExpiresAt: Date.now() + 600000,
    };
  });
  const selected = [];
  async function start() {
    const server = await createAppServer({
      dataDir,
      speakerRelay: relay,
      fetchImpl: async (_input, options) => {
        if (String(_input).startsWith("https://tx.example/"))
          return new Response(
            Buffer.concat([Buffer.from("ID3"), Buffer.alloc(200)]),
            { status: 206 },
          );
        const method = options.body.get("method");
        if (method === "player_get_play_status")
          return Response.json({
            code: 0,
            data: { info: JSON.stringify({ status: 2 }) },
          });
        assert.equal(method, "player_play_music");
        const music = JSON.parse(JSON.parse(options.body.get("message")).music);
        selected.push(music.payload.audio_items[0].stream.url);
        return Response.json({ code: 0, data: { code: 0 } });
      },
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(
      () =>
        new Promise((resolve) => {
          if (!server.listening) return resolve();
          server.close(resolve);
          server.closeAllConnections();
        }),
    );
    return server;
  }
  function status(server, headers) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: server.address().port,
          path: "/api/status",
          headers,
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode));
          res.once("error", reject);
        },
      );
      req.once("error", reject);
      req.end();
    });
  }
  const base = (server) => "http://127.0.0.1:" + server.address().port;
  const lan = {
    host: "192.168.2.20:8787",
    referer: "http://192.168.2.20:8787/",
  };
  const server = await start();
  const password = "correct horse battery staple";
  const setup = await fetch(base(server) + "/api/setup", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
  assert.equal(setup.status, 201);
  const cookie = setup.headers.get("set-cookie").split(";", 1)[0];
  assert.equal(await status(server, lan), 401);
  assert.equal(
    await status(server, { ...lan, referer: "http://127.0.0.1:8787/", cookie }),
    200,
  );
  const state = async () =>
    JSON.parse(await readFile(join(dataDir, "state.json"), "utf8"));
  assert.equal(Boolean((await state()).config.speakerRelayLanHost), false);
  assert.equal(
    await status(server, {
      host: lan.host,
      cookie,
      "x-superai-origin": "http://192.168.2.21:8787",
    }),
    200,
  );
  assert.equal(Boolean((await state()).config.speakerRelayLanHost), false);
  assert.equal(
    await status(server, {
      host: lan.host,
      cookie,
      "x-superai-origin": "http://192.168.2.20:8787",
    }),
    200,
  );
  assert.equal((await state()).config.speakerRelayLanHost, "192.168.2.20");
  assert.equal(await status(server, { ...lan, cookie }), 200);
  assert.equal((await state()).config.speakerRelayLanHost, "192.168.2.20");

  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await server.flushLogs();
  const restarted = await start();
  const login = await fetch(base(restarted) + "/api/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
  assert.equal(login.status, 200);
  const cast = await fetch(base(restarted) + "/api/music/play", {
    method: "POST",
    headers: { cookie: login.headers.get("set-cookie").split(";", 1)[0] },
    body: JSON.stringify({
      track: {
        id: "fixture",
        sourceId: "test",
        title: "Song",
        artist: "Artist",
        playUrl: signed,
      },
    }),
  });
  assert.equal(cast.status, 200, await cast.text());
  assert.equal(selected.length, 1);
  const ticket = new URL(selected[0]);
  assert.equal(ticket.host, "192.168.2.20:" + relayPort);
  assert.equal(ticket.search, "");
  ticket.hostname = "127.0.0.1";
  const response = await fetch(ticket, {
    redirect: "manual",
    headers: { range: "bytes=0-1" },
  });
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("location"), signed);
  // A direct player POST on a new host must correct a stale saved LAN IP
  // before the first cast, even if the browser omits Referer.
  const authCookie = login.headers.get("set-cookie").split(";", 1)[0];
  const imported = await fetch(base(restarted) + "/api/lx/sources/import", {
    method: "POST",
    headers: { cookie: authCookie },
    body: JSON.stringify({
      script:
        '/** @name Fixture */\nlx.send("inited",{sources:{tx:{actions:["musicUrl"],qualitys:["128k"]}}});lx.on("request",()=>"https://tx.example/opaque");',
    }),
  });
  assert.equal(imported.status, 200, await imported.text());
  const post = (origin) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: restarted.address().port,
          path: "/api/lx/player/play",
          method: "POST",
          headers: { host: "192.168.2.21:8787", origin, cookie: authCookie },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode));
        },
      );
      req.on("error", reject);
      req.end(
        JSON.stringify({
          tracks: [
            { source: "tx", songmid: "test", name: "Song", singer: "Artist" },
          ],
        }),
      );
    });
  assert.equal(await post("http://192.168.2.21:8787"), 200);
  assert.equal(selected.length, 2);
  const opaque = new URL(selected[1]);
  assert.equal(opaque.host, "192.168.2.21:" + relayPort);
  opaque.hostname = "127.0.0.1";
  const redirect = await fetch(opaque, {
    redirect: "manual",
    headers: { range: "bytes=0-" },
  });
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "https://tx.example/opaque");
  await restarted.flushLogs();
  const logs = await readFile(join(dataDir, "runtime.log"), "utf8");
  assert.match(logs, /speaker_relay[.]issued/);
  assert.match(logs, /speaker_relay[.]get .*"range":true/);
  assert.ok(
    !logs.includes("vkey") &&
      !logs.includes(opaque.pathname) &&
      !logs.includes("tx.example"),
  );
});
