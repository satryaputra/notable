import { describe, expect, it } from "vitest";
import {
  injectSpaBoot,
  renderGuestShellHtml,
  renderPublicProfileHtml,
} from "./hosted-profile-html";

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

  it("boots only escaped public fields for React on the root and aligns the SSR breakpoint", () => {
    const html = renderPublicProfileHtml({
      profile: {
        username: "satryaputra",
        githubId: "9302",
        avatarUrl: "https://avatars.githubusercontent.test/u/9302",
        canonicalPath: "/satryaputra",
        items: [
          {
            type: "file",
            id: "private-id",
            name: "</script><img src=x onerror=alert(1)>",
            slug: "safe-note",
            kind: "notes",
            sizeBytes: 120,
            itemCount: null,
            updatedAt: 1000,
            hasThumb: true,
            thumbUpdatedAt: 42,
          },
        ],
      },
      origin: "https://notable.example",
      view: "grid",
      isRoot: true,
    });
    const match = /<script type="application\/json" id="ssr-profile">([\s\S]*?)<\/script>/.exec(
      html,
    );
    expect(match?.[1]).toBeDefined();
    expect(match?.[1]).toContain("\\u003c/script\\u003e");
    expect(match?.[1]).not.toContain('"id":');
    expect(match?.[1]).not.toContain("githubId");
    expect(match?.[1]).not.toContain("hasThumb");
    expect(match?.[1]).not.toContain("thumbUpdatedAt");
    expect(html).toContain("@media (max-width:767px){");
    expect(html).toContain("header.top{height:64px}");
    expect(html).toContain("@media (min-width:1024px){");
    expect(html).toContain(".banner{flex-direction:row;height:286px}");
    expect(html).toContain(".banner p{font-size:16px;line-height:25px}");
    expect(html).toContain(
      ".diagram{width:492px;border-left:1px solid var(--border);border-top:0;padding:24px}",
    );
    expect(html).toContain(".banner p br{display:none}");
    expect(html).toContain("@media (min-width:640px){");
    expect(html).toContain(".btn{height:36px}");
    expect(html).toContain(".banner p br{display:inline}");
    expect(html).toContain("together.<br/> Use Notable");
    expect(html).toMatch(/\.btn\{[^}]*height:40px/);
    expect(html).toContain("main.wrap{padding-top:14px}");
    // Same /username canonicalPath as the root: only the root gets the bootstrap.
    const named = renderPublicProfileHtml({
      profile: {
        username: "satryaputra",
        githubId: "9302",
        avatarUrl: "https://avatars.githubusercontent.test/u/9302",
        canonicalPath: "/satryaputra",
        items: [],
      },
      origin: "https://notable.example",
      view: "grid",
    });
    expect(html).toContain('rel="canonical" href="https://notable.example/satryaputra"');
    expect(named).toContain('rel="canonical" href="https://notable.example/satryaputra"');
    expect(named).not.toContain('id="ssr-profile"');
  });

  it("applies the dark paper surface only to preview images, keeping fallback art on the dark surface", () => {
    const html = renderPublicProfileHtml({
      profile: {
        username: "satryaputra",
        githubId: "9302",
        avatarUrl: "https://avatars.githubusercontent.test/u/9302",
        canonicalPath: "/satryaputra",
        items: [
          {
            type: "file",
            id: "with-thumb",
            name: "Sketch",
            slug: "sketch",
            kind: "excalidraw",
            sizeBytes: 100,
            itemCount: null,
            updatedAt: 1000,
            hasThumb: true,
            thumbUpdatedAt: 1,
          },
          {
            type: "file",
            id: "no-thumb",
            name: "Empty board",
            slug: "empty-board",
            kind: "notes",
            sizeBytes: 0,
            itemCount: null,
            updatedAt: 1000,
            hasThumb: false,
            thumbUpdatedAt: 0,
          },
        ],
      },
      origin: "https://notable.example",
      view: "grid",
    });
    expect(html).toMatch(/\.preview\{[^}]*background:var\(--sidebar\)/);
    expect(html).toContain(".preview.preview-paper{background:var(--paper)}");
    expect(html).toMatch(
      /<div class="preview preview-paper"><img alt="" src="\/api\/public\/satryaputra\/thumbs\/with-thumb\?v=1"\/>/,
    );
    expect(html).toContain(
      '<div class="preview"><span class="type-icon notes art-lg"></span></div>',
    );
  });

  it("serves a stable guest shell with hero, SEO links and accessible placeholder", () => {
    const html = renderGuestShellHtml({
      origin: "https://notable.example",
      view: "list",
    });
    expect(html).toContain("Your engineering tools,");
    expect(html).toContain("Try free");
    expect(html).toContain("Self hosted");
    expect(html).toContain('rel="canonical" href="https://notable.example/"');
    expect(html).toContain('property="og:title"');
    expect(html).toContain('aria-label="Cloudflare"');
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading public files");
    expect(html).toContain('aria-label="Grid view"');
    expect(html).toContain("/?view=list");
    expect(html).not.toContain("This page is unavailable");
  });
});
