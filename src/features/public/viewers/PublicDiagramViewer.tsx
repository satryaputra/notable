import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTheme } from "@/lib/theme";

const VISITOR_CSS = `
.geToolbarContainer,
.geMenubarContainer,
.geSidebarContainer,
.geFormatContainer,
.geTabContainer,
.geStatusContainer,
.gePopupMenu,
.mxPopupMenu,
.geSidebarFooter,
.geHsplit,
.geVsplit {
  display: none !important;
}
`;

interface DrawioMessage {
  event?: string;
}

interface DrawioPage {
  getName?: () => string | null;
}

interface DrawioWindow extends Window {
  editorUi?: {
    editor?: {
      graph?: {
        setEnabled?: (enabled: boolean) => void;
        setPanning?: (enabled: boolean) => void;
        zoomIn?: () => void;
        zoomOut?: () => void;
        fit?: (border?: number) => void;
        panningHandler?: {
          ignoreCell: boolean;
          useLeftButtonForPanning: boolean;
          usePopupTrigger: boolean;
        };
      };
    };
    pages?: DrawioPage[];
    currentPage?: DrawioPage;
    selectPage?: (page: DrawioPage) => void;
    updateUi?: () => void;
  };
}

export function PublicDiagramViewer({ name, xml }: { name: string; xml: string }) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const { resolved } = useTheme();
  const [ready, setReady] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const [currentPage, setCurrentPage] = useState(0);
  const src = useMemo(
    () =>
      `/drawio/index.html?embed=1&proto=json&spin=1&libraries=0&noExitBtn=1&noSaveBtn=1&saveAndExit=0&dark=${resolved === "dark" ? 1 : 0}`,
    [resolved],
  );

  const getUi = useCallback(
    () => (iframeRef.current?.contentWindow as DrawioWindow | null)?.editorUi,
    [],
  );

  const enforceReadOnly = useCallback(() => {
    try {
      const ui = getUi();
      const graph = ui?.editor?.graph;
      graph?.setEnabled?.(false);
      if (graph?.panningHandler) {
        graph.panningHandler.ignoreCell = true;
        graph.panningHandler.useLeftButtonForPanning = true;
        graph.panningHandler.usePopupTrigger = false;
      }
      graph?.setPanning?.(true);
      ui?.updateUi?.();
    } catch {
      // The iframe stays non-persistent even if the embed API is missing.
    }
  }, [getUi]);

  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;
      if (typeof event.data !== "string") return;
      let msg: DrawioMessage;
      try {
        msg = JSON.parse(event.data) as DrawioMessage;
      } catch {
        return;
      }
      if (!msg || (msg.event !== "init" && msg.event !== "load")) return;
      const doc = iframeRef.current?.contentDocument;
      if (doc?.head && !doc.getElementById("notable-public-diagram-style")) {
        const style = doc.createElement("style");
        style.id = "notable-public-diagram-style";
        style.textContent = VISITOR_CSS;
        doc.head.appendChild(style);
        doc.addEventListener(
          "keydown",
          (keyEvent) => {
            const mod = keyEvent.metaKey || keyEvent.ctrlKey;
            if (!mod || !keyEvent.shiftKey || keyEvent.altKey || keyEvent.code !== "KeyS") return;
            keyEvent.preventDefault();
            keyEvent.stopImmediatePropagation();
            window.dispatchEvent(
              new KeyboardEvent("keydown", {
                code: keyEvent.code,
                key: keyEvent.key,
                ctrlKey: keyEvent.ctrlKey,
                metaKey: keyEvent.metaKey,
                shiftKey: true,
                bubbles: true,
                cancelable: true,
              }),
            );
          },
          true,
        );
      }
      if (msg.event === "init") {
        iframeRef.current?.contentWindow?.postMessage(
          JSON.stringify({
            action: "load",
            xml,
            autosave: 0,
            readOnly: true,
            fit: 1,
            title: name,
            noSaveBtn: 1,
            noExitBtn: 1,
          }),
          window.location.origin,
        );
      } else {
        setReady(true);
        const ui = getUi();
        const loadedPages = ui?.pages ?? [];
        setPages(loadedPages.map((page, index) => page.getName?.() || `Page ${index + 1}`));
        setCurrentPage(ui?.currentPage ? Math.max(0, loadedPages.indexOf(ui.currentPage)) : 0);
      }
      enforceReadOnly();
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [enforceReadOnly, getUi, name, xml]);

  const zoom = (direction: "in" | "out" | "fit") => {
    const graph = getUi()?.editor?.graph;
    if (direction === "in") graph?.zoomIn?.();
    else if (direction === "out") graph?.zoomOut?.();
    else graph?.fit?.(16);
  };

  return (
    <div className="absolute inset-0" data-testid="public-diagram-viewer" data-readonly="true">
      {!ready ? (
        <div className="absolute inset-0 grid place-items-center text-sm text-muted-foreground">
          Loading diagram…
        </div>
      ) : null}
      <iframe key={src} ref={iframeRef} title={name} src={src} className="h-full w-full border-0" />
      {ready ? (
        <div className="absolute bottom-3 left-3 z-10 flex max-w-[calc(100%-24px)] flex-wrap items-center gap-1 rounded-lg border border-border bg-background p-1 shadow-sm">
          <Button variant="ghost" size="sm" aria-label="Zoom out" onClick={() => zoom("out")}>
            −
          </Button>
          <Button variant="ghost" size="sm" aria-label="Zoom in" onClick={() => zoom("in")}>
            +
          </Button>
          <Button variant="ghost" size="sm" onClick={() => zoom("fit")}>
            Fit diagram
          </Button>
          {pages.length > 1 ? (
            <select
              aria-label="Diagram page"
              className="max-w-40 rounded-md bg-background px-2 py-1 text-sm"
              value={currentPage}
              onChange={(event) => {
                const index = Number(event.target.value);
                const ui = getUi();
                const page = ui?.pages?.[index];
                if (!page) return;
                ui?.selectPage?.(page);
                setCurrentPage(index);
                enforceReadOnly();
                ui?.editor?.graph?.fit?.(16);
              }}
            >
              {pages.map((page, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: diagram pages are identified by position
                <option key={index} value={index}>
                  {page}
                </option>
              ))}
            </select>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
