// Shared draw.io XML document check (client upload + Worker import/save).
//
// A draw.io file must be a well-formed XML document whose root is `mxfile` or
// `mxGraphModel`, after an optional BOM, XML declaration, comments and doctype.
// `<diagram>` text may be inline XML or draw.io's compressed base64 payload,
// so only the XML container is checked here. A nested `<mxfile>` substring or
// a truncated/unbalanced tag is not enough.

const ROOTS = new Set(["mxfile", "mxGraphModel"]);
const MAX_DEPTH = 256;

const NAME = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
const ATTR_NAME = /[^\s=/<>]+/y;
const DOCTYPE = /^<!DOCTYPE(?:\s|\[|>)/i;

interface StartTag {
  name: string;
  selfClosing: boolean;
  next: number;
}

function matchAt(xml: string, pattern: RegExp, index: number): string | null {
  pattern.lastIndex = index;
  return pattern.exec(xml)?.[0] ?? null;
}

function readStartTag(xml: string, index: number): StartTag | null {
  const name = matchAt(xml, NAME, index + 1);
  if (!name) return null;
  let at = index + 1 + name.length;
  const selfClosing = false;

  for (;;) {
    while (at < xml.length && /\s/.test(xml[at] ?? "")) at++;
    if (at >= xml.length) return null;
    if (xml[at] === ">") return { name, selfClosing, next: at + 1 };
    if (xml.startsWith("/>", at)) return { name, selfClosing: true, next: at + 2 };

    const attr = matchAt(xml, ATTR_NAME, at);
    if (!attr) return null;
    at += attr.length;
    while (at < xml.length && /\s/.test(xml[at] ?? "")) at++;
    if (xml[at] !== "=") return null;
    at++;
    while (at < xml.length && /\s/.test(xml[at] ?? "")) at++;
    const quote = xml[at];
    if (quote !== '"' && quote !== "'") return null;
    const valueEnd = xml.indexOf(quote, at + 1);
    if (valueEnd === -1 || xml.slice(at + 1, valueEnd).includes("<")) return null;
    at = valueEnd + 1;
  }
}

function readEndTag(xml: string, index: number): { name: string; next: number } | null {
  const name = matchAt(xml, NAME, index);
  if (!name) return null;
  let at = index + name.length;
  while (at < xml.length && /\s/.test(xml[at] ?? "")) at++;
  if (xml[at] !== ">") return null;
  return { name, next: at + 1 };
}

/** Skip a `<!DOCTYPE ...>` body, honoring quotes and `[...]` internal subsets. */
function skipDoctype(xml: string, index: number): number {
  let quote = "";
  let inSubset = false;
  for (let at = index; at < xml.length; at++) {
    const ch = xml[at];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "[") {
      inSubset = true;
    } else if (ch === "]") {
      inSubset = false;
    } else if (ch === ">" && !inSubset) {
      return at + 1;
    }
  }
  return -1;
}

function isPlainText(text: string): boolean {
  return !text.includes("]]>") && !text.includes("\0");
}

export function isDrawioDocument(xml: string): boolean {
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  const stack: string[] = [];
  let root: string | null = null;
  let rootClosed = false;
  let at = 0;

  while (at < source.length) {
    const lt = source.indexOf("<", at);
    if (lt === -1) {
      const tail = source.slice(at);
      if (rootClosed) return !tail.trim();
      // Text running to EOF with open elements means truncated XML.
      return false;
    }
    if (lt > at) {
      const text = source.slice(at, lt);
      if (!isPlainText(text)) return false;
      if (rootClosed && text.trim()) return false;
      at = lt;
    }

    if (source.startsWith("<!--", at)) {
      const end = source.indexOf("-->", at + 4);
      if (end === -1) return false;
      at = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", at)) {
      if (stack.length === 0) return false;
      const end = source.indexOf("]]>", at + 9);
      if (end === -1) return false;
      at = end + 3;
      continue;
    }
    if (source.startsWith("<?", at)) {
      const end = source.indexOf("?>", at + 2);
      if (end === -1) return false;
      at = end + 2;
      continue;
    }
    if (source.startsWith("<!", at)) {
      if (root !== null || !DOCTYPE.test(source.slice(at, at + 10))) return false;
      at = skipDoctype(source, at + 2);
      if (at === -1) return false;
      continue;
    }
    if (source.startsWith("</", at)) {
      const end = readEndTag(source, at + 2);
      if (!end || stack.pop() !== end.name) return false;
      if (stack.length === 0) rootClosed = true;
      at = end.next;
      continue;
    }

    if (rootClosed) return false;
    const tag = readStartTag(source, at);
    if (!tag) return false;
    if (root === null) {
      if (!ROOTS.has(tag.name)) return false;
      root = tag.name;
    }
    if (!tag.selfClosing) {
      if (stack.length >= MAX_DEPTH) return false;
      stack.push(tag.name);
    } else if (stack.length === 0) {
      rootClosed = true;
    }
    at = tag.next;
  }

  return root !== null && rootClosed && stack.length === 0;
}
