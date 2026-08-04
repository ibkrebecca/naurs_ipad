"use client";

// Hardware-accelerated video transcode using the WebCodecs API.
//
// This is the primary compression path. Unlike ffmpeg.wasm it uses the
// device's own H.264 encoder, so it runs an order of magnitude faster and in a
// fraction of the memory — which matters because the admin uploads from an
// iPad, where the wasm build reliably runs the tab out of memory.
//
// Pipeline: mp4box demux -> VideoDecoder -> canvas (scale + rotate) ->
// VideoEncoder -> mp4-muxer. Audio is dropped entirely; class videos are only
// ever played muted.
//
// Requires WebCodecs *decode* support for the source codec, which on Safari is
// unreliable for HEVC. video_element_transcode.js covers that case.

import { MAX_FPS } from "@/app/_utils/video_targets";
import {
  CODEC_CANDIDATES,
  createEncodePipeline,
} from "@/app/_utils/video_encode_pipeline";

/**
 * Read the ISO display matrix and return how many degrees clockwise the coded
 * frames must be rotated to be displayed correctly.
 *
 * The matrix maps (x, y) -> (x*a + y*c, x*b + y*d), stored as 16.16 fixed
 * point in [a, b, u, c, d, v, x, y, w] order. VideoDecoder hands back frames
 * in *coded* orientation and ignores this entirely, so portrait iPad footage
 * (coded landscape + a 90 degree matrix) would come out sideways if we didn't
 * bake the rotation in ourselves.
 */
const rotationFromMatrix = (matrix) => {
  if (!matrix || matrix.length < 5) return 0;
  const unit = 65536;
  const a = Math.round(matrix[0] / unit);
  const b = Math.round(matrix[1] / unit);
  const c = Math.round(matrix[3] / unit);
  const d = Math.round(matrix[4] / unit);

  if (b === 1 && c === -1) return 90;
  if (a === -1 && d === -1) return 180;
  if (b === -1 && c === 1) return 270;
  return 0;
};

/**
 * Extract the codec-private data (avcC / hvcC box, minus its 8 byte header)
 * that VideoDecoder.configure needs as `description`.
 */
const descriptionForTrack = (mp4box, file, trackId) => {
  const trak = file.getTrackById(trackId);
  const entries = trak?.mdia?.minf?.stbl?.stsd?.entries || [];

  for (const entry of entries) {
    const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
    if (!box) continue;

    const stream = new mp4box.DataStream(
      undefined,
      0,
      mp4box.Endianness.BIG_ENDIAN
    );
    box.write(stream);
    // Strip the 4 byte size + 4 byte type box header.
    return new Uint8Array(stream.buffer, 8);
  }

  return null;
};

/**
 * Demux the whole file up front. Samples arrive in decode order, which is the
 * order VideoDecoder needs them in.
 *
 * mp4box extracts samples as buffers are appended, so extraction has to be
 * armed from inside onReady — arming it after the append has been flushed
 * yields nothing at all.
 */
const demux = async (file) => {
  const mp4box = await import("mp4box");

  const buffer = await file.arrayBuffer();
  const mp4File = mp4box.createFile();
  const samples = [];

  let track = null;
  let description = null;
  let readError = null;

  mp4File.onError = (err) => {
    readError = err;
  };

  mp4File.onSamples = (_id, _user, batch) => {
    for (const sample of batch) {
      samples.push({
        data: sample.data,
        type: sample.is_sync ? "key" : "delta",
        timestamp: (1e6 * sample.cts) / sample.timescale,
        duration: (1e6 * sample.duration) / sample.timescale,
      });
    }
  };

  mp4File.onReady = (info) => {
    track = info.videoTracks?.[0] || null;
    if (!track) return;

    description = descriptionForTrack(mp4box, mp4File, track.id);
    mp4File.setExtractionOptions(track.id, null, { nbSamples: 200 });
    mp4File.start();
  };

  // Parsing, onReady and sample extraction all run synchronously off this.
  mp4File.appendBuffer(mp4box.MP4BoxBuffer.fromArrayBuffer(buffer, 0));
  mp4File.flush();
  mp4File.stop();

  if (readError) {
    throw new Error(`Could not read this video file (${readError}).`);
  }
  if (!track) {
    throw new Error("No video track found in this file.");
  }
  if (!description) {
    throw new Error("Unsupported video codec in this file.");
  }

  return {
    samples,
    description,
    codec: track.codec,
    codedWidth: track.video.width,
    codedHeight: track.video.height,
    rotation: rotationFromMatrix(track.matrix),
    durationSec: track.duration / track.timescale,
    totalSamples: track.nb_samples || samples.length,
  };
};

/**
 * Yield to the browser between batches.
 *
 * Deliberately setTimeout rather than requestAnimationFrame: rAF stops firing
 * entirely in a backgrounded tab, which would hang the transcode if the admin
 * switches apps mid-upload. Timers keep running, just throttled.
 */
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * True when this browser can decode and encode H.264 through WebCodecs.
 * Safari 17+ (iPadOS included) and Chrome qualify; older Safari does not.
 */
export const isWebCodecsSupported = async () => {
  if (
    typeof window === "undefined" ||
    typeof window.VideoEncoder === "undefined" ||
    typeof window.VideoDecoder === "undefined" ||
    typeof window.VideoFrame === "undefined"
  ) {
    return false;
  }

  for (const codec of CODEC_CANDIDATES) {
    try {
      const support = await window.VideoEncoder.isConfigSupported({
        codec,
        width: 1280,
        height: 720,
        bitrate: 1_000_000,
        framerate: MAX_FPS,
      });
      if (support?.supported) return true;
    } catch {
      // Try the next profile.
    }
  }

  return false;
};

/**
 * Transcode a video to a small H.264 .mp4 using the device's hardware encoder.
 *
 * @param {File} file
 * @param {{ onProgress?: (pct: number) => void }} [opts]
 * @returns {Promise<File>} the transcoded .mp4
 */
export const transcodeWithWebCodecs = async (file, { onProgress } = {}) => {
  const {
    samples,
    description,
    codec,
    codedWidth,
    codedHeight,
    rotation,
    durationSec,
    totalSamples,
  } = await demux(file);

  if (samples.length === 0) {
    throw new Error("This video has no readable frames.");
  }

  // Display size is the coded size with any rotation applied.
  const upright = rotation === 90 || rotation === 270;
  const pipeline = await createEncodePipeline({
    displayWidth: upright ? codedHeight : codedWidth,
    displayHeight: upright ? codedWidth : codedHeight,
    durationSec,
  });
  const { width, height, ctx } = pipeline;

  let decoderError = null;

  const decoder = new window.VideoDecoder({
    output: (frame) => {
      try {
        // Drop frames that would push us past MAX_FPS. VideoDecoder emits in
        // presentation order, so timestamps are monotonic here.
        if (pipeline.shouldSkip(frame.timestamp)) return;

        ctx.save();
        ctx.translate(width / 2, height / 2);
        if (rotation) ctx.rotate((rotation * Math.PI) / 180);
        // When rotated a quarter turn the drawn box is the output box on its
        // side, so swap the dimensions we draw into.
        const drawWidth = upright ? height : width;
        const drawHeight = upright ? width : height;
        ctx.drawImage(
          frame,
          -drawWidth / 2,
          -drawHeight / 2,
          drawWidth,
          drawHeight
        );
        ctx.restore();

        pipeline.encodeCanvas(frame.timestamp, frame.duration);
      } finally {
        frame.close();
      }
    },
    error: (err) => {
      decoderError = err;
    },
  });

  try {
    const decoderConfig = {
      codec,
      codedWidth,
      codedHeight,
      description,
      hardwareAcceleration: "prefer-hardware",
    };

    // iPad footage is often HEVC, which not every browser can decode. Check
    // before configuring so an unsupported clip falls through to the ffmpeg
    // fallback with a readable message instead of a raw DOMException.
    const decoderSupport = await window.VideoDecoder.isConfigSupported(
      decoderConfig
    ).catch(() => null);
    if (!decoderSupport?.supported) {
      throw new Error(`This browser cannot decode ${codec} video.`);
    }
    decoder.configure(decoderConfig);

    for (let i = 0; i < samples.length; i++) {
      if (decoderError) throw decoderError;
      pipeline.throwIfFailed();

      const sample = samples[i];
      decoder.decode(
        new window.EncodedVideoChunk({
          type: sample.type,
          timestamp: sample.timestamp,
          duration: sample.duration,
          data: sample.data,
        })
      );
      // Let the decoded frame be collected rather than holding the whole
      // source file in the samples array.
      samples[i] = null;

      // Backpressure: don't queue the entire video into the decoder at once.
      const { encoder } = pipeline;
      if (decoder.decodeQueueSize > 16 || encoder.encodeQueueSize > 16) {
        while (decoder.decodeQueueSize > 4 || encoder.encodeQueueSize > 4) {
          await nextTick();
          if (decoderError) throw decoderError;
          pipeline.throwIfFailed();
        }
      }

      if (onProgress && i % 10 === 0) {
        onProgress(Math.min(99, Math.round((i / totalSamples) * 100)));
      }
    }

    await decoder.flush();
    if (decoderError) throw decoderError;

    const output = await pipeline.finish(file.name);
    onProgress?.(100);
    return output;
  } finally {
    if (decoder.state !== "closed") decoder.close();
    pipeline.close();
  }
};

export default transcodeWithWebCodecs;
