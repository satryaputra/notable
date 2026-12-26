import { Excalidraw } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFiles } from "@excalidraw/excalidraw/types";
import { useTheme } from "@/lib/theme";
import "@/features/editor/excalidrawChrome.css";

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
  return (
    <div className="absolute inset-0" data-testid="public-whiteboard-viewer" data-readonly="true">
      <Excalidraw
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
    </div>
  );
}
