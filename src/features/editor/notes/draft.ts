// A tab can disappear before a pending PUT returns. Only the owner editor
// opts in. Never persist share tokens or a visitor's copy of a note.
interface Draft {
  source: string;
  version: number;
}

export function noteDraft(fileId?: string) {
  const key = `notable.note.draft.${fileId}`;
  function read(): Draft | null {
    if (!fileId) return null;
    try {
      const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
      if (typeof value?.source === "string" && Number.isSafeInteger(value.version)) return value;
    } catch {
      // Storage may be unavailable or contain an old format.
    }
    return null;
  }

  function write(draft: Draft | null) {
    if (!fileId) return;
    try {
      if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
      else sessionStorage.removeItem(key);
    } catch {
      // Quota and privacy settings must never block the normal save path.
    }
  }

  return {
    read,
    write,
    acknowledge(source: string) {
      // A late response from a previous mount cannot clear a newer draft.
      if (read()?.source === source) write(null);
    },
  };
}
