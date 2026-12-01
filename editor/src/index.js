import { Editor, Extension, InputRule, Node as TiptapNode } from "@tiptap/core";
import { NodeSelection, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import Image from "@tiptap/extension-image";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { BlockMath, InlineMath } from "@tiptap/extension-mathematics";
import { shortcuts } from "./shortcuts.js";
import "./style.css";

export { shortcuts };

// Stroke icons in a 24 px box; a few paths follow Lucide (ISC license).
const icon = (paths) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const text = (t, style = "") => `<span class="mn-glyph" style="${style}">${t}</span>`;
const LINES = (x) => `<path d="M${x} 6h11M${x} 12h11M${x} 18h11"/>`;

// [icon, name, command, active state]; null starts a new group.
const TOOLBAR = [
  [text("B", "font-weight:700"), "Bold", (c) => c.toggleBold(), "bold"],
  [text("I", "font-style:italic;font-family:Georgia,serif"), "Italic", (c) => c.toggleItalic(), "italic"],
  [text("S", "text-decoration:line-through"), "Strikethrough", (c) => c.toggleStrike(), "strike"],
  [icon('<path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/>'), "Inline code", (c) => c.toggleCode(), "code"],
  null,
  [text("H1"), "Heading 1", (c) => c.toggleHeading({ level: 1 }), ["heading", { level: 1 }]],
  [text("H2"), "Heading 2", (c) => c.toggleHeading({ level: 2 }), ["heading", { level: 2 }]],
  null,
  [icon(LINES(9) + '<circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>'),
    "Bullet list", (c) => c.toggleBulletList(), "bulletList"],
  [icon(LINES(10) + '<path d="M4 4h1v5M4 9h2M6 19H4c0-1 2-2 2-3s-1-1.5-2-1"/>'), "Numbered list", (c) => c.toggleOrderedList(), "orderedList"],
  [icon('<rect x="3" y="4" width="6" height="6" rx="1.5"/><path d="m3 17 2 2 4-4M13 7h8M13 17h8"/>'), "Checklist", (c) => c.toggleTaskList(), "taskList"],
  [icon('<path d="M17 6H3M21 12H8M21 18H8M3 12v6"/>'), "Quote", (c) => c.toggleBlockquote(), "blockquote"],
  null,
  [icon('<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M12 3v18"/>'), "Insert table",
    (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true }), "table"],
];
// Blocks you can drag or move, like Notion: a list item (checklist items too) or else a top-level block.
const ITEMS = new Set(["listItem", "taskItem"]);
function blockAround($pos) {
  for (let d = $pos.depth; d > 0; d--) if (ITEMS.has($pos.node(d).type.name)) return d;
  return $pos.depth > 0 ? 1 : 0;
}

// How many of `parent`'s blocks move or get passed: all but the empty line the editor keeps at the end of a note (TrailingNode).
const movable = (parent) => parent.childCount
  - (parent.type.name === "doc" && parent.lastChild.type.name === "paragraph" && !parent.lastChild.content.size ? 1 : 0);

/**
 * Where the unit starting with block `index` of `parent` ends (the index after it): a heading carries its section, up to
 * the next heading of its level or higher; a line of text carries the list right under it ("Bugs:" and its checklist).
 */
function unitEnd(parent, index) {
  const first = parent.child(index), count = movable(parent);
  let end = index + 1;
  if (first.type.name === "heading") {
    while (end < count && !(parent.child(end).type.name === "heading" && parent.child(end).attrs.level <= first.attrs.level)) end++;
  } else if (first.type.name === "paragraph" && first.content.size && end < count && LISTS[parent.child(end).type.name]) end++;
  return end;
}

/** The block starting at `pos` with the blocks that move with it (unitEnd), as {from, to}: what its ⋮⋮ handle drags. */
export function blockUnit(doc, pos) {
  const $pos = doc.resolve(pos);
  return { from: pos, to: $pos.posAtIndex(unitEnd($pos.parent, $pos.index())) };
}

/**
 * ⌘⇧↑ / ⌘⇧↓: swap the block holding the cursor, with the blocks that move with it, and the unit next to it, keeping the
 * cursor where it was in it.
 */
function moveBlock(editor, dir) {
  const { state, view } = editor;
  const $from = state.selection.$from;
  const depth = blockAround($from);
  if (!depth) return false;
  const parent = $from.node(depth - 1), index = $from.index(depth - 1), end = unitEnd(parent, index);
  if (dir < 0 ? index === 0 : end >= movable(parent)) return true; // at the edge: nothing to do, but don't leak the key
  // Above, the largest unit ending here; with none, the line above is the heading it sits under, passed alone.
  let above = index - 1;
  for (let i = 0; dir < 0 && i < above; i++) if (unitEnd(parent, i) === index) { above = i; break; }
  const at = (i) => $from.posAtIndex(i, depth - 1), start = at(index), size = at(end) - start, offset = $from.pos - start;
  const to = dir < 0 ? at(above) : start + at(unitEnd(parent, end)) - at(end);
  const tr = state.tr.delete(start, start + size).insert(to, state.doc.slice(start, start + size).content);
  tr.setSelection(TextSelection.near(tr.doc.resolve(to + offset)));
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** The ⋮⋮ handle left of the block under the pointer. Dragging it moves the block between blocks, like Notion. */
function dragHandle() {
  let handleView;
  return Extension.create({
    name: "mnDragHandle",
    addProseMirrorPlugins() {
      const editor = this.editor;
      return [new Plugin({
        view: (view) => (handleView = dragHandleView(view, editor)),
        props: { handleDrop: (view, event) => handleView?.drop(event) ?? false },
      })];
    },
  });
}

// Blocks whose kind the handle's menu can change; the rest (tables, pictures, lines, maths) only duplicate or delete.
const TURNABLE = new Set(["paragraph", "heading", "codeBlock", "blockquote", ...ITEMS]);
const LISTS = { bulletList: "Bulleted list", orderedList: "Numbered list", taskList: "To-do list" };

/**
 * What right-clicking a block's ⋮⋮ handle offers: turn it into another kind of block (its own kind is checked),
 * duplicate it or delete it. `pos` is where the block starts, as the handle tracks it. [{label, hint, run}], null = a line.
 */
export function blockActions(editor, pos) {
  const { doc } = editor.state;
  const node = doc.nodeAt(pos);
  if (!node) return [];
  const item = ITEMS.has(node.type.name);
  const kind = item ? LISTS[doc.resolve(pos).parent.type.name]
    : { paragraph: "Text", codeBlock: "Code", blockquote: "Quote" }[node.type.name]
      ?? (node.type.name === "heading" ? `Heading ${node.attrs.level}` : null);
  const turn = (option) => () => {
    if (option.label === kind) return;
    const chain = editor.chain().focus().setTextSelection(TextSelection.near(editor.state.doc.resolve(pos + 1)).from);
    // Out of its list or quote first, unless it's only changing list type (toggling the same kind would undo it).
    if (item && !Object.values(LISTS).includes(option.label)) chain.liftListItem(node.type.name);
    if (node.type.name === "blockquote") chain.toggleBlockquote();
    // A heading or code becomes text before it's quoted or listed, as in Notion.
    if (["heading", "codeBlock"].includes(node.type.name) && /list|Quote/.test(option.label)) chain.setParagraph();
    option.run(chain).run();
  };
  const turnInto = TURNABLE.has(node.type.name)
    ? SLASH_COMMANDS.slice(0, 9).map((o) => ({ label: o.label, hint: o.label === kind ? "✓" : "", words: o.words, run: turn(o) })).concat(null)
    : [];
  return [
    ...turnInto,
    { label: "Duplicate", hint: "", words: ["copy", "clone"], run: () => editor.chain().focus().insertContentAt(pos + node.nodeSize, node.toJSON()).run() },
    { label: "Delete", hint: "", words: ["remove", "trash"], run: () => { editor.view.dispatch(editor.state.tr.deleteRange(pos, pos + node.nodeSize)); editor.view.focus(); } },
  ];
}

/** The block menu's search: actions whose name contains the query or with a word starting with it; no lines while searching. */
export function matchActions(actions, query) {
  const q = query.trim().toLowerCase();
  if (!q) return actions;
  return actions.filter((a) => a && (a.label.toLowerCase().includes(q) || (a.words ?? []).some((w) => w.startsWith(q))));
}

function dragHandleView(view, editor) {
  const handle = Object.assign(document.createElement("div"), { className: "mn-drag", draggable: true, textContent: "⋮⋮",
    title: "Drag to move · Right-click for more · ⌘⇧↑ ⌘⇧↓" });
  handle.setAttribute("aria-hidden", "true"); // keyboard users have ⌘⇧↑/↓
  const line = Object.assign(document.createElement("div"), { className: "mn-drop" });
  let current = null, dragged = null;

  // TipTap mounts the editor's DOM after creating the view, so the handle joins it once it's in place.
  const attach = () => {
    const body = view.dom.parentElement;
    if (body && handle.parentElement !== body) body.append(handle);
    return body;
  };
  // The block under the pointer at `depth` (or the list item / top-level block when depth is null).
  const blockAt = (event, item) => {
    const content = view.dom.getBoundingClientRect();
    const found = view.posAtCoords({ left: Math.max(event.clientX, content.left + 30), top: event.clientY });
    if (!found) return null;
    const $pos = view.state.doc.resolve(found.pos);
    const depth = item === false ? Math.min($pos.depth, 1) : blockAround($pos);
    const pos = depth ? $pos.before(depth) : found.inside;
    const dom = pos >= 0 && view.nodeDOM(pos);
    return dom instanceof HTMLElement ? { pos, node: view.state.doc.nodeAt(pos), dom, box: dom.getBoundingClientRect() } : null;
  };
  // Where a dragged block lands: before or after the block under the pointer; list items only between list items.
  const target = (event) => {
    const block = blockAt(event, dragged.item ? null : false);
    if (!block) return null;
    const after = event.clientY > block.box.top + block.box.height / 2;
    return { to: after ? block.pos + block.node.nodeSize : block.pos, y: after ? block.box.bottom : block.box.top, box: block.box };
  };
  const finish = () => {
    view.dragging = null;
    dragged = null;
    line.remove();
    handle.classList.remove("on");
  };

  view.dom.addEventListener("mousemove", (event) => {
    const body = attach(), block = body && blockAt(event, null);
    if (!block) return;
    current = block.pos;
    const frame = body.getBoundingClientRect();
    const lineHeight = parseFloat(getComputedStyle(block.dom).lineHeight) || 20;
    handle.style.top = `${block.box.top - frame.top + Math.max(0, (Math.min(lineHeight, block.box.height) - 22) / 2)}px`;
    // Bullets and numbers sit outside the <li>, so a list item's handle goes left of its list instead.
    const left = block.dom.tagName === "LI" ? block.dom.parentElement.getBoundingClientRect().left : block.box.left;
    handle.style.left = `${Math.max(0, left - frame.left - 20)}px`;
    handle.classList.add("on");
  });
  view.dom.addEventListener("mouseleave", (event) => { if (event.relatedTarget !== handle) handle.classList.remove("on"); });
  handle.addEventListener("dragstart", (event) => {
    if (current == null) return;
    const { doc } = view.state, selection = NodeSelection.create(doc, current);
    const { to } = blockUnit(doc, current), slice = doc.slice(current, to); // a heading takes its section, "Bugs:" its list
    view.dispatch(view.state.tr.setSelection(selection));
    view.dragging = { slice, move: true };
    dragged = { from: current, size: to - current, slice, item: ITEMS.has(selection.node.type.name) };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", doc.textBetween(current, to, "\n"));
    event.dataTransfer.setDragImage(view.nodeDOM(current), 0, 0);
  });
  handle.addEventListener("dragend", finish);
  view.dom.addEventListener("dragover", (event) => {
    const spot = dragged && target(event), body = attach();
    if (!spot || !body) return line.remove();
    event.preventDefault();
    const frame = body.getBoundingClientRect();
    Object.assign(line.style, { top: `${spot.y - frame.top - 1}px`, left: `${spot.box.left - frame.left}px`, width: `${spot.box.width}px` });
    body.append(line);
  });
  view.dom.addEventListener("dragleave", (event) => { if (!view.dom.contains(event.relatedTarget)) line.remove(); });

  // Right-click (or Control-click) the handle: the block's menu (blockActions), at the pointer.
  const menu = Object.assign(document.createElement("div"), { className: "mn-at-menu mn-block-menu" });
  menu.setAttribute("role", "menu");
  const closeMenu = () => {
    menu.remove();
    document.removeEventListener("mousedown", outside, true);
    document.removeEventListener("keydown", onKey, true);
    const root = view.dom.closest(".mn-editor");
    if (root) root.style.minHeight = "";
  };
  const outside = (event) => { if (!menu.contains(event.target)) closeMenu(); };
  // A search field on top filters the actions; ↑/↓ pick one, Return runs it.
  const search = Object.assign(document.createElement("input"), { className: "mn-block-search", type: "search", placeholder: "Search actions" });
  search.setAttribute("aria-label", "Search block actions");
  const list = document.createElement("div");
  let actions = [], shown = [], active = 0;
  const pick = (a) => { closeMenu(); a.run(); };
  const render = () => {
    shown = matchActions(actions, search.value);
    const rows = shown.filter(Boolean);
    active = Math.min(active, Math.max(0, rows.length - 1));
    if (!rows.length) {
      list.replaceChildren(Object.assign(document.createElement("div"), { className: "mn-at-item mn-at-hint", textContent: "No matching action" }));
      return;
    }
    let i = 0;
    list.replaceChildren(...shown.map((a) => {
      if (!a) return Object.assign(document.createElement("div"), { className: "mn-menu-sep" });
      const n = i++;
      const row = Object.assign(document.createElement("div"), { className: "mn-at-item" + (n === active ? " active" : "") });
      row.setAttribute("role", "menuitem");
      row.append(Object.assign(document.createElement("span"), { textContent: a.label }),
        Object.assign(document.createElement("span"), { className: "mn-at-hint", textContent: a.hint }));
      row.onmousedown = (e) => { e.preventDefault(); pick(a); };
      return row;
    }));
  };
  search.addEventListener("input", () => { active = 0; render(); });
  const onKey = (event) => {
    const rows = shown.filter(Boolean);
    if (event.key === "Escape") {
      event.preventDefault();
      closeMenu();
      view.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length) active = (active + (event.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length;
      render();
    } else if (event.key === "Enter" && rows[active]) {
      event.preventDefault();
      pick(rows[active]);
    }
  };
  let touch = false; // the last press on the handle was a finger: tap opens the menu, and no keyboard pops for its search
  handle.addEventListener("pointerdown", (event) => { touch = event.pointerType === "touch"; });
  handle.addEventListener("click", (event) => { if (touch) openMenu(event); });
  handle.addEventListener("contextmenu", (event) => openMenu(event));
  const openMenu = (event) => {
    event.preventDefault();
    const body = attach();
    if (current == null || !body) return;
    actions = blockActions(editor, current);
    if (!actions.length) return;
    view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc, current)));  // shows which block
    search.value = ""; active = 0;
    render();
    menu.replaceChildren(search, list);
    body.append(menu);
    const frame = body.getBoundingClientRect();
    menu.style.top = `${event.clientY - frame.top}px`;
    menu.style.left = `${Math.max(0, Math.min(event.clientX - frame.left, body.clientWidth - menu.offsetWidth))}px`;
    // An editor sized to its content (the panel) grows so the menu isn't cut off below a short note.
    const root = view.dom.closest(".mn-editor");
    if (root) root.style.minHeight = `${menu.offsetTop + menu.offsetHeight + 8}px`;
    document.addEventListener("mousedown", outside, true);
    document.addEventListener("keydown", onKey, true);
    if (!touch) search.focus({ preventScroll: true });
  };
  attach();

  return {
    update: attach,
    destroy: () => { handle.remove(); line.remove(); closeMenu(); },
    // Every drop of a handle drag is ours: ProseMirror's own would delete only the selected first block of a unit.
    drop(event) {
      if (!dragged) return false;
      const spot = target(event), { from, size, slice } = dragged;
      if (spot && (spot.to < from || spot.to > from + size)) { // no line shown, or dropped onto itself: nothing moves
        const tr = view.state.tr.delete(from, from + size);
        const to = tr.mapping.map(spot.to);
        tr.replaceRange(to, to, slice);
        tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(to + 1, tr.doc.content.size))));
        view.dispatch(tr.scrollIntoView());
      }
      finish();
      return true;
    },
  };
}

// Obsidian-style #tags, same rule as Note.tags in Swift: needs a letter, may nest with "/".
const TAG = /(^|[\s(\[{,;:!?])#([\p{L}\p{N}_\-/]*[\p{L}_\-][\p{L}\p{N}_\-/]*)/gu;
// "#" and what's typed after it, where a tag can start: "#", "#note", "#project/no".
const TAG_QUERY = /(?:^|[\s(\[{,;:!?])#([\p{L}\p{N}_\-/]*)$/u;

/**
 * Highlights #tags as you type (outside code and links); ⌘-click one (a plain tap with tapTags) to see every note with it (onTag).
 * With onFindTags, typing "#" offers the tags in use (tagMenu).
 */
function tagHighlighter(onTag, tapTags, onFindTags, say) {
  return Extension.create({
    name: "mnTags",
    addProseMirrorPlugins: () => [...(onFindTags ? [tagMenu(onFindTags, say)] : []), new Plugin({
      props: {
        decorations(state) {
          const found = [];
          state.doc.descendants((node, pos, parent) => {
            if (parent?.type.name === "codeBlock" || !node.isText || node.marks.some((m) => m.type.name === "code" || m.type.name === "link")) return;
            for (const m of node.text.matchAll(TAG)) {
              const from = pos + m.index + m[1].length;
              found.push(Decoration.inline(from, from + 1 + m[2].length, {
                class: "mn-tag", "data-tag": m[2].toLowerCase().replace(/^\/+|\/+$/g, ""),
                title: onTag && !tapTags ? "⌘-click to see every note with this tag" : "",
              }));
            }
          });
          return DecorationSet.create(state.doc, found);
        },
        handleClick(view, pos, event) {
          const tag = (tapTags || event.metaKey) && event.target.closest?.(".mn-tag")?.dataset.tag;
          if (!tag || !onTag) return false;
          onTag(tag);
          return true;
        },
      },
    })],
  });
}

/** Tags ({tag, count}) matching what's typed after "#", case aside: the exact tag, then ones starting with it, then ones containing it; 8 at most. */
export function matchTags(tags, query) {
  const q = query.toLowerCase();
  const rank = ({ tag }) => (tag === q ? 0 : tag.startsWith(q) ? 1 : tag.includes(q) ? 2 : 3);
  return tags.filter((t) => rank(t) < 3).sort((a, b) => rank(a) - rank(b)).slice(0, 8);
}

/**
 * The "#" menu, like Bear's: typing "#" asks the host for the tags in use (onFindTags, most used first) and offers
 * them with how many notes have each, narrowed as you type; picking one types "#tag ". A new tag finds none: no menu.
 */
function tagMenu(onFindTags, say) {
  let tags = [], asked = 0, open = false;
  return suggestMenu({
    find: TAG_QUERY,
    label: "Tags",
    choices: (query, { $from, fresh, refresh }) => {
      if (fresh) {
        // It opens on a bare "#", as it's typed: not when the caret lands on a tag, or a paste or the host's text ends in one.
        open = query === "";
        if (open) {
          const n = ++asked;  // only the latest answer counts
          onFindTags(query).then((found) => { if (n === asked) { tags = found; refresh(); } },
            (e) => { if (n === asked) say(`Tags not suggested: ${e.message}`); });
        }
      }
      // Not in a link (the highlighter skips those) or before a word, where picking would leave the rest of it behind.
      if (!open || $from.marks().some((m) => m.type.name === "link") || /^[\p{L}\p{N}_\-/]/u.test($from.nodeAfter?.text ?? "")) return [];
      return matchTags(tags, query).map(({ tag, count }) => ({ label: `#${tag}`, hint: String(count), tag }));
    },
    apply: (option, view, range) => {
      view.dispatch(view.state.tr.insertText(`#${option.tag} `, range.from, range.to));
      view.focus();
    },
  });
}

export const AI_ACTIONS = [
  ["proofread", "Fix Spelling & Grammar"],
  ["improve", "Make Clearer"],
  ["shorten", "Make Shorter"],
  ["checklist", "Turn into Checklist"],
  ["title", "Add Title"],
];
const SPARKLE = icon('<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.7 1.8 1.8.7-1.8.7L19 20l-.7-1.8-1.8-.7 1.8-.7z"/>');

/** The ✨ button and its menu. Works on the selection if there is one, otherwise on the whole note. */
function aiMenu(editor, onAI) {
  const wrap = Object.assign(document.createElement("div"), { className: "mn-ai" });
  const button = Object.assign(document.createElement("button"), { type: "button", innerHTML: SPARKLE, title: "Apple Intelligence" });
  button.setAttribute("aria-label", "Apple Intelligence");
  button.setAttribute("aria-haspopup", "menu");
  button.setAttribute("aria-expanded", "false");
  const menu = Object.assign(document.createElement("div"), { className: "mn-ai-menu", hidden: true });
  menu.setAttribute("role", "menu");
  const status = Object.assign(document.createElement("div"), { className: "mn-ai-status" });
  status.setAttribute("role", "status");
  const items = AI_ACTIONS.map(([action, label]) => {
    const item = Object.assign(document.createElement("button"), { type: "button", textContent: label });
    item.setAttribute("role", "menuitem");
    item.onmousedown = (e) => e.preventDefault(); // keep the editor's selection
    item.onclick = () => run(action);
    item.onmouseenter = () => item.focus(); // hover and keyboard share one highlight
    return item;
  });
  const footer = Object.assign(document.createElement("div"), { className: "mn-ai-footer", textContent: "Apple Intelligence · on this Mac" });
  menu.append(...items, footer);
  wrap.append(button, menu, status);

  const toggle = (open) => {
    menu.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    // A host sizing the editor to its content (onHeight) must grow while the menu hangs below a short note.
    wrap.parentElement.style.minHeight = open ? `${menu.offsetTop + menu.offsetHeight + 4}px` : "";
    if (open) items[0].focus();
  };
  button.onmousedown = (e) => e.preventDefault();
  button.onclick = () => toggle(menu.hidden);
  menu.onkeydown = (e) => {
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { toggle(false); editor.commands.focus(); }
    else if (e.key === "ArrowDown") items[(i + 1) % items.length].focus();
    else if (e.key === "ArrowUp") items[(i - 1 + items.length) % items.length].focus();
    else return;
    e.preventDefault();
  };
  wrap.addEventListener("focusout", (e) => { if (!wrap.contains(e.relatedTarget)) toggle(false); });

  async function run(action) {
    toggle(false);
    const { from, to, empty } = editor.state.selection;
    const whole = empty || action === "title";
    const input = whole ? editor.getMarkdown() : editor.state.doc.textBetween(from, to, "\n");
    const before = editor.state.doc;
    wrap.classList.add("busy");
    status.textContent = "Writing…";
    editor.setEditable(false); // the result replaces this exact text
    try {
      const result = await onAI(action, input);
      editor.setEditable(true);
      if (!editor.state.doc.eq(before)) throw new Error("The note changed meanwhile, so nothing was replaced.");
      const chain = editor.chain().focus();
      if (action === "title") chain.insertContentAt(0, `# ${result.replace(/^#+\s*/, "")}`, { contentType: "markdown" });
      else if (whole) chain.insertContentAt({ from: 0, to: editor.state.doc.content.size }, result, { contentType: "markdown" });
      // A one-line answer stays inline; parsing it as Markdown would split the paragraph around it.
      else if (!result.includes("\n")) chain.insertContentAt({ from, to }, { type: "text", text: result });
      else chain.insertContentAt({ from, to }, result, { contentType: "markdown" });
      chain.run();
      status.textContent = "";
    } catch (e) {
      editor.setEditable(true);
      status.textContent = e?.message || String(e);
      setTimeout(() => { status.textContent = ""; }, 5000);
    } finally {
      wrap.classList.remove("busy");
    }
  }
  return wrap;
}

const CALENDAR_ICON = icon('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>');

const isoDay = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/**
 * "today", "tomorrow", "yesterday", a weekday, or a month and day ("dec9th", "9 dec", "December 25") as yyyy-mm-dd;
 * a weekday or month and day means the next one, today included. null for a day that doesn't exist ("feb30").
 */
export function dayFor(word, now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const w = word.toLowerCase();
  const md = w.match(/^(?:([a-z]{3})[a-z]*\s?(\d{1,2})(?:st|nd|rd|th)?|(\d{1,2})(?:st|nd|rd|th)?\s?([a-z]{3})[a-z]*)$/);
  if (md) {
    const month = MONTHS.indexOf(md[1] ?? md[4]), date = +(md[2] ?? md[3]);
    let day = new Date(d.getFullYear(), month, date);
    if (day < d) day = new Date(d.getFullYear() + 1, month, date);
    return month >= 0 && day.getMonth() === month ? isoDay(day) : null;
  }
  if (w === "tomorrow") d.setDate(d.getDate() + 1);
  else if (w === "yesterday") d.setDate(d.getDate() - 1);
  else if (w !== "today") d.setDate(d.getDate() + ((WEEKDAYS.indexOf(w.slice(0, 3)) - d.getDay() + 7) % 7));
  return isoDay(d);
}

// Same rule as Note.dates in Swift: "@2026-10-30", or Obsidian Tasks' "📅 2026-10-30", with an event's own colour
// right after it, "@2026-10-30{red}" (the calendar's right-click writes it).
const DATE = /(^|[\s(\[])((?:@|📅\s?)(\d{4}-\d{2}-\d{2})(?:\{([a-z]+)\})?)(?![\w-])/gu;
const COLORS = ["grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"];
const MONTH = "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const NTH = "\\d{1,2}(?:st|nd|rd|th)?";
const SHORTHAND = new RegExp("(?:^|\\s)(@(today|tomorrow|yesterday|mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs|rsday)?|fri(?:day)?"
  + `|sat(?:urday)?|sun(?:day)?|(?:${MONTH})\\s?${NTH}|${NTH}\\s?(?:${MONTH})))\\s$`, "i");
const MONTH_DAY = new RegExp(`^(?:(?:${MONTH})\\s?${NTH}|${NTH}\\s?(?:${MONTH}))$`, "i");

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October",
  "November", "December"];

/**
 * "2026-10-30" in a date pattern from the host ("dd/MM/yyyy", "EEE, d MMM yyyy", …): the same rule as DateStyle.format
 * in Swift. A pattern without a year ("EEEE, d MMMM") shows it only for other years.
 */
export const formatDay = (iso, pattern, thisYear = new Date().getFullYear()) => {
  const [y, m, d] = iso.split("-");
  const weekday = DAY_NAMES[new Date(Date.UTC(+y, m - 1, +d)).getUTCDay()], month = MONTH_NAMES[m - 1] ?? m;
  const out = pattern.replace(/E+|d+|M+|y+/g, (t) => {
    if (t[0] === "E") return t.length > 3 ? weekday : weekday.slice(0, 3);
    if (t[0] === "d") return t.length > 1 ? d : String(+d);
    if (t[0] === "M") return t.length > 3 ? month : t.length === 3 ? month.slice(0, 3) : t.length === 2 ? m : String(+m);
    return y;
  });
  return pattern.includes("y") || +y === thisYear ? out : `${out} ${y}`;
};

/**
 * Date chips (⌘-click opens the day via onDate), "@today " / "@fri " typed into real dates, and an "@" menu.
 * With a datePattern, a chip shows its day that way ("30/10/2026"); the note keeps "@2026-10-30", and the caret
 * inside a chip shows that source for editing, like Obsidian's live preview.
 */
function dates(onDate, pickDate, datePattern) {
  return Extension.create({
    name: "mnDates",
    addInputRules: () => [new InputRule({
      find: SHORTHAND,
      handler: ({ state, range, match }) => {
        const start = range.from + match[0].indexOf(match[1]), day = dayFor(match[2]);
        if (!day) return null; // "@feb30 " stays as typed
        state.tr.insertText(`@${day} `, start, range.to);
      },
    })],
    addProseMirrorPlugins: () => [atMenu(pickDate), new Plugin({
      props: {
        decorations(state) {
          const found = [];
          state.doc.descendants((node, pos, parent) => {
            if (parent?.type.name === "codeBlock" || !node.isText || node.marks.some((m) => m.type.name === "code")) return;
            const ms = [...node.text.matchAll(DATE)], colors = ms.map((m) => m[4]);
            // A range ("@2026-12-03{red} - @2026-12-06") is one event: both ends take the colour given on either.
            ms.forEach((m, i) => {
              const next = ms[i + 1];
              if (next && /^\s*(?:-|–|—|to)\s*$/.test(node.text.slice(m.index + m[0].length, next.index + next[1].length))) {
                colors[i] = colors[i + 1] = COLORS.includes(colors[i]) ? colors[i] : colors[i + 1];
              }
            });
            for (const [i, m] of ms.entries()) {
              const day = new Date(`${m[3]}T00:00`);
              if (Number.isNaN(day.getTime()) || isoDay(day) !== m[3]) continue; // 2026-02-30 isn't a day
              const from = pos + m.index + m[1].length, to = from + m[2].length;
              const title = day.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })
                + (onDate ? " · ⌘-click to open this day" : "");
              const { selection } = state;
              const className = COLORS.includes(colors[i]) ? `mn-date mn-date-c mn-c-${colors[i]}` : "mn-date";
              if (!datePattern || (selection.from < to && selection.to > from)) {
                found.push(Decoration.inline(from, to, { class: className, "data-day": m[3], title }));
                continue;
              }
              // The source stays in the text (shrunk to nothing, so the caret can still enter it); a widget shows the day.
              const label = m[2].replace(/\{[a-z]+\}$/, "").replace(m[3], formatDay(m[3], datePattern)).replace(/^@/, "");
              found.push(Decoration.inline(from, to, { class: "mn-date-src" }), Decoration.widget(from, () => {
                const chip = Object.assign(document.createElement("span"), { className, textContent: label, title });
                chip.dataset.day = m[3];
                return chip;
              }, { side: 1, key: `${m[3]}|${label}|${className}` }));
            }
          });
          return DecorationSet.create(state.doc, found);
        },
        handleClick(view, pos, event) {
          const day = event.metaKey && event.target.closest?.(".mn-date")?.dataset.day;
          if (!day || !onDate) return false;
          onDate(day);
          return true;
        },
      },
    })],
  });
}

// Maths as notes, Obsidian and AI chats write it: $…$ or \(…\) inline, $$…$$ or \[…\] on a line of its own; saved
// as $…$ and $$…$$. A single "$" opens only before a non-space and closes only after one, not before a digit
// (pandoc's rule), so "$5 and $10" stays text.
const DOLLAR = String.raw`\$(?![\s$])((?:[^$\n\\]|\\.)*?)(?<![\s\\])\$(?!\d)`;
const INLINE_MATH = new RegExp(String.raw`\\\((.+?)\\\)|\\\[(.+?)\\\]|\$\$([^$\n]+?)\$\$|` + DOLLAR, "g");
const INLINE_MATH_START = new RegExp(`^(?:${INLINE_MATH.source})`);
const BLOCK_MATH = /^(?:\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\])[ \t]*(?:\n|$)/;
const latexOf = (m) => (m[1] ?? m[2] ?? m[3] ?? m[4] ?? "").trim();

/**
 * Formulas render with KaTeX as MathML, which WebKit and Chrome draw themselves (no fonts to ship). The Markdown
 * tokenizers keep the LaTeX exactly as written; text that reads as maths (pasted, typed, or saved before maths
 * worked) becomes a formula once the caret leaves it, and clicking a formula gives its source back to edit.
 */
function maths(getEditor) {
  const katexOptions = { output: "mathml", throwOnError: false };
  const edit = (node, pos, inline) => {
    const latex = node.attrs.latex.replace(/\s*\n\s*/g, " ");
    const source = inline ? `$${latex}$` : `$$${latex}$$`;
    const content = { type: "text", text: source };
    getEditor().chain().focus()
      .insertContentAt({ from: pos, to: pos + node.nodeSize }, inline ? content : { type: "paragraph", content: [content] })
      .setTextSelection(pos + (inline ? 1 : 3) + latex.length)  // just before the closing $
      .run();
  };
  return [
    InlineMath.extend({
      markdownTokenizer: {
        name: "inlineMath",
        level: "inline",
        start: (src) => src.search(/\\[([]|\$/),
        tokenize: (src) => {
          const m = INLINE_MATH_START.exec(src);
          return m && latexOf(m) ? { type: "inlineMath", raw: m[0], latex: latexOf(m) } : undefined;
        },
      },
    }).configure({ katexOptions, onClick: (node, pos) => edit(node, pos, true) }),
    BlockMath.extend({
      markdownTokenizer: {
        name: "blockMath",
        level: "block",
        start: (src) => src.search(/^(?:\$\$|\\\[)/m),  // only at a line's start, so paragraphs aren't cut mid-line
        tokenize: (src) => {
          const m = BLOCK_MATH.exec(src);
          return m && latexOf(m) ? { type: "blockMath", raw: m[0], latex: latexOf(m) } : undefined;
        },
      },
    }).configure({ katexOptions: { ...katexOptions, displayMode: true }, onClick: (node, pos) => edit(node, pos, false) }),
    Extension.create({
      name: "mnMathFromText",
      addProseMirrorPlugins: () => [new Plugin({
        appendTransaction(transactions, _old, state) {
          if (!transactions.some((t) => t.docChanged || t.selectionSet || t.getMeta("mnMath"))) return null;
          const { inlineMath, blockMath } = state.schema.nodes, head = state.selection.head, found = [];
          state.doc.descendants((node, pos, parent) => {
            if (parent?.type.name === "codeBlock" || !node.isText || node.marks.some((m) => m.type.name === "code")) return;
            for (const m of node.text.matchAll(INLINE_MATH)) {
              const from = pos + m.index, to = from + m[0].length, latex = latexOf(m);
              if (!latex || (head >= from && head <= to)) continue;  // still being typed or edited
              // "$$…$$" or "\[…\]" alone in a paragraph is display maths; anything else stays in the line.
              const alone = parent.type.name === "paragraph" && parent.childCount === 1 && node.text.trim() === m[0];
              found.push(alone && (m[2] != null || m[3] != null)
                ? { from: pos - 1, to: pos - 1 + parent.nodeSize, node: blockMath.create({ latex }) }
                : { from, to, node: inlineMath.create({ latex }) });
            }
          });
          if (!found.length) return null;
          const tr = state.tr;
          for (const f of found.reverse()) tr.replaceWith(f.from, f.to, f.node);
          return tr;
        },
      })],
    }),
  ];
}

const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|avif|heic|heif)$/; // NoteStore.imageTypes
const MAX_IMAGE = 20 << 20; // NoteStore.maxImageBytes
const base64 = (file) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(",") + 1));
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(file);
});

/**
 * Images (D53). Pasted or dropped image files go to onAddImage(type, base64) => Promise<src>, which keeps the bytes
 * and answers the note's source, "noteimage:<id>"; a copied web image keeps its bytes too, not a link that can break.
 * imageURL(src) => url | Promise<url> turns such a source into one this page can load (the browser asks the Mac app);
 * without it sources load as they are (the Mac and iPhone serve noteimage: themselves). An image that can't load
 * says so instead of vanishing. A tap or click on one calls onOpenImage(src, shownURL) (D89: Quick Look on the Mac
 * and iPhone, a tab in the browser), and the handle on its corner resizes it. The width rides in the alt text, as
 * Obsidian writes it: ![alt|300](src).
 */
function images(getEditor, { onAddImage, imageURL, onOpenImage, say }) {
  const Shown = Image.extend({
    parseMarkdown: (token, helpers) => {
      const [, alt, width] = /^(.*?)(?:\|(\d+))?$/s.exec(token.text ?? "");
      return helpers.createNode("image", { src: token.href, title: token.title, alt, width: width ? Number(width) : null });
    },
    renderMarkdown: ({ attrs: { src, alt, title, width } }) =>
      `![${alt ?? ""}${width ? `|${width}` : ""}](${src ?? ""}${title ? ` "${title}"` : ""})`,
    addNodeView: () => ({ node, getPos, editor }) => {
      const dom = document.createElement("div"), img = document.createElement("img"), handle = document.createElement("span");
      dom.className = "mn-image";
      dom.contentEditable = "false";
      handle.className = "mn-image-handle";
      handle.title = "Drag to resize";
      dom.append(img, handle);
      img.onerror = () => {
        if (!img.getAttribute("src")) return;
        img.classList.add("mn-image-broken");
        img.alt = "Image couldn't load";
      };
      const show = () => {
        const { src, alt, title } = node.attrs;
        img.classList.remove("mn-image-broken");
        img.alt = alt ?? "";
        img.title = title ?? "";
        if (!imageURL || !src?.startsWith("noteimage:")) return (img.src = src ?? "");
        Promise.resolve(imageURL(src)).then(
          (url) => { if (node.attrs.src === src) img.src = url; },
          (e) => { if (node.attrs.src === src) { img.classList.add("mn-image-broken"); img.alt = e.message; } });
      };
      const size = () => { img.style.width = node.attrs.width ? `${node.attrs.width}px` : ""; };
      show();
      size();
      if (onOpenImage) img.style.cursor = "zoom-in";
      const open = () => { if (img.naturalWidth) onOpenImage?.(node.attrs.src, img.currentSrc); };
      img.addEventListener("click", open);
      // A finger opens it on lifting, before the browser's click would focus the note: no keyboard on the iPhone.
      let tap;
      img.addEventListener("touchstart", (e) => { tap = e.touches.length === 1 && [e.touches[0].clientX, e.touches[0].clientY]; }, { passive: true });
      img.addEventListener("touchmove", (e) => { if (tap && Math.hypot(e.touches[0].clientX - tap[0], e.touches[0].clientY - tap[1]) > 10) tap = false; }, { passive: true });
      img.addEventListener("touchend", (e) => { if (tap && onOpenImage && img.naturalWidth) { e.preventDefault(); open(); } });
      // Mouse, trackpad, pen or finger. The image keeps its shape; the CSS keeps it within the note's width.
      handle.addEventListener("pointerdown", (down) => {
        if (!editor.isEditable) return;
        down.preventDefault();
        handle.setPointerCapture(down.pointerId);
        const start = img.getBoundingClientRect().width;
        const move = (e) => { img.style.width = `${Math.max(48, Math.round(start + e.clientX - down.clientX))}px`; };
        const end = () => {
          handle.removeEventListener("pointermove", move);
          handle.removeEventListener("pointerup", end);
          handle.removeEventListener("pointercancel", end);
          const pos = getPos(), width = Math.round(img.getBoundingClientRect().width);
          if (typeof pos !== "number" || width === node.attrs.width) return size();
          editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, width }));
        };
        handle.addEventListener("pointermove", move);
        handle.addEventListener("pointerup", end);
        handle.addEventListener("pointercancel", end);
      });
      return {
        dom,
        update: (next) => {
          if (next.type !== node.type) return false;
          const changed = next.attrs.src !== node.attrs.src || next.attrs.alt !== node.attrs.alt;
          node = next;
          if (changed) show();
          size();
          return true;
        },
        // A click opens the image rather than selecting it, where the next key typed would replace it. The handle is
        // this view's own. Drags still reach ProseMirror, which moves the image.
        stopEvent: (event) => event.target === handle || (!!onOpenImage && event.type === "mousedown"),
      };
    },
  });
  if (!onAddImage) return [Shown];

  // at() is where they go, or undefined for the cursor; the save is async, so a moved document falls back to the cursor.
  const add = (view, files, at) => {
    const doc = view.state.doc;
    Promise.all(files.map(async (file) => {
      if (!IMAGE_TYPES.test(file.type)) throw new Error(`Notes can't hold this kind of image (${file.type}).`);
      if (file.size > MAX_IMAGE) throw new Error("Images can be up to 20 MB.");
      return onAddImage(file.type, await base64(file));
    })).then((srcs) => {
      const editor = getEditor();
      const pos = at !== undefined && editor.state.doc === doc ? at : editor.state.selection.from;
      // The cursor goes after the images; left selected, the next keystroke or paste would replace them.
      editor.chain().focus().insertContentAt(pos, srcs.map((src) => ({ type: "image", attrs: { src } })))
        .command(({ tr }) => {
          const end = tr.selection.to;
          if (!tr.doc.resolve(end).nodeAfter?.isTextblock) tr.insert(end, tr.doc.type.schema.nodes.paragraph.create());
          return !!tr.setSelection(TextSelection.create(tr.doc, end + 1));
        }).run();
    }).catch((e) => say(`Image not added: ${e.message}`));
    return true;
  };
  const imageFiles = (data) => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  return [Shown, Extension.create({
    name: "mnImageDrop",
    addProseMirrorPlugins: () => [new Plugin({
      props: {
        handlePaste(view, event) {
          const files = imageFiles(event.clipboardData);
          // Office apps put a picture of copied text next to the text; that pastes as text. A lone URL isn't text.
          const text = event.clipboardData?.getData("text/plain").trim();
          if (!files.length || (text && !/^(https?|file|blob|data):\S*$/i.test(text))) return false;
          return add(view, files);
        },
        handleDrop(view, event, _slice, moved) {
          const files = moved ? [] : imageFiles(event.dataTransfer);
          if (!files.length) return false;
          return add(view, files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
        },
      },
    })],
  })];
}

// A noteimage: source loads through imageURL where the page can't (the browser asks the Mac app); one that can't hides.
const showSrc = (img, src, imageURL) => {
  if (!imageURL || !src.startsWith("noteimage:")) return (img.src = src);
  Promise.resolve(imageURL(src)).then((url) => (img.src = url), () => img.remove());
};
const domainOf = (href) => { try { return new URL(href).hostname.replace(/^www\./, ""); } catch { return href; } };
// Markdown link text and destination: brackets escaped, and the characters that would end the destination encoded.
const mdText = (s) => s.replace(/[\\[\]]/g, "\\$&");
const unMdText = (s) => s.replace(/\\([\\[\]])/g, "$1");
const mdHref = (s) => s.replace(/[\s()<>"]/g, encodeURIComponent);
const LONE_URL = /^https?:\/\/\S+$/i;
// [Title](https://… "mention noteimage:icon")
const MENTION = /^\[((?:\\.|[^\\\]\n])*)\]\((\S+) "mention(?: (noteimage:[\w.-]+))?"\)/;
// > [!bookmark] [Title](https://…), then "> description" and "> ![](icon "icon") ![](image)", an Obsidian-style callout.
const CARD = /^> \[!bookmark\] \[((?:\\.|[^\\\]\n])*)\]\((\S+)\)[ \t]*(?:\n|$)((?:>[^\n]*(?:\n|$))*)/;
const CARD_PICTURES = /^(?:!\[\]\((\S+) "icon"\))?\s*(?:!\[\]\((\S+)\))?\s*$/;

/**
 * Pasted links, like Notion's: a lone URL pasted at the cursor goes in as a link, and a menu offers it as a mention
 * (site icon and page title, in the line) or a card (title, description, site, picture). onLinkPreview(url) =>
 * Promise<{title, description, icon, image}> fetches the page in the host, which keeps the icon and picture as note
 * images (noteimage:), so the site never sees the note opened. Enter, Esc, typing or clicking elsewhere keeps the link.
 */
function linkPreviews(getEditor, { onLinkPreview, imageURL, say }) {
  const linkView = (className, build) => () => ({ node }) => {
    const a = el("a", className);
    a.href = node.attrs.href;
    a.contentEditable = "false";
    a.onclick = (e) => e.preventDefault();  // the editor's click handler opens it, in the host's browser
    build(a, node.attrs);
    return { dom: a };
  };
  const icon = (src, className) => {
    const img = el("img", className);
    img.alt = "";
    showSrc(img, src, imageURL);
    return img;
  };
  const attrs = (...names) => Object.fromEntries(names.map((n) => [n, { default: "" }]));

  const Mention = TiptapNode.create({
    name: "linkMention",
    group: "inline",
    inline: true,
    atom: true,
    addAttributes: () => attrs("href", "title", "icon"),
    parseHTML: () => [{ tag: "a[data-mn-mention]", getAttrs: (a) => ({ href: a.getAttribute("href"), title: a.textContent, icon: a.dataset.icon ?? "" }) }],
    renderHTML: ({ node: { attrs: a } }) => ["a", { href: a.href, "data-mn-mention": "", "data-icon": a.icon }, a.title],
    addNodeView: linkView("mn-mention", (a, { title, icon: src, href }) => {
      a.append(src ? icon(src, "mn-mention-icon") : el("span", "mn-mention-icon mn-mention-globe", "↗"), title || domainOf(href));
    }),
    markdownTokenizer: {
      name: "linkMention",
      level: "inline",
      start: (src) => src.indexOf("["),
      tokenize: (src) => {
        const m = MENTION.exec(src);
        return m ? { type: "linkMention", raw: m[0], title: unMdText(m[1]), href: m[2], icon: m[3] ?? "" } : undefined;
      },
    },
    parseMarkdown: (t) => ({ type: "linkMention", attrs: { href: t.href, title: t.title, icon: t.icon } }),
    renderMarkdown: ({ attrs: a }) => `[${mdText(a.title)}](${mdHref(a.href)} "mention${a.icon ? ` ${a.icon}` : ""}")`,
  });

  const Card = TiptapNode.create({
    name: "linkCard",
    group: "block",
    atom: true,
    draggable: true,
    addAttributes: () => attrs("href", "title", "description", "icon", "image"),
    parseHTML: () => [{ tag: "a[data-mn-card]", getAttrs: (a) => ({ href: a.getAttribute("href"), title: a.dataset.title, description: a.dataset.description, icon: a.dataset.icon, image: a.dataset.image }) }],
    renderHTML: ({ node: { attrs: a } }) => ["a", { href: a.href, "data-mn-card": "", "data-title": a.title,
      "data-description": a.description, "data-icon": a.icon, "data-image": a.image }, a.title],
    addNodeView: linkView("mn-card", (a, { href, title, description, icon: iconSrc, image }) => {
      const text = el("span", "mn-card-text");
      const site = el("span", "mn-card-site");
      if (iconSrc) site.append(icon(iconSrc, "mn-card-icon"));
      site.append(domainOf(href));
      text.append(el("strong", "", title || domainOf(href)), ...(description ? [el("span", "mn-card-desc", description)] : []), site);
      a.append(text);
      if (image) a.append(icon(image, "mn-card-image"));
    }),
    markdownTokenizer: {
      name: "linkCard",
      level: "block",
      start: (src) => src.search(/^> \[!bookmark\]/m),
      tokenize: (src) => {
        const m = CARD.exec(src);
        if (!m) return undefined;
        const card = { type: "linkCard", raw: m[0], title: unMdText(m[1]), href: m[2], description: "", icon: "", image: "" };
        for (const line of m[3].split("\n").map((l) => l.replace(/^>\s?/, "").trim()).filter(Boolean)) {
          const pictures = CARD_PICTURES.exec(line);
          if (pictures && (pictures[1] || pictures[2])) Object.assign(card, { icon: pictures[1] ?? "", image: pictures[2] ?? "" });
          else card.description = card.description ? `${card.description} ${line}` : line;
        }
        return card;
      },
    },
    parseMarkdown: (t) => ({ type: "linkCard", attrs: { href: t.href, title: t.title, description: t.description, icon: t.icon, image: t.image } }),
    renderMarkdown: ({ attrs: a }) => {
      const pictures = [a.icon && `![](${a.icon} "icon")`, a.image && `![](${a.image})`].filter(Boolean).join(" ");
      return [`> [!bookmark] [${mdText(a.title || domainOf(a.href))}](${mdHref(a.href)})`,
        ...(a.description ? [`> ${a.description.replace(/\s+/g, " ")}`] : []), ...(pictures ? [`> ${pictures}`] : [])].join("\n");
    },
  });
  if (!onLinkPreview) return [Mention, Card];

  // The pasted link's range while its menu is open or its preview loads, kept current through edits.
  let pending = null, menu = null, active = 0;
  const OPTIONS = [["Link", "as pasted"], ["Mention", "title in the line"], ["Card", "title, text and picture"]];
  const closeMenu = () => { menu?.remove(); menu = null; const root = getEditor().view.dom.closest(".mn-editor"); if (root) root.style.minHeight = ""; };
  const renderMenu = (view) => {
    menu.replaceChildren(...OPTIONS.map(([label, hint], i) => {
      const item = el("div", "mn-at-item" + (i === active ? " active" : ""));
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(i === active));
      item.append(el("span", "", label), el("span", "mn-at-hint", hint));
      item.onmousedown = (e) => { e.preventDefault(); choose(view, i); };
      return item;
    }));
  };
  const openMenu = (view) => {
    const body = view.dom.parentElement;
    if (!body) return;
    menu = el("div", "mn-at-menu");
    menu.setAttribute("role", "listbox");
    menu.setAttribute("aria-label", "Paste link as");
    active = 0;
    renderMenu(view);
    body.append(menu);
    const coords = view.coordsAtPos(pending.to), frame = body.getBoundingClientRect();
    menu.style.top = `${coords.bottom - frame.top + 4}px`;
    menu.style.left = `${Math.max(0, Math.min(coords.left - frame.left, body.clientWidth - menu.offsetWidth))}px`;
    const root = view.dom.closest(".mn-editor");  // a short note's editor grows so the menu isn't cut off
    if (root) root.style.minHeight = `${body.offsetTop + menu.offsetTop + menu.offsetHeight + 8}px`;
  };
  const choose = async (view, i) => {
    closeMenu();
    if (i === 0) return (pending = null);
    const { url } = pending;
    view.dispatch(view.state.tr.setMeta(plugin, "loading"));
    let page;
    try {
      page = await onLinkPreview(url);
    } catch (e) {
      say(`Preview not added: ${e.message}`);
    }
    const editor = getEditor(), at = pending;
    pending = null;
    editor.view.dispatch(editor.state.tr.setMeta(plugin, "done"));
    if (!page || !at || editor.state.doc.textBetween(at.from, at.to) !== url) return;  // failed, or the link was edited
    const { schema } = editor.state, $from = editor.state.doc.resolve(at.from);
    const fields = { href: url, title: (page.title ?? "").replace(/\s+/g, " ").trim(), icon: page.icon ?? "" };
    if (i === 1) return editor.view.dispatch(editor.state.tr.replaceWith(at.from, at.to, schema.nodes.linkMention.create(fields)));
    const card = schema.nodes.linkCard.create({ ...fields, description: page.description ?? "", image: page.image ?? "" });
    const alone = $from.parent.type.name === "paragraph" && $from.parent.textContent.trim() === url;
    const tr = editor.state.tr;
    if (alone) tr.replaceWith($from.before(), $from.after(), card);
    else tr.delete(at.from, at.to).insert(tr.mapping.map($from.after()), card);
    editor.view.dispatch(tr);
  };

  const plugin = new Plugin({
    state: {
      init: () => DecorationSet.empty,
      apply(tr, set) {
        if (pending) pending = { ...pending, from: tr.mapping.map(pending.from), to: tr.mapping.map(pending.to) };
        const meta = tr.getMeta(plugin);
        if (meta === "loading") return DecorationSet.create(tr.doc, [Decoration.inline(pending.from, pending.to, { class: "mn-link-loading" })]);
        return meta === "done" ? DecorationSet.empty : set.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => plugin.getState(state),
      handlePaste(view, event) {
        const text = event.clipboardData?.getData("text/plain").trim() ?? "";
        const { selection } = view.state, $from = selection.$from;
        if (!LONE_URL.test(text) || !selection.empty || event.clipboardData?.files?.length || pending
          || $from.parent.type.spec.code || $from.marks().some((m) => m.type.name === "code")) return false;
        const link = view.state.schema.marks.link.create({ href: text });
        view.dispatch(view.state.tr.insert(selection.from, view.state.schema.text(text, [link])).setStoredMarks([]));
        pending = { url: text, from: selection.from, to: selection.from + text.length };
        openMenu(view);
        return true;
      },
      handleKeyDown(view, event) {
        if (!menu) return false;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          active = (active + (event.key === "ArrowDown" ? 1 : OPTIONS.length - 1)) % OPTIONS.length;
          renderMenu(view);
          return true;
        }
        if (event.key === "Enter" || event.key === "Tab") { choose(view, active); return true; }
        closeMenu();  // Esc, or typing on: it stays a link
        pending = null;
        return event.key === "Escape";
      },
      handleDOMEvents: { mousedown: () => { if (menu) { closeMenu(); pending = null; } return false; } },
    },
  });
  return [Mention, Card, Extension.create({ name: "mnLinkPaste", priority: 1000, addProseMirrorPlugins: () => [plugin] })];
}

const AT_QUERY = /(?:^|[\s(\[])@([a-z0-9]*(?: [a-z0-9]*)?)$/i; // "@tom", "@jan7", "@jan ", "@dec 9th"
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The "@" menu, like Notion's: Today, Tomorrow, the next weekdays, or "Pick a date…"; typing filters it. */
function atMenu(pickDate) {
  const fmt = (d) => d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" });
  return suggestMenu({
    find: AT_QUERY,
    label: "Dates",
    choices: (query) => {
      const now = new Date(), q = query.toLowerCase();
      const full = (day) => new Date(`${day}T00:00`).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
      // "@jan7", "@dec 9th": that day, shown in full, so Return or Tab turns it into a date as a space would.
      const typed = MONTH_DAY.test(q.trim()) && dayFor(q.trim());
      if (typed) return [{ label: full(typed), hint: "", day: typed }];
      // On the way there the menu answers every letter: "@ja" or "@jan " is January, waiting for its day (picking
      // it types "@jan"); "@7 ja" is already 7 January.
      const months = (prefix) => prefix ? MONTH_NAMES.filter((m) => m.toLowerCase().startsWith(prefix)) : [];
      const dayFirst = q.match(/^(\d{1,2})(?:st|nd|rd|th)? ?([a-z]*)$/);
      if (dayFirst) {
        return months(dayFirst[2]).map((m) => dayFor(`${dayFirst[1]} ${m}`)).filter(Boolean).map((day) => ({ label: full(day), hint: "", day }));
      }
      const monthRows = months(q.trim().match(/^[a-z]+$/)?.[0] ?? "")
        .map((m) => ({ label: m, hint: "type the day, e.g. 7", day: null, complete: m.slice(0, 3).toLowerCase() }));
      // Today, Tomorrow, then the next six days by name; a week out is "Next <today's weekday>".
      const days = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + i);
        const name = DAY_NAMES[d.getDay()];
        return { label: i === 0 ? "Today" : i === 1 ? "Tomorrow" : i === 7 ? `Next ${name}` : name, hint: fmt(d), day: isoDay(d) };
      });
      return [...days.filter((o) => !q || o.label.toLowerCase().startsWith(q)), ...monthRows,
        ...(!q || "pick".startsWith(q) ? [{ label: "Pick a date…", hint: "", day: null }] : [])];
    },
    apply: (option, view, range) => {
      const tr = view.state.tr;
      if (option.day) tr.insertText(`@${option.day} `, range.from, range.to);
      else if (option.complete) tr.insertText(`@${option.complete}`, range.from, range.to); // the menu stays for the day
      else tr.delete(range.from, range.to);
      view.dispatch(tr);
      view.focus();
      if (!option.day && !option.complete) pickDate?.();
    },
  });
}

// "/" at the start of a line or after a space; the query may hold single spaces ("/break page").
const SLASH_QUERY = /(?:^|\s)\/((?:[a-z0-9]+ ?)*)$/i;

/** Notion's most used "/" blocks; `keys` are other words that find one. Each command replaces the typed "/query". */
const SLASH_COMMANDS = [
  ["Text", "", "paragraph plain", (c) => c.setParagraph()],
  ["Heading 1", "#", "h1 title", (c) => c.setHeading({ level: 1 })],
  ["Heading 2", "##", "h2 subtitle", (c) => c.setHeading({ level: 2 })],
  ["Heading 3", "###", "h3", (c) => c.setHeading({ level: 3 })],
  ["Bulleted list", "-", "bullet unordered ul", (c) => c.toggleBulletList()],
  ["Numbered list", "1.", "ordered ol number", (c) => c.toggleOrderedList()],
  ["To-do list", "[]", "todo checklist task checkbox", (c) => c.toggleTaskList()],
  ["Quote", ">", "blockquote", (c) => c.toggleBlockquote()],
  ["Code", "```", "codeblock snippet", (c) => c.toggleCodeBlock()],
  ["Break page", "---", "divider line hr separator page break", (c) => c.setHorizontalRule()],
  ["Table", "", "grid", (c) => c.insertTable({ rows: 3, cols: 3, withHeaderRow: true })],
  ["Date", "@", "day calendar due reminder", null],  // the calendar pop-up
].map(([label, hint, keys, run]) => ({ label, hint, words: [...label.toLowerCase().split(" "), ...keys.split(" ")], run }));

function slashMenu(editor, pickDate) {
  return suggestMenu({
    find: SLASH_QUERY,
    label: "Blocks",
    choices: (query) => {
      const q = query.trim().toLowerCase();
      return SLASH_COMMANDS.filter((o) => !q || o.label.toLowerCase().startsWith(q) || o.words.some((w) => w.startsWith(q)));
    },
    apply: (option, view, range) => {
      // "Intro /divider": the space before the "/" goes too, so no line ends in a stray space.
      const from = view.state.doc.textBetween(range.from - 1, range.from) === " " ? range.from - 1 : range.from;
      const chain = editor.chain().focus().deleteRange({ from, to: range.to });
      (option.run ? option.run(chain) : chain).run();
      if (!option.run) pickDate?.();
    },
  });
}

/**
 * A menu that follows the caret while the text before it matches `find` (group 1 is the query): arrows move,
 * Return/Tab picks, Esc dismisses it for that trigger. apply(option, view, {from, to}) replaces the trigger text.
 * choices(query, {$from, fresh, refresh}): fresh when the caret has just come into this trigger; refresh() redraws
 * the menu, for an answer from the host that comes later.
 */
function suggestMenu({ find, label, choices, apply }) {
  let menuView;
  return new Plugin({
    view: (view) => (menuView = suggestMenuView(view, find, label, choices, apply)),
    props: { handleKeyDown: (view, event) => menuView?.key(event) ?? false },
  });
}

function suggestMenuView(view, find, label, choices, apply) {
  const menu = Object.assign(document.createElement("div"), { className: "mn-at-menu" });
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", label);
  let options = [], active = 0, at = null, dismissed = null, trigger = null;

  const close = () => { menu.remove(); at = null; const root = view.dom.closest(".mn-editor"); if (root) root.style.minHeight = ""; };
  const choose = (option) => {
    if (at == null) return;
    const range = { from: at, to: view.state.selection.from };
    close();
    apply(option, view, range);
  };
  const render = () => {
    menu.replaceChildren(...options.map((o, i) => {
      const item = document.createElement("div");
      item.className = "mn-at-item" + (i === active ? " active" : "");
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(i === active));
      item.append(Object.assign(document.createElement("span"), { textContent: o.label }),
        Object.assign(document.createElement("span"), { className: "mn-at-hint", textContent: o.hint }));
      item.onmousedown = (e) => { e.preventDefault(); choose(o); };
      item.onmouseenter = () => { active = i; render(); };
      return item;
    }));
    // Scroll the menu itself: scrollIntoView would also scroll the note, sideways too when the menu sticks out.
    const item = menu.children[active];
    if (item && item.offsetTop < menu.scrollTop) menu.scrollTop = item.offsetTop;
    else if (item && item.offsetTop + item.offsetHeight > menu.scrollTop + menu.clientHeight) {
      menu.scrollTop = item.offsetTop + item.offsetHeight - menu.clientHeight;
    }
  };
  const update = () => {
    const { $from, empty } = view.state.selection;
    const inCode = $from.parent.type.name === "codeBlock" || $from.marks().some((m) => m.type.name === "code");
    const before = empty && !inCode ? $from.parent.textBetween(Math.max(0, $from.parentOffset - 30), $from.parentOffset, null, "￼") : "";
    const match = before.match(find);
    const start = match ? $from.pos - match[1].length - 1 : null;
    const fresh = start !== trigger;
    trigger = start;
    if (start == null || start === dismissed) return close();
    if (start !== at) active = 0;
    at = start;
    options = choices(match[1], { $from, fresh, refresh: update });
    if (!options.length) return close();
    active = Math.min(active, options.length - 1);
    render();
    const body = view.dom.parentElement;
    if (!body) return;
    if (menu.parentElement !== body) body.append(menu);
    const coords = view.coordsAtPos(start), frame = body.getBoundingClientRect();
    menu.style.top = `${coords.bottom - frame.top + 4}px`;
    // Kept inside the editor: one sticking out past the right edge made the whole note scroll sideways.
    menu.style.left = `${Math.max(0, Math.min(coords.left - frame.left, body.clientWidth - menu.offsetWidth))}px`;
    // An editor sized to its content (onHeight) grows so the menu isn't cut off below a short note.
    const root = view.dom.closest(".mn-editor");
    if (root) root.style.minHeight = `${menu.offsetTop + menu.offsetHeight + 8}px`;
  };

  return {
    update,
    destroy: close,
    key(event) {
      if (at == null) return false;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        active = (active + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
        render();
      } else if (event.key === "Enter" || event.key === "Tab") {
        choose(options[active]);
      } else if (event.key === "Escape") {
        dismissed = at;
        close();
      } else {
        return false;
      }
      return true;
    },
  };
}

const el = (tag, className, text) => Object.assign(document.createElement(tag), { className, textContent: text ?? "" });

/**
 * On highlighted text (one line): "Add page" makes a note titled with it and links the highlight to it; "Link to a
 * note…" searches the notes and links to the one picked. For questions that point to the answers found later.
 * onAddPage(text) => Promise<id>; onFindNotes(query) => Promise<[{id, title, preview}]>. Returns the two actions
 * for their shortcuts.
 */
function selectionMenu(editor, body, { onAddPage, onFindNotes, onLinkNote, format }) {
  const bar = el("div", "mn-bubble");
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Highlighted text");
  let range = null, results = [], active = 0, searchTimer;
  const doc = () => editor.state.doc;
  const oneBlock = (r) => doc().resolve(r.from).parent === doc().resolve(r.to).parent;  // pages are made from one line

  const hide = () => { bar.remove(); range = null; clearTimeout(searchTimer); };
  const link = (id) => editor.chain().focus().setTextSelection(range).setLink({ href: `note://${id}` }).run();
  const button = (label, svg, run) => {
    const b = el("button");
    b.type = "button";
    b.innerHTML = svg; // our own constant markup
    b.append(el("span", "", label));
    b.onmousedown = (e) => e.preventDefault(); // keep the highlight
    b.onclick = run;
    return b;
  };
  const fail = (message) => { bar.replaceChildren(el("span", "mn-bubble-error", message)); setTimeout(hide, 4000); };

  const addPage = async () => {
    if (!range || !onAddPage || !oneBlock(range)) return false;
    const text = editor.state.doc.textBetween(range.from, range.to, " ").trim();
    if (!text) return false;
    try {
      const id = await onAddPage(text);
      link(id);
      hide();
      onLinkNote?.(id); // the host shows the new page (the main window: in a side peek)
    } catch (err) {
      fail(`Couldn't add the page: ${err.message}`);
    }
    return true;
  };

  const input = el("input", "mn-bubble-search");
  input.type = "search";
  input.placeholder = "Link to a note…";
  input.setAttribute("aria-label", "Find a note to link to");
  const list = el("div", "mn-bubble-results");
  list.setAttribute("role", "listbox");
  const renderResults = () => {
    list.replaceChildren(...results.map((note, i) => {
      const item = el("div", "mn-at-item mn-bubble-result" + (i === active ? " active" : ""));
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(i === active));
      item.append(el("span", "", note.title), el("span", "mn-at-hint", note.preview));
      item.onmousedown = (e) => { e.preventDefault(); link(note.id); hide(); };
      return item;
    }));
    if (!results.length) list.append(el("div", "mn-bubble-empty", input.value ? "No notes match" : "No other notes yet"));
  };
  const search = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => {
      try { results = await onFindNotes(input.value.trim()); } catch (err) { results = []; }
      active = 0;
      renderResults();
    }, 80);
  };
  input.oninput = search;
  input.onkeydown = (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      active = (active + (e.key === "ArrowDown" ? 1 : results.length - 1)) % Math.max(results.length, 1);
      renderResults();
    } else if (e.key === "Enter" && results[active]) {
      link(results[active].id);
      hide();
    } else if (e.key === "Escape") {
      hide();
      editor.commands.focus();
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const findNote = () => {
    if (!range || !onFindNotes || !oneBlock(range)) return false;
    input.value = "";
    results = [];
    bar.replaceChildren(input, list);
    // The search is wider than the buttons were: keep it inside the editor (a phone's narrow page would scroll sideways).
    bar.style.left = `${Math.max(0, Math.min(parseFloat(bar.style.left) || 0, body.clientWidth - bar.offsetWidth))}px`;
    input.focus({ preventScroll: true });
    search();
    return true;
  };
  // Hide once focus has really left both the editor and the menu (checked after it lands; relatedTarget isn't always set).
  const hideIfAway = () => setTimeout(() => {
    const now = document.activeElement;
    if (!bar.contains(now) && !editor.view.dom.contains(now)) hide();
  });
  bar.addEventListener("focusout", hideIfAway);

  // Formatting (Bold … Link) on any highlight; the page actions on a highlight within one line.
  const formatButton = ([glyph, name, run, active]) => {
    const b = Object.assign(el("button"), { type: "button", innerHTML: glyph, title: name }); // our own constant markup
    b.setAttribute("aria-label", name);
    b.setAttribute("aria-pressed", String(editor.isActive(active)));
    b.onmousedown = (e) => e.preventDefault(); // keep the highlight
    b.onclick = () => { run(); if (bar.isConnected) place(); }; // place again: the pressed state changed
    return b;
  };
  const place = () => {
    const sel = editor.state.selection;
    if (sel.empty || !(sel instanceof TextSelection) || editor.isActive("codeBlock")) return hide();
    range = { from: sel.from, to: sel.to };
    const actions = oneBlock(range) ? [onAddPage && button("Add page", PAGE_ICON, addPage),
      onFindNotes && button("Link to a note…", NOTE_LINK_ICON, findNote)].filter(Boolean) : [];
    const formatting = (format ?? []).map(formatButton);
    if (!actions.length && !formatting.length) return hide();
    bar.replaceChildren(...formatting, ...(formatting.length && actions.length ? [el("span", "mn-sep")] : []), ...actions);
    if (!bar.isConnected) body.append(bar);
    const start = editor.view.coordsAtPos(sel.from), end = editor.view.coordsAtPos(sel.to), frame = body.getBoundingClientRect();
    const above = start.top - frame.top - bar.offsetHeight - 6;
    bar.style.top = `${above >= 0 ? above : end.bottom - frame.top + 6}px`;
    bar.style.left = `${Math.max(0, Math.min(start.left - frame.left, body.clientWidth - bar.offsetWidth))}px`;
  };
  editor.on("selectionUpdate", place);
  editor.on("blur", hideIfAway);
  // From the keyboard: the shortcuts work on the current highlight even before the menu is placed.
  const withRange = (run) => () => { const sel = editor.state.selection; if (sel.empty) return false; range = { from: sel.from, to: sel.to }; if (!bar.isConnected) place(); return run(); };
  return { addPage: withRange(addPage), findNote: withRange(findNote) };
}

/** Hovering a link to a note shows a quick look at it (title and first lines), like VS Code's hover; a click opens it. */
function noteHover(view, root, body, onNotePreview) {
  const card = el("div", "mn-hover");
  card.setAttribute("role", "tooltip");
  let timer, current = null;
  const hide = () => { clearTimeout(timer); current = null; card.remove(); root.style.minHeight = ""; };
  view.dom.addEventListener("mouseover", (e) => {
    const a = e.target.closest?.('a[href^="note://"]');
    if (!a || a === current) return;
    hide();
    current = a;
    timer = setTimeout(async () => {
      let note;
      try { note = await onNotePreview(a.getAttribute("href").slice("note://".length)); }
      catch (err) { note = { title: "Can't show this note", preview: err.message }; }
      if (current !== a) return;
      card.replaceChildren(el("strong", "", note.title), el("p", "", note.preview || "No additional text"), el("small", "", "Click to open"));
      body.append(card);
      const rect = a.getBoundingClientRect(), frame = body.getBoundingClientRect();
      card.style.top = `${rect.bottom - frame.top + 4}px`;
      card.style.left = `${Math.max(0, Math.min(rect.left - frame.left, body.clientWidth - card.offsetWidth))}px`;
      root.style.minHeight = `${body.offsetTop + card.offsetTop + card.offsetHeight + 8}px`; // a short note's editor grows to fit it
    }, 350);
  });
  view.dom.addEventListener("mouseout", (e) => {
    const a = e.target.closest?.('a[href^="note://"]');
    if (a && !a.contains(e.relatedTarget)) hide();
  });
  view.dom.addEventListener("keydown", hide);
  view.dom.addEventListener("mousedown", hide);
}

let calendars = 0; // keeps day ids unique when one page has several editors (the browser panel)

/**
 * 📅 and "Pick a date…": a month calendar that pops up at the cursor. Arrows move a day or a week, PageUp/PageDown a
 * month, Return picks, Esc closes; the day goes in as "@yyyy-mm-dd ". Returns the function that opens it.
 */
function datePopover(editor, root, body) {
  const id = `mn-cal${++calendars}`;
  const pop = Object.assign(document.createElement("div"), { className: "mn-cal" });
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Pick a date");
  const title = Object.assign(document.createElement("span"), { className: "mn-cal-title" });
  title.setAttribute("aria-live", "polite");
  const step = (label, text, months) => {
    const b = Object.assign(document.createElement("button"), { type: "button", textContent: text, title: label });
    b.setAttribute("aria-label", label);
    b.onmousedown = (e) => e.preventDefault(); // keep focus on the grid
    b.onclick = () => move(0, months);
    return b;
  };
  const head = Object.assign(document.createElement("div"), { className: "mn-cal-head" });
  head.append(step("Previous month", "‹", -1), title, step("Next month", "›", 1));
  const grid = Object.assign(document.createElement("div"), { className: "mn-cal-grid", tabIndex: 0 });
  grid.setAttribute("role", "grid");
  pop.append(head, grid);
  let day; // the highlighted day

  const close = (refocus) => { pop.remove(); root.style.minHeight = ""; if (refocus) editor.commands.focus(); };
  const pick = (d) => { close(false); editor.chain().focus().insertContent(`@${isoDay(d)} `).run(); };
  const move = (days, months = 0) => {
    const y = day.getFullYear(), m = day.getMonth() + months;
    day = new Date(y, m, Math.min(day.getDate(), new Date(y, m + 1, 0).getDate()) + days); // Jan 31 + 1 month = Feb 28
    render();
  };
  const cell = (role, text, label) => {
    const c = Object.assign(document.createElement("div"), { textContent: text });
    c.setAttribute("role", role);
    c.setAttribute("aria-label", label);
    return c;
  };
  const row = (cells) => {
    const r = Object.assign(document.createElement("div"), { className: "mn-cal-row" });
    r.setAttribute("role", "row");
    r.append(...cells);
    return r;
  };
  const render = () => {
    const today = isoDay(new Date()), chosen = isoDay(day);
    title.textContent = day.toLocaleDateString(undefined, { month: "long", year: "numeric" });
    // shortcut: weeks start on Sunday in every locale; read Intl.Locale weekInfo if someone asks for Monday.
    const start = new Date(day.getFullYear(), day.getMonth(), 1 - new Date(day.getFullYear(), day.getMonth(), 1).getDay());
    const at = (i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const names = [0, 1, 2, 3, 4, 5, 6].map((i) => cell("columnheader",
      at(i).toLocaleDateString(undefined, { weekday: "narrow" }), at(i).toLocaleDateString(undefined, { weekday: "long" })));
    const weeks = [0, 1, 2, 3, 4, 5].map((w) => row([0, 1, 2, 3, 4, 5, 6].map((i) => {
      const d = at(w * 7 + i), iso = isoDay(d);
      const c = cell("gridcell", String(d.getDate()),
        d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" }));
      c.id = `${id}-${iso}`;
      c.className = "mn-cal-day" + (d.getMonth() !== day.getMonth() ? " out" : "") + (iso === today ? " today" : "")
        + (iso === chosen ? " active" : "");
      c.setAttribute("aria-selected", String(iso === chosen));
      if (iso === today) c.setAttribute("aria-current", "date");
      c.onmousedown = (e) => e.preventDefault();
      c.onclick = () => pick(d);
      return c;
    })));
    grid.replaceChildren(row(names), ...weeks);
    grid.setAttribute("aria-activedescendant", `${id}-${chosen}`);
  };

  grid.onkeydown = (e) => {
    const days = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (days) move(days);
    else if (e.key === "PageUp" || e.key === "PageDown") move(0, e.key === "PageUp" ? -1 : 1);
    else if (e.key === "Enter" || e.key === " ") pick(day);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  pop.onkeydown = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation(); // Esc closes the calendar, not the panel around the editor
    close(true);
  };
  pop.addEventListener("focusout", (e) => { if (!pop.contains(e.relatedTarget)) close(false); });

  return () => {
    const now = new Date();
    day = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    render();
    body.append(pop);
    const coords = editor.view.coordsAtPos(editor.state.selection.from), frame = body.getBoundingClientRect();
    const h = pop.offsetHeight;
    // Below the line, or above it when the window ends first (a long note in the main window).
    const above = coords.bottom + h + 8 > window.innerHeight && coords.top - h - 4 >= 0;
    pop.style.top = `${above ? coords.top - frame.top - h - 4 : coords.bottom - frame.top + 4}px`;
    pop.style.left = `${Math.max(0, Math.min(coords.left - frame.left, body.clientWidth - pop.offsetWidth))}px`;
    // An editor sized to its content (onHeight) grows so the calendar isn't cut off below a short note.
    if (!above) root.style.minHeight = `${body.offsetTop + pop.offsetTop + h + 8}px`;
    grid.focus();
    return true;
  };
}

// Find in the note (⌘F): every match is highlighted and one is current. The bar's input drives it through setMeta(FIND).
const FIND = new PluginKey("mnFind");
const FIND_ICON = icon('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>');
// Where `query` occurs, ignoring case, as document ranges. Matches stay inside one paragraph (or heading, list item's
// text, table cell…) but cross bold, links and other marks. An image or formula in the line counts as one character.
export function findMatches(doc, query) {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");  // u: case folding keeps indexes
  const found = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = "";
    node.forEach((child) => { text += child.isText ? child.text : "￼".repeat(child.nodeSize); });
    for (const m of text.matchAll(pattern)) found.push({ from: pos + 1 + m.index, to: pos + 1 + m.index + m[0].length });
    return false;
  });
  return found;
}
const findState = (query, doc, current) => {
  const matches = findMatches(doc, query);
  current = Math.min(Math.max(current, 0), Math.max(matches.length - 1, 0));
  const decorations = DecorationSet.create(doc, matches.map((m, i) =>
    Decoration.inline(m.from, m.to, { class: i === current ? "mn-find-match mn-find-current" : "mn-find-match" })));
  return { query, matches, current, decorations };
};
function find() {
  return Extension.create({
    name: "mnFind",
    addProseMirrorPlugins: () => [new Plugin({
      key: FIND,
      state: {
        init: (_, state) => findState("", state.doc, 0),
        apply(tr, value, _old, state) {
          const meta = tr.getMeta(FIND);
          if (meta) {
            const query = meta.query ?? value.query;
            // A new search starts at the first match after the cursor, like Notes and Safari.
            const current = meta.current ?? (query === value.query ? value.current
              : findMatches(state.doc, query).findIndex((m) => m.from >= state.selection.from));
            return findState(query, state.doc, current < 0 ? 0 : current);
          }
          return tr.docChanged && value.query ? findState(value.query, state.doc, value.current) : value;
        },
      },
      props: { decorations: (state) => FIND.getState(state).decorations },
    })],
  });
}

const PAGE_ICON = icon('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M12 12v6M9 15h6"/>');
const NOTE_LINK_ICON = icon('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>');
const LINK_ICON = icon('<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>');

/**
 * Mounts a Markdown-backed rich editor into `element`.
 * onChange(markdown) fires on every user edit (never for setMarkdown); onLinkNote(id) fires for note://<id> links.
 * fontSize is in px; titleLine styles the first block as the note's title (Apple Notes); onHeight(px) reports the
 * content height so a host can size the editor to fit. onAI(action, markdown) => Promise<string> adds a ✨ menu of
 * Apple Intelligence edits (see AI_ACTIONS); the host runs the model, the editor applies the result as one undoable step.
 * datePattern ("dd/MM/yyyy", …) shows date chips that way; the Markdown keeps "@yyyy-mm-dd".
 * onAddPage / onFindNotes add "Add page" and "Link to a note…" on highlighted text (see selectionMenu); onNotePreview(id)
 * => Promise<{title, preview}> shows a card when hovering a note link. onAddImage / imageURL / onOpenImage: pasted and
 * dropped images, and a tap on one (see images). onLinkPreview(url) => Promise<{title, description, icon, image}>: the menu on a pasted link (see
 * linkPreviews). onFindTags(query) => Promise<[{tag, count}]>: every tag in use, most used first, for the "#" menu
 * (see tagMenu); without it there's no menu. toolbar: true shows the formatting row above the note; "selection" shows
 * Bold, Italic, Strike, Code and Link on highlighted text instead (the Mac window, D84); false shows neither.
 */
export function mount(element, { markdown = "", placeholder = "Write a note…", onChange, onLinkNote, toolbar = true,
  fontSize, titleLine = false, onHeight, onAI, onTag, onDate, datePattern, onAddPage, onFindNotes, onNotePreview, onAddImage, imageURL, onLinkPreview,
  onFindTags, tapTags = false, onOpenImage } = {}) {
  const root = document.createElement("div");
  root.className = "mn-editor" + (titleLine ? " mn-title-line" : "");
  if (fontSize) root.style.setProperty("--mn-font-size", `${fontSize}px`);
  const bar = document.createElement("div");
  bar.className = "mn-toolbar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "Formatting");
  bar.hidden = toolbar !== true;
  let pages; // "Add page" / "Link to a note…" on highlighted text, when the host supports them
  let pickDate; // set once the editor exists; the "@" menu's "Pick a date…" uses it
  const linkForm = document.createElement("form");
  linkForm.className = "mn-link";
  linkForm.hidden = true;
  const linkInput = document.createElement("input");
  linkInput.type = "url";
  linkInput.placeholder = "https://… or note://id — empty removes";
  linkInput.setAttribute("aria-label", "Link address");
  linkForm.append(linkInput);
  const findForm = el("form", "mn-find");
  findForm.hidden = true;
  findForm.setAttribute("role", "search");
  const findInput = Object.assign(document.createElement("input"), { type: "search", placeholder: "Find in note" });
  findInput.setAttribute("aria-label", "Find in note");
  const findCount = el("span", "mn-find-count");
  findCount.setAttribute("aria-live", "polite");
  const findButton = (label, title, glyph) => {
    const b = Object.assign(document.createElement("button"), { type: "button", title, innerHTML: glyph });
    b.setAttribute("aria-label", label);
    return b;
  };
  const findPrev = findButton("Previous match", "Previous (⇧Return)", icon('<path d="m18 15-6-6-6 6"/>'));
  const findNext = findButton("Next match", "Next (Return)", icon('<path d="m6 9 6 6 6-6"/>'));
  const findDone = findButton("Done", "Done (Esc)", "Done");
  findForm.append(findInput, findCount, findPrev, findNext, findDone);
  const body = document.createElement("div");
  body.className = "mn-body";
  root.append(bar, linkForm, findForm, body);
  element.append(root);
  // Problems the user must see (an image that wasn't added), at the bottom of the view whatever the scroll.
  const notice = el("div", "mn-notice");
  notice.setAttribute("role", "alert");
  let noticeTimer;
  const say = (message) => {
    notice.textContent = message;
    root.append(notice);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => notice.remove(), 6000);
  };

  const openLink = () => {
    linkInput.value = editor.getAttributes("link").href || "";
    linkForm.hidden = false;
    linkInput.focus();
    return true;
  };
  linkForm.onsubmit = (e) => {
    e.preventDefault();
    const href = linkInput.value.trim();
    const chain = editor.chain().focus().extendMarkRange("link");
    (href ? chain.setLink({ href }) : chain.unsetLink()).run();
    linkForm.hidden = true;
  };
  linkInput.onkeydown = (e) => {
    if (e.key !== "Escape") return;
    linkForm.hidden = true;
    editor.commands.focus();
  };

  // Shortcuts the kits don't ship with: ⌘⇧X strike (Apple Notes / Google Docs habit) and ⌘K link.
  const Extra = Extension.create({
    name: "mnShortcuts",
    priority: 1000, // ahead of HardBreak, so Shift-Enter inside code stays in the block
    addKeyboardShortcuts: () => ({
      "Shift-Enter": () => editor.isActive("codeBlock") && editor.commands.newlineInCode(),
      "Mod-Shift-x": () => editor.commands.toggleStrike(),
      "Mod-k": openLink,
      "Mod-Alt-p": () => pages?.addPage() ?? false,
      "Mod-Shift-k": () => pages?.findNote() ?? false,
      "Mod-Shift-ArrowUp": () => moveBlock(editor, -1),
      "Mod-Shift-ArrowDown": () => moveBlock(editor, 1),
    }),
  });

  const editor = new Editor({
    element: body,
    extensions: [
      tagHighlighter(onTag, tapTags, onFindTags, say),
      dates(onDate, () => pickDate?.(), datePattern),
      ...maths(() => editor),
      Extension.create({ name: "mnSlash", addProseMirrorPlugins() { return [slashMenu(this.editor, () => pickDate?.())]; } }),
      find(),
      dragHandle(),
      StarterKit.configure({ link: { openOnClick: false, protocols: ["note"], autolink: true },
        dropcursor: false }), // the drag handle draws its own line between blocks
      TaskList,
      TaskItem.configure({ nested: true }),
      TableKit.configure({ table: { resizable: false } }),
      ...images(() => editor, { onAddImage, imageURL, onOpenImage, say }),
      ...linkPreviews(() => editor, { onLinkPreview, imageURL, say }),
      Placeholder.configure({ placeholder }),
      Markdown,
      Extra,
    ],
    content: markdown,
    contentType: "markdown",
    editorProps: {
      attributes: { class: "mn-content", role: "textbox", "aria-multiline": "true", "aria-label": placeholder },
      // Runs before the link plugin: note:// goes to the host, web links open in a new tab on click or tap, like Notes
      // (shift-click still extends the selection; ⌘K or the link button edits a link).
      handleClick(view, pos, event) {
        const href = event.target.closest?.("a")?.getAttribute("href");
        if (!href) return false;
        if (href.startsWith("note://")) {
          onLinkNote?.(href.slice("note://".length));
          return true;
        }
        if (!event.shiftKey && !/^\s*(javascript|data|vbscript):/i.test(href)) {
          window.open(href, "_blank", "noopener");
          return true;
        }
        return false;
      },
    },
    onUpdate: () => onChange?.(editor.getMarkdown()),
  });

  editor.view.dispatch(editor.state.tr.setMeta("mnMath", true));  // maths saved as text before formulas rendered
  const buttons = TOOLBAR.map((item) => {
    if (!item) {
      bar.append(Object.assign(document.createElement("span"), { className: "mn-sep" }));
      return null;
    }
    const [label, name, run, active] = item;
    const b = document.createElement("button");
    b.type = "button";
    b.innerHTML = label; // our own constant markup
    b.title = name;
    b.setAttribute("aria-label", name);
    b.onmousedown = (e) => e.preventDefault(); // keep the editor's selection
    b.onclick = () => run(editor.chain().focus()).run();
    bar.append(b);
    return [b, active];
  }).filter(Boolean);
  // 📅: pick a day, insert "@yyyy-mm-dd" at the cursor; the calendar then shows this line on that day.
  const openDate = datePopover(editor, root, body);
  pickDate = openDate;
  const dateButton = Object.assign(document.createElement("button"), { type: "button", innerHTML: CALENDAR_ICON, title: "Add a date" });
  dateButton.setAttribute("aria-label", "Add a date");
  dateButton.onmousedown = (e) => e.preventDefault();
  dateButton.onclick = openDate;
  bar.append(dateButton);
  const linkButton = document.createElement("button");
  linkButton.type = "button";
  linkButton.innerHTML = LINK_ICON;
  linkButton.title = linkButton.ariaLabel = "Link";
  linkButton.onmousedown = (e) => e.preventDefault();
  linkButton.onclick = openLink;
  bar.append(linkButton);

  // Find in the note: ⌘F (Ctrl-F elsewhere) or the toolbar's magnifier; the Mac app's Edit menu calls find() for ⌘F.
  const setFind = (meta) => {
    editor.view.dispatch(editor.state.tr.setMeta(FIND, meta));
    const { query, matches, current } = FIND.getState(editor.state);
    findCount.textContent = !query ? "" : matches.length ? `${current + 1} of ${matches.length}` : "Not found";
    findPrev.disabled = findNext.disabled = matches.length < 2;
    body.querySelector(".mn-find-current")?.scrollIntoView({ block: "nearest" });
  };
  const openFind = () => {
    const { from, to, empty } = editor.state.selection;
    const picked = empty ? "" : editor.state.doc.textBetween(from, to, "\n");
    if (picked && !picked.includes("\n") && picked.length <= 200) findInput.value = picked;  // the highlighted words
    findForm.hidden = false;
    findInput.focus();
    findInput.select();
    setFind({ query: findInput.value });
    return true;
  };
  const stepFind = (by) => {
    const { matches, current } = FIND.getState(editor.state);
    if (matches.length) setFind({ current: (current + by + matches.length) % matches.length });
  };
  // Closing leaves the current match selected, so typing carries on from what you found.
  const closeFind = () => {
    const { matches, current } = FIND.getState(editor.state);
    const match = matches[current];
    findForm.hidden = true;
    setFind({ query: "" });
    if (match) editor.chain().focus().setTextSelection(match).run();
    else editor.commands.focus();
  };
  findInput.oninput = () => setFind({ query: findInput.value });
  findForm.onsubmit = (e) => e.preventDefault();
  findInput.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); }
  };
  findPrev.onclick = () => stepFind(-1);
  findNext.onclick = () => stepFind(1);
  findDone.onclick = closeFind;
  const MAC = /Mac|iP(hone|[oa]d)/.test(navigator.platform);  // on a Mac, Ctrl-F moves the cursor (Emacs keys)
  root.addEventListener("keydown", (e) => {
    if (!(MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.altKey) return;
    const k = e.key.toLowerCase();
    if (k === "f" && !e.shiftKey) { e.preventDefault(); openFind(); }  // instead of the browser's find in the whole page
    else if (k === "g" && !findForm.hidden) { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1); }
  });
  const searchButton = Object.assign(document.createElement("button"), { type: "button", innerHTML: FIND_ICON, title: `Find in note (${MAC ? "⌘F" : "Ctrl+F"})` });
  searchButton.setAttribute("aria-label", "Find in note");
  searchButton.onmousedown = (e) => e.preventDefault();
  searchButton.onclick = () => (findForm.hidden ? openFind() : closeFind());
  bar.append(searchButton);
  const refreshToolbar = () => {
    for (const [b, active] of buttons) {
      b.setAttribute("aria-pressed", String(Array.isArray(active) ? editor.isActive(...active) : editor.isActive(active)));
    }
  };
  editor.on("transaction", refreshToolbar);
  refreshToolbar();
  if (onAI) root.append(aiMenu(editor, onAI));
  const format = toolbar === "selection" ? [
    ...TOOLBAR.slice(0, 4).map(([glyph, name, run, active]) => [glyph, name, () => run(editor.chain().focus()).run(), active]),
    [LINK_ICON, "Link", openLink, "link"],
  ] : null;
  if (onAddPage || onFindNotes || format) pages = selectionMenu(editor, body, { onAddPage, onFindNotes, onLinkNote, format });
  if (onNotePreview) noteHover(editor.view, root, body, onNotePreview);
  let observer;
  if (onHeight && typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => onHeight(Math.ceil(root.getBoundingClientRect().height)));
    observer.observe(root);
  }

  return {
    editor,
    setMarkdown: (md) => editor.commands.setContent(md, { contentType: "markdown", emitUpdate: false }),
    getMarkdown: () => editor.getMarkdown(),
    focus: () => editor.commands.focus("end"),
    find: openFind,
    isFocused: () => editor.isFocused || root.contains(document.activeElement),
    setToolbar: (on) => { bar.hidden = !on; },
    destroy: () => { observer?.disconnect(); editor.destroy(); root.remove(); },
  };
}
