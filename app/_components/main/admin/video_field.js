"use client";

import { useEffect, useRef, useState } from "react";
import { Trash } from "iconsax-react";
import { toast } from "react-toastify";
import compressVideo from "@/app/_utils/compress_video";
import logUploadEvent from "@/app/_utils/log_upload_event";
import LargeVideoWarning from "@/app/_components/main/admin/large_video_warning";

// Above this, visitors will notice the video loading, so we ask the admin to
// confirm. The compressor aims for 8 MB, so hitting this is unusual.
const WARN_BYTES = 10 * 1024 * 1024;

const formatMB = (bytes) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

// Shown alongside the result so the admin can tell you which path ran without
// needing the console.
const ENGINE_LABELS = {
  hardware: "fast",
  bridge: "compatibility mode",
  software: "slow fallback",
};

/**
 * File input for a class background video. Compresses on selection — rather
 * than on submit — so the admin sees the real stored size, and can be warned
 * about a slow-loading video, before committing to it.
 *
 * @param {{
 *   onChange: (file: File | null) => void,
 *   existingUrl?: string | null,
 *   onClear?: () => void, called when the admin removes the video outright,
 *     which in edit mode means "delete the existing one" rather than
 *     "leave it alone",
 *   onBusyChange?: (busy: boolean) => void,
 * }} props
 */
const VideoField = ({ onChange, existingUrl, onClear, onBusyChange }) => {
  const inputRef = useRef();
  const previewUrlRef = useRef(null);
  const [preview, setPreview] = useState(existingUrl || null);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [warnAbout, setWarnAbout] = useState(null);

  // Revoke the last object URL we made whenever it is replaced or unmounted.
  const setPreviewUrl = (url) => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = url;
    setPreview(url);
  };

  useEffect(
    () => () => {
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    },
    []
  );

  // Drop the selection and fall back to whatever was already saved. Used when
  // compression fails, where the existing video should survive untouched.
  const revert = () => {
    setPreviewUrl(null);
    setPreview(existingUrl || null);
    setResult(null);
    setWarnAbout(null);
    onChange(null);
    if (inputRef.current) inputRef.current.value = "";
  };

  // Remove the video entirely, including one that was already saved.
  const clear = () => {
    revert();
    setPreview(null);
    onClear?.();
  };

  const onSelect = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setResult(null);
    setProgress(0);
    onBusyChange?.(true);

    try {
      const compressed = await compressVideo(file, {
        onProgress: (pct) => setProgress(pct),
      });

      logUploadEvent({
        outcome: "success",
        engine: compressed.engine,
        enginesTried: compressed.enginesTried,
        source: file,
        outputSizeBytes: compressed.compressedSize,
        durationMs: compressed.durationMs,
      });

      setPreviewUrl(URL.createObjectURL(compressed.file));
      setResult(compressed);
      onChange(compressed.file);

      if (compressed.compressedSize > WARN_BYTES) {
        setWarnAbout(compressed.compressedSize);
      }
    } catch (err) {
      logUploadEvent({ outcome: "failed", source: file, error: err });

      // Compression failing means nothing gets uploaded — say so loudly
      // rather than quietly storing a huge original.
      toast.error(`${err.message || err}`, { className: "text-danger" });
      revert();
    } finally {
      setProgress(null);
      onBusyChange?.(false);
    }
  };

  return (
    <div className="mb-3">
      <label className="form-label" htmlFor="viewVideo">
        Class Background Video (optional)
      </label>

      <div className={preview ? "d-flex" : undefined}>
        {preview && (
          <div className="position-relative">
            <video
              src={preview}
              muted
              loop
              autoPlay
              playsInline
              width={100}
              height={100}
              className="preview-image me-2"
            />

            <div
              onClick={clear}
              className="pe-active alert alert-danger top-0 start-0 position-absolute py-0 pb-1 px-2 m-1"
            >
              <Trash size={16} color="red" className="text-danger" />
            </div>
          </div>
        )}

        <div className="cus-form-file w-100">
          <input
            ref={inputRef}
            type="file"
            // Any container the admin's device produces is fine — iPad footage
            // is .mov. Everything is transcoded to .mp4 before upload.
            accept="video/*"
            name="viewVideo"
            className="form-control"
            id="viewVideo"
            disabled={progress !== null}
            onChange={onSelect}
          />
          <label className="file-label" htmlFor="viewVideo" />
        </div>
      </div>

      {progress !== null && (
        <div className="w-100 mt-2">
          <small className="text-muted">Compressing video… {progress}%</small>
          <div className="progress" style={{ height: 6 }}>
            <div
              className="progress-bar progress-bar-striped progress-bar-animated bg-dark"
              style={{ width: `${progress}%` }}
              role="progressbar"
              aria-valuenow={progress}
              aria-valuemin={0}
              aria-valuemax={100}
            />
          </div>
        </div>
      )}

      {result && progress === null && (
        <small
          className={`d-block mt-2 ${
            result.compressedSize > WARN_BYTES ? "text-danger" : "text-muted"
          }`}
        >
          Compressed {formatMB(result.originalSize)} →{" "}
          <b>{formatMB(result.compressedSize)}</b>{" "}
          <span className="text-muted">({ENGINE_LABELS[result.engine]})</span>
        </small>
      )}

      {warnAbout !== null && (
        <LargeVideoWarning
          size={warnAbout}
          threshold={WARN_BYTES}
          onKeep={() => setWarnAbout(null)}
          onDiscard={revert}
        />
      )}
    </div>
  );
};

export default VideoField;
