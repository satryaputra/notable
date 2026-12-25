// SharedEditor handles both forms of share token:
//   /share/:token                  → file-share (loads /api/share/:token)
//   /share/:token/files/:fileId    → folder-share file (loads /api/share/:token/files/:fileId)
//
// Same layout as the owner editor: `<EditorHeader>` in visitor mode
// (no owner actions; "Shared · View only"; Download when the link
// allows it) above the editor surface. The header's back button returns
// to the originating shared folder and view on folder-share file routes
// (validated against the authorized subtree); on a top-level file-share
// token there's no parent and it's hidden. Every visitor link is
// read-only and every editor renders in view mode.

import { useQueryClient } from "@tanstack/react-query";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { useSharedFile, useSharedFolder } from "@/data/shares";
import type { LoadedFile } from "@/lib/api/client";
import { shares } from "@/lib/api/client";
import { keys } from "@/lib/api/query-keys";
import { errorMessage } from "@/lib/errors";
import { useTheme } from "@/lib/theme";
import { EditorErrorState, EditorLoadingState } from "./EditorChrome";
import { EditorHeader } from "./EditorHeader";
import { type RenderEditorHeader, staticBridge } from "./editorHeaderBridge";
import { FileViewer } from "./FileViewer";
import { SharedStaticSitePreviewRedirect } from "./StaticSitePreviewRedirect";
import { resolveSharedReturnUrl } from "./shared/shareNavigation";

const DrawioEditor = lazy(() => import("@/features/editor/DrawioEditor"));
const ExcalidrawEditor = lazy(() => import("@/features/editor/ExcalidrawEditor"));
const ExcalidrawMenu = lazy(() => import("@/features/editor/ExcalidrawMenu"));
const MarkdownEditor = lazy(() => import("@/features/editor/MarkdownEditor"));

function EditorSuspense({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<EditorLoadingState label="Loading editor…" />}>{children}</Suspense>;
}

interface SharedEditorProps {
  /** Optional preloaded file; used by SharedTokenLanding to avoid a double fetch. */
  preloaded?: LoadedFile;
}

export function SharedEditorPage(props: SharedEditorProps) {
  const { token = "", fileId } = useParams<{ token: string; fileId?: string }>();
  return (
    <SharedFileSession key={`${token}/${fileId ?? ""}`} token={token} fileId={fileId} {...props} />
  );
}

function SharedFileSession({
  token,
  fileId,
  preloaded,
}: SharedEditorProps & { token: string; fileId?: string }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [search] = useSearchParams();

  // Skip the network when the parent page already resolved the file.
  const fileQuery = useSharedFile(preloaded ? "" : token, fileId);
  // Used only to validate the folder destination shown by header Back; the
  // shared-folder payload already contains only the authorized subtree.
  const folderQuery = useSharedFolder(fileId ? token : "");
  const returnUrl =
    fileId && !folderQuery.isPending
      ? resolveSharedReturnUrl(
          token,
          folderQuery.data ?? null,
          fileId,
          search.get("folder"),
          search.get("view"),
        )
      : null;

  const [loaded, setLoaded] = useState<LoadedFile | null>(preloaded ?? null);
  // Non-blocking conflict banner after a 409 → reload (see EditorPage).
  const [conflict, setConflict] = useState(false);
  const [editorKey, setEditorKey] = useState(0);
  const { mode: themeMode, setMode: setThemeMode } = useTheme();

  // Seed working copy on first arrival; thereafter the editor owns it.
  useEffect(() => {
    if (loaded) return;
    if (fileQuery.data) setLoaded({ ...fileQuery.data, permission: "read" });
  }, [fileQuery.data, loaded]);

  // The landing page caches a tagged peek result. Folder children use
  // the bare file. Mixing those shapes crashes the page on the first PUT.
  const updateFile = useCallback(
    (file: LoadedFile) => {
      setLoaded(file);
      qc.setQueryData(
        keys.publicShare.token(token, fileId),
        fileId ? file : { type: "file", file },
      );
    },
    [qc, token, fileId],
  );

  const reload = useCallback(async () => {
    const ls = fileId ? await shares.loadFolderFile(token, fileId) : await shares.load(token);
    updateFile(ls);
    setConflict(ls.meta.kind !== "notes");
    return ls;
  }, [updateFile, token, fileId]);

  if (fileQuery.isError && !loaded) {
    return (
      <EditorErrorState message={errorMessage(fileQuery.error, "could not load shared file")} />
    );
  }
  if (!loaded) return <EditorLoadingState label="Loading shared file…" />;

  // Visitor sessions are always read-only, even if a legacy payload or cache
  // carried a different permission value.
  const viewLoaded: LoadedFile =
    loaded.permission === "read" ? loaded : { ...loaded, permission: "read" };
  const downloadHref = fileId
    ? shares.folderFileDownloadUrl(token, fileId)
    : shares.downloadUrl(token);

  if (viewLoaded.meta.kind === "static-site") {
    // Share-token visitors don't see the management surface for
    // static-site bundles — the file tree is an owner concept. We
    // bounce to the signed preview URL exactly the way the top-level
    // `/share/:token` dispatcher does for file shares, but minting
    // through the folder-share render endpoint when this is a
    // folder-share child (fileId present). The share render-session
    // endpoint re-checks `findActive`, so revoking the share kills
    // the outstanding session immediately.
    return (
      <SharedStaticSitePreviewRedirect
        token={token}
        fileId={fileId ?? null}
        blob={viewLoaded.blob}
      />
    );
  }

  if (viewLoaded.meta.kind === "file") {
    // Uploaded file: read-only viewer under the visitor header.
    const rawUrl = fileId ? shares.folderFileRawUrl(token, fileId) : shares.rawUrl(token);
    return (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background">
        <EditorHeader
          bridge={staticBridge()}
          file={{
            id: viewLoaded.meta.id,
            name: viewLoaded.meta.name,
            kind: viewLoaded.meta.kind,
            version: viewLoaded.meta.version,
            folderId: null,
          }}
          onBack={returnUrl ? () => navigate(returnUrl) : null}
          backLabel="Back to shared folder"
          visitor={{
            expiresAt: viewLoaded.shareExpiresAt,
            sharedBy: viewLoaded.sharedBy
              ? `${viewLoaded.sharedBy.firstName} ${viewLoaded.sharedBy.lastName}`.trim() || null
              : null,
            allowDownload: viewLoaded.allowDownload,
            onDownload: () => {
              window.location.href = downloadHref;
            },
          }}
        />
        <main className="min-h-0 flex-1">
          <FileViewer
            name={viewLoaded.meta.name}
            mime={viewLoaded.meta.mime ?? null}
            sizeBytes={viewLoaded.meta.sizeBytes ?? null}
            rawUrl={rawUrl}
            downloadUrl={viewLoaded.allowDownload ? downloadHref : null}
          />
        </main>
      </div>
    );
  }

  const renderHeader: RenderEditorHeader = (bridge) => (
    <EditorHeader
      bridge={bridge}
      file={{
        id: viewLoaded.meta.id,
        name: viewLoaded.meta.name,
        kind: viewLoaded.meta.kind,
        version: viewLoaded.meta.version,
        folderId: null,
      }}
      onBack={returnUrl ? () => navigate(returnUrl) : null}
      backLabel="Back to shared folder"
      visitor={{
        expiresAt: viewLoaded.shareExpiresAt,
        sharedBy: viewLoaded.sharedBy
          ? `${viewLoaded.sharedBy.firstName} ${viewLoaded.sharedBy.lastName}`.trim() || null
          : null,
        allowDownload: viewLoaded.allowDownload,
        onDownload: () => {
          window.location.href = downloadHref;
        },
      }}
      conflict={
        conflict
          ? {
              onReload: () => {
                bridge.discard();
                setConflict(false);
                setEditorKey((k) => k + 1);
              },
              onDismiss: () => setConflict(false),
            }
          : null
      }
    />
  );

  const common = {
    loaded: viewLoaded,
    // Visitor sessions are read-only; the server rejects all token writes too.
    save: async () => ({ version: viewLoaded.meta.version }),
    // No thumbnail uploads from share-token sessions — only the
    // owner's saves should advance the canonical thumb.
    saveThumb: null,
    reload,
    onReload: (ls: LoadedFile) => setLoaded({ ...ls, permission: "read" }),
    renderHeader,
  };

  if (viewLoaded.meta.kind === "drawio") {
    return (
      <EditorSuspense>
        <div className="h-dvh w-full overflow-hidden bg-background">
          <DrawioEditor key={editorKey} {...common} />
        </div>
      </EditorSuspense>
    );
  }

  if (viewLoaded.meta.kind === "notes") {
    return (
      <EditorSuspense>
        <div className="h-dvh w-full overflow-hidden bg-background">
          <MarkdownEditor
            key={editorKey}
            {...common}
            shareToken={token}
            onReload={() => setEditorKey((k) => k + 1)}
          />
        </div>
      </EditorSuspense>
    );
  }

  return (
    <EditorSuspense>
      <div className="h-dvh w-full overflow-hidden bg-background">
        <ExcalidrawEditor
          key={editorKey}
          {...common}
          chrome={
            <ExcalidrawMenu variant="shared" theme={themeMode} onSelectTheme={setThemeMode} />
          }
        />
      </div>
    </EditorSuspense>
  );
}
