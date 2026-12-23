import type { FileKind } from "@/lib/api/client";

export const FILE_KIND_LABELS = {
  notes: "Note",
  excalidraw: "Whiteboard",
  drawio: "Diagram",
  "static-site": "HTML site",
  file: "File",
} satisfies Record<FileKind, string>;

/** Keep the order and names identical in the page shortcuts, menus and command palette. */
export const CREATE_TYPES = [
  { kind: "notes", hint: "Write a note" },
  { kind: "excalidraw", hint: "Sketch freely" },
  { kind: "drawio", hint: "Connect shapes" },
  { kind: "static-site", hint: "Build a page" },
] as const;
