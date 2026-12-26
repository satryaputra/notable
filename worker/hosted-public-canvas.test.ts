import { describe, expect, it } from "vitest";
import {
  isPublicCanvasKind,
  publicCanvasDownload,
  publicCanvasProjection,
  publicDiagramPayload,
  publicWhiteboardPayload,
} from "./hosted-public-canvas";

describe("hosted public canvas projection", () => {
  it("treats Whiteboards and Diagrams as public canvas kinds", () => {
    expect(isPublicCanvasKind("excalidraw")).toBe(true);
    expect(isPublicCanvasKind("drawio")).toBe(true);
    expect(isPublicCanvasKind("notes")).toBe(false);
    expect(isPublicCanvasKind("static-site")).toBe(false);
    expect(isPublicCanvasKind("file")).toBe(false);
  });

  it("exposes Whiteboard scene content without collaborator or private fields", () => {
    const payload = publicWhiteboardPayload({
      elements: [{ id: "rect-1", type: "image", fileId: "img-1" }],
      appState: {
        viewBackgroundColor: "#ffffff",
        collaborators: { secret: { username: "alice" } },
        selectedElementIds: { "rect-1": true },
        name: "Private board name",
      },
      files: {
        "img-1": {
          mimeType: "image/png",
          id: "img-1",
          dataURL: "data:image/png;base64,aaa",
          created: 1,
        },
      },
      folderId: "folder-private",
      owner: "user-alice",
    });
    expect(payload).toEqual({
      elements: [{ id: "rect-1", type: "image", fileId: "img-1" }],
      appState: { viewBackgroundColor: "#ffffff" },
      files: {
        "img-1": {
          mimeType: "image/png",
          id: "img-1",
          dataURL: "data:image/png;base64,aaa",
          created: 1,
        },
      },
    });
    expect(JSON.stringify(payload)).not.toContain("collaborators");
    expect(JSON.stringify(payload)).not.toContain("folder-private");
    expect(JSON.stringify(payload)).not.toContain("user-alice");
  });

  it("omits deleted Whiteboard elements and images used only by them", () => {
    const payload = publicWhiteboardPayload({
      elements: [
        { id: "live", type: "image", fileId: "live-image", isDeleted: false },
        { id: "deleted", type: "text", text: "Deleted private text", isDeleted: true },
        { id: "deleted-image-el", type: "image", fileId: "deleted-image", isDeleted: true },
      ],
      files: {
        "live-image": { id: "live-image", dataURL: "data:image/png;base64,live" },
        "deleted-image": { id: "deleted-image", dataURL: "data:image/png;base64,deleted" },
      },
    });
    expect(payload?.elements).toEqual([
      { id: "live", type: "image", fileId: "live-image", isDeleted: false },
    ]);
    expect(Object.keys(payload?.files ?? {})).toEqual(["live-image"]);
  });

  it("downloads only the public Whiteboard projection", async () => {
    const response = publicCanvasDownload("My board", {
      whiteboard: publicWhiteboardPayload({
        elements: [{ id: "live", type: "rectangle" }],
        appState: { viewBackgroundColor: "#ffffff", collaborators: { hidden: "alice-secret" } },
        files: {},
      }),
      diagramXml: null,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain(".excalidraw");
    expect(response.headers.get("x-file-id")).toBeNull();
    const body = await response.text();
    expect(body).toContain('"live"');
    expect(body).not.toContain("alice-secret");
    expect(JSON.parse(body)).toMatchObject({
      type: "excalidraw",
      elements: [{ id: "live", type: "rectangle" }],
    });
  });

  it("exposes Diagram XML and drops stored private fields", () => {
    const payload = publicDiagramPayload({
      kind: "drawio",
      xml: '<mxfile host="Notable"><diagram name="Public">shape</diagram></mxfile>',
      folderId: "folder-private",
    });
    expect(payload).toEqual({
      xml: '<mxfile host="Notable"><diagram name="Public">shape</diagram></mxfile>',
    });
  });

  it("returns a kind-specific projection for published canvas files", () => {
    expect(
      publicCanvasProjection("excalidraw", {
        elements: [],
        appState: { viewBackgroundColor: "#fff" },
        files: {},
      }),
    ).toEqual({
      whiteboard: { elements: [], appState: { viewBackgroundColor: "#fff" }, files: {} },
      diagramXml: null,
    });
    expect(publicCanvasProjection("drawio", { kind: "drawio", xml: "<mxfile></mxfile>" })).toEqual({
      whiteboard: null,
      diagramXml: "<mxfile></mxfile>",
    });
    expect(publicCanvasProjection("notes", { kind: "notes", source: "# Hi" })).toEqual({
      whiteboard: null,
      diagramXml: null,
    });
  });
});
