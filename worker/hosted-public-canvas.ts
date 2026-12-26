// Public Whiteboard and Diagram projections. Keep this module separate
// from Note HTML so Owner files (#29) and folders (#30) can add their
// own public readers without rewriting canvas sanitization.

import { parseStoredFileBlob, readCommittedBlob } from "./lib/responses";
import type { Env } from "./types";

export type PublicCanvasKind = "excalidraw" | "drawio";

export interface PublicWhiteboardPayload {
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export interface PublicCanvasProjection {
  whiteboard: PublicWhiteboardPayload | null;
  diagramXml: string | null;
}

const VIEW_APP_STATE_KEYS = [
  "viewBackgroundColor",
  "gridSize",
  "gridModeEnabled",
  "gridStep",
] as const;
const PUBLIC_FILE_KEYS = ["mimeType", "id", "dataURL", "created", "lastRetrieved"] as const;

export function isPublicCanvasKind(kind: string): kind is PublicCanvasKind {
  return kind === "excalidraw" || kind === "drawio";
}

export function isPublishableFileKind(kind: string): boolean {
  return kind === "notes" || isPublicCanvasKind(kind);
}

export function slugFallbackForKind(kind: string): string {
  if (kind === "excalidraw") return "whiteboard";
  if (kind === "drawio") return "diagram";
  return "note";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function publicAppState(value: unknown): Record<string, unknown> {
  const source = asRecord(value) ?? {};
  const appState: Record<string, unknown> = {};
  for (const key of VIEW_APP_STATE_KEYS) {
    if (source[key] !== undefined) appState[key] = source[key];
  }
  return appState;
}

function publicBinaryFiles(value: unknown): Record<string, unknown> {
  const source = asRecord(value) ?? {};
  const files: Record<string, unknown> = {};
  for (const [id, raw] of Object.entries(source)) {
    const file = asRecord(raw);
    if (!file) continue;
    const next: Record<string, unknown> = {};
    for (const key of PUBLIC_FILE_KEYS) {
      if (file[key] !== undefined) next[key] = file[key];
    }
    files[id] = next;
  }
  return files;
}

export function publicWhiteboardPayload(blob: unknown): PublicWhiteboardPayload | null {
  const source = asRecord(blob);
  if (!source || !Array.isArray(source.elements)) return null;
  // Excalidraw retains deleted elements as tombstones in saved scenes.
  const elements = source.elements.filter((element) => {
    const record = asRecord(element);
    return record !== null && record.isDeleted !== true;
  });
  const usedFiles = new Set<string>();
  for (const element of elements) {
    const fileId = asRecord(element)?.fileId;
    if (typeof fileId === "string") usedFiles.add(fileId);
  }
  const files = Object.fromEntries(
    Object.entries(publicBinaryFiles(source.files)).filter(([id]) => usedFiles.has(id)),
  );
  return {
    elements,
    appState: publicAppState(source.appState),
    files,
  };
}

export function publicDiagramPayload(blob: unknown): { xml: string } | null {
  const source = asRecord(blob);
  if (source?.kind !== "drawio" || typeof source.xml !== "string" || !source.xml.trim()) {
    return null;
  }
  return { xml: source.xml };
}

export function publicCanvasProjection(kind: string, blob: unknown): PublicCanvasProjection {
  if (kind === "excalidraw") {
    return { whiteboard: publicWhiteboardPayload(blob), diagramXml: null };
  }
  if (kind === "drawio") {
    const diagram = publicDiagramPayload(blob);
    return { whiteboard: null, diagramXml: diagram?.xml ?? null };
  }
  return { whiteboard: null, diagramXml: null };
}

export function publicCanvasDownload(name: string, projection: PublicCanvasProjection): Response {
  const whiteboard = projection.whiteboard;
  const diagram = projection.diagramXml;
  if (!whiteboard && diagram === null) {
    return new Response("This page is unavailable", {
      status: 404,
      headers: { "cache-control": "no-store" },
    });
  }
  const extension = whiteboard ? "excalidraw" : "drawio";
  const ascii =
    Array.from(name, (char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code > 126 || /[\\/"%]/.test(char) ? "_" : char;
    })
      .join("")
      .trim()
      .slice(0, 80) || extension;
  const body = whiteboard
    ? JSON.stringify({ type: "excalidraw", version: 2, source: "Notable", ...whiteboard })
    : (diagram ?? "");
  return new Response(body, {
    headers: {
      "content-type": whiteboard
        ? "application/json; charset=utf-8"
        : "application/xml; charset=utf-8",
      "content-disposition": `attachment; filename="${ascii}.${extension}"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

export async function loadPublicCanvasProjection(
  env: Env,
  row: { id: string; committed_key?: string | null },
  kind: string,
): Promise<PublicCanvasProjection> {
  if (!isPublicCanvasKind(kind)) return { whiteboard: null, diagramXml: null };
  const obj = await readCommittedBlob(env, row);
  if (!obj) return { whiteboard: null, diagramXml: null };
  const blob = await parseStoredFileBlob(obj);
  return publicCanvasProjection(kind, blob);
}
