// The Worker can deliver a server-rendered public landing page outside
// React's root (#ssr-landing), alongside the SPA boot scripts. These helpers
// keep that document visible until React has real content to swap in, so
// guest boots never flash a splash, placeholder grid, or duplicate hero.

export function hasSsrLanding(): boolean {
  return typeof document !== "undefined" && Boolean(document.getElementById("ssr-landing"));
}

export function clearSsrLanding(): void {
  if (typeof document === "undefined") return;
  document.getElementById("ssr-landing")?.remove();
  document.getElementById("ssr-profile")?.remove();
  // The inline SSR bootstrap sets .light for stored-light preference;
  // ThemeProvider only toggles .dark, so drop .light at handoff.
  document.documentElement.classList.remove("light");
}
