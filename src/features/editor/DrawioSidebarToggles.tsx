// Shapes / Format panel toggles for the Kennedy (classic) UI. Rendered
// in the editor header's `toolbar` slot (same ghost buttons as
// Excalidraw's Library / Present) at every width.
//
// Drawio's `Editor.smallScreenWidth = 1024` (grapheditor/Editor.js)
// collapses both side panels (shape library on the left, format on
// the right) to zero width whenever `screen.width <= 1024`. In our
// embed mode there's no visible toggle inside drawio's own UI for a
// touch user to expand them again, which is the audit's blocker B2 /
// B3. This component injects two toggle buttons into the menubar
// trailing slot that call drawio's own `toggleShapes` / `format`
// actions. State (`aria-pressed`) is driven by a ResizeObserver
// watching the actual panel widths, so drawio's keyboard shortcuts
// (Ctrl+Shift+K / Ctrl+Shift+P) keep the toggles in sync.
//
// Sketch theme has its own touch UI for shapes / format and skips
// rendering this component entirely.

import { LayoutLeftIcon, Settings02Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useState } from "react";
import { EditorTool } from "./EditorTool";

interface DrawioSidebarTogglesProps {
  iframe: HTMLIFrameElement | null;
}

interface DrawioActionsRegistry {
  get: (key: string) => DrawioToggleAction | null;
}

interface DrawioToggleAction {
  funct: () => void;
  isSelected?: () => boolean;
}

interface DrawioWindow extends Window {
  editorUi?: {
    actions: DrawioActionsRegistry;
  };
}

function getActions(iframe: HTMLIFrameElement | null): DrawioActionsRegistry | null {
  if (!iframe) return null;
  const w = iframe.contentWindow as DrawioWindow | null;
  return w?.editorUi?.actions ?? null;
}

function isPanelVisible(iframe: HTMLIFrameElement | null, selector: string): boolean {
  const doc = iframe?.contentDocument;
  const el = doc?.querySelector<HTMLElement>(selector);
  if (!el) return false;
  // Both panels are zero-width when collapsed (drawio sets
  // hsplitPosition / formatWidth to 0). offsetWidth is the cheapest
  // truthy signal.
  return el.offsetWidth > 4;
}

export function DrawioSidebarToggles({ iframe }: DrawioSidebarTogglesProps) {
  // Local mirror of drawio's panel state. Driven by the
  // ResizeObserver below, not by our own click handlers — this
  // way Ctrl+Shift+K / Ctrl+Shift+P keep the toggle visuals correct.
  const [shapesOpen, setShapesOpen] = useState(false);
  const [formatOpen, setFormatOpen] = useState(false);

  const refresh = useCallback(() => {
    setShapesOpen(isPanelVisible(iframe, ".geSidebarContainer:not(.geFormatContainer)"));
    setFormatOpen(isPanelVisible(iframe, ".geSidebarContainer.geFormatContainer"));
  }, [iframe]);

  useEffect(() => {
    const doc = iframe?.contentDocument;
    if (!doc) return;
    refresh();

    const observer = new ResizeObserver(refresh);
    for (const panel of doc.querySelectorAll(".geSidebarContainer")) observer.observe(panel);
    return () => observer.disconnect();
  }, [iframe, refresh]);

  const toggleShapes = useCallback(() => {
    const action = getActions(iframe)?.get("toggleShapes");
    action?.funct();
  }, [iframe]);

  const toggleFormat = useCallback(() => {
    const action = getActions(iframe)?.get("format");
    action?.funct();
  }, [iframe]);

  return (
    <>
      <EditorTool
        icon={LayoutLeftIcon}
        label="Shapes"
        aria-pressed={shapesOpen}
        title="Shapes (Ctrl+Shift+K)"
        data-testid="drawio-toggle-shapes"
        disabled={!iframe}
        onClick={toggleShapes}
      />
      <EditorTool
        icon={Settings02Icon}
        label="Format"
        aria-pressed={formatOpen}
        title="Format panel (Ctrl+Shift+P)"
        data-testid="drawio-toggle-format"
        disabled={!iframe}
        onClick={toggleFormat}
      />
    </>
  );
}
