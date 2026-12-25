/** True when `xml` is a draw.io document whose root is `mxfile` or
 *  `mxGraphModel`, after skipping a BOM, XML declaration, comments and
 *  a doctype. A nested `<mxfile>` substring is not enough. */
export function isDrawioDocument(xml: string): boolean {
  let rest = xml.replace(/^\uFEFF/, "");
  for (;;) {
    rest = rest.trimStart();
    if (rest.startsWith("<?")) {
      const end = rest.indexOf("?>");
      if (end === -1) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    if (rest.startsWith("<!--")) {
      const end = rest.indexOf("-->");
      if (end === -1) return false;
      rest = rest.slice(end + 3);
      continue;
    }
    if (/^<!DOCTYPE\b/i.test(rest)) {
      const end = rest.indexOf(">");
      if (end === -1) return false;
      rest = rest.slice(end + 1);
      continue;
    }
    break;
  }
  return /^<mxfile(?:\s|>|\/)/.test(rest) || /^<mxGraphModel(?:\s|>|\/)/.test(rest);
}
