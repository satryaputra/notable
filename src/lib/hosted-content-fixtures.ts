// Real valid and invalid content fixtures for hosted member validation tests.
//
// The image blobs are encoded 1×1 / 2×2 pixels (decodable by browsers), and the
// truncated variants are byte prefixes of those real files. The draw.io XML
// includes both the plain `<mxGraphModel>` form and draw.io's compressed
// `<diagram>` form (base64 of raw-deflated graph XML). Shared by the client
// upload tests, Worker policy tests and the T07 HTTP suite.

export const PNG = bytes(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
);
export const PNG_WITH_TEXT = bytes(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAABZ0RVh0Q29tbWVudABIb3N0ZWQgZml4dHVyZT4odEoAAAAASUVORK5CYII=",
);
export const JPEG = bytes(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==",
);
export const JPEG_WITH_ICC = bytes(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/4gHYSUNDX1BST0ZJTEUAAQEAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADb/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAACP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AKWAChev/9k=",
);
export const WEBP = bytes("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA");
export const WEBP_EXTENDED = bytes(
  "UklGRh4CAABXRUJQVlA4WAoAAAAgAAAAAQAAAQAASUNDUMgBAAAAAAHIAAAAAAQwAABtbnRyUkdCIFhZWiAH4AABAAEAAAAAAABhY3NwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAA9tYAAQAAAADTLQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAlkZXNjAAAA8AAAACRyWFlaAAABFAAAABRnWFlaAAABKAAAABRiWFlaAAABPAAAABR3dHB0AAABUAAAABRyVFJDAAABZAAAAChnVFJDAAABZAAAAChiVFJDAAABZAAAAChjcHJ0AAABjAAAADxtbHVjAAAAAAAAAAEAAAAMZW5VUwAAAAgAAAAcAHMAUgBHAEJYWVogAAAAAAAAb6IAADj1AAADkFhZWiAAAAAAAABimQAAt4UAABjaWFlaIAAAAAAAACSgAAAPhAAAts9YWVogAAAAAAAA9tYAAQAAAADTLXBhcmEAAAAAAAQAAAACZmYAAPKnAAANWQAAE9AAAApbAAAAAAAAAABtbHVjAAAAAAAAAAEAAAAMZW5VUwAAACAAAAAcAEcAbwBvAGcAbABlACAASQBuAGMALgAgADIAMAAxADZWUDggMAAAABACAJ0BKgIAAgABQCYloAJ0ugH4AfgAA8gA/uxJ3/3wJx7q7/ex/9pZCFdf85wAAA==",
);
/** Valid animated WebP: VP8X (animation flag) + ANIM + ANMF with a real VP8 frame. */
export const WEBP_ANIMATED = bytes(
  "UklGRloAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GLgAAAAAAAAAAAAAAAAAAAGQAAAJWUDggFgAAADABAJ0BKgEAAQAOwP4lpAADcAAAAAA=",
);
export const GIF = bytes("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==");

export const TRUNCATED_PNG = PNG.subarray(0, PNG.length - 8); // drops IEND
export const TRUNCATED_PNG_MID_CHUNK = PNG.subarray(0, 40); // cuts IDAT payload
export const TRUNCATED_JPEG = JPEG.subarray(0, JPEG.length - 2); // drops EOI
export const TRUNCATED_JPEG_MID_ENTROPY = JPEG.subarray(0, JPEG.length - 4);
export const TRUNCATED_WEBP = WEBP.subarray(0, WEBP.length - 4); // cuts VP8 payload
export const TRUNCATED_WEBP_EXTENDED = WEBP_EXTENDED.subarray(0, WEBP_EXTENDED.length - 8);

/** A JPEG whose entropy data ends with an embedded FF D9 before the real end,
 *  mimicking a truncated body that happens to contain an EOI marker. */
export const EMBEDDED_EOI_JPEG = Uint8Array.from([
  ...TRUNCATED_JPEG_MID_ENTROPY.subarray(0, TRUNCATED_JPEG_MID_ENTROPY.length - 2),
  0xff,
  0xd9,
  0x00,
  0x11,
  0x22,
]);

/** A WebP whose RIFF header claims more bytes than the file contains. */
export const SHORT_RIFF_WEBP = bytes("UklGRhoAAABXRUJQVlA4TAYAAAAvAAAAAEX/I/of");

/** Structurally complete containers with no actual image payload. */
export const EMPTY_IDAT_PNG = bytes(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAElEQVQ1rwYeAAAAAElFTkSuQmCC",
);
export const EMPTY_SCAN_JPEG = bytes(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8A/9k=",
);
export const VP8_HEADER_ONLY_WEBP = bytes("UklGRhYAAABXRUJQVlA4IAoAAAAwAQCdASoBAAEA");
export const VP8L_HEADER_ONLY_WEBP = bytes("UklGRhIAAABXRUJQVlA4TAUAAAAvAAAAAAA=");
export const EMPTY_ANMF_WEBP = bytes(
  "UklGRkYAAABXRUJQVlA4WAoAAAACAAAAAAAAAAAAQU5JTQYAAAAAAAAAAABBTk1GGgAAAAAAAAAAAAAAAAAAAGQAAAIwAQCdASoBAAEA",
);

export const VALID_IMAGES = [
  ["dot.png", "image/png", PNG],
  ["annotated.png", "image/png", PNG_WITH_TEXT],
  ["dot.jpg", "image/jpeg", JPEG],
  ["profile.jpg", "image/jpeg", JPEG_WITH_ICC],
  ["dot.webp", "image/webp", WEBP],
  ["extended.webp", "image/webp", WEBP_EXTENDED],
  ["animated.webp", "image/webp", WEBP_ANIMATED],
] as const;

export const INVALID_IMAGES = [
  ["stub.png", "image/png", PNG.subarray(0, 8)],
  ["cut-iend.png", "image/png", TRUNCATED_PNG],
  ["cut-chunk.png", "image/png", TRUNCATED_PNG_MID_CHUNK],
  ["empty-idat.png", "image/png", EMPTY_IDAT_PNG],
  ["stub.jpg", "image/jpeg", JPEG.subarray(0, 3)],
  ["cut-eoi.jpg", "image/jpeg", TRUNCATED_JPEG],
  ["cut-entropy.jpg", "image/jpeg", TRUNCATED_JPEG_MID_ENTROPY],
  ["fake-eoi.jpg", "image/jpeg", EMBEDDED_EOI_JPEG],
  ["empty-scan.jpg", "image/jpeg", EMPTY_SCAN_JPEG],
  ["stub.webp", "image/webp", WEBP.subarray(0, 12)],
  ["cut-payload.webp", "image/webp", TRUNCATED_WEBP],
  ["cut-extended.webp", "image/webp", TRUNCATED_WEBP_EXTENDED],
  ["short-riff.webp", "image/webp", SHORT_RIFF_WEBP],
  ["vp8-header-only.webp", "image/webp", VP8_HEADER_ONLY_WEBP],
  ["vp8l-header-only.webp", "image/webp", VP8L_HEADER_ONLY_WEBP],
  ["empty-anmf.webp", "image/webp", EMPTY_ANMF_WEBP],
  ["lie.jpg", "image/jpeg", PNG],
  ["anim.gif", "image/gif", GIF],
] as const;

export const DRAWIO_XML =
  '<mxfile host="Notable" version="1.0"><diagram id="page-1" name="Page-1"><mxGraphModel dx="800" dy="600" grid="0" gridSize="10"><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="Diagram" vertex="1" parent="1"><mxGeometry x="120" y="120" width="240" height="80" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>';

/** Real draw.io "compressed" export: `<diagram>` holds base64-encoded raw
 *  deflate of the `<mxGraphModel>` document rather than inline XML. */
export const DRAWIO_COMPRESSED_XML = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Exported from draw.io -->
<mxfile host="app.diagrams.net" version="21.0.0" type="device"><diagram id="compressed-1" name="Page-1">ZZFBb4QgEIX/ymT+gLhpGxPFyx52Lz156JnIVEhACOCq/fUNYtpueuJ7vDDzXujsdgvCq3cnyYDcODaMIcid41uGKWjJ8YRBfxHHOqtFS4oca4TknEnaFzG6eaYxHSxCcGu5/nRGHuDFRD8wjML8qg8tk+LYvLKi76QnlSfVOYcV2WQIUQnp1ox9F5xLfWe3KxkDJWf1pI/Rgeb037ogPIRZiOPVWR8oRpIgtZiCsAgx7TlacMssSfK6XZVONHgxEl+D8K1K1vC6RXhQSLQ9raoxb7qRs5TCDtm8MIT9PNdS9PLCENRZsmEIInKczkc5bFXS9l1VelZ/v6r/Bg==</diagram></mxfile>`;

export const VALID_DRAWIO_XML_VARIANTS = [
  "\uFEFF<?xml version='1.0' encoding='UTF-8' standalone='yes'?>\n<!-- header -->\n<mxfile host=\"app.diagrams.net\"><diagram id=\"p\">\n  <mxGraphModel><root><mxCell id='0' value='A &amp; B &lt; C &quot;quoted&quot; &#xA;'/></root></mxGraphModel>\n</diagram></mxfile>\n<!-- epilogue -->",
  '<!DOCTYPE mxfile><mxfile host="Notable"><diagram id="p"><![CDATA[<mxCell value="raw < > &"/>]]></diagram></mxfile>',
  '<mxfile host="Notable"><diagram id="p" xml:space="preserve">compressed-base64==</diagram></mxfile>',
] as const;

export const INVALID_DRAWIO_XML = [
  ["empty", ""],
  ["wrong root", "<rss><mxfile></mxfile></rss>"],
  ["nested root", "<note><mxGraphModel/></note>"],
  ["lookalike root", "<mxfileHost></mxfileHost>"],
  ["unclosed root", '<mxfile host="Notable"><diagram id="p"></diagram>'],
  ["unclosed diagram", '<mxfile host="Notable"><diagram id="p"><mxGraphModel/>'],
  ["truncated tag", '<mxfile host="Notable"'],
  ["mismatched close", "<mxfile><diagram></mxfile></diagram>"],
  ["unquoted attribute", "<mxfile host=Notable></mxfile>"],
  ["broken declaration", '<?xml version="1.0"<mxfile></mxfile>'],
  ["multiple roots", "<mxfile></mxfile><mxfile></mxfile>"],
  ["trailing text", "<mxfile></mxfile>truncated"],
  ["trailing comment", "<mxfile></mxfile><!-- unclosed"],
  ["truncated compressed", DRAWIO_COMPRESSED_XML.slice(0, DRAWIO_COMPRESSED_XML.length - 40)],
  ["junk before root", "junk<mxfile/>"],
  ["duplicate attribute", '<mxfile host="Notable" host="Other"><diagram/></mxfile>'],
  ["undefined entity", "<mxfile>&broken</mxfile>"],
  ["undefined attribute entity", '<mxfile host="&broken"/>'],
  ["unclosed entity", "<mxfile>&amp</mxfile>"],
  ["bad numeric entity", "<mxfile>&#x110000;</mxfile>"],
  ["bare ampersand", "<mxfile><diagram>A & B</diagram></mxfile>"],
  ["double hyphen comment", "<mxfile><!-- a -- b --></mxfile>"],
  ["unterminated cdata", "<mxfile><![CDATA[abc</mxfile>"],
  ["cdata outside root", "<![CDATA[abc]]><mxfile/>"],
  ["attributes without space", '<mxfile a="1"b="2"/>'],
  ["doctype after root", "<mxfile/><!DOCTYPE mxfile>"],
  ["prolog text", 'junk<?xml version="1.0"?><mxfile/>'],
  ["misplaced declaration", '<mxfile/><?xml version="1.0"?>'],
] as const;

export const MARKDOWN_VALID = `# Imported note\n\n![dot](data:image/png;base64,${base64(PNG)})\n`;
export const MARKDOWN_HTML = "<!doctype html><html><body>site</body></html>";
export const MARKDOWN_BINARY = Uint8Array.from([0, 1, 2, 3, 4]);

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function bytes(base64Text: string): Uint8Array {
  const binary = atob(base64Text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
