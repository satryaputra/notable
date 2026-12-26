import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invalidations } from "@/data/invalidations";
import { bindItemActionsRuntime, itemActions } from "@/features/actions/useItemActions";
import { dialogStore } from "@/features/dialogs/dialogStore";
import type { FileMeta, FolderMeta, ItemRef, MovePreview } from "@/lib/api/client";
import { items as itemsApi } from "@/lib/api/client";
import { keys } from "@/lib/api/query-keys";

const undoActions = vi.hoisted(() => [] as Array<() => Promise<unknown>>);

vi.mock("@/lib/undo", () => ({
  toastWithUndo: vi.fn((_label: string, undo: () => Promise<unknown>) => {
    undoActions.push(undo);
  }),
}));

const refs: ItemRef[] = [{ type: "file", id: "note-one" }];
const CONFIRMATION = "a".repeat(64);

function preview(overrides: Partial<MovePreview> = {}): MovePreview {
  return {
    confirmation: CONFIRMATION,
    destinationAccess: "public",
    destinationGrant: null,
    requiresConfirmation: true,
    accessWillIncrease: true,
    searchIndexingRisk: true,
    items: [{ type: "file", id: "note-one", name: "Private note" }],
    descendants: [],
    descendantFiles: 0,
    descendantFolders: 0,
    conflicts: [],
    ...overrides,
  };
}

function folder(id: string, name: string): FolderMeta {
  return {
    id,
    parentId: null,
    name,
    tags: [],
    fileCount: 0,
    subfolderCount: 0,
    previews: [],
    activeShareCount: 0,
    visibility: "private",
    visibilityGrant: null,
    starredAt: null,
    createdAt: 0,
    updatedAt: 0,
    icon: null,
    color: null,
    description: null,
    status: null,
    pinnedAt: null,
  };
}

function file(id: string, name: string): FileMeta {
  return {
    id,
    folderId: null,
    name,
    kind: "notes",
    tags: [],
    version: 1,
    sizeBytes: 10,
    mime: null,
    hasThumb: false,
    thumbUpdatedAt: 0,
    activeShareCount: 0,
    starredAt: null,
    createdAt: 0,
    updatedAt: 0,
    visibility: "private",
    visibilityGrant: null,
  };
}

async function waitForConfirmDialog() {
  await vi.waitFor(() => expect(dialogStore.get()).toHaveLength(1));
  const entry = dialogStore.get()[0];
  if (entry?.name !== "confirm") throw new Error("confirm dialog was not opened");
  return entry.props;
}

function elementText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join(" ");
  if (typeof node === "object" && "props" in node) {
    return elementText((node as { props?: { children?: unknown } }).props?.children);
  }
  return "";
}

describe("safe move confirmation", () => {
  const movePreview = vi.spyOn(itemsApi, "movePreview");
  const move = vi.spyOn(itemsApi, "move");
  const itemsMutated = vi.spyOn(invalidations, "itemsMutated");
  let qc: QueryClient;

  beforeEach(() => {
    dialogStore.set([]);
    undoActions.length = 0;
    qc = new QueryClient();
    qc.setQueryData(keys.folders.list(), [folder("shared-dest", "Shared destination")]);
    qc.setQueryData(keys.files.list({}), [file("note-one", "Private note")]);
    bindItemActionsRuntime({ qc, navigate: vi.fn() });
    itemsMutated.mockReset();
    itemsMutated.mockImplementation(() => {});
    movePreview.mockReset();
    move.mockReset();
  });

  afterEach(() => {
    dialogStore.set([]);
  });

  it("explains inherited Share access and omits indexing risk", async () => {
    movePreview.mockResolvedValueOnce(
      preview({
        destinationAccess: "share",
        destinationGrant: { folderId: "shared-dest", folderName: "Shared destination" },
        searchIndexingRisk: false,
      }),
    );
    const moving = itemActions.move(refs, "shared-dest");
    const dialog = await waitForConfirmDialog();
    expect(dialog.title).toBe("Review shared access before moving");
    const description = elementText(dialog.description);
    expect(description).toMatch(/Share link/i);
    expect(description).toMatch(/Shared destination/);
    expect(description).not.toMatch(/search engines/i);
    expect(dialog.confirmLabel).toBe("Move into shared folder");
    await dialog.onCancel?.();
    await moving;
    expect(move).not.toHaveBeenCalled();
  });

  it("passes the reviewed confirmation on a Share destination", async () => {
    movePreview.mockResolvedValueOnce(
      preview({
        destinationAccess: "share",
        destinationGrant: { folderId: "shared-dest", folderName: "Shared destination" },
        searchIndexingRisk: false,
      }),
    );
    move.mockResolvedValueOnce({ previous: [{ type: "file", id: "note-one", parentId: null }] });
    const moving = itemActions.move(refs, "shared-dest");
    const dialog = await waitForConfirmDialog();
    await dialog.onConfirm?.();
    await moving;

    expect(move).toHaveBeenCalledWith(refs, "shared-dest", {
      confirm: true,
      confirmConflicts: false,
      confirmation: CONFIRMATION,
      confirmedConflictIds: [],
    });
  });
});
