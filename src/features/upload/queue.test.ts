import { afterEach, expect, it, vi } from "vitest";
import { type FileMeta, files } from "@/lib/api/client";
import { setHostedMemberFileRestrictions } from "@/lib/fileCapabilities";
import { createForJob } from "./pipeline";
import { dismissTray, uploadEntries, uploadStore } from "./queue";

vi.mock("./pipeline", () => ({
  prepareJob: async () => ({ kind: "notes" }),
  createForJob: vi.fn(),
  hasClientThumb: () => false,
}));

afterEach(() => {
  dismissTray();
  setHostedMemberFileRestrictions(false);
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it.each([
  { member: true, limit: 2 },
  { member: false, limit: 3 },
])(
  "limits overlapping batches to $limit jobs (hosted member: $member)",
  async ({ member, limit }) => {
    setHostedMemberFileRestrictions(member);
    vi.spyOn(files, "list").mockResolvedValue([]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: string[] = [];
    vi.mocked(createForJob).mockImplementation(async (_, name) => {
      started.push(name);
      await gate;
      return {
        id: name,
        name,
        version: 1,
        written: true,
        meta: { id: name, name } as FileMeta,
      };
    });
    const entries = ["a.md", "b.md", "c.md", "d.md"].map((name) => ({
      relativePath: name,
      file: new File([name], name),
    }));
    uploadEntries(entries.slice(0, 2), null);
    uploadEntries(entries.slice(2), null);
    try {
      await vi.waitFor(() => {
        expect(uploadStore.get().jobs).toHaveLength(4);
        expect(started.length).toBeGreaterThanOrEqual(limit);
      });
      expect(uploadStore.get().jobs.filter((job) => job.stage === "queued")).toHaveLength(
        4 - limit,
      );
    } finally {
      release();
      await vi.waitFor(() =>
        expect(uploadStore.get().jobs.every((job) => job.stage === "done")).toBe(true),
      );
    }
    expect(started.sort()).toEqual(["a", "b", "c", "d"]);
  },
);
