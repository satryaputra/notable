// Private / Share / Public dialog: one place to see effective access, copy or
// regenerate the stable link, publish a Note, or stop external access.
//
// PUBLIC CONTRACT (unchanged; mounted by DialogHost's "share" entry)
//   <ShareDialog open onOpenChange targetType targetId targetName targetKind? />

import { Copy01Icon, Link04Icon, RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useMe } from "@/data/auth";
import { usePublicConfig } from "@/data/config";
import { invalidations } from "@/data/invalidations";
import { useCreateShare, useRotateShare, useShareAccess, useUpdateShare } from "@/data/shares";
import { confirmDialog } from "@/features/dialogs/dialogStore";
import { TargetIcon } from "@/features/library/TargetIcon";
import type { FileKind, Share, ShareTargetType } from "@/lib/api/client";
import { files, folders } from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";
import { errorMessage } from "@/lib/errors";
import { canPublishHostedFile } from "@/lib/hosted-publication";
import { publicItemUrl, shareUrl } from "@/lib/url";
import { cn } from "@/lib/utils";
import { AllowDownloadField } from "./fields/AllowDownloadField";
import { ExpiryChips, type ExpiryChoice } from "./fields/ExpiryChips";
import { presetToExpiresAt, shareStatus } from "./shareStatus";

interface ShareDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetType: ShareTargetType;
  targetId: string;
  targetName: string;
  targetKind?: FileKind;
}

type AccessChoice = "private" | "share" | "public";

export async function copyShareLink(token: string, message = "Link copied") {
  const ok = await copyToClipboard(shareUrl(token));
  if (ok) toast.success(message);
  else toast.error("Couldn't access the clipboard", { description: shareUrl(token) });
}

export async function copyPublicLink(canonicalPath: string, message = "Link copied") {
  const url = publicItemUrl(canonicalPath);
  const ok = await copyToClipboard(url);
  if (ok) toast.success(message);
  else toast.error("Couldn't access the clipboard", { description: url });
}

function expiryChoiceFrom(share: Share | null): ExpiryChoice {
  if (!share || share.expiresAt === null) return "never";
  return "custom";
}

export function ShareDialog({
  open,
  onOpenChange,
  targetType,
  targetId,
  targetName,
  targetKind,
}: ShareDialogProps) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const config = usePublicConfig();
  const me = useMe();
  const access = useShareAccess(targetType, targetId, open);
  const create = useCreateShare(targetType, targetId);
  const update = useUpdateShare(targetType, targetId);
  const rotate = useRotateShare(targetType, targetId);
  const now = Date.now();
  const tokens = access.data?.tokens ?? [];
  const active = tokens.filter((s) => shareStatus(s, now) !== "expired");
  const primary = active[0] ?? null;
  const inherited = access.data?.inherited ?? [];
  const canMakePrivate = access.data?.canMakePrivate ?? inherited.length === 0;
  const publication = access.data?.publication ?? null;
  const hosted = config.data?.mode === "hosted";
  const canPublish =
    hosted &&
    (targetType === "folder" ||
      (targetType === "file" && canPublishHostedFile(targetKind, me.data?.capabilities)));
  // Public access through a published ancestor is still Public even when
  // this target has no publication row. URL controls are gated on
  // `publication` separately; switching to Share or Private stays blocked
  // until the item is moved out of the published folder.
  const effectivePublic = access.data?.access === "public";
  const inheritedPublic =
    effectivePublic && (!canMakePrivate || publication?.source === "inherited");
  const effectiveShare = access.data?.access === "share" || !!primary || inherited.length > 0;

  const [choice, setChoice] = useState<AccessChoice>("private");
  const viewing: AccessChoice = effectivePublic ? "public" : effectiveShare ? "share" : choice;
  const [expiry, setExpiry] = useState<ExpiryChoice>("7d");
  const [customAt, setCustomAt] = useState<number | null>(null);
  const [allowDownload, setAllowDownload] = useState(true);
  const [slugDraft, setSlugDraft] = useState("");
  const [publishing, setPublishing] = useState(false);

  useEffect(() => {
    if (!open) return;
    setChoice(effectivePublic ? "public" : effectiveShare ? "share" : "private");
    setExpiry(expiryChoiceFrom(primary));
    setCustomAt(primary?.expiresAt ?? null);
    setAllowDownload(publication?.allowDownload ?? primary?.allowDownload ?? true);
    setSlugDraft(publication?.slug ?? "");
  }, [open, effectivePublic, effectiveShare, primary, publication]);

  async function shareNow() {
    if (create.isPending) return;
    if (inheritedPublic) {
      toast.error(
        "This item is public through a parent folder. Move it out of that folder to share it.",
      );
      return;
    }
    if (effectivePublic) {
      const ok = await confirmDialog({
        title:
          targetType === "folder" ? "Switch this folder to Share?" : "Switch this item to Share?",
        description: publication
          ? "The public URL stops working. A new share link is created."
          : "A new share link is created.",
        confirmLabel: "Switch to Share",
      });
      if (!ok) return;
    }
    try {
      const created = await create.mutateAsync({
        allowDownload: true,
        expiresAt: presetToExpiresAt("7d", Date.now()),
      });
      setChoice("share");
      setAllowDownload(created.allowDownload);
      setExpiry(expiryChoiceFrom(created));
      setCustomAt(created.expiresAt);
    } catch (e) {
      toast.error(errorMessage(e, "could not share this item"));
    }
  }

  async function publishNow() {
    if (!canPublish || publishing) return;
    if (inheritedPublic) {
      toast.error(
        "This item is public through a parent folder. Move it out of that folder to change its access.",
      );
      return;
    }
    if (targetType === "folder") {
      let preview: Awaited<ReturnType<typeof folders.publicationPreview>>;
      try {
        preview = await folders.publicationPreview(targetId);
      } catch (e) {
        toast.error(errorMessage(e, "could not load publication scope"));
        return;
      }
      const ok = await confirmDialog({
        title: "Publish this folder?",
        description: `This publishes ${preview.descendantFiles} files and ${preview.descendantFolders} folders. Future items added here inherit public access.`,
        confirmLabel: "Publish folder",
        destructive: false,
      });
      if (!ok) return;
      let confirmConflicts = false;
      if (preview.conflicts.length > 0) {
        const resolve = await confirmDialog({
          title: "Replace existing share links?",
          description:
            "Some items in this folder already have share links. Publishing withdraws those links.",
          confirmLabel: "Publish and withdraw links",
        });
        if (!resolve) return;
        confirmConflicts = true;
      }
      setPublishing(true);
      try {
        const published = await folders.publish(targetId, {
          allowDownload: true,
          confirm: true,
          confirmConflicts,
        });
        invalidations.shareMutated(qc, targetType, targetId);
        setChoice("public");
        setAllowDownload(published.publication.allowDownload);
        setSlugDraft(published.publication.slug);
        toast.success("Folder is Public");
      } catch (e) {
        toast.error(errorMessage(e, "could not publish this folder"));
      } finally {
        setPublishing(false);
      }
      return;
    }
    if (primary || active.length > 0) {
      const ok = await confirmDialog({
        title: "Publish this item?",
        description: "Previous direct share links stop working immediately.",
        confirmLabel: "Publish",
      });
      if (!ok) return;
    }
    setPublishing(true);
    try {
      const published = await files.publish(targetId, {
        allowDownload: true,
        confirm: Boolean(primary || active.length > 0),
      });
      invalidations.shareMutated(qc, targetType, targetId);
      setChoice("public");
      setAllowDownload(published.publication.allowDownload);
      setSlugDraft(published.publication.slug);
      toast.success("Item is Public");
    } catch (e) {
      toast.error(errorMessage(e, "could not publish this item"));
    } finally {
      setPublishing(false);
    }
  }

  async function makePrivate() {
    if (!canMakePrivate) {
      toast.error(
        inherited[0]
          ? `This item is still available through ${inherited[0].folderName}. Move it out of that folder to make it Private.`
          : "This item is still available through a parent folder. Move it out of that folder to make it Private.",
      );
      return;
    }
    if (active.length === 0 && inherited.length === 0 && !effectivePublic) {
      setChoice("private");
      return;
    }
    const ok = await confirmDialog({
      title: "Make this item Private?",
      description: effectivePublic
        ? "The public URL and every direct share link stop working immediately."
        : "Every direct share link stops working immediately.",
      confirmLabel: "Make Private",
    });
    if (!ok) return;
    try {
      if (targetType === "folder") await folders.makePrivate(targetId);
      else await files.makePrivate(targetId);
      invalidations.shareMutated(qc, targetType, targetId);
      setChoice("private");
      toast.success("Item is Private");
    } catch (e) {
      toast.error(errorMessage(e, "could not make this item Private"));
    }
  }

  async function patchPrimary(patch: { allowDownload?: boolean; expiresAt?: number | null }) {
    if (!primary) return;
    try {
      await update.mutateAsync({ token: primary.token, body: patch });
    } catch (e) {
      toast.error(errorMessage(e, "could not update share"));
    }
  }

  async function saveSlug() {
    if (!publication || slugDraft === publication.slug) return;
    const ok = await confirmDialog({
      title: "Change this public URL?",
      description: "The previous address stops working immediately.",
      confirmLabel: "Change URL",
    });
    if (!ok) {
      setSlugDraft(publication.slug);
      return;
    }
    try {
      const updated =
        targetType === "folder"
          ? await folders.updatePublication(targetId, { slug: slugDraft, confirm: true })
          : await files.updatePublication(targetId, { slug: slugDraft, confirm: true });
      invalidations.shareMutated(qc, targetType, targetId);
      setSlugDraft(updated.publication.slug);
      toast.success("Public URL updated");
    } catch (e) {
      setSlugDraft(publication.slug);
      toast.error(errorMessage(e, "could not change the public URL"));
    }
  }

  const manageAll = () => {
    onOpenChange(false);
    navigate(effectivePublic ? "/files/public" : "/files/shared");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-5 sm:max-w-[540px]">
        <div className="flex items-center gap-2 pr-8">
          <TargetIcon type={targetType} kind={targetKind} />
          <DialogTitle className="truncate font-display text-lg font-medium">
            Share “{targetName}”
          </DialogTitle>
        </div>

        {access.isPending ? (
          <div className="mt-4 flex flex-col gap-1.5">
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : access.isError || !access.isSuccess || !access.data ? (
          <div role="alert" className="mt-4 flex items-center justify-between gap-3 text-sm">
            <span>Could not load sharing settings.</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => void access.refetch()}
              disabled={access.isFetching}
            >
              Retry
            </Button>
          </div>
        ) : (
          <>
            <div className={cn("mt-4 grid gap-2", canPublish ? "grid-cols-3" : "grid-cols-2")}>
              <button
                type="button"
                aria-pressed={viewing === "private"}
                onClick={() => void makePrivate()}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left text-sm",
                  viewing === "private"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/60",
                )}
              >
                <div className="font-medium">Private</div>
                <div className="text-xs text-muted-foreground">Only you can open this item.</div>
              </button>
              <button
                type="button"
                aria-pressed={viewing === "share"}
                onClick={() => {
                  if (primary || inherited.length > 0) setChoice("share");
                  else void shareNow();
                }}
                className={cn(
                  "rounded-lg border px-3 py-2 text-left text-sm",
                  viewing === "share"
                    ? "border-primary bg-accent text-foreground"
                    : "border-border text-muted-foreground hover:bg-muted/60",
                )}
              >
                <div className="font-medium">Share</div>
                <div className="text-xs text-muted-foreground">Anyone with the link can view.</div>
              </button>
              {canPublish ? (
                <button
                  type="button"
                  aria-pressed={viewing === "public"}
                  onClick={() => {
                    if (effectivePublic) setChoice("public");
                    else void publishNow();
                  }}
                  className={cn(
                    "rounded-lg border px-3 py-2 text-left text-sm",
                    viewing === "public"
                      ? "border-primary bg-accent text-foreground"
                      : "border-border text-muted-foreground hover:bg-muted/60",
                  )}
                >
                  <div className="font-medium">Public</div>
                  <div className="text-xs text-muted-foreground">
                    {targetType === "folder"
                      ? "Anyone can browse this folder."
                      : "Anyone can read this item."}
                  </div>
                </button>
              ) : null}
            </div>

            {inherited.length > 0 ? (
              <p className="mt-3 text-sm text-foreground">
                Inherited access from {inherited.map((g) => g.folderName).join(", ")}. This item
                stays shared until you move it out of that folder.
              </p>
            ) : null}

            {inheritedPublic ? (
              <p className="mt-3 text-sm text-foreground">
                This item is public through a parent folder. Move it out of that folder to change
                its access.
              </p>
            ) : null}

            {viewing === "public" && publication ? (
              <div className="mt-4 flex flex-col gap-3">
                <label
                  htmlFor="public-note-slug"
                  className="flex flex-col gap-1 text-xs text-muted-foreground"
                >
                  Public URL
                  <Input
                    id="public-note-slug"
                    value={slugDraft}
                    onChange={(e) => setSlugDraft(e.target.value)}
                    onBlur={() => void saveSlug()}
                    aria-label="Public slug"
                  />
                </label>
                <div className="flex items-center gap-2">
                  <HugeiconsIcon icon={Link04Icon} strokeWidth={1.8} className="size-4" />
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {publicItemUrl(publication.canonicalPath)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant="outline"
                    onClick={() => void copyPublicLink(publication.canonicalPath)}
                  >
                    <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
                    Copy link
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => {
                      onOpenChange(false);
                      navigate(publication.canonicalPath);
                    }}
                  >
                    View public page
                  </Button>
                </div>
                <div className="grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-2.5">
                  <span className="text-xs text-muted-foreground">Allow downloads</span>
                  <AllowDownloadField
                    value={allowDownload}
                    onChange={(next) => {
                      setAllowDownload(next);
                      void (targetType === "folder" ? folders : files)
                        .updatePublication(targetId, { allowDownload: next })
                        .then(() => invalidations.shareMutated(qc, targetType, targetId))
                        .catch((e) => toast.error(errorMessage(e, "could not update downloads")));
                    }}
                  />
                </div>
              </div>
            ) : null}

            {viewing === "share" && primary ? (
              <div className="mt-4 flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <HugeiconsIcon icon={Link04Icon} strokeWidth={1.8} className="size-4" />
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {shareUrl(primary.token)}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => void copyShareLink(primary.token)}>
                    <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
                    Copy link
                  </Button>
                  <Button
                    variant="outline"
                    onClick={async () => {
                      const ok = await confirmDialog({
                        title: "Regenerate this link?",
                        description:
                          "The current URL stops working immediately. Other existing links stay valid.",
                        confirmLabel: "Regenerate link",
                      });
                      if (!ok) return;
                      try {
                        const r = await rotate.mutateAsync(primary.token);
                        await copyShareLink(r.new.token, "New link copied");
                      } catch (e) {
                        toast.error(errorMessage(e, "could not regenerate link"));
                      }
                    }}
                  >
                    <HugeiconsIcon icon={RefreshIcon} strokeWidth={2} />
                    Regenerate link
                  </Button>
                  <Button
                    variant="outline"
                    onClick={async () => {
                      const ok = await confirmDialog({
                        title: "Stop sharing this link?",
                        description: "Anyone using it loses access immediately.",
                        confirmLabel: "Stop sharing",
                      });
                      if (!ok) return;
                      try {
                        if (targetType === "folder")
                          await folders.revokeShare(targetId, primary.token);
                        else await files.revokeShare(targetId, primary.token);
                        invalidations.shareMutated(qc, targetType, targetId);
                        toast.success("Stopped sharing");
                      } catch (e) {
                        toast.error(errorMessage(e, "could not stop sharing"));
                      }
                    }}
                  >
                    Stop sharing
                  </Button>
                </div>

                <div className="grid grid-cols-[110px_1fr] items-center gap-x-3 gap-y-2.5">
                  <span className="self-start pt-1 text-xs text-muted-foreground">Expiration</span>
                  <ExpiryChips
                    value={expiry}
                    onChange={(id) => {
                      setExpiry(id);
                      if (id === "custom" && !customAt) setCustomAt(Date.now() + 3 * 86_400_000);
                      const next =
                        id === "custom"
                          ? (customAt ?? Date.now() + 3 * 86_400_000)
                          : presetToExpiresAt(id, Date.now());
                      void patchPrimary({ expiresAt: next });
                    }}
                    allowCustom
                    customAt={customAt}
                    onCustomAt={(ms) => {
                      setCustomAt(ms);
                      void patchPrimary({ expiresAt: ms });
                    }}
                  />
                  <span className="text-xs text-muted-foreground">Allow downloads</span>
                  <AllowDownloadField
                    value={allowDownload}
                    onChange={(next) => {
                      setAllowDownload(next);
                      void patchPrimary({ allowDownload: next });
                    }}
                  />
                </div>

                {active.length > 1 ? (
                  <div className="rounded-md border border-border p-2">
                    <p className="mb-1 text-xs text-muted-foreground">
                      Older links stay valid until they expire or you replace them.
                    </p>
                    {active.slice(1).map((s) => (
                      <div key={s.token} className="flex items-center gap-2 py-1 text-xs">
                        <span className="min-w-0 flex-1 truncate">{s.label || "Older link"}</span>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => void copyShareLink(s.token)}
                        >
                          Copy link
                        </Button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {viewing === "share" && !primary && inherited.length > 0 ? (
              <p className="mt-3 text-sm text-muted-foreground">
                Recipients use the parent folder link. You can still create a direct link for this
                item.
              </p>
            ) : null}

            {viewing === "share" && !primary && inherited.length > 0 ? (
              <Button className="mt-3" onClick={() => void shareNow()} disabled={create.isPending}>
                Create a direct link
              </Button>
            ) : null}
          </>
        )}

        <div className="mt-4 flex items-center gap-2">
          <button
            type="button"
            onClick={manageAll}
            className="text-xs text-primary underline-offset-4 hover:underline"
          >
            {effectivePublic ? "All public files →" : "All shared links →"}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
