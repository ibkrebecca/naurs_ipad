"use client";

// Client-side video compression, run before upload so the stored file stays
// small — this keeps Firebase Storage usage (and playback bandwidth) down.
//
// Three engines, tried in order:
//
//   1. WebCodecs — demux + VideoDecoder + VideoEncoder, all hardware. Fastest
//      and cheapest on memory, but needs WebCodecs *decode* support for the
//      source codec.
//   2. <video> bridge — plays the file and captures frames, then encodes on the
//      hardware encoder. Covers HEVC and anything else the device can play but
//      cannot decode through WebCodecs, which is the common iPad case. Runs at
//      roughly playback speed.
//   3. ffmpeg.wasm — software fallback for browsers with no WebCodecs at all.
//      The ~30 MB core is lazy-loaded from a CDN and is memory hungry enough to
//      fail on large files on mobile Safari.
//
// If ALL fail we throw, naming what the device is missing. An earlier version
// silently fell back to uploading the untouched original, which is how 40 MB
// .mov files ended up in the bucket with nobody noticing for a month.

import {
  MAX_FPS,
  MAX_LONG_EDGE,
  bitrateForDuration,
} from "@/app/_utils/video_targets";
import {
  isWebCodecsSupported,
  transcodeWithWebCodecs,
} from "@/app/_utils/webcodecs_transcode";
import {
  isBridgeSupported,
  transcodeWithVideoElement,
} from "@/app/_utils/video_element_transcode";
import { describeMissing } from "@/app/_utils/media_capabilities";

// Pinned ffmpeg core version served from the CDN.
const CORE_VERSION = "0.12.10";
const CORE_BASE = `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`;

// Memoized, loaded FFmpeg instance shared across calls.
let ffmpegPromise = null;

const loadFFmpeg = async () => {
  if (ffmpegPromise) return ffmpegPromise;

  ffmpegPromise = (async () => {
    const { FFmpeg } = await import("@ffmpeg/ffmpeg");
    const { toBlobURL } = await import("@ffmpeg/util");

    const ffmpeg = new FFmpeg();
    await ffmpeg.load({
      coreURL: await toBlobURL(
        `${CORE_BASE}/ffmpeg-core.js`,
        "text/javascript"
      ),
      wasmURL: await toBlobURL(
        `${CORE_BASE}/ffmpeg-core.wasm`,
        "application/wasm"
      ),
    });
    return ffmpeg;
  })();

  // If loading fails, don't cache the rejected promise.
  try {
    return await ffmpegPromise;
  } catch (err) {
    ffmpegPromise = null;
    throw err;
  }
};

/** Read a video's duration in seconds without decoding it. */
const durationOf = (file) =>
  new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(probe.duration) ? probe.duration : 0);
    };
    probe.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(0);
    };
    probe.src = url;
  });

const transcodeWithFFmpeg = async (file, { onProgress } = {}) => {
  const { fetchFile } = await import("@ffmpeg/util");
  const ffmpeg = await loadFFmpeg();

  const bitrate = bitrateForDuration(await durationOf(file));

  const onProgressHandler = ({ progress }) => {
    if (onProgress) {
      // ffmpeg reports 0..1; clamp because it can briefly exceed 1.
      onProgress(Math.min(100, Math.max(0, Math.round(progress * 100))));
    }
  };
  ffmpeg.on("progress", onProgressHandler);

  const inputName = "input";
  const outputName = "output.mp4";

  try {
    await ffmpeg.writeFile(inputName, await fetchFile(file));

    await ffmpeg.exec([
      "-i",
      inputName,
      // Cap the LONG edge, whichever way round the video is. The previous
      // 'min(1280,iw)' only capped width, so portrait footage was never
      // scaled down at all.
      "-vf",
      `scale='if(gt(iw,ih),min(${MAX_LONG_EDGE},iw),-2)':'if(gt(iw,ih),-2,min(${MAX_LONG_EDGE},ih))'`,
      "-r",
      String(MAX_FPS),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "30",
      "-maxrate",
      String(bitrate),
      "-bufsize",
      String(bitrate * 2),
      // Class videos always play muted, so audio is dead weight.
      "-an",
      // Move the moov atom to the front for faster web playback.
      "-movflags",
      "+faststart",
      outputName,
    ]);

    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data], { type: "video/mp4" });
    if (blob.size === 0) {
      throw new Error("Compression produced an empty file.");
    }

    const baseName = (file.name || "video").replace(/\.[^.]+$/, "");
    return new File([blob], `${baseName}.mp4`, { type: "video/mp4" });
  } finally {
    ffmpeg.off("progress", onProgressHandler);
    // Best-effort cleanup of the in-memory FS.
    await ffmpeg.deleteFile(inputName).catch(() => {});
    await ffmpeg.deleteFile(outputName).catch(() => {});
  }
};

/**
 * Compress a video to a small, web-friendly H.264 .mp4.
 *
 * @param {File} file the source video, in any container the browser can read
 * @param {{ onProgress?: (pct: number) => void }} [opts]
 * @returns {Promise<{ file: File, engine: string, enginesTried: string[], originalSize: number, compressedSize: number, durationMs: number }>}
 * @throws if no engine can produce an .mp4 — never returns the original.
 */
const compressVideo = async (file, { onProgress } = {}) => {
  const startedAt = Date.now();
  const failures = [];
  const enginesTried = [];

  const engines = [
    {
      name: "hardware",
      supported: isWebCodecsSupported,
      run: transcodeWithWebCodecs,
    },
    {
      name: "bridge",
      supported: isBridgeSupported,
      run: transcodeWithVideoElement,
    },
    {
      name: "software",
      // ffmpeg.wasm has no cheap capability probe — the only way to know is to
      // try loading it.
      supported: () => true,
      run: transcodeWithFFmpeg,
    },
  ];

  for (const engine of engines) {
    if (!(await engine.supported())) {
      failures.push(`${engine.name}: not supported by this browser`);
      continue;
    }

    enginesTried.push(engine.name);
    try {
      const output = await engine.run(file, { onProgress });
      return {
        file: output,
        engine: engine.name,
        enginesTried,
        originalSize: file.size,
        compressedSize: output.size,
        durationMs: Date.now() - startedAt,
      };
    } catch (err) {
      failures.push(`${engine.name}: ${err?.message || err}`);
      // Reset the bar so the next engine starts from zero rather than
      // appearing to jump backwards.
      onProgress?.(0);
    }
  }

  // Name what the device lacks. A generic "compression failed" is useless when
  // the person reading it is on an iPad in another country.
  throw new Error(
    `Could not compress this video, so it was not uploaded. ` +
      `${describeMissing()} Tried — ${failures.join("; ")}`
  );
};

export default compressVideo;
