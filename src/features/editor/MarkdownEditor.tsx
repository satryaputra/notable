import { Image02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  ApiError,
  type FileBlob,
  type LoadedFile,
  type MarkdownNotesFileBlob,
  type NotesFileBlob,
  noteAttachments,
} from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import type { EditorExporter, EditorHeaderBridge, RenderEditorHeader } from "./editorHeaderBridge";
import { LeaveConfirmDialog } from "./lifecycle/LeaveConfirmDialog";
import { useLeaveConfirm } from "./lifecycle/useLeaveConfirm";
import { useSaveLifecycle } from "./lifecycle/useSaveLifecycle";
import { useThumbPipeline } from "./lifecycle/useThumbPipeline";
import { MarkdownEditorChrome } from "./MarkdownEditorChrome";
import { MarkdownFormatBar } from "./MarkdownFormatBar";
import { CodeMirrorEditor } from "./markdown/CodeMirrorEditor";
import type { CrepeHandle } from "./markdown/CrepeEditor";
import { isCanonicalMarkdownBlob, notesBlobToMarkdown } from "./markdown/compat";
import { NoteAttachmentsDialog } from "./markdown/NoteAttachmentsDialog";
import { markdownToThumbSvg } from "./markdown/thumb";
import { noteDraft } from "./notes/draft";
import { loadNotesFont } from "./notes/fontLoader";
import {
  fontStack,
  NOTES_FONTS,
  type NotesEditorFont,
  useNotesPreferences,
  widthMaxClass,
} from "./notes/preferences";
import { downloadText, exportBaseName } from "./shared/exportFile";

const CrepeEditor = lazy(() => import("./markdown/CrepeEditor"));

type SaveFn = (version: number, blob: FileBlob) => Promise<{ version: number }>;
type ThumbFn = ((svg: string) => Promise<void>) | null;

export interface MarkdownEditorProps {
  loaded: LoadedFile;
  draftFileId?: string;
  shareToken?: string;
  save: SaveFn;
  saveThumb: ThumbFn;
  onThumbSaved?: () => void;
  onReload: () => void;
  reload: () => Promise<LoadedFile>;
  renderHeader?: RenderEditorHeader;
}

function initialSource(blob: NotesFileBlob): string | null {
  return isCanonicalMarkdownBlob(blob) ? blob.source : null;
}

export default function MarkdownEditor({
  loaded,
  draftFileId,
  shareToken,
  save,
  saveThumb,
  onThumbSaved,
  onReload,
  reload,
  renderHeader,
}: MarkdownEditorProps) {
  const readOnly = !!shareToken || loaded.permission !== "write";
  const noteId = loaded.meta.id;
  const [attachmentsOpen, setAttachmentsOpen] = useState(false);
  // A session starts when the route changes or the user accepts a reload.
  // Acknowledgements also replace loaded.blob, but must never replace the
  // live document, selection or undo history.
  const [draft] = useState(() => noteDraft(readOnly ? undefined : draftFileId));
  const [seed] = useState(() => {
    const blob = loaded.blob as NotesFileBlob;
    const canonical = initialSource(blob);
    const pending = draft.read();
    // Retain the draft's original concurrency token. A newer server
    // revision must go through conflict recovery, never a blind overwrite.
    const recovered = pending?.source !== canonical ? pending : null;
    return { blob, canonical, recovered, version: recovered?.version ?? loaded.meta.version };
  });
  const { canonical } = seed;
  const latestRef = useRef(() => seed.recovered?.source ?? canonical ?? "");
  const versionRef = useRef(seed.version);
  const discarded = useRef(false);
  const leaving = useRef(false);
  const [ready, setReady] = useState(canonical !== null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const { resolved } = useTheme();
  const { width, font, mode: storedMode } = useNotesPreferences();
  // Visitors always read rendered Markdown, regardless of the owner's stored
  // Write/Source preference, which stays untouched.
  const mode = readOnly ? "write" : storedMode;
  const selectedFont = fontStack(font);
  const [crepeHandle, setCrepeHandle] = useState<CrepeHandle | null>(null);
  const thumb = useThumbPipeline({ saveThumb, onThumbSaved, readOnly });

  const lifecycle = useSaveLifecycle<MarkdownNotesFileBlob, LoadedFile>({
    initialVersion: seed.version,
    initialFingerprint: canonical ?? "",
    readOnly,
    debounceMs: 750,
    maxWaitMs: 5_000,
    transport: {
      async save(version, blob) {
        try {
          const result = await save(version, blob);
          versionRef.current = result.version;
          return result;
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 409)) throw error;
          const fresh = await reload();
          // A lost response can make a retry conflict with our own write.
          if (initialSource(fresh.blob as NotesFileBlob) === blob.source) {
            versionRef.current = fresh.meta.version;
            return { version: fresh.meta.version };
          }
          setConflict(true);
          throw error;
        }
      },
    },
    getLatest: () => {
      const source = latestRef.current();
      return { fp: source, blob: { kind: "notes", format: "markdown-v1", source } };
    },
    onSaved: ({ fp, blob }) => {
      draft.acknowledge(blob.source);
      thumb.request(fp, async () => markdownToThumbSvg(blob.source));
    },
  });
  const { reset, notifyChange, saveNow, discardPendingLocalWork: discardSave } = lifecycle;
  const discardPendingLocalWork = useCallback(() => {
    discarded.current = true;
    draft.write(null);
    discardSave();
  }, [draft, discardSave]);

  // Write only on interruption, never synchronously on each keystroke.
  const dirty = useRef(false);
  dirty.current = lifecycle.isDirty || conflict;
  useLayoutEffect(() => {
    const backup = () => {
      if (dirty.current && !discarded.current) {
        draft.write({ source: latestRef.current(), version: versionRef.current });
      }
    };
    window.addEventListener("pagehide", backup);
    return () => {
      window.removeEventListener("pagehide", backup);
      backup();
    };
  }, [draft]);

  useEffect(() => {
    if (!ready) return;
    draft.write(null);
    if (seed.recovered) notifyChange();
  }, [draft, ready, seed, notifyChange]);

  useEffect(() => {
    if (canonical !== null) return;
    let cancelled = false;
    void notesBlobToMarkdown(seed.blob)
      .then((markdown) => {
        if (cancelled) return;
        latestRef.current = () => seed.recovered?.source ?? markdown;
        reset(seed.version, markdown);
        setReady(true);
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLoadError(
            reason instanceof Error ? reason.message : "Unable to open this Markdown file.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [canonical, seed, reset]);

  useEffect(() => {
    if (mode === "source") setCrepeHandle(null);
  }, [mode]);

  useEffect(() => {
    if (lifecycle.status !== "error" || conflict) return;
    const retry = () => void saveNow();
    window.addEventListener("online", retry);
    return () => window.removeEventListener("online", retry);
  }, [lifecycle.status, conflict, saveNow]);

  useEffect(() => {
    void loadNotesFont(font);
  }, [font]);

  const handleChange = useCallback(
    (next: string | (() => string)) => {
      latestRef.current = typeof next === "string" ? () => next : next;
      dirty.current = true;
      if (!conflict) notifyChange({ deferSnapshot: typeof next === "function" });
    },
    [conflict, notifyChange],
  );

  const leave = useLeaveConfirm({
    isDirty: lifecycle.isDirty || conflict,
    saveNow: conflict ? async () => false : saveNow,
    discardPendingLocalWork,
  });

  const copyAndReload = async () => {
    const text = latestRef.current();
    if (!(await copyToClipboard(text))) {
      toast.error("Couldn't copy your edits. Your draft is still open.");
      return;
    }
    if (text !== latestRef.current()) {
      toast.info("Your draft changed. Copy it again to load the latest version.");
      return;
    }
    discardPendingLocalWork();
    onReload();
  };

  useEffect(
    () => () => {
      leaving.current = false;
    },
    [],
  );
  const requestLeave = useCallback(
    (go: () => void) => {
      if (leaving.current) return;
      if (conflict || lifecycle.status === "error" || !lifecycle.isDirty) {
        leave.requestLeave(go);
        return;
      }
      leaving.current = true;
      void saveNow().then((ok) => {
        if (!leaving.current) return;
        leaving.current = false;
        if (ok) go();
        else leave.requestLeave(go);
      });
    },
    [conflict, lifecycle.status, lifecycle.isDirty, leave.requestLeave, saveNow],
  );
  const fileName = loaded.meta.name;
  const exporters = useMemo<EditorExporter[]>(() => {
    const base = exportBaseName(fileName);
    const current = () => latestRef.current();
    return [
      {
        id: "md",
        label: ".md",
        hint: "The Markdown source as plain text.",
        run: () => downloadText(current(), `${base}.md`, "text/markdown"),
      },
      {
        id: "html",
        label: "HTML",
        hint: "A standalone page with styles included (math loads KaTeX from a CDN).",
        run: async () => {
          const { markdownToHtmlDocument } = await import("./markdown/exportHtml");
          downloadText(
            await markdownToHtmlDocument(current(), fileName),
            `${base}.html`,
            "text/html",
          );
        },
      },
      {
        id: "pdf",
        label: "PDF",
        hint: "Opens the print dialog — choose “Save as PDF”.",
        run: async () => {
          const { printMarkdownAsPdf } = await import("./markdown/exportHtml");
          await printMarkdownAsPdf(current(), fileName);
        },
      },
    ];
  }, [fileName]);
  const bridge = useMemo<EditorHeaderBridge>(
    () => ({
      status: !ready ? "loading" : readOnly ? null : lifecycle.status,
      errorMessage: conflict
        ? "Conflict — your edits are still open"
        : (loadError ?? lifecycle.errorMessage),
      saveNow: readOnly || !ready || conflict ? null : saveNow,
      flush: conflict ? async () => false : saveNow,
      discard: discardPendingLocalWork,
      requestLeave,
      toolbar: <MarkdownEditorChrome readOnly={readOnly} />,
      menuExtras:
        shareToken || readOnly
          ? undefined
          : [
              {
                id: "attachments",
                label: "Attachments",
                icon: <HugeiconsIcon icon={Image02Icon} strokeWidth={1.8} />,
                onSelect: () => setAttachmentsOpen(true),
              },
            ],
      subbar:
        mode === "write" && !readOnly && ready ? (
          <MarkdownFormatBar handle={crepeHandle} />
        ) : undefined,
      autosave: true,
      exporters,
    }),
    [
      mode,
      shareToken,
      crepeHandle,
      exporters,
      ready,
      conflict,
      readOnly,
      loadError,
      lifecycle.status,
      lifecycle.errorMessage,
      saveNow,
      discardPendingLocalWork,
      requestLeave,
    ],
  );

  // ── Scroll continuity between Write and Source ──────────────────
  const scrollRef = useRef<HTMLDivElement>(null);
  const ratioRef = useRef(0);
  const restoringRef = useRef(false);
  const lastModeRef = useRef(mode);
  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || restoringRef.current) return;
    const max = el.scrollHeight - el.clientHeight;
    ratioRef.current = max > 0 ? el.scrollTop / max : 0;
  }, []);
  const restoreScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    restoringRef.current = true;
    const apply = () => {
      const max = el.scrollHeight - el.clientHeight;
      el.scrollTop = max * ratioRef.current;
    };
    apply();
    requestAnimationFrame(() => {
      apply();
      window.setTimeout(() => {
        restoringRef.current = false;
      }, 120);
    });
  }, []);
  const pendingRestoreRef = useRef(false);
  useLayoutEffect(() => {
    if (lastModeRef.current === mode) return;
    lastModeRef.current = mode;
    pendingRestoreRef.current = true;
  }, [mode]);
  const consumeRestore = useCallback(() => {
    if (!pendingRestoreRef.current) return;
    pendingRestoreRef.current = false;
    restoreScroll();
  }, [restoreScroll]);

  const uploadImage = useCallback(
    async (file: File) => {
      if (readOnly) throw new Error("This note is read-only");
      try {
        const ext = file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
        const name =
          file.name && file.name !== "image.png" ? file.name : `image-${Date.now()}.${ext}`;
        return await noteAttachments.upload(noteId, file, name);
      } catch (reason) {
        toast.error(reason instanceof Error ? reason.message : "Image upload failed");
        throw reason;
      }
    },
    [noteId, readOnly],
  );

  const headingFamily = useMemo(() => {
    const option = NOTES_FONTS.find((f) => f.value === (font as NotesEditorFont));
    return option && option.family !== "Sans" ? option.stack : "var(--font-display)";
  }, [font]);
  const bodySize = NOTES_FONTS.find((f) => f.value === font)?.family === "Mono" ? "15px" : "17px";
  const surfaceStyle = {
    "--ink-md-body": selectedFont,
    "--ink-md-heading": headingFamily,
    "--ink-md-size": bodySize,
  } as React.CSSProperties;

  return (
    <div className="flex h-full w-full flex-col">
      {renderHeader?.(bridge)}
      {attachmentsOpen && (
        <NoteAttachmentsDialog noteId={noteId} onClose={() => setAttachmentsOpen(false)} />
      )}
      {conflict ? (
        <div
          role="alert"
          data-testid="editor-conflict-banner"
          className="flex items-center justify-center gap-3 border-b border-border bg-muted px-3 py-2 text-xs"
        >
          <span>A newer version was saved elsewhere. Your edits are still here.</span>
          <Button size="sm" variant="outline" onClick={() => void copyAndReload()}>
            Copy edits &amp; load latest
          </Button>
        </div>
      ) : null}
      {!ready ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-8 text-sm text-muted-foreground">
          {loadError ?? "Preparing Markdown…"}
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="markdown-scroll min-h-0 flex-1 overflow-y-auto"
          style={surfaceStyle}
          data-mode={mode}
        >
          <div
            className={cn(
              "mx-auto w-full px-5 pt-8 sm:px-10 sm:pt-12 lg:pt-14",
              // Raw Markdown needs room: never narrower than "wide".
              widthMaxClass(mode === "source" && width === "narrow" ? "wide" : width),
            )}
          >
            {mode === "source" ? (
              <CodeMirrorEditor
                variant="writing"
                value={latestRef.current()}
                onChange={handleChange}
                readOnly={readOnly}
                dark={resolved === "dark"}
                fontFamily={fontStack("jetbrains-mono")}
                onView={(view) => {
                  if (!view) return;
                  if (!readOnly && !latestRef.current() && document.activeElement === document.body)
                    view.focus();
                  consumeRestore();
                }}
              />
            ) : (
              <Suspense
                fallback={
                  <div className="py-10 text-sm text-muted-foreground">Loading editor…</div>
                }
              >
                <CrepeEditor
                  initialValue={latestRef.current}
                  readOnly={readOnly}
                  onChange={handleChange}
                  onImageUpload={uploadImage}
                  imageUrl={
                    shareToken
                      ? (url) => noteAttachments.sharedImageUrl(noteId, shareToken, url)
                      : undefined
                  }
                  onReady={(api) => {
                    setCrepeHandle(api);
                    if (
                      !readOnly &&
                      !latestRef.current() &&
                      document.activeElement === document.body
                    )
                      api.focus();
                    consumeRestore();
                  }}
                />
              </Suspense>
            )}
          </div>
        </div>
      )}
      <LeaveConfirmDialog
        open={leave.open}
        busy={leave.busy}
        onOpenChange={leave.onOpenChange}
        onDiscard={leave.discard}
        onSaveAndLeave={conflict ? undefined : () => void leave.saveAndLeave()}
      />
    </div>
  );
}
