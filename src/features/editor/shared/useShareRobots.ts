import { useEffect } from "react";

/** Token pages must stay out of search indexes and rich previews. */
export function useShareRobots() {
  useEffect(() => {
    const previousTitle = document.title;
    let robots = document.querySelector('meta[name="robots"]');
    if (!robots) {
      robots = document.createElement("meta");
      robots.setAttribute("name", "robots");
      document.head.appendChild(robots);
    }
    robots.setAttribute("content", "noindex, nofollow");
    document.querySelectorAll('meta[property^="og:"], meta[name^="twitter:"]').forEach((node) => {
      node.remove();
    });
    return () => {
      document.title = previousTitle;
      // Direct share loads already carry this tag from the Worker. Restoring
      // it would keep the next client route noindexed after navigation.
      robots?.remove();
    };
  }, []);
}
