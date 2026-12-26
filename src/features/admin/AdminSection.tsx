// Settings → Admin (admins only): users and invites, as two calm lists.
// The API stays under /api/admin/*.

import {
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  MailAdd02Icon,
  MoreHorizontalIcon,
  Shield01Icon,
  SquareLockIcon,
  SquareUnlock01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ChipGroup } from "@/components/ui/chip-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import {
  useAdminUsers,
  useCreateInvite,
  useInvites,
  useRequestHostedUserDeletion,
  useRevokeInvite,
  useUpdateAdminUser,
} from "@/data/admin";
import { usePublicConfig } from "@/data/config";
import { confirmDialog } from "@/features/dialogs/dialogStore";
import { SettingsCard } from "@/features/settings/SettingsCard";
import type { AdminUser, Invite } from "@/lib/api/client";
import { copyToClipboard } from "@/lib/clipboard";
import { errorMessage } from "@/lib/errors";
import { expiresPhrase, fmtBytes, relTime } from "@/lib/format";
import { inviteUrl } from "@/lib/url";
import { userDisplayName } from "@/lib/user";
import { cn } from "@/lib/utils";
import { DeleteUserDialog } from "./DeleteUserDialog";
import { Avatar, SELF_REASON } from "./userBits";

const EXPIRY: Array<{ value: string; label: string; hours: number | null }> = [
  { value: "1", label: "1 hour", hours: 1 },
  { value: "24", label: "1 day", hours: 24 },
  { value: "168", label: "7 days", hours: 168 },
  { value: "720", label: "30 days", hours: 720 },
  { value: "never", label: "Never", hours: null },
];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function Pill({ tone, children }: { tone: "accent" | "warning"; children: string }) {
  return (
    <span
      className={cn(
        "rounded-full px-2 py-px text-[11px] font-medium",
        tone === "accent" && "bg-accent-soft text-accent-text",
        tone === "warning" && "bg-warning-soft text-warning",
      )}
    >
      {children}
    </span>
  );
}

export function AdminSection({ selfId }: { selfId: string }) {
  const config = usePublicConfig();
  const selfHosted = config.data?.mode === "self-hosted";
  return (
    <SettingsCard id="admin" title="Admin" description="Manage who can use this workspace.">
      <div className="grid gap-8">
        <UsersList selfId={selfId} />
        {selfHosted ? <InvitesList /> : null}
      </div>
    </SettingsCard>
  );
}

function SubHeading({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="mb-2 flex items-baseline gap-2">
      <h3 className="text-[13px] font-semibold">{title}</h3>
      {hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
    </div>
  );
}

// ─── Users ────────────────────────────────────────────────────────────

function UsersList({ selfId }: { selfId: string }) {
  const users = useAdminUsers();
  const update = useUpdateAdminUser();
  const requestHostedDeletion = useRequestHostedUserDeletion();
  const config = usePublicConfig();
  const hosted =
    config.data?.mode === "hosted" ||
    (config.data?.mode !== "self-hosted" &&
      users.data?.some((user) => Boolean(user.username || user.githubLogin)) === true);
  const allowPromotion = config.data?.mode === "self-hosted";
  const [toDelete, setToDelete] = useState<AdminUser | null>(null);

  const rows = useMemo(() => {
    const displayName = (user: AdminUser) =>
      hosted
        ? user.username?.trim() || user.githubLogin?.trim() || userDisplayName(user)
        : userDisplayName(user);
    return [...(users.data ?? [])].sort((a, b) => collator.compare(displayName(a), displayName(b)));
  }, [hosted, users.data]);

  async function patch(u: AdminUser, p: { isAdmin?: boolean; disabled?: boolean }, verb: string) {
    try {
      await update.mutateAsync({ id: u.id, patch: p });
      toast.success(`${verb} ${hosted ? (u.username ?? u.githubLogin ?? u.email) : u.email}`);
    } catch (e) {
      toast.error(errorMessage(e, "update failed"));
    }
  }

  async function deleteHosted(u: AdminUser) {
    const name = u.username ?? u.githubLogin ?? u.email;
    const ok = await confirmDialog({
      title: `Schedule deletion for ${name}?`,
      description:
        "Access and public links stop immediately. This account can be recovered by the same verified GitHub identity for 30 days; cleanup then permanently removes its content and reserves its username.",
      confirmLabel: "Request deletion",
    });
    if (!ok) return;
    try {
      const result = await requestHostedDeletion.mutateAsync(u.id);
      toast.success(`Deletion requested for ${name}.`, {
        description: `Recovery is available through ${new Date(result.recoveryDeadline).toLocaleDateString()}.`,
      });
    } catch (e) {
      toast.error(errorMessage(e, "could not request account deletion"));
    }
  }

  return (
    <div>
      <SubHeading title="Users" hint={users.data ? `${users.data.length}` : undefined} />
      {users.isPending ? (
        <p className="py-4 text-sm text-muted-foreground">Loading users…</p>
      ) : users.isError ? (
        <p role="alert" className="py-4 text-sm text-destructive">
          {errorMessage(users.error, "could not load users")}
        </p>
      ) : (
        <>
          {hosted ? (
            <div className="mb-2 flex justify-between text-xs text-muted-foreground">
              <span>Total hosted storage</span>
              <span className="font-medium tabular-nums text-foreground">
                {fmtBytes(rows.reduce((total, user) => total + user.storageBytes, 0))}
              </span>
            </div>
          ) : null}
          <ul className="divide-y divide-border rounded-xl border border-border">
            {rows.map((u) => {
              const self = u.id === selfId;
              const name = hosted
                ? u.username?.trim() || u.githubLogin?.trim() || userDisplayName(u)
                : userDisplayName(u);
              const actionLabel = hosted ? name : u.email;
              const githubLogin = u.githubLogin ?? u.username;
              const publicationCount = u.publicationCount ?? 0;
              return (
                <li key={u.id} className="flex items-center gap-3 px-3 py-2.5">
                  <Avatar user={u} size={32} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span
                        className={cn(
                          "truncate text-[13px] font-medium",
                          u.disabled && "text-muted-foreground",
                        )}
                      >
                        {name}
                      </span>
                      {self ? <span className="text-xs text-muted-foreground">(you)</span> : null}
                      {(hosted ? self : u.isAdmin) ? (
                        <Pill tone="accent">{hosted ? "Owner" : "Admin"}</Pill>
                      ) : null}
                      {u.disabled ? (
                        <Pill tone="warning">{hosted ? "Suspended" : "Disabled"}</Pill>
                      ) : null}
                    </div>
                    <div className={cn("text-xs text-muted-foreground", !hosted && "truncate")}>
                      {hosted ? (
                        <span className="block truncate">
                          {githubLogin ? `@${githubLogin}` : "GitHub username not set"}
                        </span>
                      ) : (
                        u.email
                      )}
                      {hosted ? (
                        <div className="flex flex-wrap gap-x-2 gap-y-0.5 sm:hidden">
                          <span>
                            {u.fileCount} {u.fileCount === 1 ? "file" : "files"}
                          </span>
                          <span>
                            {publicationCount}{" "}
                            {publicationCount === 1 ? "publication" : "publications"}
                          </span>
                          <span>Storage {fmtBytes(u.storageBytes)}</span>
                          <span>Last login {u.lastLoginAt ? relTime(u.lastLoginAt) : "Never"}</span>
                        </div>
                      ) : (
                        <span className="sm:hidden">
                          {" "}
                          · {u.fileCount} {u.fileCount === 1 ? "file" : "files"}
                        </span>
                      )}
                      {hosted ? (
                        <span className="hidden sm:inline lg:hidden">
                          {" "}
                          · {fmtBytes(u.storageBytes)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className="hidden w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:block">
                    {u.fileCount} {u.fileCount === 1 ? "file" : "files"}
                  </div>
                  {hosted ? (
                    <>
                      <div className="hidden w-24 shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:block">
                        {publicationCount} {publicationCount === 1 ? "publication" : "publications"}
                      </div>
                      <div className="hidden w-20 shrink-0 text-right text-xs text-muted-foreground tabular-nums lg:block">
                        <span className="sr-only">Storage used: </span>
                        {fmtBytes(u.storageBytes)}
                      </div>
                    </>
                  ) : null}
                  <div
                    className="hidden w-24 shrink-0 text-right text-xs text-muted-foreground sm:block"
                    title="Last login"
                  >
                    <span className="sr-only">Last login: </span>
                    {u.lastLoginAt ? relTime(u.lastLoginAt) : "Never signed in"}
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      render={
                        <Button
                          variant="ghost"
                          size="icon"
                          aria-label={`Actions for ${actionLabel}`}
                          disabled={self}
                          title={self ? SELF_REASON : undefined}
                          className="shrink-0 text-muted-foreground"
                        />
                      }
                    >
                      <HugeiconsIcon icon={MoreHorizontalIcon} strokeWidth={2} />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-48">
                      {!hosted && u.isAdmin ? (
                        <DropdownMenuItem
                          onClick={() => void patch(u, { isAdmin: false }, "Demoted")}
                        >
                          <HugeiconsIcon icon={UserIcon} strokeWidth={2} />
                          Remove admin
                        </DropdownMenuItem>
                      ) : allowPromotion ? (
                        <DropdownMenuItem
                          onClick={() => void patch(u, { isAdmin: true }, "Promoted")}
                        >
                          <HugeiconsIcon icon={Shield01Icon} strokeWidth={2} />
                          Make admin
                        </DropdownMenuItem>
                      ) : null}
                      {u.disabled ? (
                        <DropdownMenuItem
                          onClick={() =>
                            void patch(
                              u,
                              { disabled: false },
                              hosted ? "Restored access for" : "Enabled",
                            )
                          }
                        >
                          <HugeiconsIcon icon={SquareUnlock01Icon} strokeWidth={2} />
                          {hosted ? "Restore access" : "Enable"}
                        </DropdownMenuItem>
                      ) : (
                        <DropdownMenuItem
                          onClick={() =>
                            void patch(u, { disabled: true }, hosted ? "Suspended" : "Disabled")
                          }
                        >
                          <HugeiconsIcon icon={SquareLockIcon} strokeWidth={2} />
                          {hosted ? "Suspend" : "Disable"}
                        </DropdownMenuItem>
                      )}
                      {allowPromotion ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" onClick={() => setToDelete(u)}>
                            <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} />
                            Delete…
                          </DropdownMenuItem>
                        </>
                      ) : null}
                      {hosted && !self ? (
                        <>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => void deleteHosted(u)}
                          >
                            <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} />
                            Delete account…
                          </DropdownMenuItem>
                        </>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              );
            })}
          </ul>
        </>
      )}
      <DeleteUserDialog target={toDelete} onOpenChange={(open) => !open && setToDelete(null)} />
    </div>
  );
}

// ─── Invites ──────────────────────────────────────────────────────────

async function copyInvite(token: string) {
  const url = inviteUrl(token);
  if (await copyToClipboard(url)) toast.success("Invite link copied");
  else toast.error("Couldn't access the clipboard", { description: url });
}

function InvitesList() {
  const invites = useInvites();
  const create = useCreateInvite();
  const revoke = useRevokeInvite();
  const [expiry, setExpiry] = useState("168");
  const [note, setNote] = useState("");
  const noteId = useId();

  const pending = useMemo(
    () =>
      (invites.data ?? [])
        .filter((i) => i.status === "pending")
        .sort((a, b) => b.createdAt - a.createdAt),
    [invites.data],
  );

  async function submit() {
    if (create.isPending) return;
    try {
      const hours = EXPIRY.find((e) => e.value === expiry)?.hours ?? null;
      const inv = await create.mutateAsync({ expiresInHours: hours, note: note.trim() || null });
      const url = inv.url || inviteUrl(inv.token);
      if (await copyToClipboard(url)) toast.success("Invite link copied");
      else toast.success("Invite created", { description: url });
      setNote("");
    } catch (e) {
      toast.error(errorMessage(e, "could not create invite"));
    }
  }

  async function doRevoke(i: Invite) {
    const ok = await confirmDialog({
      title: "Revoke this invite?",
      description: "The link stops working immediately.",
      confirmLabel: "Revoke",
    });
    if (!ok) return;
    try {
      await revoke.mutateAsync(i.token);
      toast.success("Invite revoked");
    } catch (e) {
      toast.error(errorMessage(e, "could not revoke invite"));
    }
  }

  return (
    <div>
      <SubHeading title="Invites" hint="Anyone with a link can create an account." />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
        className="mb-3 grid gap-3 rounded-xl bg-surface-2 p-3.5"
      >
        <div className="grid gap-1.5">
          <label htmlFor={noteId} className="text-xs text-muted-foreground">
            Note (optional)
          </label>
          <Input
            id={noteId}
            value={note}
            maxLength={200}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. For Maya’s contractor"
            className="bg-card"
          />
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="grid gap-1.5">
            <span className="text-xs text-muted-foreground">Link expires in</span>
            <ChipGroup
              ariaLabel="Invite expiry"
              value={expiry}
              onChange={setExpiry}
              options={EXPIRY}
            />
          </div>
          <Button type="submit" disabled={create.isPending}>
            <HugeiconsIcon icon={MailAdd02Icon} strokeWidth={2} />
            {create.isPending ? "Creating…" : "Create & copy link"}
          </Button>
        </div>
      </form>

      {invites.isPending ? (
        <p className="py-3 text-sm text-muted-foreground">Loading invites…</p>
      ) : invites.isError ? (
        <p role="alert" className="py-3 text-sm text-destructive">
          {errorMessage(invites.error, "could not load invites")}
        </p>
      ) : pending.length === 0 ? (
        <p className="py-2 text-sm text-muted-foreground">No pending invites.</p>
      ) : (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {pending.map((i) => (
            <li key={i.token} className="flex items-center gap-3 px-3 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-medium">{i.note || "Invite link"}</div>
                <div className="truncate text-xs text-muted-foreground">
                  Created {relTime(i.createdAt)}
                  {" · "}
                  {expiresPhrase(i.expiresAt) ?? "never expires"}
                </div>
              </div>
              <Button variant="outline" size="sm" onClick={() => void copyInvite(i.token)}>
                <HugeiconsIcon icon={Copy01Icon} strokeWidth={2} />
                Copy link
              </Button>
              <Button
                variant="ghost"
                size="icon"
                aria-label="Revoke invite"
                title="Revoke"
                disabled={revoke.isPending}
                onClick={() => void doRevoke(i)}
                className="text-muted-foreground"
              >
                <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
