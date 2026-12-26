import { type RefObject, useCallback, useEffect, useState } from "react";

export function usePublicFullscreen(target: RefObject<HTMLElement | null>) {
  const [fullscreen, setFullscreen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    const onChange = () => {
      setFullscreen(document.fullscreenElement === target.current);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, [target]);

  useEffect(() => {
    if (!expanded) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [expanded]);

  const toggleFullscreen = useCallback(async () => {
    const node = target.current;
    if (!node) return;
    if (expanded) {
      setExpanded(false);
      return;
    }
    if (document.fullscreenElement === node) {
      await document.exitFullscreen();
      return;
    }
    if (typeof node.requestFullscreen === "function") {
      try {
        await node.requestFullscreen();
        return;
      } catch {
        // Browsers that reject element fullscreen use the expanded viewport.
      }
    }
    setExpanded(true);
  }, [expanded, target]);

  return { fullscreen: fullscreen || expanded, expanded, toggleFullscreen };
}
