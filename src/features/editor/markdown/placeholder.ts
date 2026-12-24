// Contextual placeholders for the Milkdown / ProseMirror surface.
//
// Rendered as a node decoration, never as document content, so the hint can
// never be serialized to Markdown or copied with the note. The long welcome
// hint is reserved for a completely blank document (even after blur); every
// other empty block only shows its short contextual hint while focused.

import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { type EditorState, Plugin, PluginKey } from "@milkdown/kit/prose/state";
import { Decoration, DecorationSet } from "@milkdown/kit/prose/view";

export const BLANK_DOCUMENT_PLACEHOLDER = "Write something, or press / for commands…";

export type PlaceholderKind = "document" | "paragraph" | "heading" | "quote" | "list" | "task";

export interface PlaceholderDecoration {
  from: number;
  to: number;
  text: string;
  kind: PlaceholderKind;
}

export interface PlaceholderOptions {
  focused: boolean;
  readOnly: boolean;
}

export const placeholderPluginKey = new PluginKey<boolean>("INKWELL_PLACEHOLDER");

export function isBlankDocument(doc: ProseNode): boolean {
  const only = doc.firstChild;
  return doc.childCount === 1 && only?.type.name === "paragraph" && only.content.size === 0;
}

/**
 * Resolve the single placeholder decoration for the current editor state, or
 * `null` when the hint should be hidden.
 */
export function findPlaceholder(
  state: EditorState,
  { focused, readOnly }: PlaceholderOptions,
): PlaceholderDecoration | null {
  if (readOnly) return null;
  const { doc, selection } = state;
  if (!selection.empty) return null;

  if (isBlankDocument(doc)) {
    const paragraph = doc.firstChild;
    if (!paragraph) return null;
    return {
      from: 0,
      to: paragraph.nodeSize,
      text: BLANK_DOCUMENT_PLACEHOLDER,
      kind: "document",
    };
  }

  if (!focused) return null;

  const $pos = selection.$from;
  const node = $pos.parent;
  if (node.content.size > 0) return null;

  // Tables and code blocks have their own surfaces; don't paint over them.
  for (let depth = $pos.depth - 1; depth >= 0; depth--) {
    if ($pos.node(depth).type.name === "table") return null;
  }

  if (node.type.name === "heading") {
    const level = Number(node.attrs.level);
    if (level >= 1 && level <= 6) {
      return {
        from: $pos.before(),
        to: $pos.before() + node.nodeSize,
        text: `Heading ${level}`,
        kind: "heading",
      };
    }
    return null;
  }

  if (node.type.name !== "paragraph") return null;

  let kind: PlaceholderKind = "paragraph";
  let text = "Type / for commands";
  for (let depth = $pos.depth - 1; depth >= 0; depth--) {
    const ancestor = $pos.node(depth);
    const name = ancestor.type.name;
    if (name === "list_item") {
      if (ancestor.attrs.checked != null) {
        kind = "task";
        text = "To-do";
      } else {
        kind = "list";
        text = "List";
      }
      break;
    }
    if (name === "blockquote") {
      kind = "quote";
      text = "Quote";
      break;
    }
  }

  const before = $pos.before();
  return { from: before, to: before + node.nodeSize, text, kind };
}

export function createPlaceholderPlugin(isReadOnly: () => boolean): Plugin {
  return new Plugin({
    key: placeholderPluginKey,
    state: {
      init: () => false,
      apply(tr, focused) {
        const meta = tr.getMeta(placeholderPluginKey);
        return typeof meta === "boolean" ? meta : focused;
      },
    },
    props: {
      decorations(state) {
        const focused = placeholderPluginKey.getState(state) === true;
        const placeholder = findPlaceholder(state, { focused, readOnly: isReadOnly() });
        if (!placeholder) return null;
        const decoration = Decoration.node(placeholder.from, placeholder.to, {
          class: "inkwell-placeholder",
          "data-placeholder": placeholder.text,
        });
        return DecorationSet.create(state.doc, [decoration]);
      },
      handleDOMEvents: {
        focus(view) {
          if (!placeholderPluginKey.getState(view.state)) {
            view.dispatch(view.state.tr.setMeta(placeholderPluginKey, true));
          }
          return false;
        },
        blur(view) {
          if (placeholderPluginKey.getState(view.state)) {
            view.dispatch(view.state.tr.setMeta(placeholderPluginKey, false));
          }
          return false;
        },
      },
    },
  });
}
