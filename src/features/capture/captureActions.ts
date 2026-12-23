// Default names for newly created files (renaming happens in the editor title).

import type { FileKind } from "@/lib/api/client";

export type CaptureKind = Extract<FileKind, "notes" | "excalidraw" | "drawio">;

export function defaultCaptureName(kind: CaptureKind): string {
  switch (kind) {
    case "notes":
      return "Untitled note";
    case "excalidraw":
      return "Untitled board";
    case "drawio":
      return "Untitled diagram";
  }
}
