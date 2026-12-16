import { spawn } from "node:child_process";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { abortable, openPublicAudio, publicUrl } from "../music/lx/http.ts";
import { audioFormat } from "../music/lx/probe.ts";

const MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_SPEAKER_MP3_BYTES = 12 * 1024 * 1024;
let converting = false;

/** Convert one bounded FLAC at a time. FFmpeg never receives the source URL. */
export async function transcodeSpeakerFlac(
  url: string,
  signal: AbortSignal,
  fetchImpl?: typeof fetch,
) {
  publicUrl(url);
  signal.throwIfAborted();
  if (converting) throw new Error("音箱兼容转码正在处理另一首歌曲");
  converting = true;
  let upstream: Readable | undefined;
  let ffmpeg: ReturnType<typeof spawn> | undefined;
  const controller = new AbortController();
  const active = AbortSignal.any([controller.signal, signal]);
  try {
    if (fetchImpl && fetchImpl !== fetch) {
      const response = await abortable(
        fetchImpl(url, {
          signal: active,
          headers: { "accept-encoding": "identity" },
          redirect: "error",
        }),
        active,
      );
      if (response.status !== 200 || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new Error("无法读取完整音频用于音箱转码");
      }
      upstream = Readable.fromWeb(response.body as any);
    } else {
      upstream = await openPublicAudio(url, active);
    }
    ffmpeg = spawn(
      process.env.FFMPEG_PATH || "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-nostdin",
        "-xerror",
        "-protocol_whitelist",
        "pipe",
        "-threads",
        "1",
        "-f",
        "flac",
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-vn",
        "-af",
        "aresample=44100",
        "-ac",
        "2",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "128k",
        "-threads",
        "1",
        "-write_xing",
        "0",
        "-id3v2_version",
        "0",
        "-f",
        "mp3",
        "pipe:1",
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        signal: active,
        killSignal: "SIGKILL",
      },
    );
    const exited = once(ffmpeg, "close");
    // Both pipes must run concurrently; settle all tasks when any one fails.
    const source = upstream;
    const input = pipeline(
      Readable.from(
        (async function* () {
          let bytes = 0;
          for await (const chunk of source) {
            bytes += chunk.length;
            if (bytes > MAX_INPUT_BYTES)
              throw new Error("待转码的音频超过 64 MB");
            yield chunk;
          }
        })(),
      ),
      ffmpeg.stdin!,
      { signal: active },
    );
    const output = (async () => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of ffmpeg!.stdout!) {
        bytes += chunk.length;
        if (bytes > MAX_SPEAKER_MP3_BYTES)
          throw new Error("音箱兼容音频超过 12 MB");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, bytes);
    })();
    try {
      const [, mp3, [code]] = await Promise.all([input, output, exited]);
      active.throwIfAborted();
      if (code !== 0 || audioFormat(mp3) !== "mp3/aac")
        throw new Error("未能生成音箱兼容的 MP3");
      return mp3;
    } catch (error) {
      controller.abort();
      upstream.destroy();
      ffmpeg.kill("SIGKILL");
      await Promise.allSettled([input, output, exited]);
      throw error;
    }
  } finally {
    controller.abort();
    upstream?.destroy();
    converting = false;
  }
}
