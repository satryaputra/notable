import { describe, expect, it } from "vitest";
import { imageOnlyPreview, markdownToThumbSvg } from "./thumb";

describe("markdownToThumbSvg", () => {
  it("extracts headings and prose while ignoring Mermaid", () => {
    const svg = markdownToThumbSvg(
      "# Architecture\n\nIntro text\n\n```mermaid\ngraph TD; A-->B\n```\n\n- First item",
    );
    expect(svg).toContain("Architecture");
    expect(svg).toContain("Intro text");
    expect(svg).toContain("•  First item");
    expect(svg).not.toContain("graph TD");
  });

  it("escapes user content before inserting it into SVG", () => {
    const svg = markdownToThumbSvg("# <script>& bad");
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("&amp; bad");
  });

  it("returns null for empty, <br />-only, or formula-only documents", () => {
    expect(markdownToThumbSvg("  \n")).toBeNull();
    expect(markdownToThumbSvg("<br />\n\n![](/api/files/n1/attachments/a1)")).toBeNull();
    expect(markdownToThumbSvg("$$\nx^2\n$$")).toBeNull();
  });
});

describe("imageOnlyPreview", () => {
  it("returns the first image URL when the note has no real text", () => {
    expect(
      imageOnlyPreview(
        "#\n\n<br />\n\n![diagram](/api/files/note1/attachments/att1)\n\n![second](/api/files/note1/attachments/att2)",
      ),
    ).toBe("/api/files/note1/attachments/att1");
    expect(imageOnlyPreview("![photo](/api/files/file1/raw)")).toBe("/api/files/file1/raw");
    expect(imageOnlyPreview("![ref][img]\n\n[img]: https://example.com/a.png")).toBe(
      "https://example.com/a.png",
    );
  });

  it("returns null when the note contains real text or disallowed URLs", () => {
    expect(imageOnlyPreview("# Title\n\n![](/api/files/note1/attachments/att1)")).toBeNull();
    expect(imageOnlyPreview("Caption text\n\n![](/api/files/note1/attachments/att1)")).toBeNull();
    expect(imageOnlyPreview("![](/api/me)")).toBeNull();
    expect(imageOnlyPreview("![](javascript:alert(1))")).toBeNull();
  });
});
