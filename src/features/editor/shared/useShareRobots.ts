import { useEffect } from "react";

/** Token pages must stay out of search indexes and rich previews. */
export function useShareRobots() {
  useEffect(() => {
    const previousTitle = document.title;
    let robots = document.querySelector('meta[name="robots"]');
    const created = !robots;
    if (!robots) {
      robots = document.createElement("meta");
      robots.setAttribute("name", "robots");
      document.head.appendChild(robots);
    }
    const previous = robots.getAttribute("content");
    robots.setAttribute("content", "noindex, nofollow");
    document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]').forEach((node) => {
      node.remove();
    });
    return () => {
      document.title = previousTitle;
      if (created) robots?.remove();
      else if (previous) robots?.setAttribute("content", previous);
    };
  }, []);
}
