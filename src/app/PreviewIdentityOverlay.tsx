// Persistent PR identity chrome for hosted preview builds.
//
// Rendered at the composition root so it stays visible on every route and
// during boot. On production or non-preview origins (or when VITE_PREVIEW_SHA
// is absent/invalid) it renders nothing and leaves the document title alone.

import { useLayoutEffect, useMemo } from "react";
import {
  type PreviewIdentity,
  prefixPreviewTitle,
  resolvePreviewIdentity,
} from "@/lib/preview-identity";

function usePreviewTitle(identity: PreviewIdentity | null): void {
  useLayoutEffect(() => {
    if (!identity) return;
    const apply = () => {
      const title = document.querySelector("title");
      if (!title) return;
      const next = prefixPreviewTitle(title.textContent ?? "", identity);
      if (title.textContent !== next) title.textContent = next;
    };
    apply();
    // Other effects (e.g. useShareRobots restoring the previous title) may
    // rewrite document.title after navigation. Keep the prefix on every title.
    const observer = new MutationObserver(apply);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [identity]);
}

export function PreviewIdentityOverlay({
  origin = window.location.origin,
  sha = import.meta.env.VITE_PREVIEW_SHA as string | undefined,
}: {
  origin?: string;
  sha?: string;
} = {}) {
  const identity = useMemo(() => resolvePreviewIdentity(origin, sha), [origin, sha]);
  usePreviewTitle(identity);
  // A cached non-React Notable HTML fallback may already carry the Worker
  // badge; remove it before paint so only the React badge is visible.
  useLayoutEffect(() => {
    document
      .querySelectorAll('a[data-preview-badge="true"][data-preview-source="worker"]')
      .forEach((node) => {
        node.remove();
      });
  }, []);
  if (!identity) return null;

  return (
    <a
      data-preview-badge="true"
      data-preview-source="react"
      href={identity.pullRequestUrl}
      target="_blank"
      rel="noopener noreferrer"
      title={`Open pull request #${identity.prNumber} on GitHub`}
      aria-label={`${identity.badgeText} — open pull request #${identity.prNumber} on GitHub in a new tab`}
      className="fixed bottom-3 left-3 z-[80] inline-flex max-w-[calc(100vw-1.5rem)] items-center gap-1.5 rounded-full border border-white/20 bg-neutral-900/95 px-2.5 py-1 font-mono text-[11px] font-medium leading-tight text-white shadow-lg outline-none transition-colors hover:bg-neutral-800 focus-visible:ring-2 focus-visible:ring-sky-400 focus-visible:ring-offset-2 max-sm:bottom-16"
    >
      <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-amber-400" />
      <span className="truncate">{identity.badgeText}</span>
    </a>
  );
}
