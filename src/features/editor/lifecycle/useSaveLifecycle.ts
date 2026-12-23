// Editor save lifecycle.
//
// Owns the autosave loop both `ExcalidrawEditor` and `DrawioEditor`
// historically reimplemented:
//
//   * `versionRef` (the optimistic-concurrency token sent as `If-Match`)
//   * `inflightRef` / `savePromiseRef` — concurrency
//     model so a save in flight coalesces with newer changes rather
//     than racing
//   * `savedFpRef` — fingerprint of the last successfully persisted
//     content, used to dedup no-op saves
//   * The 2.5s/15s-max `useDebounced` wrapper around the loop, plus `saveNow`
//     / `discardPendingLocalWork`
//   * The `beforeunload` (with `e.returnValue = ""` while dirty) +
//     `visibilitychange` flush listeners
//   * Resetting state when the parent loads a different file (or the
//     same file at a fresh version after a 409 reload)
//
// The hook is transport- and snapshot-agnostic: the editor passes a
// `getLatest()` closure that returns its current snapshot fingerprint
// + serialised blob, plus a `transport` that knows how to PUT the
// blob and re-fetch on conflict.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError } from "@/lib/api/client";
import { errorMessage } from "@/lib/errors";
import type { EditorSaveStatus, SaveLifecycleTransport } from "./types";
import { useDebounced } from "./useDebounced";

// Autosave timing. 2.5s of idle time after the last change batches a
// burst of edits (typing, dragging) into one PUT while keeping the
// window for data loss short; the 15s max-wait guarantees a save even
// during continuous activity (e.g. a long drawing stroke session).
// Each save bumps the file version and fires a thumbnail upload, so we
// stay well above "per keystroke". Ctrl/⌘+S saves immediately.
export const SAVE_DEBOUNCE_MS = 2_500;
export const SAVE_MAX_WAIT_MS = 15_000;

/** True for the status message set after a 409 → reload. */
export function isConflictMessage(msg: string | null): boolean {
  return !!msg && /^(Refreshed:|Conflict)/.test(msg);
}

/**
 * Snapshot returned by `getLatest()`. The fingerprint is a cheap
 * content hash the editor computes; the blob is whatever the
 * transport's `save` accepts.
 */
export interface SaveSnapshot<TBlob> {
  fp: string;
  blob: TBlob;
}

export interface UseSaveLifecycleOptions<TBlob, TLoaded> {
  initialVersion: number;
  initialFingerprint: string;
  /** Read-only sessions (share-token reads) skip the entire save path. */
  readOnly: boolean;
  transport: SaveLifecycleTransport<TBlob, TLoaded>;
  /** Returns the latest in-memory snapshot to persist, or null if there
   *  is nothing pending. Called on every save attempt; the editor
   *  closes over its mutable snapshot ref. */
  getLatest: () => SaveSnapshot<TBlob> | null;
  /** Fired after each successful save with the snapshot that was
   *  written. Editors use this to schedule a thumbnail upload. */
  onSaved?: (saved: SaveSnapshot<TBlob>) => void;
  /** Fired after a 409 → reload succeeded. The hook updates its own
   *  internal version ref before invoking this. */
  onReload?: (loaded: TLoaded, freshVersion: number) => void;
  debounceMs?: number;
  maxWaitMs?: number;
}

export interface UseSaveLifecycleResult {
  status: EditorSaveStatus;
  errorMessage: string | null;
  isDirty: boolean;
  /** Tell the lifecycle that the editor pushed a fresh snapshot.
   *  Triggers dedup against `savedFp` and schedules the debounced
   *  save when content differs. */
  notifyChange: (options?: { deferSnapshot: boolean }) => void;
  /** Cancel the debounce and force-save the current latest. Returns
   *  `true` on success (or read-only no-op), `false` if the save
   *  errored or hit a 409. */
  saveNow: () => Promise<boolean>;
  /** Discard pending local work (the dialog Discard branch). */
  discardPendingLocalWork: () => void;
  /** Reset state when the parent loads a different file (or the
   *  same file at a fresh version after an external reload). */
  reset: (newVersion: number, newFingerprint: string) => void;
}

export function useSaveLifecycle<TBlob, TLoaded>(
  opts: UseSaveLifecycleOptions<TBlob, TLoaded>,
): UseSaveLifecycleResult {
  const {
    initialVersion,
    initialFingerprint,
    readOnly,
    transport,
    getLatest,
    onSaved,
    onReload,
    debounceMs = SAVE_DEBOUNCE_MS,
    maxWaitMs = SAVE_MAX_WAIT_MS,
  } = opts;

  // A freshly loaded scene matches the server by construction, so the
  // initial state is "saved", not "idle". Anything else surfaces a
  // misleading "Ready" indicator on first paint.
  const [status, setStatus] = useState<EditorSaveStatus>("saved");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Mutable refs so the debounced loop always sees the latest values
  // without re-creating itself.
  const versionRef = useRef(initialVersion);
  const savedFpRef = useRef(initialFingerprint);
  const inflightRef = useRef(false);
  const savePromiseRef = useRef<Promise<boolean> | null>(null);

  // Capture the latest closures via refs so the inner loop's
  // dependency list stays small and the saveLatest callback is stable.
  const transportRef = useRef(transport);
  transportRef.current = transport;
  const getLatestRef = useRef(getLatest);
  getLatestRef.current = getLatest;
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;
  const onReloadRef = useRef(onReload);
  onReloadRef.current = onReload;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  // ─── The save loop ──────────────────────────────────────────────────
  const saveLatest = useCallback(async (): Promise<boolean> => {
    if (readOnlyRef.current) return true;

    // Everyone awaiting a flush shares the entire loop, including edits
    // that arrive before the current request finishes.
    if (inflightRef.current) return savePromiseRef.current ?? false;

    const task = (async (): Promise<boolean> => {
      inflightRef.current = true;
      try {
        while (true) {
          const snapshot = getLatestRef.current();
          if (!snapshot || snapshot.fp === savedFpRef.current) {
            setStatus("saved");
            setErrorMsg(null);
            return true;
          }

          setStatus("saving");
          setErrorMsg(null);

          try {
            const res = await transportRef.current.save(versionRef.current, snapshot.blob);
            versionRef.current = res.version;
            savedFpRef.current = snapshot.fp;
            // Success: notify the editor (it may want to fire a thumb).
            // Fire-and-forget; thumb-pipeline-side dedup short-circuits
            // a no-op upload.
            try {
              onSavedRef.current?.(snapshot);
            } catch {
              // Don't let an onSaved error cancel further save laps.
            }
          } catch (e) {
            if (e instanceof ApiError && e.status === 409 && transportRef.current.reload) {
              try {
                const fresh = await transportRef.current.reload();
                const freshVersion = (fresh as unknown as { meta: { version: number } }).meta
                  .version;
                versionRef.current = freshVersion;
                onReloadRef.current?.(fresh, freshVersion);
                setStatus("error");
                setErrorMsg("Refreshed: another tab saved a newer version.");
              } catch {
                setStatus("error");
                setErrorMsg("Conflict; reload failed.");
              }
            } else {
              setStatus("error");
              setErrorMsg(errorMessage(e, "save failed"));
            }
            return false;
          }

          // Read the latest snapshot at the top of the loop. Only the
          // acknowledged content can end the loop as saved.
        }
      } catch (error) {
        // Lazy snapshots can fail to serialize before a request is sent.
        setStatus("error");
        setErrorMsg(errorMessage(error, "Could not prepare the document for saving."));
        return false;
      } finally {
        inflightRef.current = false;
        savePromiseRef.current = null;
      }
    })();

    savePromiseRef.current = task;
    return task;
  }, []);

  const debouncedSave = useDebounced(
    () => {
      void saveLatest();
    },
    debounceMs,
    maxWaitMs,
    "flush",
  );

  // ─── Public API ────────────────────────────────────────────────────
  const notifyChange = useCallback(
    (options?: { deferSnapshot: boolean }) => {
      if (readOnlyRef.current) return;
      // The running loop always reads the latest snapshot after the PUT.
      if (inflightRef.current) return;
      // Rich text defers serialization to the save loop. Canvas updates
      // also fire for selection and pan, so deduplicate those immediately.
      if (!options?.deferSnapshot) {
        const snapshot = getLatestRef.current();
        if (!snapshot) return;
        if (snapshot.fp === savedFpRef.current) {
          debouncedSave.cancel();
          setStatus("saved");
          setErrorMsg(null);
          return;
        }
      }
      setStatus("dirty");
      setErrorMsg(null);
      debouncedSave();
    },
    [debouncedSave],
  );

  const saveNow = useCallback(async (): Promise<boolean> => {
    if (readOnlyRef.current) return true;
    debouncedSave.cancel();
    return saveLatest();
  }, [debouncedSave, saveLatest]);

  const discardPendingLocalWork = useCallback(() => {
    debouncedSave.cancel();
    if (!inflightRef.current) {
      setStatus("saved");
      setErrorMsg(null);
    }
  }, [debouncedSave]);

  const reset = useCallback(
    (newVersion: number, newFingerprint: string) => {
      versionRef.current = newVersion;
      savedFpRef.current = newFingerprint;
      savePromiseRef.current = null;
      debouncedSave.cancel();
      setStatus("saved");
      setErrorMsg(null);
    },
    [debouncedSave],
  );

  // ─── Browser unload guard ──────────────────────────────────────────
  // Live-ref the dirty flag so the listener doesn't re-bind on every
  // status tick.
  // A conflict reload leaves `status === "error"` but the editor was
  // re-seeded with the server copy: nothing is unsaved, so it must not
  // trigger the unload guard. Other errors (offline, 5xx) are real
  // unsaved work.
  const isDirty =
    !readOnly &&
    (status === "dirty" ||
      status === "saving" ||
      (status === "error" && !isConflictMessage(errorMsg)));
  const isDirtyRef = useRef(isDirty);
  useEffect(() => {
    isDirtyRef.current = isDirty;
  }, [isDirty]);

  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      debouncedSave.flush();
      if (isDirtyRef.current) {
        e.preventDefault();
        // Modern browsers ignore the string but require `returnValue`
        // to be set to anything to trigger their built-in prompt.
        e.returnValue = "";
      }
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") debouncedSave.flush();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [debouncedSave]);

  return useMemo(
    () => ({
      status,
      errorMessage: errorMsg,
      isDirty,
      notifyChange,
      saveNow,
      discardPendingLocalWork,
      reset,
    }),
    [status, errorMsg, isDirty, notifyChange, saveNow, discardPendingLocalWork, reset],
  );
}
