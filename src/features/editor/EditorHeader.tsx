// EditorHeader — the single slim bar above every editor.
//
//   [←] Project / Folder / name   ✓ Saved   ···kind slot   [Share] ⋯
//
// Shares the page background with the canvas in both themes.
// Left: back, muted breadcrumb, inline-editable display-font title and
// the save state. Right: the kind-specific `bridge.toolbar` slot,
// Share and the ⋯ menu (Export as…, Duplicate, Move to…, Rename, Tags…,
// Download original, Move to Trash). The shortcut sheet and account
// menu live elsewhere (⌘⇧/ and the app shell).
//
// Owner mode (`EditorPage`) vs. visitor mode (`SharedEditorPage`,
// `visitor` prop: no owner actions or save state; "View only" chip and
// Download / Export when the link allows it).
//
// Save state comes from the editor's own lifecycle through the
// `EditorHeaderBridge` (see `./editorHeaderBridge.ts`); every
// navigation the header triggers goes through `bridge.requestLeave` so
// the editor's leave-confirm dialog still guards unsaved work.
//
// Keyboard (⌘K / the shortcut sheet are wired by `EditorOverlays`):
//   • mod+S          save now (capture phase, preventDefault: beats
//                    Excalidraw's file dialog / the browser's Save Page)
//   • mod+shift+S    Export as…
//   • mod+shift+P    Present (whiteboards)
//   • mod+[          back (window listener, bubble phase — editors that
//                    consume the chord themselves, e.g. Excalidraw's
//                    "send backward" while editing, keep it)
//   • Esc Esc        back, only while focus is inside the header (so we
//                    never steal Esc from Excalidraw / draw.io / CodeMirror)
//   • F2             inline rename (owner, not while typing in a field)

import {
  Alert02Icon,
  ArrowLeft01Icon,
  CheckmarkCircle02Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  Edit02Icon,
  EyeIcon,
  File01Icon,
  FileExportIcon,
  FloppyDiskIcon,
  Folder01Icon,
  FolderExportIcon,
  HashtagIcon,
  Loading03Icon,
  MoreHorizontalIcon,
  RefreshIcon,
  Share08Icon,
  StarIcon,
  WifiDisconnected01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { toast } from "sonner";
import { FileKindGlyph } from "@/components/icons/file-kind-icons";
import { Kbd } from "@/components/shell/Kbd";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { useFolders } from "@/data/folders";
import { useShareAccess } from "@/data/shares";
import { folderPath } from "@/features/folders/FolderTree";
import type { FileKind } from "@/lib/api/client";
import { expiresPhrase } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ExportDialog } from "./ExportDialog";
import type { EditorHeaderBridge } from "./editorHeaderBridge";
import { isConflictMessage } from "./lifecycle/useSaveLifecycle";
import { notifySaved } from "./shared/saveFeedback";

export interface EditorHeaderFile {
  id: string;
  name: string;
  kind: FileKind;
  version: number;
  folderId: string | null;
}

export interface EditorHeaderVisitor {
  /** Display name of the sharer when known (the share API doesn't
   *  expose it yet — falls back to "Shared"). */
  sharedBy?: string | null;
  /** Link expiry (unix-ms) or `null`. */
  expiresAt?: number | null;
  allowDownload: boolean;
  onDownload?: () => void;
  /** Recheck the current grant before a visitor download or export. */
  recheckAllowDownload?: () => Promise<boolean | null>;
}

export interface EditorHeaderProps {
  bridge: EditorHeaderBridge;
  file: EditorHeaderFile;
  /** Back affordance. Omit / `null` to hide (top-level share token). */
  onBack?: (() => void) | null;
  backLabel?: string;
  /** Visitor (share-token) mode. Hides every owner action. */
  visitor?: EditorHeaderVisitor | null;
  /** Navigate to a breadcrumb folder (`null` = root → Files). Owner only. */
  onNavigateFolder?: (folderId: string | null) => void;
  /** Commit an inline rename. Resolve `false` to keep the field open. */
  onRename?: (next: string) => Promise<boolean>;
  starred?: boolean;
  onToggleStar?: () => void;
  onShare?: () => void;
  onMove?: () => void;
  onDuplicate?: () => void;
  /** Download the stored original file. */
  onDownload?: () => void;
  onEditTags?: () => void;
  onTrash?: () => void;
  /** Bump to start the inline rename from outside (palette / menus). */
  renameNonce?: number;
  /** Bump to open "Export as…" from outside (palette). */
  exportNonce?: number;
  /** Non-blocking conflict banner (another tab/device saved a newer version). */
  conflict?: { onReload: () => void; onDismiss: () => void } | null;
}

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
const MOD = IS_MAC ? "⌘" : "Ctrl+";
const SHIFT = IS_MAC ? "⇧" : "Shift+";
const fileTitle =
  "min-w-0 max-w-[30rem] font-display text-[15px] leading-6 font-semibold text-foreground";

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function EditorHeader(props: EditorHeaderProps) {
  const { bridge, file, onBack, backLabel = "Back to folder", visitor, onRename } = props;
  const isVisitor = !!visitor;
  const canRename = !isVisitor && !!onRename;
  const [renaming, setRenaming] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const me = useMe();
  const exporters = bridge.exporters ?? [];
  // Download permission governs every visitor export entry point: the
  // shortcut, the header button, the external nonce and the rendered dialog.
  const allowExport = isVisitor ? (visitor?.allowDownload ?? false) : true;
  const availableExporters = allowExport ? exporters : [];
  const gatedExporters = useMemo(() => {
    if (!isVisitor || !visitor?.recheckAllowDownload) return availableExporters;
    return availableExporters.map((exporter) => ({
      ...exporter,
      run: async () => {
        const allowed = await visitor.recheckAllowDownload?.();
        if (allowed === null)
          throw new Error("Could not verify download permissions. Please try again.");
        if (!allowed) throw new Error("Downloads are disabled for this share");
        await exporter.run();
      },
    }));
  }, [availableExporters, isVisitor, visitor]);

  const goBack = useCallback(() => {
    if (!onBack) return;
    bridge.requestLeave(onBack);
  }, [bridge, onBack]);

  // Live refs so the window listeners bind once.
  const goBackRef = useRef(goBack);
  goBackRef.current = goBack;
  const canRenameRef = useRef(canRename);
  canRenameRef.current = canRename;
  const bridgeRef = useRef(bridge);
  bridgeRef.current = bridge;
  const canExportRef = useRef(false);
  canExportRef.current = isVisitor ? exporters.length > 0 : allowExport && exporters.length > 0;
  const visitorRef = useRef(visitor);
  visitorRef.current = visitor;
  const requestExport = useCallback(async () => {
    if (isVisitor) {
      const current = visitorRef.current;
      const allowed = current?.recheckAllowDownload
        ? await current.recheckAllowDownload()
        : (current?.allowDownload ?? false);
      if (allowed === null) toast.error("Could not verify download permissions. Please try again.");
      if (!allowed || (bridgeRef.current.exporters?.length ?? 0) === 0) {
        setExportOpen(false);
        return;
      }
      setExportOpen(true);
      return;
    }
    if (canExportRef.current) setExportOpen(true);
  }, [isVisitor]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && !e.shiftKey && !e.altKey && e.code === "BracketLeft") {
        e.preventDefault();
        goBackRef.current();
        return;
      }
      if (e.key === "F2" && !mod && canRenameRef.current && !isTypingTarget(e.target)) {
        e.preventDefault();
        setRenaming(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Save / export chords run in the capture phase so they win over
  // Excalidraw's own Ctrl+S (file dialog) and the browser's Save Page.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.shiftKey && !e.altKey && e.code === "KeyP" && bridgeRef.current.present) {
        e.preventDefault();
        e.stopPropagation();
        bridgeRef.current.present();
        return;
      }
      if (!mod || e.altKey || e.code !== "KeyS") return;
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) {
        if (canExportRef.current) void requestExport();
        return;
      }
      const save = bridgeRef.current.saveNow;
      if (save) void save().then((ok) => ok && notifySaved());
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [requestExport]);

  // Esc Esc while focus is inside the header.
  const lastEscRef = useRef(0);
  const onHeaderKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || isTypingTarget(e.target)) return;
    const now = Date.now();
    if (now - lastEscRef.current < 600) {
      lastEscRef.current = 0;
      e.preventDefault();
      goBack();
    } else {
      lastEscRef.current = now;
    }
  };

  // Start the inline rename / export when a nonce changes after mount
  // (a remounted header must not reopen something requested earlier).
  const { renameNonce = 0, exportNonce = 0 } = props;
  const seenNonceRef = useRef(renameNonce);
  useEffect(() => {
    if (renameNonce === seenNonceRef.current) return;
    seenNonceRef.current = renameNonce;
    if (canRenameRef.current) setRenaming(true);
  }, [renameNonce]);
  const seenExportRef = useRef(exportNonce);
  useEffect(() => {
    if (exportNonce === seenExportRef.current) return;
    seenExportRef.current = exportNonce;
    if (canExportRef.current) void requestExport();
  }, [exportNonce, requestExport]);

  // Responsive breadcrumb: measure the header and the kind's toolbar slot,
  // then pick a collapse level from the width that is really left over.
  const headerRef = useRef<HTMLElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const headerW = useElementWidth(headerRef);
  const toolbarW = useElementWidth(toolbarRef);
  const avail = headerW - (headerW >= 640 ? toolbarW : 0);
  const level: CrumbLevel = avail >= 900 ? 0 : avail >= 740 ? 1 : avail >= 560 ? 2 : 3;

  const navigateFolder = (fid: string | null) => {
    const nav = props.onNavigateFolder;
    if (nav) bridge.requestLeave(() => nav(fid));
  };

  return (
    <div className="relative z-20 shrink-0">
      <header
        ref={headerRef}
        role="toolbar"
        aria-label="File"
        onKeyDown={onHeaderKeyDown}
        className="flex min-h-14 flex-wrap items-center gap-1 border-b border-border bg-background p-2 sm:flex-nowrap sm:gap-2 sm:px-3"
      >
        {onBack ? (
          <Button
            variant="ghost"
            size="icon"
            onClick={goBack}
            aria-label={backLabel}
            title={`${backLabel} (${MOD}[)`}
            className="size-9 text-muted-foreground hover:text-foreground sm:size-8"
          >
            <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} className="size-[18px]" />
          </Button>
        ) : null}

        <div className="flex min-w-0 flex-1 items-center gap-2 sm:gap-3">
          <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-2 text-[13px]">
            {!isVisitor && file.folderId ? (
              <OwnerCrumbs folderId={file.folderId} level={level} onNavigate={navigateFolder} />
            ) : null}
            <span className="flex min-w-0 items-center gap-2" aria-current="page">
              {file.kind === "file" ? (
                <HugeiconsIcon
                  icon={File01Icon}
                  strokeWidth={1.8}
                  className="size-[18px] shrink-0 text-muted-foreground"
                />
              ) : (
                <FileKindGlyph kind={file.kind} labelled className="size-6" />
              )}
              {renaming && canRename ? (
                <InlineRename
                  initial={file.name}
                  onCommit={async (next) => {
                    const ok = next === file.name || !onRename ? true : await onRename(next);
                    if (ok) setRenaming(false);
                    return ok;
                  }}
                  onCancel={() => setRenaming(false)}
                />
              ) : canRename ? (
                <button
                  type="button"
                  onClick={() => setRenaming(true)}
                  title={`${file.name} — Rename (F2)`}
                  aria-label={`File name: ${file.name}. Rename (F2)`}
                  data-testid="editor-file-name"
                  className={cn(
                    fileTitle,
                    "-mx-1.5 h-8 cursor-text truncate rounded-md px-1.5 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  )}
                >
                  {file.name}
                </button>
              ) : (
                <span
                  title={file.name}
                  data-testid="editor-file-name"
                  className={cn(fileTitle, "truncate")}
                >
                  {file.name}
                </span>
              )}
            </span>
          </nav>

          {isVisitor ? null : <SaveControl bridge={bridge} version={file.version} />}
          {isVisitor ? null : <PublicStatus fileId={file.id} kind={file.kind} />}

          {isVisitor ? <VisitorChip visitor={visitor} /> : null}
        </div>

        {bridge.toolbar ? (
          <div
            ref={toolbarRef}
            className="order-last flex basis-full justify-center pt-1 sm:order-none sm:mr-1 sm:shrink-0 sm:basis-auto sm:pt-0"
          >
            <fieldset
              aria-label="Editor tools"
              className="inline-flex items-center gap-0.5 rounded-[10px] bg-muted p-0.5"
            >
              {bridge.toolbar}
            </fieldset>
          </div>
        ) : null}

        {isVisitor ? (
          <VisitorActions
            visitor={visitor}
            extras={bridge.menuExtras}
            onExport={availableExporters.length ? () => void requestExport() : undefined}
          />
        ) : (
          <OwnerActions
            {...props}
            onRenameRequest={() => setRenaming(true)}
            onExportRequest={availableExporters.length ? () => setExportOpen(true) : undefined}
          />
        )}

        {isVisitor && !me.data && !me.isPending ? (
          <Button variant="ghost" size="sm" nativeButton={false} render={<Link to="/login" />}>
            Sign in
          </Button>
        ) : null}
      </header>

      {bridge.subbar ? (
        <div
          data-testid="editor-subbar"
          className="flex min-h-9 items-center gap-1 overflow-x-auto border-b border-border/60 bg-background px-2 sm:px-3"
        >
          {bridge.subbar}
        </div>
      ) : null}

      {props.conflict ? <ConflictBanner {...props.conflict} /> : null}

      <ExportDialog
        open={exportOpen && availableExporters.length > 0}
        onOpenChange={setExportOpen}
        fileName={file.name}
        exporters={gatedExporters}
      />
    </div>
  );
}

function useElementWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) {
      setW(0);
      return;
    }
    const ro = new ResizeObserver(() => setW(el.getBoundingClientRect().width));
    ro.observe(el);
    setW(el.getBoundingClientRect().width);
    return () => ro.disconnect();
  });
  return w;
}

// ─── Breadcrumb ──────────────────────────────────────────────────────

type CrumbLevel = 0 | 1 | 2 | 3;
interface Seg {
  id: string;
  name: string;
}

/** Folder path → visible crumbs plus the segments folded into a "…" menu.
 *  0 full · 1 first … last · 2 first … · 3 only the "…" menu. */
function OwnerCrumbs({
  folderId,
  level,
  onNavigate,
}: {
  folderId: string;
  level: CrumbLevel;
  onNavigate: (folderId: string) => void;
}) {
  const foldersQuery = useFolders();
  const segs: Seg[] = foldersQuery.data ? folderPath(foldersQuery.data, folderId) : [];
  const n = segs.length;
  if (n === 0) return null;

  type Item = { seg: Seg } | { menu: Seg[] };
  let items: Item[];
  if (level === 3) {
    items = [{ menu: segs }];
  } else if (level === 2 && n > 1) {
    items = [{ seg: segs[0] }, { menu: segs.slice(1) }];
  } else if (n > (level === 1 ? 3 : 4)) {
    items = [{ seg: segs[0] }, { menu: segs.slice(1, -1) }, { seg: segs[n - 1] }];
  } else {
    items = segs.map((seg) => ({ seg }));
  }

  const sep = (
    <span aria-hidden className="shrink-0 select-none text-faint">
      /
    </span>
  );
  const crumb =
    "min-w-0 max-w-[18rem] truncate rounded-md px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40";

  return (
    <span className="hidden max-w-[45%] shrink-0 items-center gap-2 sm:flex">
      {items.map((it, i) => {
        const key = "seg" in it ? it.seg.id : `menu-${i}`;
        return (
          <span
            key={key}
            className={cn("flex items-center gap-1", "seg" in it ? "min-w-0" : "shrink-0")}
          >
            {"seg" in it ? (
              <button
                type="button"
                onClick={() => onNavigate(it.seg.id)}
                title={it.seg.name}
                data-testid="editor-crumb"
                className={crumb}
              >
                {it.seg.name}
              </button>
            ) : (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      aria-label="Show folders"
                      title="Show folders"
                      className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 aria-expanded:bg-accent"
                    >
                      <HugeiconsIcon
                        icon={MoreHorizontalIcon}
                        strokeWidth={1.8}
                        className="size-3.5"
                      />
                    </button>
                  }
                />
                <DropdownMenuContent align="start" className="w-auto min-w-44">
                  {it.menu.map((s) => (
                    <DropdownMenuItem key={s.id} onClick={() => onNavigate(s.id)}>
                      <HugeiconsIcon icon={Folder01Icon} strokeWidth={1.8} />
                      {s.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {sep}
          </span>
        );
      })}
    </span>
  );
}

// ─── Inline rename ───────────────────────────────────────────────────

function InlineRename({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (next: string) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commit = async () => {
    if (doneRef.current || busy) return;
    const next = value.trim();
    if (!next) {
      doneRef.current = true;
      onCancel();
      return;
    }
    setBusy(true);
    doneRef.current = true;
    const ok = await onCommit(next);
    setBusy(false);
    if (!ok) {
      doneRef.current = false;
      inputRef.current?.focus();
    }
  };

  return (
    <input
      ref={inputRef}
      aria-label="File name"
      data-testid="editor-rename-input"
      value={value}
      disabled={busy}
      maxLength={200}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          doneRef.current = true;
          onCancel();
        }
      }}
      onBlur={() => void commit()}
      size={Math.min(Math.max(value.length + 1, 8), 40)}
      className={cn(
        fileTitle,
        "-mx-1.5 h-8 rounded-md bg-background px-1.5 outline-none ring-2 ring-ring/50",
      )}
    />
  );
}

// ─── Save indicator ──────────────────────────────────────────────────

function useOnline(): boolean {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );
  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);
  return online;
}

function SaveControl({ bridge, version }: { bridge: EditorHeaderBridge; version: number }) {
  const online = useOnline();
  const { status, errorMessage, saveNow } = bridge;
  const autosave = bridge.autosave !== false;
  if (status === null) return null;

  const doSave = () => {
    if (saveNow) void saveNow().then((ok) => ok && notifySaved());
  };

  // Chip base for the calm / passive states.
  const chip =
    "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md text-xs whitespace-nowrap [&_svg]:size-3.5";
  const live = { "data-testid": "editor-save-state", "data-status": status } as const;

  if (status === "dirty" && autosave) {
    const title = `Unsaved changes — autosaves a moment after you stop typing · ${MOD}S saves now`;
    return (
      <output
        {...live}
        title={title}
        aria-label="Unsaved changes"
        aria-live="polite"
        className={cn(chip, "text-muted-foreground")}
      >
        <span aria-hidden className="size-1.5 rounded-full bg-amber-500 dark:bg-amber-400" />
        <span className="hidden sm:inline">Unsaved</span>
      </output>
    );
  }

  if (status === "dirty" && saveNow) {
    return (
      <Button
        size="sm"
        onClick={doSave}
        title={`Save now — ${MOD}S`}
        aria-label={`Save now (${MOD}S)`}
        className="h-8 shrink-0 gap-1.5 px-2.5 text-[13px] shadow-sm sm:px-3"
        {...live}
      >
        <HugeiconsIcon icon={FloppyDiskIcon} strokeWidth={2} className="size-3.5" />
        Save
        <Kbd className="ml-0.5 hidden h-[18px] border-primary-foreground/25 bg-primary-foreground/15 text-primary-foreground shadow-none lg:inline-flex">
          {MOD}S
        </Kbd>
      </Button>
    );
  }

  if (status === "error") {
    if (isConflictMessage(errorMessage)) {
      return (
        <output
          {...live}
          title={errorMessage ?? "Conflict"}
          aria-label={errorMessage ?? "Conflict"}
          aria-live="polite"
          className={cn(chip, "bg-destructive/10 px-2 text-destructive")}
        >
          <HugeiconsIcon icon={Alert02Icon} strokeWidth={2} />
          <span className="hidden sm:inline">Conflict</span>
        </output>
      );
    }
    const offline = !online || /fetch|network|offline/i.test(errorMessage ?? "");
    const title =
      errorMessage ??
      (offline ? "You appear to be offline — click to retry" : "Save failed — click to retry");
    return (
      <Button
        variant="outline"
        size="sm"
        onClick={doSave}
        disabled={!saveNow}
        title={title}
        aria-label={title}
        className="h-8 shrink-0 gap-1.5 border-destructive/50 px-2.5 text-[13px] text-destructive hover:border-destructive hover:bg-destructive/10"
        {...live}
      >
        <HugeiconsIcon
          icon={offline ? WifiDisconnected01Icon : Alert02Icon}
          strokeWidth={2}
          className="size-3.5"
        />
        <span className="hidden sm:inline">
          {offline ? "Offline — retry" : "Save failed — retry"}
        </span>
        <span className="sm:hidden">Retry</span>
      </Button>
    );
  }

  if (status === "loading" || status === "saving") {
    const label = status === "loading" ? "Loading…" : "Saving…";
    return (
      <output
        {...live}
        title={label}
        aria-label={label}
        aria-live="polite"
        className={cn(chip, "text-muted-foreground")}
      >
        <HugeiconsIcon icon={Loading03Icon} strokeWidth={2} className="animate-spin" />
        <span className="hidden sm:inline">{label}</span>
      </output>
    );
  }

  // saved (or dirty on a read-only session)
  const title = `All changes saved · version ${version}${autosave ? " · autosave is on" : ""} · ${MOD}S saves now`;
  return (
    <output
      {...live}
      title={title}
      aria-label={title}
      aria-live="polite"
      className={cn(chip, "text-muted-foreground")}
    >
      <HugeiconsIcon
        icon={CheckmarkCircle02Icon}
        strokeWidth={2}
        className="text-emerald-600 dark:text-emerald-400"
      />
      <span className="hidden sm:inline">Saved</span>
    </output>
  );
}

function PublicStatus({ fileId, kind }: { fileId: string; kind: FileKind }) {
  const config = usePublicConfig();
  const access = useShareAccess(
    "file",
    fileId,
    config.data?.mode === "hosted" &&
      (kind === "notes" ||
        kind === "excalidraw" ||
        kind === "drawio" ||
        kind === "static-site" ||
        kind === "file"),
  );
  if (access.data?.access !== "public") return null;
  return (
    <span
      data-testid="editor-public-status"
      className="hidden shrink-0 items-center rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground sm:inline-flex"
      title="This item is Public. Autosave updates the live page."
    >
      Public
    </span>
  );
}

// ─── Visitor bits ────────────────────────────────────────────────────

function VisitorChip({ visitor }: { visitor: EditorHeaderVisitor }) {
  return (
    <span
      data-testid="editor-visitor-chip"
      className="hidden shrink-0 items-center gap-1.5 rounded-full bg-muted px-2 py-0.5 text-xs text-muted-foreground sm:inline-flex"
    >
      <HugeiconsIcon icon={EyeIcon} strokeWidth={1.8} className="size-3.5" />
      <span className="hidden lg:inline">
        {visitor.sharedBy ? (
          <>
            Shared by <b className="font-medium text-foreground">{visitor.sharedBy}</b> ·
          </>
        ) : (
          "Shared ·"
        )}
      </span>
      View only
      {visitor.expiresAt ? (
        <span className="hidden lg:inline">· link {expiresPhrase(visitor.expiresAt)}</span>
      ) : null}
    </span>
  );
}

function VisitorActions({
  visitor,
  extras,
  onExport,
}: {
  visitor: EditorHeaderVisitor;
  extras?: EditorHeaderBridge["menuExtras"];
  onExport?: () => void;
}) {
  if (!visitor.allowDownload) return null;
  return (
    <>
      {onExport ? (
        <Button
          variant="outline"
          size="sm"
          onClick={onExport}
          title={`Export as… (${MOD}${SHIFT}S)`}
        >
          <HugeiconsIcon icon={FileExportIcon} strokeWidth={1.8} />
          <span className="hidden sm:inline">Export</span>
        </Button>
      ) : null}
      {visitor.onDownload ? (
        <Button variant="outline" size="sm" onClick={visitor.onDownload} title="Download original">
          <HugeiconsIcon icon={Download01Icon} strokeWidth={1.8} />
          <span className="hidden sm:inline">Download</span>
        </Button>
      ) : null}
      {extras?.length ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon" aria-label="More actions" title="More actions">
                <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={1.8} />
              </Button>
            }
          />
          <DropdownMenuContent align="end" className="w-auto min-w-52">
            {extras.map((x) => (
              <DropdownMenuItem key={x.id} onClick={x.onSelect}>
                {x.icon}
                {x.label}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  );
}

// ─── Owner actions ───────────────────────────────────────────────────

function OwnerActions({
  bridge,
  starred,
  onToggleStar,
  onShare,
  onMove,
  onDuplicate,
  onDownload,
  onEditTags,
  onTrash,
  onRename,
  onRenameRequest,
  onExportRequest,
}: EditorHeaderProps & { onRenameRequest: () => void; onExportRequest?: () => void }) {
  const extras = bridge.menuExtras ?? [];
  return (
    <>
      {onShare ? (
        <Button
          onClick={onShare}
          title="Share"
          aria-label="Share"
          className="gap-1.5 text-[13px] max-sm:size-9 max-sm:px-0"
        >
          <HugeiconsIcon icon={Share08Icon} strokeWidth={1.8} className="size-4" />
          <span className="hidden sm:inline">Share</span>
        </Button>
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon"
              aria-label="File actions"
              title="File actions"
              data-testid="editor-more"
              className="size-9 sm:size-8"
            >
              <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={1.8} className="size-[18px]" />
            </Button>
          }
        />
        <DropdownMenuContent align="end" className="w-auto min-w-56">
          {onExportRequest ? (
            <DropdownMenuItem onClick={onExportRequest} data-testid="editor-export">
              <HugeiconsIcon icon={FileExportIcon} strokeWidth={1.8} />
              Export as…
              <DropdownMenuShortcut>
                {MOD}
                {SHIFT}S
              </DropdownMenuShortcut>
            </DropdownMenuItem>
          ) : null}
          {onDuplicate ? (
            <DropdownMenuItem onClick={onDuplicate}>
              <HugeiconsIcon icon={Copy01Icon} strokeWidth={1.8} />
              Duplicate
            </DropdownMenuItem>
          ) : null}
          {onMove ? (
            <DropdownMenuItem onClick={onMove}>
              <HugeiconsIcon icon={FolderExportIcon} strokeWidth={1.8} />
              Move to…
            </DropdownMenuItem>
          ) : null}
          {onRename ? (
            <DropdownMenuItem onClick={onRenameRequest}>
              <HugeiconsIcon icon={Edit02Icon} strokeWidth={1.8} />
              Rename
              <DropdownMenuShortcut>F2</DropdownMenuShortcut>
            </DropdownMenuItem>
          ) : null}
          {onEditTags ? (
            <DropdownMenuItem onClick={onEditTags}>
              <HugeiconsIcon icon={HashtagIcon} strokeWidth={1.8} />
              Tags…
            </DropdownMenuItem>
          ) : null}
          {onToggleStar ? (
            <DropdownMenuItem onClick={onToggleStar} data-testid="editor-star">
              <HugeiconsIcon
                icon={StarIcon}
                strokeWidth={1.8}
                className={cn(starred && "fill-amber-400 text-amber-500")}
              />
              {starred ? "Unstar" : "Star"}
            </DropdownMenuItem>
          ) : null}
          {extras.map((x) => (
            <DropdownMenuItem key={x.id} onClick={x.onSelect}>
              {x.icon}
              {x.label}
            </DropdownMenuItem>
          ))}
          {onDownload ? (
            <DropdownMenuItem onClick={onDownload}>
              <HugeiconsIcon icon={Download01Icon} strokeWidth={1.8} />
              Download original
            </DropdownMenuItem>
          ) : null}
          {onTrash ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={onTrash}>
                <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.8} />
                Move to Trash
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

// ─── Conflict banner ─────────────────────────────────────────────────

function ConflictBanner({ onReload, onDismiss }: { onReload: () => void; onDismiss: () => void }) {
  return (
    <div
      role="alert"
      data-testid="editor-conflict-banner"
      className="flex items-center gap-2 border-b border-destructive/30 bg-destructive/10 px-3 py-1.5 text-xs text-foreground"
    >
      <HugeiconsIcon
        icon={Alert02Icon}
        strokeWidth={2}
        className="size-4 shrink-0 text-destructive"
      />
      <span className="min-w-0 flex-1">
        This file was saved from another tab or device. Notable picked up the newer version — reload
        to see it (edits made since your last save are dropped).
      </span>
      <Button variant="outline" size="xs" onClick={onReload}>
        <HugeiconsIcon icon={RefreshIcon} strokeWidth={2} />
        Reload
      </Button>
      <Button variant="ghost" size="xs" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}
