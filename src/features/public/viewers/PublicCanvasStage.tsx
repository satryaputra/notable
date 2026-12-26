import { lazy, Suspense, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { PublicWhiteboardScene } from "./PublicWhiteboardViewer";
import { usePublicFullscreen } from "./usePublicFullscreen";

const PublicWhiteboardViewer = lazy(() =>
  import("./PublicWhiteboardViewer").then((module) => ({ default: module.PublicWhiteboardViewer })),
);
const PublicDiagramViewer = lazy(() =>
  import("./PublicDiagramViewer").then((module) => ({ default: module.PublicDiagramViewer })),
);

export function PublicCanvasStage({
  kind,
  name,
  whiteboard,
  diagramXml,
}: {
  kind: string;
  name: string;
  whiteboard: PublicWhiteboardScene | null;
  diagramXml: string | null;
}) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const { fullscreen, expanded, toggleFullscreen } = usePublicFullscreen(stageRef);

  return (
    <div
      ref={stageRef}
      className={
        expanded
          ? "fixed inset-0 z-50 min-h-0 flex-1 bg-background"
          : "relative min-h-0 flex-1 bg-background"
      }
    >
      <div className="absolute top-3 right-3 z-10">
        <Button
          variant="outline"
          size="sm"
          aria-label={fullscreen ? "Exit fullscreen" : "Enter fullscreen"}
          onClick={() => {
            void toggleFullscreen();
          }}
        >
          {fullscreen ? "Exit fullscreen" : "Fullscreen"}
        </Button>
      </div>
      <Suspense
        fallback={
          <div className="grid h-full place-items-center text-sm text-muted-foreground">
            Loading viewer…
          </div>
        }
      >
        {kind === "excalidraw" ? (
          whiteboard ? (
            <PublicWhiteboardViewer name={name} scene={whiteboard} />
          ) : (
            <div data-testid="public-whiteboard-viewer" />
          )
        ) : null}
        {kind === "drawio" ? (
          diagramXml ? (
            <PublicDiagramViewer name={name} xml={diagramXml} />
          ) : (
            <div data-testid="public-diagram-viewer" />
          )
        ) : null}
      </Suspense>
    </div>
  );
}
