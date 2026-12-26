import { describe, expect, it } from "vitest";
import {
  renderMarkdownToHtml,
  rewriteMarkdownAttachmentUrls,
  rewriteNoteAttachmentUrl,
} from "./hosted-note-html";

describe("hosted Note HTML", () => {
  it("renders code, images and mermaid fences without injecting raw HTML", () => {
    const html = renderMarkdownToHtml(
      "# Title\n\n<script>alert(1)</script>\n\n```ts\nconst n = 1;\n```\n\n```mermaid\ngraph TD; A-->B;\n```\n\n![dot](/api/files/note-1/attachments/att-1)",
      {
        imageUrl: (src) =>
          rewriteNoteAttachmentUrl(
            "note-1",
            "/api/public/alice-notes/notes/title/attachments",
            src,
          ),
      },
    );
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain('class="language-ts"');
    expect(html).toContain('data-diagram="mermaid"');
    expect(html).toContain("/api/public/alice-notes/notes/title/attachments/att-1");
  });

  it("rewrites owner attachment URLs in Markdown source for the public reader", () => {
    expect(
      rewriteMarkdownAttachmentUrls(
        "![dot](/api/files/note-1/attachments/att-1)",
        "note-1",
        "/api/public/alice-notes/notes/title/attachments",
      ),
    ).toBe("![dot](/api/public/alice-notes/notes/title/attachments/att-1)");
  });
});
