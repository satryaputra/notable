/** Hosted-member Markdown import checks. Empty notes created in the
 *  editor stay allowed; imported files must be UTF-8 text and must not
 *  be an HTML site document. */
export function validateImportedMarkdownBytes(bytes: Uint8Array): string | null {
  if (bytes.byteLength === 0) return "empty body";
  if (bytes.includes(0)) return "Markdown import must be text";
  const text = new TextDecoder("utf-8").decode(bytes);
  if (text.includes("\uFFFD")) return "Markdown import must be UTF-8 text";
  const trimmed = text.trimStart().toLowerCase();
  if (trimmed.startsWith("<!doctype html") || trimmed.startsWith("<html")) {
    return "HTML sites are not a supported Markdown import";
  }
  return null;
}
