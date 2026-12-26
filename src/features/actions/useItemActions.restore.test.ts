import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindItemActionsRuntime, itemActions } from "@/features/actions/useItemActions";
import { dialogStore } from "@/features/dialogs/dialogStore";
import { ApiError, type ItemRef, items as itemsApi } from "@/lib/api/client";

const undoActions = vi.hoisted(() => [] as Array<() => Promise<unknown>>);

vi.mock("@/lib/undo", () => ({
  toastWithUndo: vi.fn((_label: string, undo: () => Promise<unknown>) => {
    undoActions.push(undo);
  }),
}));

const refs: ItemRef[] = [
  { type: "file", id: "note-one" },
  { type: "folder", id: "folder-two" },
];
const singleRef: ItemRef = { type: "file", id: "note-single" };

function exposureConflict() {
  return new ApiError(409, "exposure confirmation required", {
    code: "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED",
    error: "Confirm publication exposure.",
  });
}

async function waitForConfirmDialog() {
  await vi.waitFor(() => expect(dialogStore.get()).toHaveLength(1));
  const entry = dialogStore.get()[0];
  if (entry?.name !== "confirm") throw new Error("confirm dialog was not opened");
  return entry.props;
}

describe("restore publication confirmation", () => {
  const restore = vi.spyOn(itemsApi, "restore");
  const trash = vi.spyOn(itemsApi, "trash");

  beforeEach(() => {
    dialogStore.set([]);
    undoActions.length = 0;
    bindItemActionsRuntime({ qc: new QueryClient(), navigate: vi.fn() });
    restore.mockReset();
    trash.mockReset();
  });

  afterEach(() => {
    dialogStore.set([]);
  });

  it("asks before restoring a selection into a public folder and retries confirmed", async () => {
    restore.mockRejectedValueOnce(exposureConflict()).mockResolvedValueOnce({
      restored: refs.map((ref) => ({ ...ref, parentId: "public-folder", relocatedToRoot: false })),
    });

    const restoring = itemActions.restore(refs);
    const dialog = await waitForConfirmDialog();
    expect(dialog.title).toBe("Make 2 items public?");
    expect(dialog.description).toMatch(/visible to anyone/i);
    expect(dialog.confirmLabel).toBe("Restore and make public");
    expect(dialog.destructive).toBe(false);
    await dialog.onConfirm?.();
    await restoring;

    expect(restore).toHaveBeenNthCalledWith(1, refs);
    expect(restore).toHaveBeenNthCalledWith(2, refs, true);
  });

  it("leaves a canceled restore unchanged and does not retry", async () => {
    restore.mockRejectedValueOnce(exposureConflict());
    const restoring = itemActions.restore([singleRef]);
    const dialog = await waitForConfirmDialog();
    await dialog.onCancel?.();
    await restoring;

    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith([singleRef]);
  });

  it("explains withdrawn direct links when restoring conflicting grants and keeps cancel safe", async () => {
    restore.mockRejectedValueOnce(
      new ApiError(409, "conflicting grants", {
        code: "PUBLICATION_EXPOSURE_CONFIRMATION_REQUIRED",
        conflicts: [
          { targetType: "file", targetId: "note-one", name: "Note one", access: "share" },
          { targetType: "file", targetId: "note-two", name: "Note two", access: "share" },
        ],
      }),
    );
    const restoring = itemActions.restore(refs);
    const dialog = await waitForConfirmDialog();
    expect(dialog.title).toBe("Make 2 items public?");
    expect(dialog.description).toMatch(/withdraw 2 conflicting direct links/i);
    expect(dialog.confirmLabel).toBe("Restore and withdraw links");
    await dialog.onCancel?.();
    await restoring;

    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("does not turn unrelated conflicts into exposure prompts", async () => {
    restore.mockRejectedValueOnce(new ApiError(409, "another conflict", { code: "OTHER" }));
    await itemActions.restore([singleRef]);

    expect(dialogStore.get()).toEqual([]);
    expect(restore).toHaveBeenCalledTimes(1);
  });

  it("uses the same confirmation flow when undoing a trash action", async () => {
    trash.mockResolvedValueOnce({ trashed: refs });
    restore.mockRejectedValueOnce(exposureConflict()).mockResolvedValueOnce({
      restored: refs.map((ref) => ({ ...ref, parentId: "public-folder", relocatedToRoot: false })),
    });
    await itemActions.trash(refs);

    const undo = undoActions[0];
    if (!undo) throw new Error("trash undo action was not registered");
    const undoing = undo();
    const dialog = await waitForConfirmDialog();
    await dialog.onConfirm?.();
    await undoing;

    expect(restore).toHaveBeenNthCalledWith(1, refs);
    expect(restore).toHaveBeenNthCalledWith(2, refs, true);
  });

  it("reports canceled trash undo as incomplete", async () => {
    trash.mockResolvedValueOnce({ trashed: refs });
    restore.mockRejectedValueOnce(exposureConflict());
    await itemActions.trash(refs);

    const undo = undoActions[0];
    if (!undo) throw new Error("trash undo action was not registered");
    const undoing = undo();
    const dialog = await waitForConfirmDialog();
    await dialog.onCancel?.();

    expect(await undoing).toBe(false);
    expect(restore).toHaveBeenCalledTimes(1);
  });
});
