import { abortable, currentLxSignal, httpFetch } from "./http.ts";
import { weapi } from "../../../vendor/lx-music/musicSdk/wy/utils/crypto.js";
import { formatPlayTime, sizeFormate } from "../../../vendor/lx-music/index.js";

// Kept outside vendor so importing the pinned LX catalog preserves these repairs.
async function neteaseSearch(
  keyword: string,
  page: number,
  limit: number,
  type: number,
) {
  const { statusCode, body } = await httpFetch(
    "https://music.163.com/weapi/search/get",
    {
      method: "post",
      headers: {
        "User-Agent": "Mozilla/5.0",
        Referer: "https://music.163.com/",
      },
      form: weapi({
        s: keyword,
        type,
        limit,
        offset: limit * (page - 1),
        total: page === 1,
        csrf_token: "",
      }),
    },
  ).promise;
  if (statusCode !== 200 || body?.code !== 200) {
    throw new Error(
      `网易云搜索暂不可用（HTTP ${statusCode}，业务码 ${body?.code ?? "未知"}）`,
    );
  }
  const field = type === 1 ? "songs" : "playlists";
  const total = Number(
    body.result?.[type === 1 ? "songCount" : "playlistCount"],
  );
  const list = body.result?.[field] ?? (total === 0 ? [] : undefined);
  if (
    !Number.isSafeInteger(total) ||
    total < 0 ||
    !Array.isArray(list) ||
    (!list.length && (page - 1) * limit < total)
  ) {
    throw new Error("网易云搜索返回不完整，请稍后重试");
  }
  const has_more =
    typeof body.result.hasMore === "boolean"
      ? body.result.hasMore
      : page * limit < total;
  return {
    list,
    total: has_more ? total : Math.min(total, (page - 1) * limit + list.length),
    has_more,
  };
}
function songMetadata(song: any, privilege?: any) {
  const album = song.al ?? song.album ?? {};
  const types: Array<{ type: string; size: string | null }> = [];
  const maxbr = privilege?.maxbr;
  const qualities = [
    ["128k", song.l ?? song.lMusic ?? song.bMusic, 128000],
    ["320k", song.h ?? song.hMusic, 320000],
    ["flac", song.sq, 999000],
    ["flac24bit", song.hr, Infinity],
  ] as const;
  for (const [type, info, bitrate] of qualities) {
    if (
      type === "flac24bit"
        ? privilege?.maxBrLevel === "hires" || info
        : maxbr === undefined
          ? info
          : maxbr >= bitrate
    ) {
      types.push({ type, size: info?.size ? sizeFormate(info.size) : null });
    }
  }
  return {
    source: "wy",
    songmid: song.id,
    name: song.name ?? "",
    singer: (song.ar ?? song.artists ?? []).map((s: any) => s.name).join("、"),
    albumName: album.name ?? "",
    albumId: album.id,
    img: album.picUrl ?? null,
    interval: formatPlayTime((song.dt ?? song.duration ?? 0) / 1000),
    types,
    _types: Object.fromEntries(types.map(({ type, size }) => [type, { size }])),
    typeUrl: {},
    lrc: null,
  };
}
export const wySongSearch = {
  async search(keyword: string, page = 1, limit = 30) {
    const { list, total, has_more } = await neteaseSearch(
      keyword,
      page,
      limit,
      1,
    );
    let songs = new Map<any, any>();
    let privileges = new Map<any, any>();
    if (list.length) {
      try {
        const ids = list.map((song: any) => song.id);
        const detailRequest = httpFetch(
          "https://music.163.com/weapi/v3/song/detail",
          {
            method: "post",
            headers: {
              "User-Agent": "Mozilla/5.0",
              Referer: "https://music.163.com/",
            },
            form: weapi({
              c: JSON.stringify(ids.map((id: any) => ({ id }))),
              ids: JSON.stringify(ids),
            }),
          },
        );
        const timer = setTimeout(() => detailRequest.cancelHttp(), 2000);
        let response;
        try {
          response = await detailRequest.promise;
        } finally {
          clearTimeout(timer);
        }
        const { statusCode, body } = response;
        if (statusCode === 200 && body?.code === 200) {
          songs = new Map(
            (body.songs ?? []).map((song: any) => [song.id, song]),
          );
          privileges = new Map(
            (body.privileges ?? []).map((p: any) => [p.id, p]),
          );
        }
      } catch {
        currentLxSignal()?.throwIfAborted();
        // Song IDs from search remain usable by source scripts if enrichment fails.
        // Cancellation must still reach the caller.
      }
    }
    return {
      source: "wy",
      list: list.map((song: any) =>
        songMetadata(songs.get(song.id) ?? song, privileges.get(song.id)),
      ),
      total,
      has_more,
      limit,
      page,
    };
  },
};
export async function wyPlaylistSearch(
  this: any,
  keyword: string,
  page = 1,
  limit = 30,
) {
  const { list, total, has_more } = await neteaseSearch(
    keyword,
    page,
    limit,
    1000,
  );
  return {
    source: "wy",
    list: this.filterList(list),
    total,
    has_more,
    limit,
    page,
  };
}
export async function kgMusicSearch(
  keyword: string,
  page: number,
  limit: number,
) {
  for (let attempt = 0; ; attempt++) {
    const { body, statusCode } = await httpFetch(
      `https://songsearch.kugou.com/song_search_v2?platform=${attempt === 0 ? "AndroidFilter" : "WebFilter"}&iscorrection=1&keyword=${encodeURIComponent(keyword)}&hifiquality=0&pagesize=${limit}&PrivilegeFilter=0&page=${page}`,
    ).promise;
    if (
      statusCode !== 200 ||
      body?.error_code !== 0 ||
      !Array.isArray(body.data?.lists)
    ) {
      throw new Error(
        `酷狗搜索暂不可用（HTTP ${statusCode}，业务码 ${body?.error_code ?? "未知"}）`,
      );
    }
    if (
      attempt === 0 &&
      !body.data.lists.length &&
      Number(body.data.total) === 0
    ) {
      const signal = currentLxSignal();
      if (signal)
        await abortable(
          new Promise((resolve) => setTimeout(resolve, 120)),
          signal,
        );
      continue;
    }
    return body;
  }
}
