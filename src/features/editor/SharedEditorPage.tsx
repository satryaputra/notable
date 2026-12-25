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

import { lazy, Suspense, useCallback, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { toast } from "sonner";
import { authorizedVisitorPayload, useSharedFile, useSharedFolder } from "@/data/shares";
import type { LoadedFile } from "@/lib/api/client";
import { shares } from "@/lib/api/client";
import { errorMessage } from "@/lib/errors";
import { useTheme } from "@/lib/theme";
import { EditorErrorState, EditorLoadingState } from "./EditorChrome";
import { EditorHeader, type EditorHeaderVisitor } from "./EditorHeader";
import { type RenderEditorHeader, staticBridge } from "./editorHeaderBridge";
import { FileViewer } from "./FileViewer";
import { SharedStaticSitePreviewRedirect } from "./StaticSitePreviewRedirect";
import { resolveSharedReturnUrl } from "./shared/shareNavigation";
import { useShareRobots } from "./shared/useShareRobots";
import { fetchVisitorAllowDownload } from "./shared/visitorDownload";

const DrawioEditor = lazy(() => import("@/features/editor/DrawioEditor"));
const ExcalidrawEditor = lazy(() => import("@/features/editor/ExcalidrawEditor"));
const ExcalidrawMenu = lazy(() => import("@/features/editor/ExcalidrawMenu"));
const MarkdownEditor = lazy(() => import("@/features/editor/MarkdownEditor"));

function EditorSuspense({ children }: { children: React.ReactNode }) {
  return <Suspense fallback={<EditorLoadingState label="Loading editor." />}>{children}</Suspense>;
}

interface SharedEditorProps {
  /** Optional preloaded file; used by SharedTokenLanding to avoid a double fetch. */
  preloaded?: LoadedFile;
}

function asVisitorFile(file: LoadedFile): LoadedFile {
  return file.permission === "read" ? file : { ...file, permission: "read" };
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
  useShareRobots();
  const navigate = useNavigate();
  const [search] = useSearchParams();
  const mountedAtRef = useRef(Date.now());

  // Skip the network when the parent landing page already resolved the file
  // from a fresh peek. Direct/reopened routes always fetch fresh data.
  const fileQuery = useSharedFile(preloaded ? "" : token, fileId);
  const authorizedFile = preloaded
    ? preloaded
    : authorizedVisitorPayload(fileQuery, mountedAtRef.current);
  const loaded = authorizedFile ? asVisitorFile(authorizedFile) : null;

  // Validates the folder destination shown by header Back against the
  // authorized subtree. A standalone file token is not a folder share, so
  // `loadFolder` rejects it cleanly and the Back affordance stays hidden.
  const folderQuery = useSharedFolder(fileId ? token : "");
  const freshFolder = authorizedVisitorPayload(folderQuery, mountedAtRef.current);
  const returnUrl =
    fileId && loaded && freshFolder
      ? resolveSharedReturnUrl(token, freshFolder, fileId, search.get("folder"), search.get("view"))
      : null;

  const { mode: themeMode, setMode: setThemeMode } = useTheme();
  const downloadSourceKey = `${token}:${fileId ?? ""}:${String(loaded?.allowDownload)}`;
  const [downloadOverride, setDownloadOverride] = useState<{
    key: string;
    allowed: boolean;
  } | null>(null);

  const recheckAllowDownload = useCallback(async () => {
    try {
      const allowed = await fetchVisitorAllowDownload(token, fileId);
      setDownloadOverride({ key: downloadSourceKey, allowed });
      return allowed;
    } catch {
      return null;
    }
  }, [token, fileId, downloadSourceKey]);

  const reload = useCallback(async () => {
    const next = fileId ? await shares.loadFolderFile(token, fileId) : await shares.load(token);
    return asVisitorFile(next);
  }, [token, fileId]);

  if (!preloaded && fileQuery.isError && !fileQuery.isFetching) {
    return (
      <EditorErrorState message={errorMessage(fileQuery.error, "could not load shared file")} />
    );
  }
  if (!loaded) return <EditorLoadingState label="Loading shared file." />;

  const allowDownload =
    downloadOverride?.key === downloadSourceKey ? downloadOverride.allowed : loaded.allowDownload;
  const downloadHref = fileId
    ? shares.folderFileDownloadUrl(token, fileId)
    : shares.downloadUrl(token);
  const visitor: EditorHeaderVisitor = {
    expiresAt: loaded.shareExpiresAt,
    sharedBy: loaded.sharedBy
      ? `${loaded.sharedBy.firstName} ${loaded.sharedBy.lastName}`.trim() || null
      : null,
    allowDownload,
    recheckAllowDownload,
    onDownload: () => {
      void recheckAllowDownload().then((allowed) => {
        if (allowed === null) {
          toast.error("Could not verify download permissions. Please try again.");
          return;
        }
        if (!allowed) {
          toast.error("Downloads are disabled for this share");
          return;
        }
        window.location.href = downloadHref;
      });
    },
  };
  const headerFile = {
    id: loaded.meta.id,
    name: loaded.meta.name,
    kind: loaded.meta.kind,
    version: loaded.meta.version,
    folderId: null,
  };
  const onBack = returnUrl ? () => navigate(returnUrl) : null;

  if (loaded.meta.kind === "static-site") {
    // Share-token visitors don't see the management surface for
    // static-site bundles - the file tree is an owner concept. We
    // bounce to the signed preview URL exactly the way the top-level
    // `/share/:token` dispatcher does for file shares, but minting
    // through the folder-share render endpoint when this is a
    // folder-share child (fileId present). The share render-session
    // endpoint re-checks `findActive`, so revoking the share kills
    // the outstanding session immediately.
    return (
      <SharedStaticSitePreviewRedirect token={token} fileId={fileId ?? null} blob={loaded.blob} />
    );
  }

  if (loaded.meta.kind === "file") {
    // Uploaded file: read-only viewer under the visitor header.
    const rawUrl = fileId ? shares.folderFileRawUrl(token, fileId) : shares.rawUrl(token);
    return (
      <div className="flex h-dvh w-full flex-col overflow-hidden bg-background">
        <EditorHeader
          bridge={staticBridge()}
          file={headerFile}
          onBack={onBack}
          backLabel="Back to shared folder"
          visitor={visitor}
        />
        <main className="min-h-0 flex-1">
          <FileViewer
            name={loaded.meta.name}
            mime={loaded.meta.mime ?? null}
            sizeBytes={loaded.meta.sizeBytes ?? null}
            rawUrl={rawUrl}
            downloadUrl={allowDownload ? downloadHref : null}
            onDownload={visitor.onDownload}
          />
        </main>
      </div>
    );
  }

  const renderHeader: RenderEditorHeader = (bridge) => (
    <EditorHeader
      bridge={bridge}
      file={headerFile}
      onBack={onBack}
      backLabel="Back to shared folder"
      visitor={visitor}
    />
  );

  const common = {
    loaded,
    // Visitor sessions are read-only; the server rejects all token writes too.
    save: async () => ({ version: loaded.meta.version }),
    // No thumbnail uploads from share-token sessions - only the
    // owner's saves should advance the canonical thumb.
    saveThumb: null,
    reload,
    renderHeader,
  };

  if (loaded.meta.kind === "drawio") {
    return (
      <EditorSuspense>
        <div className="h-dvh w-full overflow-hidden bg-background">
          <DrawioEditor {...common} />
        </div>
      </EditorSuspense>
    );
  }

  if (loaded.meta.kind === "notes") {
    return (
      <EditorSuspense>
        <div className="h-dvh w-full overflow-hidden bg-background">
          <MarkdownEditor {...common} shareToken={token} onReload={() => {}} />
        </div>
      </EditorSuspense>
    );
  }

  return (
    <EditorSuspense>
      <div className="h-dvh w-full overflow-hidden bg-background">
        <ExcalidrawEditor
          {...common}
          chrome={
            <ExcalidrawMenu variant="shared" theme={themeMode} onSelectTheme={setThemeMode} />
          }
        />
      </div>
    </EditorSuspense>
  );
}
