// Shared draw.io XML document check (client upload + Worker import/save).
//
// A draw.io file must be a well-formed XML document whose root is `mxfile` or
// `mxGraphModel`, after an optional BOM, XML declaration, comments, processing
// instructions and doctype. `<diagram>` text may be inline XML or draw.io's
// compressed base64 payload, so only the XML container is checked here.

const ROOTS = new Set(["mxfile", "mxGraphModel"]);
const MAX_DEPTH = 256;

const NAME = /[A-Za-z_:][A-Za-z0-9_.:-]*/y;
const XML_DECL =
  /^<\?xml\s+version\s*=\s*(['"])1\.[0-9]+\1(?:\s+encoding\s*=\s*(['"])[A-Za-z][A-Za-z0-9._-]*\2)?(?:\s+standalone\s*=\s*(['"])(?:yes|no)\3)?\s*\?>$/;
const PREDEFINED_ENTITIES = new Set(["amp", "lt", "gt", "quot", "apos"]);

interface StartTag {
  name: string;
  selfClosing: boolean;
  next: number;
}

function matchAt(xml: string, pattern: RegExp, index: number): string | null {
  pattern.lastIndex = index;
  return pattern.exec(xml)?.[0] ?? null;
}

function skipSpace(xml: string, index: number): number {
  let at = index;
  while (at < xml.length && /\s/.test(xml[at] ?? "")) at++;
  return at;
}

function isXmlCodePoint(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0xfffd) ||
    (code >= 0x10000 && code <= 0x10ffff)
  );
}

function hasInvalidXmlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
      continue;
    }
    if (!isXmlCodePoint(code)) return true;
  }
  return false;
}

/** XML only defines five named entities plus numeric character references. */
function hasValidReferences(text: string): boolean {
  let at = text.indexOf("&");
  while (at !== -1) {
    const end = text.indexOf(";", at + 1);
    if (end === -1 || end - at > 32) return false;
    const ref = text.slice(at + 1, end);
    if (ref.startsWith("#")) {
      const hex = ref[1] === "x";
      const digits = hex ? ref.slice(2) : ref.slice(1);
      if (!digits || !(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return false;
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (!Number.isSafeInteger(code) || !isXmlCodePoint(code)) return false;
    } else if (!PREDEFINED_ENTITIES.has(ref)) {
      return false;
    }
    at = text.indexOf("&", end + 1);
  }
  return true;
}

function isValidText(text: string): boolean {
  return hasValidReferences(text) && !hasInvalidXmlChar(text) && !text.includes("]]>");
}

function readStartTag(xml: string, index: number): StartTag | null {
  const name = matchAt(xml, NAME, index + 1);
  if (!name) return null;
  let at = index + 1 + name.length;
  const attributes = new Set<string>();

  for (;;) {
    const wsStart = at;
    at = skipSpace(xml, at);
    if (at >= xml.length) return null;
    if (xml[at] === ">") return { name, selfClosing: false, next: at + 1 };
    if (xml.startsWith("/>", at)) return { name, selfClosing: true, next: at + 2 };
    // XML requires whitespace between attributes.
    if (at === wsStart) return null;

    const attr = matchAt(xml, NAME, at);
    if (!attr || attributes.has(attr)) return null;
    attributes.add(attr);
    at += attr.length;
    at = skipSpace(xml, at);
    if (xml[at] !== "=") return null;
    at = skipSpace(xml, at + 1);
    const quote = xml[at];
    if (quote !== '"' && quote !== "'") return null;
    const valueEnd = xml.indexOf(quote, at + 1);
    if (valueEnd === -1) return null;
    const value = xml.slice(at + 1, valueEnd);
    if (value.includes("<") || !isValidText(value)) return null;
    at = valueEnd + 1;
  }
}

function readEndTag(xml: string, index: number): { name: string; next: number } | null {
  const name = matchAt(xml, NAME, index);
  if (!name) return null;
  const at = skipSpace(xml, index + name.length);
  if (xml[at] !== ">") return null;
  return { name, next: at + 1 };
}

function skipComment(xml: string, index: number): number {
  const end = xml.indexOf("-->", index + 4);
  if (end === -1) return -1;
  const body = xml.slice(index + 4, end);
  // `--` is forbidden inside XML comments (also covers `--->` endings).
  if (body.includes("--") || body.endsWith("-") || hasInvalidXmlChar(body)) return -1;
  return end + 3;
}

function skipPI(xml: string, index: number): number {
  const target = matchAt(xml, NAME, index + 2);
  if (!target || /^xml$/i.test(target)) return -1;
  const at = index + 2 + target.length;
  if (at < xml.length && !/\s/.test(xml[at] ?? "") && !xml.startsWith("?>", at)) return -1;
  const end = xml.indexOf("?>", at);
  if (end === -1) return -1;
  if (hasInvalidXmlChar(xml.slice(at, end))) return -1;
  return end + 2;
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
      return hasInvalidXmlChar(xml.slice(index, at)) ? -1 : at + 1;
    }
  }
  return -1;
}

export function isDrawioDocument(xml: string): boolean {
  const source = xml.charCodeAt(0) === 0xfeff ? xml.slice(1) : xml;
  let at = 0;

  // An XML declaration, if present, must be the very first thing in the file.
  if (source.startsWith("<?xml", at) && /\s/.test(source[at + 5] ?? "")) {
    const end = source.indexOf("?>", at + 5);
    if (end === -1 || !XML_DECL.test(source.slice(at, end + 2))) return false;
    at = end + 2;
  }

  // Prolog misc: whitespace, comments, PIs and at most one doctype.
  let sawDoctype = false;
  for (;;) {
    at = skipSpace(source, at);
    if (source.startsWith("<!--", at)) {
      at = skipComment(source, at);
      if (at === -1) return false;
      continue;
    }
    if (source.startsWith("<?", at)) {
      at = skipPI(source, at);
      if (at === -1) return false;
      continue;
    }
    if (source.startsWith("<!", at)) {
      if (
        sawDoctype ||
        !source.startsWith("<!DOCTYPE", at) ||
        !/\s/.test(source[at + 9] ?? "") ||
        !matchAt(source, NAME, skipSpace(source, at + 9))
      ) {
        return false;
      }
      at = skipDoctype(source, at + 2);
      if (at === -1) return false;
      sawDoctype = true;
      continue;
    }
    break;
  }

  const stack: string[] = [];
  let root: string | null = null;
  let rootClosed = false;

  while (at < source.length) {
    if (rootClosed) {
      // Epilog may contain only whitespace, comments and PIs.
      at = skipSpace(source, at);
      if (at === source.length) break;
      if (source.startsWith("<!--", at)) {
        at = skipComment(source, at);
        if (at === -1) return false;
        continue;
      }
      if (source.startsWith("<?", at)) {
        at = skipPI(source, at);
        if (at === -1) return false;
        continue;
      }
      return false;
    }

    if (source[at] !== "<") {
      const lt = source.indexOf("<", at);
      const text = source.slice(at, lt === -1 ? source.length : lt);
      if (!root || !isValidText(text)) return false;
      at = lt === -1 ? source.length : lt;
      continue;
    }

    if (source.startsWith("<!--", at)) {
      at = skipComment(source, at);
      if (at === -1) return false;
      continue;
    }
    if (source.startsWith("<![CDATA[", at)) {
      if (stack.length === 0) return false;
      const end = source.indexOf("]]>", at + 9);
      if (end === -1 || hasInvalidXmlChar(source.slice(at + 9, end))) return false;
      at = end + 3;
      continue;
    }
    if (source.startsWith("<?", at)) {
      at = skipPI(source, at);
      if (at === -1) return false;
      continue;
    }
    if (source.startsWith("<!", at)) return false;
    if (source.startsWith("</", at)) {
      if (stack.length === 0) return false;
      const end = readEndTag(source, at + 2);
      if (!end || stack.pop() !== end.name) return false;
      if (stack.length === 0) rootClosed = true;
      at = end.next;
      continue;
    }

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
