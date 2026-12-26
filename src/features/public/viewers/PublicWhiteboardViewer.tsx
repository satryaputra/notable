import { CaptureUpdateAction, Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  AppState,
  BinaryFiles,
  ExcalidrawImperativeAPI,
  NormalizedZoomValue,
  Zoom,
} from "@excalidraw/excalidraw/types";
import { useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";
import "@/features/editor/excalidrawChrome.css";

// Mirrors Excalidraw's ZOOM_STEP / MIN_ZOOM / MAX_ZOOM (0.18.1).
const ZOOM_STEP = 0.1;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 30;

export interface PublicWhiteboardScene {
  elements: unknown[];
  appState: Record<string, unknown>;
  files: Record<string, unknown>;
}

export function PublicWhiteboardViewer({
  name,
  scene,
}: {
  name: string;
  scene: PublicWhiteboardScene;
}) {
  const { resolved } = useTheme();
  // Excalidraw invokes this callback synchronously from its constructor; keep
  // the API in a ref (updating parent state during render can loop in React 19).
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const receiveApi = useCallback((api: ExcalidrawImperativeAPI) => {
    apiRef.current = api;
  }, []);
  const [viewport, setViewport] = useState({
    zoom: 1,
    scrollX: 0,
    scrollY: 0,
  });
  const onScrollChange = useCallback((scrollX: number, scrollY: number, zoom: Zoom) => {
    setViewport({ zoom: zoom.value, scrollX, scrollY });
  }, []);

  // Excalidraw's mobile layout drops the desktop zoom footer in favour of a
  // bottom toolbar, so mobile readers get accessible zoom buttons backed by
  // the imperative API. Desktop keeps Excalidraw's native zoom controls.
  const zoomBy = useCallback((delta: number) => {
    const api = apiRef.current;
    if (!api) return;
    const state = api.getAppState();
    const current = state.zoom.value;
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((current + delta) * 100) / 100));
    if (next === current) return;
    const centerX = state.width / 2;
    const centerY = state.height / 2;
    api.updateScene({
      appState: {
        zoom: { value: next as NormalizedZoomValue },
        scrollX: state.scrollX + centerX / next - centerX / current,
        scrollY: state.scrollY + centerY / next - centerY / current,
      },
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  }, []);

  return (
    <div
      className="public-whiteboard absolute inset-0"
      data-testid="public-whiteboard-viewer"
      data-readonly="true"
      data-zoom={viewport.zoom}
      data-scroll-x={viewport.scrollX}
      data-scroll-y={viewport.scrollY}
    >
      <Excalidraw
        excalidrawAPI={receiveApi}
        onScrollChange={onScrollChange}
        initialData={{
          elements: (scene.elements as ExcalidrawElement[]) ?? [],
          appState: (scene.appState as Partial<AppState>) ?? {},
          files: (scene.files as BinaryFiles) ?? {},
          scrollToContent: true,
        }}
        viewModeEnabled
        zenModeEnabled={false}
        theme={resolved}
        name={name}
        UIOptions={{
          canvasActions: {
            loadScene: false,
            saveToActiveFile: false,
            export: false,
            saveAsImage: false,
            changeViewBackgroundColor: false,
            clearCanvas: false,
            toggleTheme: false,
          },
        }}
      />
      <div className="absolute top-3 left-3 z-10 hidden items-center gap-1 rounded-lg border border-border bg-background p-1 shadow-sm max-[729px]:flex">
        <Button variant="ghost" size="sm" aria-label="Zoom out" onClick={() => zoomBy(-ZOOM_STEP)}>
          −
        </Button>
        <span
          className="min-w-12 text-center text-xs tabular-nums text-muted-foreground"
          aria-live="polite"
        >
          {Math.round(viewport.zoom * 100)}%
        </span>
        <Button variant="ghost" size="sm" aria-label="Zoom in" onClick={() => zoomBy(ZOOM_STEP)}>
          +
        </Button>
      </div>
    </div>
  );
}
