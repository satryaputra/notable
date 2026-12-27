import { describe, expect, it } from "vitest";
import { injectSpaBoot, renderPublicProfileHtml } from "./hosted-profile-html";

describe("server-rendered hosted landing handoff", () => {
  it("renders the stable hero, theme bootstrap and dark-mode preview tokens", () => {
    const html = renderPublicProfileHtml({
      profile: {
        username: "satryaputra",
        githubId: "9302",
        avatarUrl: "https://avatars.githubusercontent.test/u/9302",
        canonicalPath: "/",
        items: [],
      },
      origin: "https://notable.example",
      view: "grid",
    });
    expect(html).toContain("Your engineering tools,");
    expect(html).toContain("Try free");
    expect(html).toContain("Self hosted");
    expect(html).not.toContain("View architecture");
    expect(html).toContain("M84 102H144");
    expect(html).toContain('aria-label="Cloudflare"');
    expect(html).toContain("inkwell:theme");
    expect(html).toContain("--paper:var(--fg)");
    expect(html).toContain('<g fill="currentColor">');
    // .dark takes precedence if both classes are ever present.
    expect(html.indexOf(".light{")).toBeLessThan(html.indexOf(".dark{"));
  });

  it("keeps the server-rendered landing outside React's root until App swaps it in one commit", () => {
    const ssr = renderPublicProfileHtml({
      profile: {
        username: "satryaputra",
        githubId: "9302",
        avatarUrl: "https://avatars.githubusercontent.test/u/9302",
        canonicalPath: "/",
        items: [],
      },
      origin: "https://notable.example",
      view: "grid",
    });
    const boot = injectSpaBoot(ssr, '<script type="module" src="/src/main.tsx"></script>');
    expect(boot).toMatch(/<div id="ssr-landing">/);
    expect(boot).toMatch(/<div id="root"><\/div>/);
    expect(boot.match(/Your engineering tools,/g)).toHaveLength(1);
    expect(boot.indexOf('id="ssr-landing"')).toBeLessThan(boot.indexOf('id="root"'));
  });
});
