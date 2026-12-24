// @vitest-environment jsdom
import {
  defaultValueCtx,
  Editor,
  editorViewCtx,
  prosePluginsCtx,
  rootCtx,
} from "@milkdown/kit/core";
import { commonmark } from "@milkdown/kit/preset/commonmark";
import { gfm } from "@milkdown/kit/preset/gfm";
import type { Node as ProseNode, Schema } from "@milkdown/kit/prose/model";
import { EditorState, TextSelection } from "@milkdown/kit/prose/state";
import { getMarkdown } from "@milkdown/kit/utils";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  BLANK_DOCUMENT_PLACEHOLDER,
  createPlaceholderPlugin,
  findPlaceholder,
  placeholderPluginKey,
} from "./placeholder";

let schema: Schema;
const mounted: Array<{ editor: Editor; root: HTMLElement }> = [];

async function mountEditor(markdown = "", isReadOnly: () => boolean = () => false) {
  const root = document.createElement("div");
  document.body.appendChild(root);
  const editor = await Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, root);
      ctx.set(defaultValueCtx, markdown);
      ctx.update(prosePluginsCtx, (plugins) => [...plugins, createPlaceholderPlugin(isReadOnly)]);
    })
    .use(commonmark)
    .use(gfm)
    .create();
  mounted.push({ editor, root });
  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  return { editor, root, view };
}

function paragraph(text = "") {
  return schema.nodes.paragraph.create(null, text ? schema.text(text) : undefined);
}

function stateAt(doc: ProseNode, pos: number): EditorState {
  return EditorState.create({ doc, selection: TextSelection.create(doc, pos) });
}

function firstEmptyTextblockPos(doc: ProseNode): number {
  let found = -1;
  doc.descendants((node, pos) => {
    if (found !== -1) return false;
    if (
      (node.type.name === "paragraph" || node.type.name === "heading") &&
      node.content.size === 0
    ) {
      found = pos + 1;
      return false;
    }
    return true;
  });
  if (found === -1) throw new Error("No empty textblock in test document");
  return found;
}

function documentWith(doc: ProseNode) {
  return stateAt(doc, firstEmptyTextblockPos(doc));
}

beforeAll(async () => {
  const { editor, root, view } = await mountEditor("");
  schema = view.state.schema;
  await editor.destroy();
  root.remove();
  mounted.length = 0;
});

afterEach(async () => {
  for (const { editor, root } of mounted) {
    await editor.destroy();
    root.remove();
  }
  mounted.length = 0;
});

describe("findPlaceholder", () => {
  it("keeps the long welcome hint on a completely blank document even when unfocused", () => {
    const doc = schema.nodes.doc.create(null, [paragraph()]);
    const state = stateAt(doc, 1);
    expect(findPlaceholder(state, { focused: false, readOnly: false })).toEqual({
      from: 0,
      to: 2,
      text: BLANK_DOCUMENT_PLACEHOLDER,
      kind: "document",
    });
    expect(findPlaceholder(state, { focused: true, readOnly: false })?.text).toBe(
      BLANK_DOCUMENT_PLACEHOLDER,
    );
  });

  it("hides all placeholders when read-only", () => {
    const blank = stateAt(schema.nodes.doc.create(null, [paragraph()]), 1);
    expect(findPlaceholder(blank, { focused: true, readOnly: true })).toBeNull();

    const withEmpty = documentWith(
      schema.nodes.doc.create(null, [paragraph("Existing"), paragraph()]),
    );
    expect(findPlaceholder(withEmpty, { focused: true, readOnly: true })).toBeNull();
  });

  it("only shows contextual placeholders on the focused active empty block", () => {
    const state = documentWith(schema.nodes.doc.create(null, [paragraph("Existing"), paragraph()]));
    expect(findPlaceholder(state, { focused: true, readOnly: false })).toMatchObject({
      text: "Type / for commands",
      kind: "paragraph",
    });
    expect(findPlaceholder(state, { focused: false, readOnly: false })).toBeNull();
  });

  it("labels headings 1–6", () => {
    for (let level = 1; level <= 6; level++) {
      const heading = schema.nodes.heading.create({ level });
      const state = documentWith(schema.nodes.doc.create(null, [heading]));
      expect(findPlaceholder(state, { focused: true, readOnly: false })).toEqual({
        from: 0,
        to: heading.nodeSize,
        text: `Heading ${level}`,
        kind: "heading",
      });
      expect(findPlaceholder(state, { focused: false, readOnly: false })).toBeNull();
    }
  });

  it("labels quotes, lists, and tasks", () => {
    const quote = schema.nodes.blockquote.create(null, [paragraph()]);
    const quoteState = documentWith(schema.nodes.doc.create(null, [quote]));
    expect(findPlaceholder(quoteState, { focused: true, readOnly: false })).toMatchObject({
      text: "Quote",
      kind: "quote",
    });

    const listItem = schema.nodes.list_item.create({ checked: null }, [paragraph()]);
    const bullet = schema.nodes.bullet_list.create(null, [listItem]);
    const bulletState = documentWith(schema.nodes.doc.create(null, [bullet]));
    expect(findPlaceholder(bulletState, { focused: true, readOnly: false })).toMatchObject({
      text: "List",
      kind: "list",
    });

    const ordered = schema.nodes.ordered_list.create(null, [listItem]);
    const orderedState = documentWith(schema.nodes.doc.create(null, [ordered]));
    expect(findPlaceholder(orderedState, { focused: true, readOnly: false })).toMatchObject({
      text: "List",
      kind: "list",
    });

    const taskItem = schema.nodes.list_item.create({ checked: false }, [paragraph()]);
    const task = schema.nodes.bullet_list.create(null, [taskItem]);
    const taskState = documentWith(schema.nodes.doc.create(null, [task]));
    expect(findPlaceholder(taskState, { focused: true, readOnly: false })).toMatchObject({
      text: "To-do",
      kind: "task",
    });
  });

  it("does not paint on code blocks", () => {
    const code = schema.nodes.code_block.create();
    const state = stateAt(schema.nodes.doc.create(null, [code]), 1);
    expect(findPlaceholder(state, { focused: true, readOnly: false })).toBeNull();
  });
});

describe("placeholder plugin", () => {
  it("renders a decoration without serializing placeholder text to Markdown", async () => {
    const { editor, view } = await mountEditor("");
    const block = view.dom.querySelector("p.inkwell-placeholder");
    expect(block?.getAttribute("data-placeholder")).toBe(BLANK_DOCUMENT_PLACEHOLDER);
    expect(view.dom.querySelector("p")?.textContent).toBe("");
    const markdown = editor.action(getMarkdown());
    expect(markdown).not.toContain("Write something");
    expect(markdown.trim()).toBe("");
  });

  it("shows the active contextual hint on focus and hides it on blur", async () => {
    const { view } = await mountEditor("Existing");
    const emptyParagraph = view.state.schema.nodes.paragraph.create();
    view.dispatch(view.state.tr.insert(view.state.doc.content.size, emptyParagraph));
    const emptyBlock = view.state.doc.lastChild;
    if (!emptyBlock || emptyBlock.content.size > 0) throw new Error("Missing empty paragraph");
    const emptyPos = view.state.doc.content.size - emptyBlock.nodeSize + 1;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, emptyPos)));
    expect(view.dom.querySelector(".inkwell-placeholder")).toBeNull();

    view.dom.dispatchEvent(new FocusEvent("focus"));
    expect(view.dom.querySelector(".inkwell-placeholder")?.getAttribute("data-placeholder")).toBe(
      "Type / for commands",
    );

    view.dom.dispatchEvent(new FocusEvent("blur"));
    expect(view.dom.querySelector(".inkwell-placeholder")).toBeNull();
  });

  it("hides the decoration when the editor becomes read-only", async () => {
    let readOnly = false;
    const { view } = await mountEditor("", () => readOnly);
    expect(view.dom.querySelector(".inkwell-placeholder")).not.toBeNull();

    readOnly = true;
    view.setProps({ editable: () => false });
    expect(view.dom.querySelector(".inkwell-placeholder")).toBeNull();

    readOnly = false;
    view.setProps({ editable: () => true });
    expect(view.dom.querySelector(".inkwell-placeholder")).not.toBeNull();
  });

  it("tracks focus in plugin state", async () => {
    const { view } = await mountEditor("");
    expect(placeholderPluginKey.getState(view.state)).toBe(false);
    view.dispatch(view.state.tr.setMeta(placeholderPluginKey, true));
    expect(placeholderPluginKey.getState(view.state)).toBe(true);
  });
});
