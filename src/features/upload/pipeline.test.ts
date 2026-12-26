import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostedMemberFileRestrictions } from "@/lib/fileCapabilities";
import {
  DRAWIO_COMPRESSED_XML,
  DRAWIO_XML,
  INVALID_DRAWIO_XML,
  MARKDOWN_BINARY,
  MARKDOWN_HTML,
} from "@/lib/hosted-content-fixtures";
import { createForJob, prepareJob, writeContent } from "./pipeline";
import type { PlannedJob } from "./types";

const create = vi.fn();
const save = vi.fn();
const importExcalidraw = vi.fn();
const importDocument = vi.fn();
const uploadRaw = vi.fn();

vi.mock("@/lib/api/client", () => ({
  files: {
    create: (...args: unknown[]) => create(...args),
    save: (...args: unknown[]) => save(...args),
    importExcalidraw: (...args: unknown[]) => importExcalidraw(...args),
    importDocument: (...args: unknown[]) => importDocument(...args),
    uploadRaw: (...args: unknown[]) => uploadRaw(...args),
    putThumb: vi.fn(),
  },
  staticSites: { uploadZip: vi.fn() },
}));

function job(kind: PlannedJob["kind"], name: string, content: BlobPart): PlannedJob {
  const file = new File([content], name);
  return {
    kind,
    label: name,
    name: name.replace(/\.[^.]+$/, ""),
    dirPath: [],
    entries: [{ file, relativePath: name }],
  };
}

const meta = {
  id: "file-1",
  version: 1,
  name: "Imported",
  kind: "notes" as const,
  tags: [],
  folderId: null,
  sizeBytes: 1,
  mime: null,
  hasThumb: false,
  thumbUpdatedAt: 0,
  activeShareCount: 0,
  starredAt: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("upload pipeline import validation", () => {
  beforeEach(() => {
    create.mockReset();
    save.mockReset();
    importExcalidraw.mockReset();
    importDocument.mockReset();
    uploadRaw.mockReset();
    create.mockResolvedValue(meta);
    save.mockResolvedValue({ ...meta, version: 2 });
    importDocument.mockResolvedValue(meta);
    importExcalidraw.mockResolvedValue({ ...meta, kind: "excalidraw" });
    setHostedMemberFileRestrictions(false);
  });

  afterEach(() => {
    setHostedMemberFileRestrictions(false);
  });

  it("lets hosted members import Markdown through the import endpoint in one write", async () => {
    setHostedMemberFileRestrictions(true);
    const prepared = await prepareJob(job("notes", "Imported.md", "# Hello\n"));
    const created = await createForJob(prepared, "Imported", null);
    expect(importDocument).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(created.written).toBe(true);
    expect(importDocument.mock.calls[0]?.[1]).toMatchObject({
      name: "Imported",
      folderId: null,
      kind: "notes",
    });
  });

  it("lets hosted members import plain and compressed draw.io in one write", async () => {
    setHostedMemberFileRestrictions(true);
    for (const xml of [DRAWIO_XML, DRAWIO_COMPRESSED_XML]) {
      importDocument.mockClear();
      const prepared = await prepareJob(job("drawio", "Net.drawio", xml));
      const created = await createForJob(prepared, "Net", "folder-1");
      expect(importDocument).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect(created.written).toBe(true);
      expect(importDocument.mock.calls[0]?.[1]).toMatchObject({
        name: "Net",
        folderId: "folder-1",
        kind: "drawio",
      });
    }
  });

  it("rejects malformed hosted member Markdown and draw.io before any write", async () => {
    setHostedMemberFileRestrictions(true);
    await expect(prepareJob(job("notes", "site.md", MARKDOWN_HTML))).rejects.toThrow(
      /HTML|Markdown/i,
    );
    await expect(prepareJob(job("notes", "binary.md", MARKDOWN_BINARY))).rejects.toThrow(
      /Markdown/i,
    );
    for (const [label, xml] of INVALID_DRAWIO_XML) {
      await expect(prepareJob(job("drawio", `${label}.drawio`, xml)), label).rejects.toThrow(
        /draw\.io|Empty/i,
      );
    }
    expect(create).not.toHaveBeenCalled();
    expect(importDocument).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects malformed replacement content before saving over an existing file", async () => {
    setHostedMemberFileRestrictions(true);
    await expect(
      prepareJob(job("notes", "Imported.md", "<html><body>site</body></html>")),
    ).rejects.toThrow(/HTML|Markdown/i);
    await expect(
      prepareJob(job("drawio", "Net.drawio", "<note><mxGraphModel/></note>")),
    ).rejects.toThrow(/draw\.io/i);
    await expect(
      prepareJob(job("drawio", "Net.drawio", DRAWIO_COMPRESSED_XML.slice(0, -40))),
    ).rejects.toThrow(/draw\.io/i);
    expect(save).not.toHaveBeenCalled();
  });

  it("preserves legitimate Markdown imports for hosted members", async () => {
    setHostedMemberFileRestrictions(true);
    const prepared = await prepareJob(
      job("notes", "Guide.md", "# Title\n\nUse `<html>` in a code span.\n"),
    );
    expect(prepared).toEqual({
      kind: "notes",
      source: "# Title\n\nUse `<html>` in a code span.\n",
    });
  });

  it("keeps create-then-save note imports and broader file types when restrictions are off", async () => {
    const prepared = await prepareJob(job("notes", "Local.md", "<!doctype html><html></html>"));
    expect(prepared.kind).toBe("notes");
    const created = await createForJob(prepared, "Local", null);
    expect(create).toHaveBeenCalledWith({ name: "Local", folderId: null, kind: "notes" });
    expect(importDocument).not.toHaveBeenCalled();
    expect(created.written).toBe(false);
    await writeContent(prepared, created);
    expect(save).toHaveBeenCalledTimes(1);
  });
});
