"use client";

// Records what happened on every video compression attempt.
//
// The original bug — ffmpeg.wasm failing on the admin's iPad and silently
// uploading a 60 MB original — went unnoticed for a month because nobody could
// see the device. These records make that visible from anywhere: read the
// `upload_logs` collection and you know which engine ran, on what hardware,
// and what the real before/after sizes were.
//
// Requires a Firestore rule allowing admins to create in `upload_logs`
// (admins docs are keyed by email — see admin/signin.js).

import { addDoc, collection, serverTimestamp } from "firebase/firestore";
import { auth, db } from "@/app/_components/backend/config";
import { describeCapabilities } from "@/app/_utils/media_capabilities";

/**
 * Fire-and-forget. Never awaited on the upload path and never throws — a
 * logging problem must not cost the admin their upload.
 *
 * @param {{
 *   outcome: "success" | "failed",
 *   engine?: string | null,
 *   enginesTried?: string[],
 *   source?: File | null,
 *   outputSizeBytes?: number | null,
 *   durationMs?: number | null,
 *   error?: unknown,
 * }} event
 */
const logUploadEvent = ({
  outcome,
  engine = null,
  enginesTried = [],
  source = null,
  outputSizeBytes = null,
  durationMs = null,
  error = null,
}) => {
  try {
    const record = {
      at: serverTimestamp(),
      admin: auth.currentUser?.email ?? null,
      outcome,
      engine,
      enginesTried,
      sourceName: source?.name ?? null,
      sourceType: source?.type ?? null,
      sourceSizeBytes: source?.size ?? null,
      outputSizeBytes,
      durationMs,
      error: error ? String(error?.message || error).slice(0, 1500) : null,
      capabilities: describeCapabilities(),
    };

    addDoc(collection(db, "upload_logs"), record).catch(() => {
      // Rule not deployed yet, offline, App Check rejected — all fine. The
      // upload itself is unaffected.
    });
  } catch {
    // Never let telemetry break an upload.
  }
};

export default logUploadEvent;
